type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

type MediaAsset =
  | { mediaType: "image"; type: "url"; url: string; mimeType?: string }
  | { mediaType: "image"; type: "base64"; data: string; mimeType: string };

type ImageRequest = {
  model: string;
  prompt: string;
  images?: MediaInput[];
  mask?: MediaInput;
  n?: number;
  ratio?: string;
  size?: string;
  quality?: string;
  outputFormat?: string;
  other?: Record<string, unknown>;
};

type KeyLease = {
  key: string;
  keyId: string;
  index: number;
  release(): void;
  markExhausted(reason?: string, cooldownMs?: number): void;
  markRateLimited(reason?: string, cooldownMs?: number): void;
  markUnavailable(reason?: string, cooldownMs?: number): void;
};

type KeyPool = {
  count(keys: string[]): number;
  acquire(scope: string, keys: string[], excludedKeyIds?: string[]): KeyLease | null;
  acquireById(scope: string, keys: string[], keyId: string): KeyLease | null;
};

type ProviderConfig = {
  apiKey?: string;
  backupApiKeys?: string;
  baseUrl?: string;
};

type Context = {
  config: ProviderConfig;
  signal?: AbortSignal;
  tool: {
    fetch: typeof fetch;
    errorMessage(value: unknown): string;
    keyPool?: KeyPool;
  };
};

const defaultBaseUrl = "https://token.sensenova.cn/v1";
const supportedModels = new Set(["sensenova-u1.5-lite", "sensenova-u1.5-fast", "sensenova-u1.6-lite"]);
const resolutionEdges: Record<string, number> = { "1K": 1024, "2K": 2048, "4K": 4096 };
const supportedOutputFormats: Record<string, string> = {
  png: "png",
  jpeg: "jpeg",
  jpg: "jpeg",
  webp: "webp",
};
const quotaPattern = /quota|daily|credit|balance|insufficient|exhausted|payment required|exceeded.*(?:limit|quota)|配额|额度|余额|不足/i;
const rateLimitPattern = /\brpm\b|\btpm\b|per[\s_-]*min|rate[\s_-]*limit|too many requests|频率|限流/i;
const unavailablePattern = /token status is unavailable|invalid.*(?:api.?key|token)|unauthorized|disabled|expired|revoked|authentication/i;

function normalizeBaseUrl(raw?: string): string {
  const trimmed = (raw || defaultBaseUrl).trim().replace(/\/+$/, "");
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) throw new Error("SenseNova API Base URL 无效");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

