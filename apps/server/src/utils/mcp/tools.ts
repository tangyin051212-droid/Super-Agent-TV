import { resolveRequestLocale, runWithLocale, t } from "@/lib/i18n";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Request } from "express";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { realpath, stat, mkdir, readdir, readFile } from "@super-agent-tv/file";
import { z } from "zod";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CanvasContext } from "@super-agent-tv/tools-scaffold/runtime";
import { canvasOperations } from "@super-agent-tv/tool-canvas/runtime";
import type { McpTool } from "@super-agent-tv/mcp";
import { createAgentTools } from "@/agent/tools";
import { run as runAgent } from "@/agent";
import conf from "@/utils/conf";
import { callControl, getConnection, listConnections } from "@/utils/mcp/control";
import { appOperations, runAppOperation, type InstallDetails } from "@/utils/mcp/operations";
import { operatorInfo } from "@/utils/mcp/operatorSkill";
import { listTools } from "@/utils/plugins/tools";
import { runPluginDevelopment } from "@/utils/plugins/development";
import { installMarketPlugin, installMarketPluginSchema, resolveMarketPlugin, searchPluginMarket, searchPluginMarketSchema } from "@/lib/pluginMarket";
import { isLocalHostRequest, isLocalWorkspaceRequest, validateProjectFolderName } from "@/utils/workspace";
import { isWithin, lockWorkspaceFiles, protectWorkspaceRoot, renameWorkspaceFile, removeWorkspaceFile, resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";
import { getRuntimePlatform } from "@/lib/platform";
import { thinkingLevels } from "@/lib/modelReasoning";

const targetSchema = z.strictObject({ connectionId: z.uuid().optional(), directory: z.string().min(1).max(4096).optional(), canvasId: z.string().min(1).max(256).optional() });
const requestSchema = z.strictObject({ target: targetSchema.optional(), args: z.record(z.string(), z.unknown()) });
const localMcpRequest = new AsyncLocalStorage<boolean>();
export function runInMcpRequest<T>(request: Request, operation: () => T): T {
  // 逐次判定实际调用来源，不能沿用初始化 MCP 会话时的本机权限。
  const local = isLocalHostRequest(request) && !getRuntimePlatform().mobile
    && !Object.keys(request.headers).some(key => key === "forwarded" || key === "x-real-ip" || key.startsWith("x-forwarded-"));
  return localMcpRequest.run(local, () => runWithLocale(resolveRequestLocale(request.get("accept-language")), operation));
}

let authorizationController = new AbortController();
for (const key of ["settings.mcp.enabled", "settings.mcp.token"] as const) conf.onDidChange(key, () => {
  authorizationController.abort();
  authorizationController = new AbortController();
});

async function resolveDirectory(directory?: string) {
  if (!directory || !isAbsolute(directory)) throw new Error("请在 target.directory 指定绝对工作目录，或先打开项目");
  const path = await realpath(directory);
  if (!(await stat(path)).isDirectory()) throw new Error("工作目录不是文件夹");
  if (!getRuntimePlatform().local) {
    const root = await realpath(resolve(dirname(conf.path), "workspaces"));
    if (!isWithin(root, path)) throw new Error("服务器部署只能使用 data/workspaces 内的工作区");
  }
  return path;
}

async function resolveTarget(target: z.infer<typeof targetSchema> = {}, requireDirectory = true, allowBackgroundCanvas = false) {
  const requestedDirectory = target.directory ? await resolveDirectory(target.directory) : undefined;
  const connection = getConnection(target.connectionId, requestedDirectory);
  if (target.connectionId && requestedDirectory && connection?.state.directory !== requestedDirectory) throw new Error("目标页面的工作区已切换，请重新获取 getAppState");
  if (!allowBackgroundCanvas && target.canvasId && connection?.state.canvasId !== target.canvasId) throw new Error("目标画布已切换，请重新获取 getAppState");
  const directory = requireDirectory ? requestedDirectory ?? await resolveDirectory(connection?.state.directory ?? undefined) : undefined;
  return { connection, directory };
}

async function getInstallTarget(target: z.infer<typeof targetSchema>, signal: AbortSignal) {
  const { connection } = await resolveTarget(target, false);
  if (!connection) throw new Error("请先打开 Super-Agent-TV 桌面或网页");
  if (!isLocalWorkspaceRequest(connection.response.req)) throw new Error(t`请在桌面端或服务器本机确认安装插件`);
  const directory = target.directory ? connection.state.directory ?? undefined : undefined;
  const installSignal = AbortSignal.any([signal, connection.signal]);
  installSignal.throwIfAborted();
  return {
    signal: installSignal,
    async confirm(details: InstallDetails) {
      const confirmed = await callControl(connection.id, "confirmPluginInstall", details, installSignal, directory);
      installSignal.throwIfAborted();
      if (confirmed !== true) throw new Error(`${t`安装插件`} · ${t`已取消`}`);
      return installSignal;
    },
  };
}

async function refreshResources(details: Record<string, unknown>, signal: AbortSignal) {
  const refreshErrors: string[] = [];
  for (const connection of listConnections()) {
    try { await callControl(connection.id, "refreshResources", details, signal); }
    catch (error) { refreshErrors.push(error instanceof Error ? error.message : String(error)); }
  }
  return refreshErrors.length ? { refreshErrors } : {};
}

function wrapTool(name: string, description: string, schema: object, execute: (args: Record<string, unknown>, target: z.infer<typeof targetSchema>, signal: AbortSignal) => Promise<unknown>): McpTool {
  // 插件 JSON Schema 的根引用在包裹后仍指向原来的参数对象。
  const argsSchema = JSON.parse(JSON.stringify(schema).replace(/"\$ref":"#(?=\/|")/g, '"$ref":"#/properties/args'));
  return {
    name, description,
    inputSchema: { type: "object", properties: { target: z.toJSONSchema(targetSchema), args: argsSchema }, required: ["args"], additionalProperties: false },
    async execute(input, signal) {
      const { args, target = {} } = requestSchema.parse(input);
      return execute(args, target, signal);
    },
  };
}

