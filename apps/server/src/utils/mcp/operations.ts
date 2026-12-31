import { getLocale, t, validationOptions } from "@/lib/i18n";
import { z } from "zod";
import { toolNameSchema } from "@super-agent-tv/tools-scaffold/runtime";
import { automationCommandSchema } from "@/agent/runtime/schedule";
import { addMediaProvider, mediaModelsSchema, mediaProviderFileSchema, validateMediaProviderSource } from "@/utils/media/provider";
import { audioGenerationSchema, imageGenerationSchema, videoGenerationSchema } from "@/utils/media/schemas";
import { getAppRequestHeaders, getMcpRuntime } from "@/utils/mcp/runtime";
import { extNameSchema } from "@/utils/plugins/ext";
import { installNode, installRemotePlugin, installSkill, installTool } from "@/utils/plugins/install";
import { teamNamePattern } from "@/utils/teams";

const maxBytes = 20 * 1024 * 1024;
const directory = z.string().min(1).max(4096);
const path = z.string().min(1).max(4096);
const pluginName = z.string().regex(/^[a-z][a-zA-Z0-9]*$/);
const skillName = z.string().min(1).max(1024);
const skillPath = z.string().min(1).max(1024);
const sessionFile = z.string().regex(/^[\w-]+\.jsonl$/);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const base64 = z.string().max(Math.ceil(maxBytes / 3) * 4).base64();
const sourceFields = {
  source: z.string().min(1).max(maxBytes).optional(),
  url: z.url().max(4096).optional(),
  force: z.boolean().optional(),
};
const sourceRequired = (value: { fileName?: string; source?: string; url?: string }) =>
  value.url ? value.source === undefined : value.fileName !== undefined && value.source !== undefined;

const ttsSamplingFields = {
  cfgScale: z.number().min(0).max(10).optional(),
  seed: z.int().min(0).max(2147483647).optional(),
  temperature: z.number().min(0).max(5).optional(),
  topK: z.int().min(0).max(10000).optional(),
  topP: z.number().min(0).max(1).optional(),
  repetitionPenalty: z.number().min(0).max(5).optional(),
  splitChars: z.int().min(0).max(100000).optional(),
  maxNewTokens: z.int().min(0).max(100000).optional(),
};
const audioMimeType = z.string().regex(/^audio\/[a-zA-Z0-9.+-]+$/);

type LooseRecord = Record<string, unknown>;

function asRecord(value: unknown): LooseRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as LooseRecord) : undefined;
}

// 字段名必须跟 accountStore.toPublic 的真实输出对齐：核验时间是 lastCheckedAt，
// 不是早已废弃的 checkedAt/imageCount/videoCount，否则 strict parse 会直接抛错。
const doubaoPoolSchema = z.object({
  tier: z.string().optional(),
  usedPoints: z.number().optional(),
  usedCount: z.number().optional(),
});

const doubaoAccountSchema = z.object({
  id: z.string(),
  platform: z.string().optional(),
  health: z.string().optional(),
  enabled: z.boolean().optional(),
  busy: z.boolean().optional(),
  available: z.boolean().optional(),
  label: z.string().optional(),
  nickname: z.string().optional(),
  loginAccount: z.string().optional(),
  lastCheckedAt: z.number().optional(),
  totalCalls: z.number().optional(),
  consecutiveFailures: z.number().optional(),
  lastError: z.string().optional(),
  subscriptionTier: z.string().optional(),
  subscriptionLabel: z.string().optional(),
  officialQuotaRemaining: z.number().nullable().optional(),
  officialQuotaTotal: z.number().nullable().optional(),
  imagePool: doubaoPoolSchema.optional(),
  videoPool: doubaoPoolSchema.optional(),
  profileStatus: z.string().optional(),
});

