import { z } from "zod";
import type { Vendor, VendorKind } from "@/utils/channel/types";
import { getMediaProviderSource, listMediaProviders, validateMediaProviderSource, validateTextProviderSource } from "@/utils/media/provider";

export const listSchema = z.strictObject({ kind: z.enum(["language", "media"]) });
export const sourceSchema = listSchema.extend({ id: z.string().max(96).regex(/^[a-z][a-zA-Z0-9]*$/) });

type LocalLanguageModel = {
  id: string;
  label: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoningEfforts?: false | Partial<Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max", string | null>>;
};

type LocalLanguagePreset = {
  id: string;
  name: string;
  description: string;
  version: string;
  apiUrl: string;
  protocol: "openai-completions" | "openai-responses" | "anthropic-messages";
  readme: string;
  models: LocalLanguageModel[];
};

const BUILTIN_UPDATE_TIME = Date.UTC(2026, 11, 2);

const LOCAL_LANGUAGE_PRESETS: LocalLanguagePreset[] = [
  {
    id: "sensenova",
    name: "商汤日日新 SenseNova",
    description: "SenseNova Token Plan，包含日日新 6.8、DeepSeek、Kimi、GLM 等模型",
    version: "1.0.0",
    apiUrl: "https://token.sensenova.cn/v1",
    protocol: "openai-completions",
    readme: "使用商汤日日新 Token Plan API Key（`sk-...`），OpenAI 兼容接口。",
    models: [
      {
        id: "sensenova-6.8-flash-lite",
        label: "SenseNova 6.8 Flash Lite",
        contextWindow: 262144,
        maxOutputTokens: 65536,
        reasoningEfforts: { off: "none", low: "low", medium: "medium", high: "high", max: "max" },
      },
      {
        id: "sensenova-6.8-flash",
        label: "SenseNova 6.8 Flash",
        contextWindow: 262144,
        maxOutputTokens: 65536,
        reasoningEfforts: { off: "none", low: "low", medium: "medium", high: "high", max: "max" },
      },
      {
        id: "deepseek-flash",
        label: "DeepSeek V4.1 Flash",
        contextWindow: 1048576,
        maxOutputTokens: 393216,
        reasoningEfforts: { off: "none", low: "low", high: "high", max: "max" },
      },
      {
        id: "kimi-k3",
        label: "Kimi K3",
        contextWindow: 1048576,
        maxOutputTokens: 65536,
        reasoningEfforts: { low: "low", medium: "medium", high: "high", max: "max" },
      },
      {
        id: "glm-5.3",
        label: "GLM-5.3",
        contextWindow: 1048576,
        maxOutputTokens: 131072,
        reasoningEfforts: { low: "low", high: "high", max: "max" },
      },
    ],
  },
  {
    id: "agnes",
    name: "Agnes AI",
    description: "Agnes AI 对话与多模态语言模型",
    version: "1.0.0",
    apiUrl: "https://apihub.agnes-ai.com/v1",
    protocol: "openai-completions",
    readme: "使用 Agnes API Hub 密钥，兼容 OpenAI Chat Completions 接口。",
    models: [
      { id: "agnes-3.0-flash", label: "Agnes 3.0 Flash", contextWindow: 524288, maxOutputTokens: 65536 },
      { id: "agnes-2.5-flash", label: "Agnes 2.5 Flash", contextWindow: 524288, maxOutputTokens: 65536 },
    ],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    description: "DeepSeek 官方开放平台",
    version: "1.0.0",
    apiUrl: "https://api.deepseek.com/v1",
    protocol: "openai-completions",
    readme: "前往 DeepSeek 开放平台获取 API Key。",
    models: [
      { id: "deepseek-chat", label: "DeepSeek Chat", contextWindow: 131072, maxOutputTokens: 8192 },
      { id: "deepseek-reasoner", label: "DeepSeek Reasoner", contextWindow: 131072, maxOutputTokens: 65536 },
    ],
  },
  {
    id: "kimi",
    name: "Kimi (月之暗面)",
    description: "Moonshot AI / Kimi 开放平台",
    version: "1.0.0",
    apiUrl: "https://api.moonshot.cn/v1",
    protocol: "openai-completions",
    readme: "前往 Moonshot AI 开放平台获取 API Key。",
    models: [
      { id: "kimi-k3", label: "Kimi K3", contextWindow: 1048576, maxOutputTokens: 65536 },
      { id: "kimi-k2.6", label: "Kimi K2.6", contextWindow: 262144, maxOutputTokens: 65536 },
    ],
  },
  {
    id: "zhipu",
    name: "智谱 GLM",
    description: "智谱开放平台 BigModel API",
    version: "1.0.0",
    apiUrl: "https://open.bigmodel.cn/api/paas/v4",
    protocol: "openai-completions",
    readme: "前往智谱开放平台获取 API Key。",
    models: [
      { id: "glm-5", label: "GLM-5", contextWindow: 200000, maxOutputTokens: 128000 },
      { id: "glm-4.7", label: "GLM-4.7", contextWindow: 200000, maxOutputTokens: 128000 },
    ],
  },
  {
    id: "qwen",
    name: "通义千问 (阿里云百炼)",
    description: "阿里云百炼 DashScope OpenAI 兼容接口",
    version: "1.0.0",
    apiUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    protocol: "openai-completions",
    readme: "前往阿里云百炼平台获取 API Key。",
    models: [
      { id: "qwen3.5-plus", label: "Qwen 3.5 Plus", contextWindow: 1000000, maxOutputTokens: 65536 },
      { id: "qwen-plus", label: "Qwen Plus", contextWindow: 131072, maxOutputTokens: 16384 },
      { id: "qwen-max", label: "Qwen Max", contextWindow: 131072, maxOutputTokens: 16384 },
    ],
  },
  {
    id: "volcengine",
    name: "火山方舟 (豆包)",
    description: "字节跳动火山方舟大模型平台",
    version: "1.0.0",
    apiUrl: "https://ark.cn-beijing.volces.com/api/v3",
    protocol: "openai-completions",
    readme: "前往火山方舟控制台创建 API Key。",
    models: [
      { id: "doubao-seed-2-0-pro-260215", label: "Doubao Seed 2.0 Pro", contextWindow: 262144, maxOutputTokens: 131072 },
      { id: "doubao-seed-2-0-lite-260428", label: "Doubao Seed 2.0 Lite", contextWindow: 262144, maxOutputTokens: 131072 },
      { id: "doubao-1-5-pro-32k-250115", label: "Doubao 1.5 Pro 32K", contextWindow: 131072, maxOutputTokens: 16384 },
    ],
  },
  {
    id: "openai",
    name: "OpenAI",
    description: "OpenAI 官方 Responses / Chat API",
    version: "1.0.0",
    apiUrl: "https://api.openai.com/v1",
    protocol: "openai-responses",
    readme: "前往 OpenAI Platform 获取 API Key。",
    models: [
      { id: "gpt-5.4", label: "GPT-5.4", contextWindow: 1050000, maxOutputTokens: 128000 },
      { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", contextWindow: 400000, maxOutputTokens: 128000 },
      { id: "gpt-4.1", label: "GPT-4.1", contextWindow: 1047576, maxOutputTokens: 32768 },
      { id: "gpt-4o", label: "GPT-4o", contextWindow: 128000, maxOutputTokens: 16384 },
    ],
  },
  {
    id: "anthropic",
    name: "Anthropic Claude",
    description: "Anthropic 官方 Messages API",
    version: "1.0.0",
    apiUrl: "https://api.anthropic.com",
    protocol: "anthropic-messages",
    readme: "前往 Anthropic Console 获取 API Key。",
    models: [
      { id: "claude-opus-4-6", label: "Claude Opus 4.6", contextWindow: 1000000, maxOutputTokens: 128000 },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", contextWindow: 1000000, maxOutputTokens: 128000 },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", contextWindow: 200000, maxOutputTokens: 64000 },
    ],
  },
  {
    id: "google",
    name: "Google Gemini",
    description: "Google AI Studio Gemini OpenAI 兼容接口",
    version: "1.0.0",
    apiUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    protocol: "openai-completions",
    readme: "前往 Google AI Studio 获取 Gemini API Key。",
    models: [
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", contextWindow: 1048576, maxOutputTokens: 65536 },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", contextWindow: 1048576, maxOutputTokens: 65536 },
    ],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    description: "OpenRouter 多模型聚合平台（填写 Key 自动拉取模型）",
    version: "1.0.0",
    apiUrl: "https://openrouter.ai/api/v1",
    protocol: "openai-completions",
    readme: "填写 OpenRouter API Key 后自动拉取可用模型列表。",
    models: [],
  },
  {
    id: "siliconflow",
    name: "硅基流动 SiliconFlow",
    description: "SiliconFlow 云端推理平台（填写 Key 自动拉取模型）",
    version: "1.0.0",
    apiUrl: "https://api.siliconflow.cn/v1",
    protocol: "openai-completions",
    readme: "填写硅基流动 API Key 后自动拉取可用模型列表。",
    models: [],
  },
  {
    id: "ollama",
    name: "Ollama (本地)",
    description: "本机 Ollama OpenAI 兼容服务（http://127.0.0.1:11434/v1）",
    version: "1.0.0",
    apiUrl: "http://127.0.0.1:11434/v1",
    protocol: "openai-completions",
    readme: "本地运行 Ollama 时，API Key 可填写任意占位符（例如 `ollama`），将自动获取已拉取的本地模型。",
    models: [],
  },
];

