type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

type MediaAsset =
  | { mediaType: "image" | "video" | "audio"; type: "url"; url: string; mimeType?: string }
  | { mediaType: "image" | "video" | "audio"; type: "base64"; data: string; mimeType: string };

type ReferenceOrderItem =
  | { type: "image" | "video" | "audio"; index: number }
  | { type: "firstFrame" | "lastFrame" | "text" };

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

type VideoRequest = {
  model: string;
  prompt: string;
  mode?: string | string[];
  images?: MediaInput[];
  videos?: MediaInput[];
  audios?: MediaInput[];
  firstFrame?: MediaInput;
  lastFrame?: MediaInput;
  duration?: number;
  ratio?: string;
  resolution?: string;
  generateAudio?: boolean;
  watermark?: boolean;
  referenceOrder?: ReferenceOrderItem[];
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
  saveTaskData?: (data: Record<string, string | number | boolean | null>) => Promise<void>;
  reportProgress?: (progress: { stage: "preparing" | "submitting" | "queued" | "generating" | "downloading" | "saving"; percent?: number; message?: string; exact?: boolean }) => void;
  tool: {
    fetch: typeof fetch;
    errorMessage(value: unknown): string;
    keyPool?: KeyPool;
  };
};

const defaultBaseUrl = "https://apihub.agnes-ai.com/v1";
const imageTierSizes = new Set(["1K", "2K", "3K", "4K"]);
const imageRatios = new Set(["1:1", "3:4", "4:3", "16:9", "9:16", "2:3", "3:2", "21:9"]);
const videoRatios = new Set(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]);
const quotaPattern = /quota|daily|credit|balance|insufficient|exhausted|payment required|exceeded.*(?:limit|quota)|配额|额度|余额|不足/i;
const rateLimitPattern = /\brpm\b|per[\s_-]*min|rate[\s_-]*limit|too many requests|频率|限流/i;
const unavailablePattern = /token status is unavailable|invalid.*(?:api.?key|token)|unauthorized|disabled|expired|revoked|not found/i;

function normalizeBaseUrl(raw?: string) {
  const trimmed = (raw || defaultBaseUrl).trim().replace(/\/+$/, "");
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) throw new Error("Agnes API Base URL 无效");
  const normalized = trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
  const parsed = new URL(normalized);
  return { v1: normalized, origin: parsed.origin };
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