/**
 * ACT: 豆包 / Dola 账号摘要。
 * 1) 同时兼容 /api/doubao/status 的 {accounts:[...]} 与 /api/doubao/accounts/test 的
 *    {ok,message,account}，否则 testDoubaoAccount 的裁剪必然报错。
 * 2) 对外只暴露统一点数池（pointsRemaining / pointsExhausted），A/B/C 分级留在后端不外泄。
 * 3) 单个账号形状不符只跳过该账号，绝不整调用失败；余额未知保持 null，不当成 0。
 */
function summarizeDoubaoAccounts(data: unknown) {
  const record = asRecord(data);
  const accountRecord = asRecord(record?.account);
  const list: unknown[] = Array.isArray(data)
    ? data
    : Array.isArray(record?.accounts)
      ? (record!.accounts as unknown[])
      : accountRecord
        ? [accountRecord]
        : [];
  const accounts: LooseRecord[] = [];
  for (const item of list) {
    const parsed = doubaoAccountSchema.safeParse(item);
    if (!parsed.success) continue;
    const account = parsed.data;
    const enabled = account.enabled ?? true;
    const busy = account.busy ?? false;
    const health = account.health ?? "unknown";
    const remaining = account.officialQuotaRemaining ?? null;
    accounts.push({
      id: account.id,
      platform: account.platform ?? "doubao",
      health,
      enabled,
      busy,
      // 统一点数池耗尽时图片与视频一起不可用，这里必须体现给 Agent。
      available: account.available ?? (enabled && !busy && (health === "healthy" || health === "unknown") && remaining !== 0),
      label: account.label,
      nickname: account.nickname,
      loginAccount: account.loginAccount,
      subscription: account.subscriptionLabel || account.subscriptionTier,
      pointsRemaining: remaining,
      pointsTotal: account.officialQuotaTotal ?? null,
      pointsExhausted: remaining === 0,
      lastCheckedAt: account.lastCheckedAt,
      totalCalls: account.totalCalls,
      consecutiveFailures: account.consecutiveFailures,
      lastError: account.lastError || undefined,
      profileStatus: account.profileStatus,
    });
  }
  return {
    accountCount: accounts.length,
    accounts,
    ...(typeof record?.ok === "boolean" ? { ok: record.ok } : {}),
    ...(typeof record?.message === "string" ? { message: record.message } : {}),
  };
}

const accountId = z.string().min(1).max(120);
const perAccount = z.int().min(1).max(4).optional();
const quoteFields = { directory, prompt: z.string().trim().max(100000), fresh: z.boolean().optional() };

function summarizeComfyStatus(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const record = data as Record<string, unknown>;
  if (!Array.isArray(record.workflows)) return data;
  // ACT: 剥离庞大的 ComfyUI graph/prompt 节点图，仅保留工作流元数据与能力摘要，避免撑爆 Agent 上下文。
  return {
    ...record,
    workflows: record.workflows.map(item => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const { graph: _graph, prompt: _prompt, ...summary } = item as Record<string, unknown>;
      return summary;
    }),
  };
}