const uiSchemas = {
  openProject: z.strictObject({ directory: z.string().min(1).max(4096) }),
  createProject: z.strictObject({
    directory: z.string().min(1).max(4096).optional()
      .describe("新项目的绝对路径；省略时在 getAppState 返回的 workspaceRoot 下按 name 创建。"),
    name: z.string().trim().min(1).max(120).optional()
      .describe("项目名称，用于在 workspaceRoot 下生成目录；directory 已指定时忽略。"),
    canvasName: z.string().trim().min(1).max(120).default("画布1")
      .describe("初始空白画布名称，不含 .json 扩展名。"),
    open: z.boolean().default(true).describe("创建后是否立即在目标页面打开该项目。"),
  }).refine(value => Boolean(value.directory || value.name), "需要提供 directory 或 name 之一"),
  switchPanel: z.strictObject({ panel: z.enum(["canvas", "document"]) }),
  getDocument: z.strictObject({}),
  openDocument: z.strictObject({ path: z.string().max(4096).optional(), canvasPath: z.string().max(4096).optional(), nodeId: z.string().max(256).optional(), handleId: z.string().max(256).optional() }),
  writeDocument: z.strictObject({ text: z.string().max(10_000_000), expectedText: z.string().max(10_000_000) }),
  getSettings: z.strictObject({}),
  updateSettings: z.strictObject({ patch: z.record(z.string(), z.json()).refine(patch => !["mcp", "stores"].some(key => Object.hasOwn(patch, key)), "不能通过 MCP 修改连接凭证或项目列表") }),
};
const uiDescriptions: Record<keyof typeof uiSchemas, string> = {
  openProject: "在目标 Super-Agent-TV 页面打开已有工作目录，并等待工作区就绪；操作前获取 getAppState 的 connectionId。",
  createProject: "新建 Super-Agent-TV 项目：创建工作目录并写入一个空白画布 JSON，可选立即在目标页面打开。directory 必须是尚不存在的绝对路径，或省略 directory 只给 name，在 getAppState 的 workspaceRoot 下创建。目录已存在且非空时拒绝创建，避免覆盖已有项目。创建后返回 directory、canvasId 和工作区状态，可继续用画布工具新增节点。",
  switchPanel: "切换工作区的 canvas 画布或 document 文档面板，先保存当前编辑。",
  getDocument: "读取当前文档内容和选择状态。writeDocument 必须携带本次读取的 text 作为 expectedText。",
  openDocument: "打开工作区中的文档文件(path)，或画布中的文本节点(canvasPath、nodeId，可选handleId)。",
  writeDocument: "通过文档编辑器保存当前文档；expectedText 必须匹配当前内容，防止覆盖用户新输入。",
  getSettings: "读取页面当前设置，访问凭证脱敏。",
  updateSettings: "合并保存指定顶层设置项，同时更新页面；不修改 mcp 凭证与 stores 项目列表，嵌套设置应先读取再合并。",
};