function mapVideoPrompt(prompt: string, referenceOrder: ReferenceOrderItem[] | undefined, mode: "text" | "keyframe" | "reference"): string {
  if (!referenceOrder?.length) return prompt;
  return prompt.replace(/\{\{ref (\d+)\}\}/g, (match, rawIndex: string) => {
    const target = referenceOrder[Number(rawIndex) - 1];
    if (!target) return match;
    if (mode === "reference") {
      if (target.type === "image") return `<Picture ${target.index + 1}>`;
      if (target.type === "audio") return `<Audio ${target.index + 1}>`;
      if (target.type === "video") return `<Video ${target.index + 1}>`;
    }
    if (target.type === "firstFrame") return "首帧图片";
    if (target.type === "lastFrame") return "尾帧图片";
    return match;
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("操作已取消"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("操作已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Agnes 队列/临时服务错误：用可见倒计时保持任务运行，并在 3 秒后重新提交。 */
async function retryAgnesQueue(ctx: Context, message: string, seconds = 3) {
  const queueText = /队列已满|queue.*full|too many|rate|限流|繁忙|busy|429/i.test(message) ? "队列已满" : "服务暂时不可用";
  for (let remaining = seconds; remaining > 0; remaining--) {
    ctx.reportProgress?.({
      stage: "queued",
      message: `${queueText}（失败，${remaining}S 后重新提交）`,
    });
    await sleep(1000, ctx.signal);
  }
  ctx.reportProgress?.({ stage: "submitting", message: "正在重新提交任务…" });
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

function createFallbackLease(keys: string[], excluded: string[], keyId?: string): KeyLease | null {
  const excludedSet = new Set(excluded);
  const matched = keyId
    ? keys.findIndex(item => item === keyId)
    : keys.findIndex(item => !excludedSet.has(item));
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

function acquireLeaseById(ctx: Context, scope: string, keys: string[], keyId: string): KeyLease | null {
  return ctx.tool.keyPool ? ctx.tool.keyPool.acquireById(scope, keys, keyId) : createFallbackLease(keys, [], keyId);
}

function classifyKeyFailure(status: number, message: string, retryAfterMs?: number): "unavailable" | "exhausted" | "rateLimited" | null {
  if (status === 401) return "unavailable";
  if (status === 402) return "exhausted";
  if (status === 403) {
    if (quotaPattern.test(message)) return "exhausted";
    return "unavailable";
  }
  if (status === 429) {
    if (quotaPattern.test(message) && !rateLimitPattern.test(message)) return "exhausted";
    return "rateLimited";
  }
  if (status === 400) {
    if (unavailablePattern.test(message)) return "unavailable";
    if (quotaPattern.test(message)) return "exhausted";
  }
  return null;
}

async function readErrorBody(ctx: Context, response: Response): Promise<string> {
  const raw = await response.text().catch(() => "");
  return ctx.tool.errorMessage(raw) || raw.trim() || `HTTP ${response.status}`;
}

async function pollAgnesVideo(ctx: Context, origin: string, videoId: string, model: string, apiKey: string): Promise<MediaAsset[]> {
  const deadline = Date.now() + 15 * 60 * 1000;
  const queryUrl = `${origin}/agnesapi?${new URLSearchParams({ video_id: videoId, model_name: model }).toString()}`;
  let transientErrors = 0;

  while (Date.now() < deadline) {
    ctx.signal?.throwIfAborted();
    const requestSignal = AbortSignal.any([AbortSignal.timeout(30000), ...(ctx.signal ? [ctx.signal] : [])]);
    let response: Response;
    try {
      response = await ctx.tool.fetch(queryUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: requestSignal,
      });
    } catch (error) {
      ctx.signal?.throwIfAborted();
      transientErrors++;
      if (transientErrors >= 12) throw new Error(`查询 Agnes 视频任务网络异常：${ctx.tool.errorMessage(error) || "连接超时"}`);
      await sleep(Math.min(2000 * transientErrors, 10000), ctx.signal);
      continue;
    }

    if (response.status === 429 || response.status >= 500) {
      transientErrors++;
      if (transientErrors <= 20) await retryAgnesQueue(ctx, `HTTP ${response.status}`, 3);
      if (transientErrors >= 20) {
        const message = await readErrorBody(ctx, response);
        throw new Error(`查询 Agnes 视频任务失败（HTTP ${response.status}）：${message}`);
      }
      const waitMs = parseRetryAfterMs(response) ?? Math.min(2000 * Math.pow(1.5, Math.min(transientErrors, 5)), 15000);
      await sleep(waitMs, ctx.signal);
      continue;
    }

    if (!response.ok) {
      const message = await readErrorBody(ctx, response);
      throw new Error(`查询 Agnes 视频任务失败（HTTP ${response.status}）：${message}`);
    }

    transientErrors = 0;
    const data = await response.json() as Record<string, unknown>;
    const status = String(data.status ?? "").toLowerCase();
    const rawPct = data.progress ?? data.percent ?? data.percentage;
    let parsedPct: number | undefined;
    if (typeof rawPct === "number" && Number.isFinite(rawPct) && rawPct >= 0 && rawPct <= 100) {
      parsedPct = rawPct > 0 && rawPct <= 1 ? Math.round(rawPct * 100) : Math.round(rawPct);
    } else if (typeof rawPct === "string") {
      const m = /^\s*(\d+(?:\.\d+)?)\s*%?\s*$/.exec(rawPct);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n >= 0 && n <= 100) parsedPct = n > 0 && n <= 1 && !rawPct.includes("%") ? Math.round(n * 100) : Math.round(n);
      }
    }
    if (status === "completed" || status === "succeeded") {
      const url = typeof data.url === "string" ? data.url.trim() : "";
      if (!url || !/^https?:\/\//i.test(url)) {
        throw new Error("Agnes 视频任务已完成，但未返回有效的视频地址");
      }
      ctx.reportProgress?.({ stage: "downloading", percent: 92, exact: true, message: "生成完成，正在下载视频…" });
      return [{ mediaType: "video", type: "url", url }];
    }
    if (status === "failed" || status === "cancelled" || status === "canceled") {
      const reason = ctx.tool.errorMessage(data.error) || ctx.tool.errorMessage(data) || "Agnes 视频生成失败";
      throw Object.assign(new Error(reason), { code: "MEDIA_TASK_FAILED" });
    }
    if (["queued", "pending", "submitted", "waiting", "created"].includes(status)) {
      ctx.reportProgress?.({ stage: "queued", ...(parsedPct !== undefined ? { percent: Math.min(99, parsedPct), exact: true } : {}), message: "正在排队" });
    } else {
      ctx.reportProgress?.({ stage: "generating", ...(parsedPct !== undefined ? { percent: Math.min(99, parsedPct), exact: true } : {}), message: "生成中" });
    }

    await sleep(2000, ctx.signal);
  }

  throw new Error("等待 Agnes 视频生成超时（15 分钟），任务可能仍在远端运行，可点击复查任务继续等待");
}

export default {
  id: "agnes",
  label: "Agnes AI",
  version: "2.0.0",
  readme: "接入 Agnes AI 生图（Agnes Image 2.5 Flash / 2.1 Flash）与生视频（Agnes Video 2.5 Flash）能力。\n\n- **多 API Key 智能调度**：默认优先使用第一把主 API Key（高额度 / Coding Plan）；当主 Key 有正在进行的同类任务（生图或生视频）时，新的同类任务自动切换到备用池中的空闲 Key（生图与生视频互不阻塞）；当某把 Key 额度耗尽、触发限流或不可用时，自动切换至下一把可用 Key。\n- **Agnes Video 2.5 Flash 规格**：分辨率固定 `720P`，时长 `4–12` 秒，支持文生视频、首尾帧控制、最多 5 张参考图片与 3 段参考音频（不支持参考视频）。",
  rules: [
    {
      type: "input",
      field: "apiKey",
      title: "主 API Key（优先使用，高额度 / Coding Plan）",
      value: "",
      effect: { required: false },
      props: {
        type: "password",
        showPassword: true,
        autocomplete: "off",
        placeholder: "cpk-...（留空时自动使用备用 Key 池中的第一把）",
      },
    },
    {
      type: "input",
      field: "backupApiKeys",
      title: "备用 API Key 池（每行一个或空格/逗号分隔，忙碌或无额度时自动切换）",
      value: "",
      effect: { required: false },
      props: {
        type: "textarea",
        rows: 6,
        autocomplete: "off",
        placeholder: "每行一个 sk-... 密钥，或用空格/逗号分隔",
      },
    },
    {
      type: "input",
      field: "baseUrl",
      title: "API Base URL",
      value: "https://apihub.agnes-ai.com/v1",
      effect: { required: false },
      props: {
        placeholder: "https://apihub.agnes-ai.com/v1",
      },
    },
  ],
  models: [
    {
      id: "agnes-image-2.5-flash",
      label: "Agnes Image 2.5 Flash",
      type: "image",
      mode: ["text", "singleImage", "multiReference"],
      imageSizes: ["1K", "2K", "3K", "4K"],
      imageRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"],
    },
    {
      id: "agnes-image-2.1-flash",
      label: "Agnes Image 2.1 Flash",
      type: "image",
      mode: ["text", "singleImage", "multiReference"],
      imageSizes: ["1K", "2K", "3K", "4K"],
      imageRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"],
    },
    {
      id: "agnes-video-2.5-flash",
      label: "Agnes Video 2.5 Flash",
      type: "video",
      mode: [
        "text",
        "endFrameOptional",
        "startFrameOptional",
        ["imageReference:5", "audioReference:3"],
      ],
      audio: true,
      durationResolutionMap: [
        {
          duration: [4, 5, 6, 7, 8, 9, 10, 11, 12],
          resolution: ["720P"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        },
      ],
      rules: [
        {
          type: "inputNumber",
          field: "seed",
          title: "随机种子（可选）",
          value: null,
          effect: { required: false },
          props: {
            min: 0,
            precision: 0,
            controlsPosition: "right",
            placeholder: "留空随机",
          },
        },
      ],
    },
  ],

  async generateImage(this: Context, request: ImageRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    const keys = collectKeys(this.config);
    if (!keys.length) throw new Error("请先在媒体模型设置中配置 Agnes API Key");
    const prompt = request.prompt?.trim();
    if (!prompt) throw new Error("请输入图片生成提示词");
    if (request.mask) throw new Error("Agnes 图像模型不支持独立 mask 参数，请使用参考图并在提示词中说明编辑要求");

    const { v1 } = normalizeBaseUrl(this.config.baseUrl);
    const size = (request.size || "2K").trim();
    const ratio = (request.ratio || "1:1").trim();
    if (imageTierSizes.has(size) && !imageRatios.has(ratio)) {
      throw new Error(`Agnes 图像模型不支持画幅比例 ${ratio}`);
    }

    const imageInputs = (request.images ?? []).map(toMediaSource);
    const extraBody: Record<string, unknown> = { response_format: "url" };
    if (imageInputs.length) extraBody.image = imageInputs;

    const payload: Record<string, unknown> = {
      model: request.model,
      prompt,
      size,
      ...(imageTierSizes.has(size) ? { ratio } : {}),
      extra_body: extraBody,
    };

    const tried: string[] = [];
    let lastError = "没有可用的 Agnes API Key";

    while (tried.length < keys.length) {
      this.signal?.throwIfAborted();
      const lease = acquireLease(this, "image", keys, tried);
      if (!lease) break;
      tried.push(lease.keyId);

      try {
        this.reportProgress?.({
          stage: "generating",
          percent: 18,
          message: tried.length > 1 ? "正在切换可用密钥重试生图…" : "正在生成图片",
        });
        const requestSignal = AbortSignal.any([AbortSignal.timeout(360000), ...(this.signal ? [this.signal] : [])]);
        const response = await this.tool.fetch(`${v1}/images/generations`, {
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
          throw new Error(`Agnes 生图失败（HTTP ${response.status}）：${message}`);
        }

        const result = await response.json() as { data?: Array<{ url?: string | null; b64_json?: string | null }> };
        const items = Array.isArray(result?.data) ? result.data : [];
        const assets: MediaAsset[] = [];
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
              mimeType: match?.[1] || "image/png",
            });
          }
        }
        if (!assets.length) throw new Error("Agnes 生图接口未返回有效图片结果");
        return assets;
      } finally {
        lease.release();
      }
    }

    throw new Error(`Agnes 生图失败：所有可用 API Key 均不可用、限流或额度耗尽（最后错误：${lastError}）`);
  },

  async generateVideo(this: Context, request: VideoRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    const keys = collectKeys(this.config);
    if (!keys.length) throw new Error("请先在媒体模型设置中配置 Agnes API Key");
    const rawPrompt = request.prompt?.trim();
    if (!rawPrompt) throw new Error("请输入视频生成提示词");
    if (request.model !== "agnes-video-2.5-flash") {
      throw new Error(`当前仅支持 agnes-video-2.5-flash，收到不支持的模型：${request.model}`);
    }
    if (request.videos?.length) {
      throw new Error("Agnes Video 2.5 Flash 不支持参考视频输入（仅支持最多 5 张图片和 3 段音频）");
    }

    const duration = Math.round(request.duration ?? 5);
    if (!Number.isInteger(duration) || duration < 4 || duration > 12) {
      throw new Error(`Agnes Video 2.5 Flash 时长仅支持 4–12 秒，当前为 ${request.duration}`);
    }

    const resolution = (request.resolution || "720P").trim().toUpperCase();
    if (resolution !== "720P") {
      throw new Error(`Agnes Video 2.5 Flash 分辨率仅支持 720P，当前为 ${request.resolution}`);
    }

    const aspectRatio = (request.ratio || "16:9").trim();
    if (!videoRatios.has(aspectRatio)) {
      throw new Error(`Agnes Video 2.5 Flash 不支持画幅比例 ${aspectRatio}`);
    }

    const hasKeyframes = Boolean(request.firstFrame || request.lastFrame);
    const refImages = request.images ?? [];
    const refAudios = request.audios ?? [];
    const requestedFrameMode = typeof request.mode === "string"
      && (request.mode === "endFrameOptional" || request.mode === "startFrameOptional" || request.mode === "startEndRequired");

    let agnesMode: "text" | "keyframe" | "reference";
    if (hasKeyframes || requestedFrameMode) {
      if (!request.firstFrame && !request.lastFrame) {
        throw new Error("首尾帧模式至少需要提供首帧或尾帧图片");
      }
      agnesMode = "keyframe";
    } else if (refImages.length || refAudios.length) {
      if (refImages.length > 5) throw new Error("Agnes Video 2.5 Flash 参考图片最多支持 5 张");
      if (refAudios.length > 3) throw new Error("Agnes Video 2.5 Flash 参考音频最多支持 3 段");
      agnesMode = "reference";
    } else {
      agnesMode = "text";
    }

    const prompt = mapVideoPrompt(rawPrompt, request.referenceOrder, agnesMode);
    const payload: Record<string, unknown> = {
      model: "agnes-video-2.5-flash",
      prompt,
      seconds: String(duration),
      mode: agnesMode,
      size: "720P",
      // Agnes keyframe 模式禁止传 aspect_ratio，输出比例自动跟随首/尾帧图片。
      ...(agnesMode !== "keyframe" ? { aspect_ratio: aspectRatio } : {}),
      n: 1,
    };

    const seed = request.other?.seed;
    if (typeof seed === "number" && Number.isSafeInteger(seed)) payload.seed = seed;

    if (agnesMode === "keyframe") {
      if (request.firstFrame) payload.first_frame = toMediaSource(request.firstFrame);
      if (request.lastFrame) payload.last_frame = toMediaSource(request.lastFrame);
    } else if (agnesMode === "reference") {
      if (refImages.length) payload.images = refImages.map(toMediaSource);
      if (refAudios.length) payload.audios = refAudios.map(toMediaSource);
    }

    const { v1, origin } = normalizeBaseUrl(this.config.baseUrl);
    const tried: string[] = [];
    let lastError = "没有可用的 Agnes API Key";
    let activeLease: KeyLease | null = null;
    let videoId = "";
    let queueRetries = 0;

    try {
      while (tried.length < keys.length) {
        this.signal?.throwIfAborted();
        const lease = acquireLease(this, "video", keys, tried);
        if (!lease) break;
        tried.push(lease.keyId);

        let keepLease = false;
        try {
          this.reportProgress?.({
            stage: "submitting",
            percent: 10,
            message: tried.length > 1 ? "正在切换可用密钥提交视频任务…" : "正在提交视频生成任务…",
          });
          const submitSignal = AbortSignal.any([AbortSignal.timeout(120000), ...(this.signal ? [this.signal] : [])]);
          const response = await this.tool.fetch(`${v1}/videos`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${lease.key}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
            signal: submitSignal,
          });

          if (!response.ok) {
            const message = await readErrorBody(this, response);
            const queueFull = response.status === 429 || response.status === 503 || /队列已满|queue.*full|too many|rate.*limit|限流|繁忙|busy/i.test(message);
            if (queueFull && queueRetries < 20) {
              queueRetries++;
              await retryAgnesQueue(this, message, 3);
              continue;
            }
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
            throw new Error(`Agnes 视频任务提交失败（HTTP ${response.status}）：${message}`);
          }

          const created = await response.json() as Record<string, unknown>;
          const id = String(created.video_id ?? created.id ?? created.task_id ?? "").trim();
          if (!id) throw new Error("Agnes 视频接口未返回 video_id");
          videoId = id;
          activeLease = lease;
          keepLease = true;
          break;
        } finally {
          if (!keepLease) lease.release();
        }
      }

      if (!activeLease || !videoId) {
        throw new Error(`Agnes 生视频失败：所有可用 API Key 均不可用、限流或额度耗尽（最后错误：${lastError}）`);
      }

      await this.saveTaskData?.({
        videoId,
        model: "agnes-video-2.5-flash",
        keyId: activeLease.keyId,
      });

      return await pollAgnesVideo(this, origin, videoId, "agnes-video-2.5-flash", activeLease.key);
    } finally {
      activeLease?.release();
    }
  },

  async resumeTask(this: Context, data: Record<string, unknown>): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    const videoId = typeof data?.videoId === "string" ? data.videoId.trim() : "";
    const model = typeof data?.model === "string" && data.model.trim() ? data.model.trim() : "agnes-video-2.5-flash";
    const keyId = typeof data?.keyId === "string" ? data.keyId.trim() : "";
    if (!videoId) throw new Error("Agnes 任务恢复数据缺少 videoId");

    const keys = collectKeys(this.config);
    if (!keys.length) throw new Error("请先在媒体模型设置中配置 Agnes API Key");

    const lease = (keyId ? acquireLeaseById(this, "video", keys, keyId) : null) ?? acquireLease(this, "video", keys, []);
    if (!lease) throw new Error("未找到创建该 Agnes 视频任务对应的 API Key，请检查密钥配置");

    const { origin } = normalizeBaseUrl(this.config.baseUrl);
    try {
      return await pollAgnesVideo(this, origin, videoId, model, lease.key);
    } finally {
      lease.release();
    }
  },
};