export const appOperations: {
  name: string;
  description: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  parameters: z.ZodType;
  injectDirectory?: boolean;
  installType?: "node" | "tool" | "skill" | "provider";
  refresh?: { type: "node" | "tool" | "skill" | "provider" | "ext" | "agent"; nameField?: string };
  transformResult?: (data: unknown) => unknown;
}[] = [
  {
    name: "listNodes", description: "列出已安装节点的元数据、说明和启用状态。", method: "GET", path: "/api/nodes/get", parameters: z.strictObject({}),
  },
  {
    name: "setNodeEnabled", description: "启用或禁用已安装节点。", method: "PUT", path: "/api/nodes/setEnabled",
    parameters: z.strictObject({ name: pluginName, enabled: z.boolean() }), refresh: { type: "node", nameField: "name" },
  },
  {
    name: "installNode", description: "通过 fileName/source 安装节点 UMD，或使用 url 下载；force 显式允许覆盖。下载和版本检查沿用现有安装接口。", method: "POST", path: "/api/nodes/install", installType: "node",
    parameters: z.strictObject({ ...sourceFields, fileName: z.string().max(128).optional() }).refine(sourceRequired, "提供 url 或 fileName/source，不能同时提供 url 和 source"), refresh: { type: "node" },
  },
  {
    name: "uninstallNode", description: "卸载指定节点插件，不删除工作区的画布和节点输出。", method: "DELETE", path: "/api/nodes/uninstall",
    parameters: z.strictObject({ name: pluginName }), refresh: { type: "node", nameField: "name" },
  },
  {
    name: "listTools", description: "列出已安装工具、说明、启用状态和配置。访问凭证由 MCP 输出统一脱敏。", method: "GET", path: "/api/tools/get", parameters: z.strictObject({}),
  },
  {
    name: "setToolEnabled", description: "启用或禁用工具；启用时沿用工具配置校验。", method: "PUT", path: "/api/tools/setEnabled",
    parameters: z.strictObject({ name: toolNameSchema, enabled: z.boolean() }), refresh: { type: "tool", nameField: "name" },
  },
  {
    name: "saveToolConfig", description: "保存指定工具的完整 config，按该工具的配置规则校验。不要回写脱敏占位符。", method: "PUT", path: "/api/tools/save",
    parameters: z.strictObject({ name: toolNameSchema, config: z.record(z.string(), z.json()) }), refresh: { type: "tool", nameField: "name" },
  },
  {
    name: "installTool", description: "通过 fileName/source 安装 .tool.js，或使用 url 下载；force 显式允许覆盖。", method: "POST", path: "/api/tools/install", installType: "tool",
    parameters: z.strictObject({ ...sourceFields, fileName: z.string().max(104).regex(/^[a-z][a-zA-Z0-9]*\.tool\.js$/).optional() }).refine(sourceRequired, "提供 url 或 fileName/source，不能同时提供 url 和 source"), refresh: { type: "tool" },
  },
  {
    name: "uninstallTool", description: "卸载指定工具并删除其配置。", method: "DELETE", path: "/api/tools/uninstall",
    parameters: z.strictObject({ name: toolNameSchema }), refresh: { type: "tool", nameField: "name" },
  },
  {
    name: "listSkills", description: "列出全局已安装技能的元数据；工作区技能复用 skillOperator 工具。", method: "GET", path: "/api/skills/get", parameters: z.strictObject({}),
  },
  {
    name: "listSkillFiles", description: "列出指定全局技能的文件及主文件路径。", method: "GET", path: "/api/skills/list", parameters: z.strictObject({ name: skillName }),
  },
  {
    name: "readSkillFile", description: "读取指定全局技能的 UTF-8 文件；省略 path 时读取主 SKILL.md。", method: "GET", path: "/api/skills/read",
    parameters: z.strictObject({ name: skillName, path: skillPath.optional() }),
  },
  {
    name: "createSkillFile", description: "在已安装技能内新建空白文件，不覆盖已有文件；新技能请使用 installSkill 或 skillOperator。", method: "POST", path: "/api/skills/create",
    parameters: z.strictObject({ name: skillName, path: skillPath }), refresh: { type: "skill", nameField: "name" },
  },
  {
    name: "saveSkillFile", description: "保存已有技能文件；主 SKILL.md 必须保留相同的 frontmatter name 和有效 description。", method: "PUT", path: "/api/skills/save",
    parameters: z.strictObject({ name: skillName, path: skillPath.optional(), content: z.string().max(maxBytes) }), refresh: { type: "skill", nameField: "name" },
  },
  {
    name: "moveSkillFile", description: "在指定技能内移动或重命名文件，不覆盖已有目标。", method: "PUT", path: "/api/skills/move",
    parameters: z.strictObject({ name: skillName, path: skillPath, target: skillPath }), refresh: { type: "skill", nameField: "name" },
  },
  {
    name: "installSkill", description: "使用 fileName/base64 安装技能文件或压缩包，或使用 url 下载；force 显式允许覆盖。", method: "POST", path: "/api/skills/install", installType: "skill",
    parameters: z.strictObject({ fileName: z.string().max(128).optional(), base64: base64.min(1).optional(), url: z.url().max(4096).optional(), force: z.boolean().optional() })
      .refine(value => value.url ? value.base64 === undefined : value.fileName !== undefined && value.base64 !== undefined, "提供 url 或 fileName/base64，不能同时提供 url 和 base64"), refresh: { type: "skill" },
  },
  {
    name: "uninstallSkill", description: "卸载全局技能及其文件，不影响工作区内的同名技能。", method: "DELETE", path: "/api/skills/uninstall",
    parameters: z.strictObject({ name: skillName }), refresh: { type: "skill", nameField: "name" },
  },
  {
    name: "listMediaProviders", description: "读取媒体供应商及预置 models、配置 revision；保存与删除时使用最新 revision。", method: "GET", path: "/api/providers/media/list", parameters: z.strictObject({}),
  },
  {
    name: "addMediaProvider", description: "从完整 TypeScript source 添加媒体供应商，沿用现有供应商结构检查。", method: "POST", path: "/api/providers/media/add", installType: "provider",
    parameters: z.strictObject({ source: z.string().min(1).max(2 * 1024 * 1024) }), refresh: { type: "provider" },
  },
  {
    name: "saveMediaProviderModels", description: "修改供应商 TS 中的 models；revision 不匹配时拒绝覆盖。API Key 等凭证通过 updateSettings 配置。", method: "PUT", path: "/api/providers/media/save",
    parameters: z.strictObject({ fileName: mediaProviderFileSchema, models: mediaModelsSchema, revision }), refresh: { type: "provider", nameField: "fileName" },
  },
  {
    name: "deleteMediaProvider", description: "删除指定媒体供应商及其保存的配置；必须提供当前 revision。", method: "DELETE", path: "/api/providers/media/delete",
    parameters: z.strictObject({ fileName: mediaProviderFileSchema, revision }), refresh: { type: "provider", nameField: "fileName" },
  },
  {
    name: "listAssets", description: "列出全局素材库的文件和文件夹树；与工作区 assets 目录不同。", method: "GET", path: "/api/assets/list", parameters: z.strictObject({}),
  },
  {
    name: "createAssetDirectory", description: "在全局素材库创建文件夹，path 为素材库内相对路径。", method: "POST", path: "/api/assets/mkdir", parameters: z.strictObject({ path }),
  },
  {
    name: "renameAsset", description: "在全局素材库移动或重命名文件、文件夹，不覆盖已有目标。", method: "POST", path: "/api/assets/rename", parameters: z.strictObject({ path, target: path }),
  },
  {
    name: "removeAsset", description: "从全局素材库删除文件或文件夹，文件夹连同其中内容递归删除。", method: "DELETE", path: "/api/assets/remove", parameters: z.strictObject({ path }),
  },
  {
    name: "readAsset", description: "读取不超过 20 MB 的全局素材文件，返回 base64 和 MIME 类型。", method: "GET", path: "/api/assets/read", parameters: z.strictObject({ path }),
  },
  {
    name: "saveAsset", description: "以 base64 上传不超过 20 MB 的文件到全局素材库；不覆盖已有文件，父文件夹须存在。", method: "PUT", path: "/api/assets/save", parameters: z.strictObject({ path, base64 }),
  },
  {
    name: "listAgentSessions", description: "列出目标工作区的内置 Agent 历史对话。directory 由 target.directory 注入。", method: "GET", path: "/api/agent/list", injectDirectory: true, parameters: z.strictObject({ directory }),
  },
  {
    name: "createAgentSession", description: "在目标工作区创建新的内置 Agent 对话，不启动生成。directory 由 target.directory 注入。", method: "POST", path: "/api/agent/create", injectDirectory: true, parameters: z.strictObject({ directory }),
  },
  {
    name: "getAgentSession", description: "读取内置 Agent 对话历史，sessionFile 来自 listAgentSessions。directory 由 target.directory 注入。", method: "GET", path: "/api/agent/get", injectDirectory: true, parameters: z.strictObject({ directory, sessionFile }),
  },
  {
    name: "renameAgentSession", description: "修改内置 Agent 对话名称；directory 由 target.directory 注入。", method: "PATCH", path: "/api/agent/rename", injectDirectory: true, parameters: z.strictObject({ directory, sessionFile, name: z.string().trim().min(1).max(80) }),
  },
  {
    name: "listAutomations", description: "列出目标工作区的内置 Agent 定时/自动化任务。directory 由 target.directory 注入。", method: "GET", path: "/api/agent/automations/list", injectDirectory: true, parameters: z.strictObject({ directory }),
  },
  {
    name: "updateAutomation", description: "创建、保存、立即运行、暂停、恢复、取消或删除目标工作区的自动化任务。directory 由 target.directory 注入。", method: "POST", path: "/api/agent/automations/update", injectDirectory: true,
    parameters: z.strictObject({ directory, command: automationCommandSchema }),
  },
  {
    name: "listAiModels", description: "列出当前已配置的语言模型目录（providerId、modelId、上下文与推理能力），供 runAgent 或文本节点选择。", method: "GET", path: "/api/ai/models", parameters: z.strictObject({}),
  },
  {
    name: "listMediaModels", description: "列出当前实时可用的全部媒体模型（涵盖 ComfyUI 本地工作流、豆包/Dola、Muse 及已配置云端供应商），含参考模式、分辨率/比例与时长能力。", method: "GET", path: "/api/ai/media/models", parameters: z.strictObject({}),
  },
  {
    name: "getMediaPrice", description: "按工作区内真实素材和模型规格估价，不提交生成。mediaType 取 image/video/audio，prompt 可为空字符串。返回 null 表示报价未知。",
    method: "POST", path: "/api/ai/media/price", injectDirectory: true,
    parameters: z.discriminatedUnion("mediaType", [
      imageGenerationSchema.safeExtend({ ...quoteFields, mediaType: z.literal("image") }),
      videoGenerationSchema.safeExtend({ ...quoteFields, mediaType: z.literal("video"), videoDurations: z.array(z.number().positive().max(3600)).max(64).optional() }),
      audioGenerationSchema.safeExtend({ ...quoteFields, mediaType: z.literal("audio") }),
    ]),
  },
  {
    name: "getMediaBalance", description: "按已配置的媒体供应商查询余额，保留原单位。余额未知不能视为零，无需传密钥。",
    method: "POST", path: "/api/ai/media/balance", parameters: z.strictObject({ providerId: z.string().regex(/^[a-z][a-zA-Z0-9]{0,95}$/) }),
  },
  {
    name: "getMediaTaskStatus", description: "查询此工作区的原任务状态、进度、错误与产物。运行中任务可能继续回收结果。仅在明确要求恢复且 resumable 为真时传 resume:true。",
    method: "POST", path: "/api/ai/media/tasks/status", injectDirectory: true,
    parameters: z.strictObject({ directory, taskIds: z.array(z.uuid()).min(1).max(100), resume: z.boolean().optional() }),
    transformResult: data => Array.isArray(data) ? data.map(({ providerData: _providerData, ...task }) => task) : data,
  },
  {
    name: "listWorkspaceDirectories", description: "浏览默认工作区或本机绝对路径下的子文件夹，返回目录列表、workspaceRoot 与快捷位置。", method: "GET", path: "/api/workspaces/list",
    parameters: z.strictObject({ path: z.string().max(4096).optional(), absolutePath: z.string().max(4096).optional() }),
  },
  {
    name: "inspectProjects", description: "批量检查项目目录是否存在、画布数量、是否含资产目录、更新时间以及是否允许删除目录。", method: "POST", path: "/api/workspaces/inspect",
    parameters: z.strictObject({ directories: z.array(directory).min(1).max(500) }),
  },
  {
    name: "removeProject", description: "删除受安全策略允许的磁盘项目文件夹（系统/数据/个人/根目录受保护拒绝删除）；仅在用户明确要求删除磁盘目录时调用。", method: "DELETE", path: "/api/workspaces/remove",
    parameters: z.strictObject({ directory }),
  },
  {
    name: "getComfyStatus", description: "检查本地 ComfyUI 服务在线状态、配置目录、已识别模型、区域编辑模型及工作流摘要列表（不含原始节点图）。", method: "GET", path: "/api/comfy/status",
    parameters: z.strictObject({ catalog: z.literal("region").optional() }),
    transformResult: summarizeComfyStatus,
  },
  {
    name: "saveComfySettings", description: "保存本地 ComfyUI 服务地址（baseUrl）及根目录、工作流目录、输出目录配置，并刷新页面模型列表。", method: "PUT", path: "/api/comfy/save",
    parameters: z.strictObject({
      baseUrl: z.string().trim().min(1).max(2048).optional(),
      root: z.string().trim().min(1).max(4096).optional(),
      workflowsDir: z.string().trim().min(1).max(4096).optional(),
      outputDir: z.string().trim().min(1).max(4096).optional(),
    }),
    refresh: { type: "provider" },
  },
  {
    name: "getDoubaoStatus", description: "查询豆包 / Dola 账号上次验证状态及占用情况。提交次数不是余额，unknown 不代表需要登录。", method: "GET", path: "/api/doubao/status", parameters: z.strictObject({}),
    transformResult: summarizeDoubaoAccounts,
  },
  {
    name: "testDoubaoAccount", description: "用对应浏览器会话重新核对豆包 / Dola 登录状态，不提交作品。", method: "POST", path: "/api/doubao/accounts/test",
    parameters: z.strictObject({ id: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/) }),
    transformResult: summarizeDoubaoAccounts,
  },
  {
    name: "getMuseStatus", description: "查询内置 Muse 渠道的账号池状态（脱敏）、额度统计与运行配置。", method: "GET", path: "/api/muse/status", parameters: z.strictObject({}),
  },
  {
    name: "saveMuseConfig", description: "更新 Muse 总并发 concurrency、单账号并发 perAccount 和浏览器路径。", method: "PUT", path: "/api/muse/config/save",
    parameters: z.strictObject({
      perAccount,
      chromiumPath: z.string().max(1024).optional(),
      concurrency: z.number().int().min(1).max(16).optional(),
    }),
  },
  {
    name: "getMuseQuota", description: "查询指定 Muse 账号的当前额度信息。", method: "POST", path: "/api/muse/accounts/quota",
    parameters: z.strictObject({ id: accountId }),
  },
  {
    name: "getTtsStatus", description: "查询本地语音合成服务（Breeze-TTS-2）的健康状态、端口地址及模型/音色目录配置。", method: "GET", path: "/api/tts/status", parameters: z.strictObject({}),
  },
  {
    name: "saveTtsSettings", description: "更新本地语音合成服务（Breeze-TTS-2）的地址、可执行路径、模型路径、音色目录或自动启动配置。", method: "PUT", path: "/api/tts/save",
    parameters: z.strictObject({
      baseUrl: z.string().trim().min(1).max(2048).optional(),
      serverPath: z.string().trim().min(1).max(4096).optional(),
      modelPath: z.string().trim().min(1).max(4096).optional(),
      voicesDir: z.string().trim().min(1).max(4096).optional(),
      autoStart: z.boolean().optional(),
    }),
  },
  {
    name: "listTtsVoices", description: "列出本地 Breeze-TTS-2 已保存的音色库（含 voiceId、描述与参考文本）。", method: "GET", path: "/api/tts/voices/list", parameters: z.strictObject({}),
  },
  {
    name: "speakTts", description: "调用本地 Breeze-TTS-2 将文本合成为 WAV 写入工作区（支持音色设计 instruction、已保存音色 voiceId 或参考音频克隆 reference+mimeType+refText）。directory 由 target.directory 注入。", method: "POST", path: "/api/tts/speak", injectDirectory: true,
    parameters: z.strictObject({
      directory,
      output: path,
      text: z.string().trim().min(1).max(200000),
      instruction: z.string().max(4096).optional(),
      voiceId: z.string().min(1).max(64).optional(),
      reference: path.optional(),
      mimeType: audioMimeType.optional(),
      refText: z.string().max(20000).optional(),
      ...ttsSamplingFields,
    }),
  },
  {
    name: "convertTtsVoice", description: "调用本地 Breeze-TTS-2 对工作区内已有音频进行声音替换并保留原始节奏。directory 由 target.directory 注入。", method: "POST", path: "/api/tts/convert", injectDirectory: true,
    parameters: z.strictObject({
      directory,
      source: path,
      sourceMimeType: audioMimeType,
      output: path,
      voiceId: z.string().min(1).max(64).optional(),
      reference: path.optional(),
      refMimeType: audioMimeType.optional(),
      refText: z.string().max(20000).optional(),
      text: z.string().max(200000).optional(),
      temperature: z.number().min(0).max(5).optional(),
      topK: z.int().min(0).max(10000).optional(),
      cfgScale: z.number().min(0).max(10).optional(),
      keepAcoustic: z.int().min(0).max(15).optional(),
      seed: z.int().min(0).max(2147483647).optional(),
    }),
  },
  {
    name: "saveTtsVoice", description: "将工作区内的参考音频及对应文本保存为本地 Breeze-TTS-2 可复用音色预设。directory 由 target.directory 注入。", method: "POST", path: "/api/tts/voices/save", injectDirectory: true,
    parameters: z.strictObject({
      directory,
      name: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "音色名称只能使用字母、数字、短横线和下划线"),
      reference: path,
      mimeType: audioMimeType,
      refText: z.string().trim().min(1).max(20000),
      description: z.string().max(4096).optional(),
    }),
  },
  {
    name: "getLocalModelsStatus", description: "查询内置本地 ONNX 媒体模型（图像处理、视频插帧、音频处理等）的下载与就绪状态。", method: "GET", path: "/api/localModels/status", parameters: z.strictObject({}),
  },
  {
    name: "setSkillEnabled", description: "启用或禁用指定全局技能（同时控制内置 Agent 与 MCP resources 的可见性）。", method: "PUT", path: "/api/skills/setEnabled",
    parameters: z.strictObject({ name: skillName, enabled: z.boolean() }), refresh: { type: "skill", nameField: "name" },
  },
  {
    name: "listExts", description: "列出已安装的文件扩展插件（如文档/图片/媒体/画布预览扩展）及其启用状态和配置。", method: "GET", path: "/api/ext/list", parameters: z.strictObject({}),
  },
  {
    name: "setExtEnabled", description: "启用或禁用指定文件扩展插件。", method: "PUT", path: "/api/ext/setEnabled",
    parameters: z.strictObject({ name: extNameSchema, enabled: z.boolean() }), refresh: { type: "ext", nameField: "name" },
  },
  {
    name: "listAgentTeams", description: "列出已安装的 Agent 团队及 A2A 暴露状态。", method: "GET", path: "/api/agents/get", parameters: z.strictObject({}),
  },
  {
    name: "setAgentTeamEnabled", description: "启用或禁用指定 Agent 团队。", method: "PUT", path: "/api/agents/setEnabled",
    parameters: z.strictObject({ name: z.string().regex(teamNamePattern), enabled: z.boolean() }), refresh: { type: "agent", nameField: "name" },
  },
];