async function prepareProjectDirectory(directory: string, name?: string) {
  const safeName = name ? validateProjectFolderName(name) : undefined;
  let target = directory;
  if (!target) {
    if (!safeName) throw new Error("需要提供 directory 或 name 之一");
    const root = await realpath(resolve(dirname(conf.path), "workspaces"));
    target = resolve(root, safeName);
  }
  if (!isAbsolute(target)) throw new Error("项目目录必须是绝对路径");
  // ACT: 与 resolveDirectory 一致，服务器部署只能在 data/workspaces 内建项目，避免越权写入任意位置。
  if (!getRuntimePlatform().local) {
    const root = await realpath(resolve(dirname(conf.path), "workspaces"));
    const resolved = resolve(target);
    if (!isWithin(root, resolved) || resolved === root) throw new Error("服务器部署只能使用 data/workspaces 内的工作区");
  }
  const info = await stat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  if (info && !info.isDirectory()) throw new Error("项目路径已存在且不是文件夹");
  if (info && (await readdir(target)).length) throw new Error("该文件夹不为空，请改用 openProject 打开已有项目，或指定空文件夹");
  if (!info) await mkdir(target, { recursive: true, mode: 0o700 });
  return realpath(target);
}

export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    // 自定义鉴权头没有固定名称，保留头名并隐藏所有非空值。
    if (key === "headers" && item && typeof item === "object" && !Array.isArray(item)) {
      return [key, Object.fromEntries(Object.entries(item).map(([name, header]) => [name, header ? "[REDACTED]" : header]))];
    }
    return [key, /(?:api.?key|access.?token|refresh.?token|password|secret|authorization|cookie|cookies)$|^token$/i.test(key) ? (item ? "[REDACTED]" : "") : redactSecrets(item)];
  }));
}

async function assertFileNotOpen(directory: string, path: string) {
  const target = (await resolveWorkspacePath(directory, relative(directory, resolve(directory, path)), true)).path;
  for (const { state } of listConnections()) {
    if (state.directory !== directory) continue;
    const document = state.document as { selection?: { filePath?: string; canvasPath?: string } } | undefined;
    const openPaths = [state.canvasId, ...(state.canvasIds ?? []), document?.selection?.filePath, document?.selection?.canvasPath];
    for (const file of openPaths) {
      if (!file) continue;
      const opened = (await resolveWorkspacePath(directory, relative(directory, resolve(directory, file)), true)).path;
      if (isWithin(target, opened)) throw new Error("文件正在 Super-Agent-TV 中打开，请使用画布或文档工具修改，关闭后再执行文件操作");
    }
  }
}