function collectKeys(config: ProviderConfig): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const field of [config.apiKey, config.backupApiKeys]) {
    if (typeof field !== "string") continue;
    for (const part of field.split(/[\r\n,\s;]+/)) {
      const key = part.trim().replace(/^Bearer\s+/i, "").trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

function toMediaSource(input: MediaInput): string {
  if (input.type === "url") return input.url;
  if (input.type === "base64") {
    const data = input.data.trim();
    return /^data:/i.test(data) ? data : `data:${input.mimeType};base64,${data}`;
  }
  return `data:${input.mimeType};base64,${Buffer.from(input.data).toString("base64")}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function resolvePixelSize(rawSize?: string, rawRatio?: string, allowAuto = false): string {
  const trimmedSize = (rawSize || "").trim();
  if (allowAuto && trimmedSize.toLowerCase() === "auto") return "auto";

  const pixelMatch = /^([1-9]\d{2,3})[xX]([1-9]\d{2,3})$/.exec(trimmedSize);
  if (pixelMatch) {
    const w = Number(pixelMatch[1]);
    const h = Number(pixelMatch[2]);
    if (w < 512 || w > 4096 || h < 512 || h > 4096 || w % 32 !== 0 || h % 32 !== 0 || w > 3 * h || h > 3 * w) {
      throw new Error(`图片像素尺寸须为 512–4096、32 的倍数，且宽高比介于 1:3 与 3:1 之间，当前为 ${trimmedSize}`);
    }
    return `${w}x${h}`;
  }

  const tier = (trimmedSize || "2K").toUpperCase();
  const edge = resolutionEdges[tier];
  if (!edge) {
    throw new Error(`SenseNova U1.6 Lite 仅支持 1K、2K、4K 或 WxH 像素尺寸，当前为 ${rawSize}`);
  }

  const ratioText = (rawRatio || "1:1").trim();
  const ratioMatch = /^([1-9]\d*):([1-9]\d*)$/.exec(ratioText);
  if (!ratioMatch) {
    throw new Error(`图片比例格式无效，应为正整数比（如 16:9），当前为 ${ratioText}`);
  }
  const rw = Number(ratioMatch[1]);
  const rh = Number(ratioMatch[2]);
  if (rw > 3 * rh || rh > 3 * rw) {
    throw new Error(`SenseNova U1.6 Lite 图片比例须介于 1:3 与 3:1 之间，当前为 ${ratioText}`);
  }

  const ratio = rw / rh;
  const rawW = edge * Math.sqrt(ratio);
  const rawH = edge / Math.sqrt(ratio);
  const scale = Math.min(1, 4096 / Math.max(rawW, rawH));
  let w = clamp(Math.round((rawW * scale) / 32) * 32, 512, 4096);
  let h = clamp(Math.round((rawH * scale) / 32) * 32, 512, 4096);
  w = Math.min(w, 3 * h);
  h = Math.min(h, 3 * w);
  return `${w}x${h}`;
}

function parseRetryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("retry-after")?.trim();
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(Math.round(seconds * 1000), 10 * 60 * 1000);
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs) && dateMs > Date.now()) return Math.min(dateMs - Date.now(), 10 * 60 * 1000);
  return undefined;
}

function createFallbackLease(keys: string[], excluded: string[]): KeyLease | null {
  const excludedSet = new Set(excluded);
  const matched = keys.findIndex(item => !excludedSet.has(item));
  if (matched < 0) return null;
  const key = keys[matched]!;
  return {
    key,
    keyId: key,
    index: matched,
    release() {},
    markExhausted() {},
    markRateLimited() {},
    markUnavailable() {},
  };
}

function acquireLease(ctx: Context, scope: string, keys: string[], excluded: string[]): KeyLease | null {
  return ctx.tool.keyPool ? ctx.tool.keyPool.acquire(scope, keys, excluded) : createFallbackLease(keys, excluded);
}

function classifyKeyFailure(status: number, message: string, retryAfterMs?: number): "unavailable" | "exhausted" | "rateLimited" | null {
  if (status === 401) return "unavailable";
  if (status === 402) return "exhausted";
  if (status === 429) return quotaPattern.test(message) && !rateLimitPattern.test(message) ? "exhausted" : "rateLimited";
  if (status === 403) {
    if (quotaPattern.test(message)) return "exhausted";
    if (unavailablePattern.test(message)) return "unavailable";
  }
  if (unavailablePattern.test(message)) return "unavailable";
  if (quotaPattern.test(message)) return "exhausted";
  if (rateLimitPattern.test(message) || retryAfterMs !== undefined) return "rateLimited";
  return null;
}

async function readErrorBody(ctx: Context, response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  if (!text) return `HTTP ${response.status}`;
  return ctx.tool.errorMessage(text) || text.slice(0, 500);
}

export default {
  id: "sensenova",
  label: "SenseNova (商汤日日新)",
  version: "2.1.0",
  readme: "接入商汤日日新 SenseNova Token Plan 图像生成与编辑模型。\n\n- **文生图 (`/v1/images/generations`)**：`sensenova-u1.5-lite`（质量优）与 `sensenova-u1.5-fast`（速度快）。支持 `1K`、`2K`、`4K` 清晰度档位及 `1:1`、`16:9`、`9:16`、`4:3`、`3:4`、`3:2`、`2:3`、`21:9` 比例，自动换算为 32 像素对齐的合法尺寸。\n- **图生图 / 多图编辑 (`/v1/images/edits`)**：支持上传最多 10 张参考图片进行局部编辑、风格迁移与多图融合；编辑模式下不传尺寸时由服务端自动匹配源图比例。\n\n已实测：文生图 2K 16:9、单图编辑、u1.5-fast 均正常返回图片。",
  rules: [
    {
      type: "input",
      field: "apiKey",
      title: "API Key",
      value: "",
      effect: { required: false },
      props: {
        type: "password",
        showPassword: true,
        autocomplete: "off",
        placeholder: "sk-...",
      },
    },
    {
      type: "input",
      field: "backupApiKeys",
      title: "备用 API Key 池（可选，每行一个或逗号分隔）",
      value: "",
      effect: { required: false },
      props: {
        type: "textarea",
        rows: 4,
        autocomplete: "off",
        placeholder: "每行一个 sk-... 密钥，主 Key 限流或忙碌时自动切换",
      },
    },
    {
      type: "input",
      field: "baseUrl",
      title: "API Base URL",
      value: "https://token.sensenova.cn/v1",
      effect: { required: false },
      props: {
        placeholder: "https://token.sensenova.cn/v1",
      },
    },
  ],
  models: [
    {
      id: "sensenova-u1.5-lite",
      label: "SenseNova U1.5 Lite",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:10"]],
      imageSizes: ["1K", "2K", "4K"],
      imageRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"],
      rules: [
        {
          type: "switch",
          field: "promptExtend",
          title: "提示词自动扩写",
          value: false,
        },
      ],
    },
    {
      id: "sensenova-u1.5-fast",
      label: "SenseNova U1.5 Fast",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:10"]],
      imageSizes: ["1K", "2K", "4K"],
      imageRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"],
      rules: [
        {
          type: "switch",
          field: "promptExtend",
          title: "提示词自动扩写",
          value: false,
        },
      ],
    },
    {
      id: "sensenova-u1.6-lite",
      label: "SenseNova U1.6 Lite（兼容旧 ID）",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:10"]],
      imageSizes: ["1K", "2K", "4K"],
      imageRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"],
      rules: [
        {
          type: "switch",
          field: "promptExtend",
          title: "提示词自动扩写",
          value: false,
        },
      ],
    },
  ],

  async generateImage(this: Context, request: ImageRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    const keys = collectKeys(this.config);
    if (!keys.length) throw new Error("请先在媒体模型设置中配置 SenseNova API Key");

    if (!supportedModels.has(request.model)) {
      throw new Error(`当前仅支持 ${[...supportedModels].join("、")}，收到不支持的模型：${request.model}`);
    }
    const prompt = request.prompt?.trim();
    if (!prompt) throw new Error("请输入图片生成提示词");
    if (prompt.length > 64000) throw new Error("提示词长度不能超过 64000 字符");
    if (request.mask) {
      throw new Error("SenseNova U1.6 Lite 不支持独立蒙版参数，请通过参考图与提示词描述编辑区域");
    }

    const n = request.n === undefined ? 1 : Math.round(request.n);
    if (!Number.isInteger(n) || n < 1 || n > 4) {
      throw new Error(`生成数量须为 1–4 之间的整数，当前为 ${request.n}`);
    }

    const rawFormat = (request.outputFormat || "png").trim().toLowerCase();
    const outputFormat = supportedOutputFormats[rawFormat];
    if (!outputFormat) {
      throw new Error(`SenseNova U1.6 Lite 不支持输出格式 ${request.outputFormat}，仅支持 png、jpeg、webp`);
    }

    const refImages = request.images ?? [];
    if (refImages.length > 10) {
      throw new Error("SenseNova U1.6 Lite 最多支持 10 张参考图片");
    }

    const isEdit = refImages.length > 0;
    const size = isEdit && !request.size && !request.ratio
      ? "auto"
      : resolvePixelSize(request.size ?? "2K", request.ratio ?? "1:1", isEdit);

    const promptExtend = request.other?.promptExtend === true;
    const baseUrl = normalizeBaseUrl(this.config.baseUrl);
    const endpoint = isEdit ? `${baseUrl}/images/edits` : `${baseUrl}/images/generations`;

    const payload: Record<string, unknown> = {
      model: request.model,
      prompt,
      n,
      size,
      watermark: false,
      prompt_extend: promptExtend,
      response_format: "url",
      output_format: outputFormat,
    };
    if (isEdit) {
      payload.images = refImages.map(item => ({ image_url: toMediaSource(item) }));
    }

    const tried: string[] = [];
    let lastError = "没有可用的 SenseNova API Key";

    while (tried.length < keys.length) {
      this.signal?.throwIfAborted();
      const lease = acquireLease(this, "image", keys, tried);
      if (!lease) break;
      tried.push(lease.keyId);

      try {
        const requestSignal = AbortSignal.any([AbortSignal.timeout(900000), ...(this.signal ? [this.signal] : [])]);
        const response = await this.tool.fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${lease.key}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: requestSignal,
        });

        if (!response.ok) {
          const message = await readErrorBody(this, response);
          const retryAfterMs = parseRetryAfterMs(response);
          const failure = classifyKeyFailure(response.status, message, retryAfterMs);
          if (failure === "unavailable") {
            lease.markUnavailable(message);
            lastError = `API Key #${lease.index + 1} 不可用（${message}）`;
            continue;
          }
          if (failure === "exhausted") {
            lease.markExhausted(message);
            lastError = `API Key #${lease.index + 1} 额度不足（${message}）`;
            continue;
          }
          if (failure === "rateLimited") {
            lease.markRateLimited(message, retryAfterMs);
            lastError = `API Key #${lease.index + 1} 触发限流（${message}）`;
            continue;
          }
          throw new Error(`SenseNova 生图失败（HTTP ${response.status}）：${message}`);
        }

        const result = await response.json() as {
          data?: Array<{ url?: string | null; b64_json?: string | null }>;
        };
        const items = Array.isArray(result?.data) ? result.data : [];
        const assets: MediaAsset[] = [];
        const defaultMime = `image/${outputFormat}`;

        for (const item of items) {
          if (typeof item?.url === "string" && /^https?:\/\//i.test(item.url.trim())) {
            assets.push({ mediaType: "image", type: "url", url: item.url.trim() });
          } else if (typeof item?.b64_json === "string" && item.b64_json.trim()) {
            const raw = item.b64_json.trim();
            const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(raw);
            assets.push({
              mediaType: "image",
              type: "base64",
              data: match ? match[2]! : raw,
              mimeType: match?.[1] || defaultMime,
            });
          }
        }
        if (!assets.length) throw new Error("SenseNova 生图接口未返回有效图片结果");
        return assets;
      } finally {
        lease.release();
      }
    }

    throw new Error(`SenseNova 生图失败：所有可用 API Key 均不可用、限流或额度耗尽（最后错误：${lastError}）`);
  },
};