export type InstallDetails = { name: string; type: string; version?: string; source: string; overwrite?: boolean; terminal?: boolean };

export async function runAppOperation(name: string, parameters: Record<string, unknown>, signal: AbortSignal, confirmInstall: (details: InstallDetails) => Promise<AbortSignal>): Promise<unknown> {
  const operation = appOperations.find(item => item.name === name);
  if (!operation) throw new Error(t`未知应用操作：${name}`);
  const args = operation.parameters.parse(parameters, validationOptions()) as Record<string, unknown>;
  if (operation.installType) {
    const type = operation.installType;
    const source = args.source as string;
    const provider = type === "provider" ? validateMediaProviderSource(source) : undefined;
    const url = typeof args.url === "string" ? new URL(args.url) : undefined;
    if (url && (!["http:", "https:"].includes(url.protocol) || url.username || url.password)) throw new Error("仅支持不含账号密码的 HTTP / HTTPS 地址");
    const fileName = args.fileName as string | undefined;
    const displayName = provider?.fileName ?? fileName ?? decodeURIComponent(url?.pathname.split("/").at(-1) ?? "");
    if (!displayName) throw new Error("请选择文件或填写远端地址");
    const force = args.force === true;
    const installSignal = await confirmInstall({ name: displayName, type, version: provider?.version, source: url ? url.origin + url.pathname : "MCP", overwrite: force, terminal: provider?.terminal });
    installSignal.throwIfAborted();
    if (url) return installRemotePlugin(type, url.href, fileName, force, undefined, installSignal);
    if (type === "node") return installNode(displayName, source, force, undefined, installSignal);
    if (type === "tool") return installTool(displayName, source, force, undefined, installSignal);
    if (type === "skill") return installSkill(displayName, Buffer.from(args.base64 as string, "base64"), force, undefined, installSignal);
    return addMediaProvider(source, installSignal, provider?.terminal);
  }
  const origin = getMcpRuntime().appOrigin;
  if (!origin) throw new Error("Super-Agent-TV 服务尚未就绪");
  const url = new URL(operation.path, origin);
  const headers: Record<string, string> = { ...getAppRequestHeaders(), "x-super-agent-tv-workspace": "1", Origin: origin, Referer: `${origin}/`, "Accept-Language": getLocale() };
  let body: string | ArrayBuffer | undefined;
  if (operation.name === "saveAsset") {
    url.searchParams.set("path", args.path as string);
    body = new Uint8Array(Buffer.from(args.base64 as string, "base64")).buffer;
    if (body.byteLength > maxBytes) throw new Error("素材文件不能超过 20 MB");
    headers["Content-Type"] = "application/octet-stream";
  } else if (operation.method === "GET") {
    for (const [key, value] of Object.entries(args)) if (value !== undefined) url.searchParams.set(key, String(value));
  } else {
    body = JSON.stringify(args, (_key, value) => {
      if (value === "[REDACTED]") throw new Error("不能保存脱敏占位符，请填写实际值");
      return value;
    });
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch(url, { method: operation.method, headers, body, signal, redirect: "error" });
  if (operation.name === "readAsset" && response.ok) {
    if (Number(response.headers.get("content-length")) > maxBytes) {
      await response.body?.cancel();
      throw new Error("素材文件不能超过 20 MB");
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new Error("素材文件不能超过 20 MB");
    return { path: args.path, mimeType: response.headers.get("content-type"), base64: bytes.toString("base64") };
  }
  const result = await response.json() as { code?: number; data?: unknown; message?: string };
  if (!response.ok || result.code !== 200) throw new Error(result.message || t`应用操作失败（${response.status}）`);
  const data = result.data ?? null;
  if (!operation.transformResult) return data;
  // ACT: 裁剪只是给 Agent 省上下文的优化，接口形状变化时不能反过来把整个调用打成失败。
  try {
    return operation.transformResult(data);
  } catch {
    return data;
  }
}