export async function getMcpTools(): Promise<McpTool[]> {
  const authorizationSignal = authorizationController.signal;
  let pluginError: string | undefined;
  const tools: McpTool[] = [{
    name: "getAppState", description: t`只传 {}。返回 Super-Agent-TV 页面 connections（id、state.directory、canvasId、canvasIds）、workspaceRoot、operatorSkill 摘要及 capabilities 缺失工具。无页面不代表 MCP 离线。多个窗口按目录和画布核实 target.connectionId，不能默认选择首项。`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      const workspaceRoot = resolve(dirname(conf.path), "workspaces");
      await mkdir(workspaceRoot, { recursive: true });
      const connections = listConnections();
      const names = new Set(tools.map(tool => tool.name));
      const missingCanvasTools = canvasOperations.map(operation => operation.name).filter(name => !names.has(name));
      return {
        connections, workspaceRoot, operatorSkill: operatorInfo,
        capabilities: {
          toolCount: tools.length, operationCount: appOperations.length, missingCanvasTools,
          pageCount: connections.length, requiresTargetSelection: connections.length > 1,
        },
        ...(pluginError ? { pluginError } : {}),
      };
    },
  }];
  tools.push(wrapTool("searchPluginMarket", t`搜索 Super-Agent-TV 插件市场，返回可用于申请安装的插件 ID。`, z.toJSONSchema(searchPluginMarketSchema, { io: "input" }), async (args, _target, signal) =>
    searchPluginMarket(args, signal)));
  tools.push(wrapTool("installMarketPlugin", t`按市场插件 ID 向目标 Super-Agent-TV 页面请求安装，用户允许后下载并安装。`, z.toJSONSchema(installMarketPluginSchema), async (args, target, signal) => {
    const page = await getInstallTarget(target, signal);
    const plugin = resolveMarketPlugin(args, page.signal);
    const source = [t`插件市场`, plugin.supplier, plugin.fileName].filter(Boolean).join(" · ");
    await page.confirm({ name: `${plugin.name} (${plugin.identifier})`, type: plugin.type, version: plugin.version, source });
    const result = await installMarketPlugin(plugin, page.signal);
    return { ...result, ...await refreshResources(result, signal) };
  }));
  for (const [name, schema] of Object.entries(uiSchemas)) {
    tools.push(wrapTool(name, uiDescriptions[name as keyof typeof uiSchemas], z.toJSONSchema(schema, { io: "input" }), async (input, target, signal) => {
      const args = schema.parse(input);
      const { connection, directory } = await resolveTarget(target, !["openProject", "createProject", "getSettings", "updateSettings"].includes(name));
      if (!connection) throw new Error("请先打开 Super-Agent-TV 桌面或网页");
      if (name === "openProject") await resolveDirectory((args as { directory: string }).directory);
      if (name === "createProject") {
        const { directory: requested, name: projectName, canvasName, open } = args as z.infer<typeof uiSchemas.createProject>;
        if (/\.json$/i.test(canvasName)) throw new Error("初始画布名称无需 .json 扩展名");
        validateProjectFolderName(canvasName);
        const projectDirectory = await prepareProjectDirectory(requested ?? "", projectName);
        signal.throwIfAborted();
        const canvasId = `${canvasName}.json`;
        await writeWorkspaceFile(resolve(projectDirectory, canvasId), `${JSON.stringify({ superAgentTvCanvas: true, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } }, null, 2)}\n`, true);
        signal.throwIfAborted();
        if (!open) return { directory: projectDirectory, canvasId, opened: false };
        const result = await callControl(connection.id, "openProject", { directory: projectDirectory }, signal, directory);
        return { directory: projectDirectory, canvasId, opened: true, state: result };
      }
      const result = await callControl(connection.id, name, args, signal, directory);
      return name === "getSettings" || name === "updateSettings" ? redactSecrets(result) : result;
    }));
  }
  const canvasStub: CanvasContext = { id: "mcp", tools: [], async call() { throw new Error("尚未绑定画布"); } };
  // ACT: 插件损坏时仍保留应用管理工具，允许读取错误并修复插件。
  const definitions = await createAgentTools(dirname(conf.path), canvasStub, undefined, false).catch(error => {
    pluginError = error instanceof Error ? error.message : String(error);
    return [];
  });
  for (const definition of definitions) {
    if (definition.name === "searchPluginMarket" || definition.name === "installMarketPlugin") continue;
    if (tools.some(tool => tool.name === definition.name)) throw new Error(t`MCP 工具名称重复：${definition.name}`);
    const canvasOperation = canvasOperations.some(operation => operation.name === definition.name);
    // 画布插件的内置 Agent 提示含占位画布 ID，外部客户端按 getAppState 绑定真实目标。
    const description = canvasOperation ? definition.description : [definition.description, ...(definition.promptGuidelines ?? [])].join("\n");
    tools.push(wrapTool(definition.name, description, definition.parameters, async (args, target, signal) => {
      if (definition.name === "developPlugin" && localMcpRequest.getStore() && !target.connectionId && !target.canvasId
        && (args.action === "guide" || (args.action === "build" && target.directory))) {
        const directory = target.directory ? await resolveDirectory(target.directory) : "";
        const details = await runPluginDevelopment(directory, args, signal);
        return { content: [{ type: "text", text: JSON.stringify(details ?? null) }], details };
      }
      const { connection, directory } = await resolveTarget(target, true, canvasOperation);
      if (canvasOperation && definition.name !== "switchCanvas" && target.canvasId && typeof args.canvasId === "string" && target.canvasId !== args.canvasId) throw new Error("target.canvasId 与 args.canvasId 必须指向同一画布");
      if (["write", "edit"].includes(definition.name) && typeof args.path === "string") await assertFileNotOpen(directory!, args.path);
      const canvasId = target.canvasId ?? connection?.state.canvasId ?? undefined;
      const canvas: CanvasContext | undefined = connection ? {
        id: canvasId ?? "mcp", tools: connection.state.tools,
        call: (request, callSignal) => callControl(connection.id, request.name, request.args, callSignal ?? signal, directory, canvasId),
      } : undefined;
      const current = (await createAgentTools(directory!, canvas, undefined, false)).find(tool => tool.name === definition.name);
      if (!current) throw new Error("工具已禁用，或所需 Super-Agent-TV 页面未连接，请重新读取工具列表");
      // ACT: 现有插件依赖 createTools 注入的宿主能力；MCP 没有 Pi 对话，访问会话能力时明确报错。
      const context = new Proxy({ cwd: directory, mode: "rpc", hasUI: false, model: undefined, signal }, {
        get(value, key) { if (Reflect.has(value, key)) return Reflect.get(value, key); throw new Error(t`MCP 不提供内置 Agent 会话能力：${String(key)}`); },
      }) as unknown as ExtensionContext;
      return current.execute(crypto.randomUUID(), args, signal, undefined, context);
    }));
  }
  const fileSchema = z.strictObject({
    action: z.enum(["list", "mkdir", "rename", "remove", "readBinary", "writeBinary"]), path: z.string().max(4096).default(""),
    target: z.string().max(4096).optional(), recursive: z.boolean().default(false),
    base64: z.string().max(28_000_000).base64().optional(), exclusive: z.boolean().default(true),
  });
  tools.push(wrapTool("workspaceFiles", "列出、创建目录、重命名或删除工作区文件；readBinary/writeBinary通过base64传输不超过20MB的媒体，写入默认不覆盖。文本读写复用已启用的文件工具；打开中的画布或文档必须通过专门工具修改。", z.toJSONSchema(fileSchema, { io: "input" }), async (input, target, signal) => {
    const args = fileSchema.parse(input);
    const workspaceTool = (await listTools()).find(tool => tool.name === "workspace");
    if (!workspaceTool?.enabled || workspaceTool.loadError) throw new Error("工作区文件工具未启用或加载失败");
    if (!["list", "readBinary"].includes(args.action) && "readOnly" in workspaceTool.config && workspaceTool.config.readOnly === true) throw new Error("当前工作区文件工具为只读模式");
    const { directory } = await resolveTarget(target);
    const source = await resolveWorkspacePath(directory!, args.path);
    signal.throwIfAborted();
    if (args.action === "list") return (await readdir(source.path, { withFileTypes: true })).filter(item => item.isFile() || item.isDirectory()).map(item => ({ name: item.name, type: item.isDirectory() ? "directory" : "file" }));
    if (args.action === "readBinary") {
      const info = await stat(source.path);
      if (!info.isFile() || info.size > 20 * 1024 * 1024) throw new Error("文件必须是不超过20MB的普通文件");
      return { path: args.path, base64: (await readFile(source.path, { signal })).toString("base64") };
    }
    protectWorkspaceRoot(directory!, source.path);
    await assertFileNotOpen(directory!, args.path);
    const destination = args.action === "rename" && args.target ? await resolveWorkspacePath(directory!, args.target) : undefined;
    if (args.action === "rename" && !destination) throw new Error("重命名需要提供 args.target");
    if (destination) {
      protectWorkspaceRoot(directory!, destination.path);
      destination.path = resolve(dirname(destination.path), basename(resolve(directory!, args.target!)));
    }
    const release = lockWorkspaceFiles([source.path, ...(destination ? [destination.path] : [])]);
    try {
      if (args.action === "writeBinary") {
        if (args.base64 === undefined) throw new Error("写入二进制文件需要 base64");
        const bytes = Buffer.from(args.base64, "base64");
        if (bytes.length > 20 * 1024 * 1024) throw new Error("文件不能超过20MB");
        await writeWorkspaceFile(source.path, bytes, args.exclusive);
      } else if (args.action === "mkdir") await mkdir(source.path);
      else if (destination) await renameWorkspaceFile(source.path, destination.path);
      else await removeWorkspaceFile(directory!, source.path, args.recursive);
    } finally { release(); }
    return { success: true };
  }));
  tools.push(wrapTool("listAppOperations", "按 name 或 query 查询管理操作及输入 schema。涵盖模型、媒体报价与余额、任务进度与原作品复查、项目管理、ComfyUI、豆包/Dola、Muse、TTS、本地模型、插件、技能、团队、素材库、Agent 历史和自动化。requiresWorkspace 为真时由 target 注入目录，再按 schema 调用 appOperation。", z.toJSONSchema(z.strictObject({ name: z.string().optional(), query: z.string().trim().max(120).optional() })), async args => {
    const query = typeof args.query === "string" && args.query ? args.query.toLowerCase() : "";
    return appOperations.filter(item => {
      if (args.name) return item.name === args.name;
      if (!query) return true;
      return item.name.toLowerCase().includes(query) || item.description.toLowerCase().includes(query);
    }).map(({ name, description, parameters, injectDirectory }) => {
      const schema = z.toJSONSchema(parameters, { io: "input" });
      if (injectDirectory) {
        for (const variant of schema.oneOf ?? schema.anyOf ?? [schema]) {
          if (typeof variant !== "object") continue;
          delete variant.properties?.directory;
          variant.required = variant.required?.filter(key => key !== "directory");
        }
      }
      return { name, description, parameters: schema, requiresWorkspace: !!injectDirectory };
    });
  }));
  tools.push(wrapTool("appOperation", "执行 listAppOperations 公布的应用管理操作，parameters 必须符合对应 schema。文件与节点操作使用专门工具；安装来源、覆盖、删除项目和卸载须符合用户请求。", z.toJSONSchema(z.strictObject({ name: z.string(), parameters: z.record(z.string(), z.json()) })), async (args, target, signal) => {
    const operation = appOperations.find(item => item.name === args.name);
    if (!operation) throw new Error("应用操作不存在，请查询 listAppOperations");
    const parameters = { ...args.parameters as Record<string, unknown> };
    if (operation.injectDirectory) parameters.directory = (await resolveTarget(target)).directory;
    const result = await runAppOperation(operation.name, parameters, signal, async details => (await getInstallTarget(target, signal)).confirm(details));
    let refresh = {};
    if (operation.refresh) {
      const name = operation.refresh.nameField ? parameters[operation.refresh.nameField] : (result as { name?: string } | null)?.name;
      refresh = await refreshResources({ type: operation.refresh.type, name,
        ...(operation.name === "deleteMediaProvider" ? { removedProviderId: (parameters.fileName as string).slice(0, -3) } : {}),
      }, signal);
    }
    return { result: redactSecrets(result), ...refresh };
  }));
  const runAgentSchema = z.strictObject({
    prompt: z.string().trim().min(1), providerId: z.string().min(1), modelId: z.string().min(1),
    sessionFile: z.string().regex(/^[\w-]+\.jsonl$/).optional(), thinkingLevel: z.enum(thinkingLevels).optional(),
  });
  tools.push(wrapTool("runAgent", "按用户请求调用 Super-Agent-TV 内置 Agent，等待本轮完成并返回对话文件与回复；会使用配置的模型。外部 Agent 可直接操作其他工具，仅需要委托内置 Agent 时调用。支持 MCP 取消，历史保存到工作区。", z.toJSONSchema(runAgentSchema), async (input, target, signal) => {
    const args = runAgentSchema.parse(input);
    const { directory, connection } = await resolveTarget(target, true, true);
    let canvasId = target.canvasId ?? connection?.state.canvasId ?? undefined;
    const canvas: CanvasContext | undefined = connection ? {
      get id() { return canvasId ?? "mcp"; }, tools: connection.state.tools,
      async call(request, callSignal) {
        const redirectsCanvas = request.name === "addCanvas" || request.name === "switchCanvas"
          || (request.name === "renameCanvas" && (request.args.canvasId === undefined || request.args.canvasId === canvasId));
        const result = await callControl(connection.id, request.name, request.args, callSignal ?? signal, directory, canvasId);
        if (redirectsCanvas && result && typeof result === "object" && "id" in result && typeof result.id === "string") canvasId = result.id;
        return result;
      },
    } : undefined;
    const blocks = new Map<string, string>();
    let sessionFile = args.sessionFile;
    await runAgent({ ...args, cwd: directory!, canvas, signal }, event => {
      if (event.type === "session") sessionFile = event.file;
      if (event.type === "text") blocks.set(event.blockId, event.content ?? (blocks.get(event.blockId) ?? "") + (event.delta ?? ""));
    });
    return { sessionFile, text: [...blocks.values()].join("\n") };
  }));
  return tools.map(tool => ({
    ...tool,
    execute(input, signal) {
      const requestSignal = AbortSignal.any([signal, authorizationSignal]);
      requestSignal.throwIfAborted();
      return tool.execute(input, requestSignal);
    },
  }));
}