function serializeLanguagePreset(preset: LocalLanguagePreset): string {
  const payload = {
    id: preset.id,
    label: preset.name,
    version: preset.version,
    readme: preset.readme,
    apiUrl: preset.apiUrl,
    protocol: preset.protocol,
    models: preset.models.map(model => ({ ...model, type: "text" as const })),
  };
  return `export default ${JSON.stringify(payload, null, 2)};\n`;
}

export async function listVendors(kind: VendorKind, signal?: AbortSignal): Promise<Vendor[]> {
  signal?.throwIfAborted();
  if (kind === "language") {
    return LOCAL_LANGUAGE_PRESETS.map(preset => ({
      id: preset.id,
      name: preset.name,
      description: preset.description,
      updateTime: BUILTIN_UPDATE_TIME,
      version: preset.version,
    }));
  }
  const installed = await listMediaProviders();
  return installed
    .filter(item => !item.loadError && item.id.toLowerCase() !== "superagenttv")
    .map(item => ({
      id: item.id,
      name: item.label || item.id,
      description: item.readme?.split(/\r?\n/)[0]?.trim() || `${item.label || item.id}（${item.models.length} 个媒体模型）`,
      updateTime: BUILTIN_UPDATE_TIME,
      ...(item.version ? { version: item.version } : {}),
    }));
}

export async function getSource(id: string, kind: VendorKind, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let source: string;
  if (kind === "language") {
    const preset = LOCAL_LANGUAGE_PRESETS.find(item => item.id === id);
    if (!preset) {
      throw Object.assign(new Error("未找到内置文本供应商"), { status: 404 });
    }
    source = serializeLanguagePreset(preset);
  } else {
    const file = await getMediaProviderSource(`${id}.ts`);
    source = file.source;
  }
  const parsed = kind === "language" ? validateTextProviderSource(source) : validateMediaProviderSource(source);
  if (parsed.id !== id || id.toLowerCase() === "superagenttv") {
    throw Object.assign(new Error("供应商源码 ID 与所选供应商不一致或使用了账号保留 ID"), { status: 502 });
  }
  if ("configuration" in parsed) {
    const { configuration, ...metadata } = parsed;
    return { source, provider: { ...metadata, ...configuration } };
  }
  return { source, provider: parsed };
}
