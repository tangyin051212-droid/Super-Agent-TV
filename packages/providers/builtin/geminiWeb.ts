type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };
type MediaAsset = { mediaType: "image" | "video" | "audio"; type: "url" | "base64" | "binary"; data?: Uint8Array | string; url?: string; mimeType: string; name?: string };
type ImageRequest = { model: string; prompt: string; images?: MediaInput[]; ratio?: string };
type VideoRequest = { model: string; prompt: string; images?: MediaInput[]; videos?: MediaInput[]; duration?: number; ratio?: string };
type ProgressEvent = { stage: "preparing" | "submitting" | "queued" | "generating" | "downloading" | "saving"; percent?: number; exact?: boolean; message?: string };
type Context = {
  signal?: AbortSignal;
  reportProgress?: (progress: ProgressEvent) => void;
  tool: {
    gemini?: {
      generateImage(params: { prompt: string; ratio?: string; images?: MediaInput[]; signal?: AbortSignal }): Promise<MediaAsset[]>;
      generateVideo(params: { prompt: string; duration?: number; ratio?: string; images?: MediaInput[]; videos?: MediaInput[]; signal?: AbortSignal }): Promise<MediaAsset[]>;
      generateAudio(params: { prompt: string; images?: MediaInput[]; videos?: MediaInput[]; audios?: MediaInput[]; duration?: "short" | "full" }): Promise<MediaAsset[]>;
    };
  };
};

function translateGenreHint(genre: string): string {
  const map: Record<string, string> = {
    "电影配乐": "cinematic score", "流行": "pop", "摇滚": "rock", "爵士": "jazz",
    "电子": "electronic", "古典": "classical", "民谣": "folk", "嘻哈": "hip-hop",
    "说唱": "rap", "国风": "Chinese traditional style", "古风": "ancient Chinese style",
    "氛围": "ambient", "轻音乐": "light music", "钢琴": "piano", "弦乐": "strings",
  };
  let out = genre;
  for (const [zh, en] of Object.entries(map)) {
    if (out.includes(zh)) out = out.replaceAll(zh, en);
  }
  return out;
}

export default {
  id: "geminiWeb",
  label: "Gemini 网页版",
  version: "0.3.2",
  readme: "使用用户自己的 Gemini 网页账号和额度，全程在后台无头浏览器中静默执行，不在前端显示或创建任务。\n\n- 当前 Pro 账号实测：用量页提供当前五小时周期与每周限额，两者以动态百分比和重置时间显示。\n- 生图：最多 10 张图片参考，页面支持图片多选。\n- 生视频：支持文生视频、图片与视频参考，官方页面允许 1 个视频和最多 5 张图片，Pro 单条 3–10 秒，Ultra 最长 15 秒。\n- 生音乐：Gemini 网页端提供 Lyria 音乐生成，支持文本、图片和视频作为上下文。AI Ultra 才支持上传音频作为音乐参考。短曲约 1 分钟，完整曲约 2–3 分钟。",
  rules: [],
  models: [
    { id: "gemini-web-image", label: "Gemini Image（Nano Banana）", type: "image", mode: ["text", ["imageReference:10"]], imageRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "auto"] },
    { id: "gemini-web-video", label: "Gemini Video（Omni）", type: "video", mode: ["text", ["imageReference:5", "videoReference:1"]], audio: true, defaultDuration: 10, durationResolutionMap: [{ duration: [3, 4, 5, 6, 7, 8, 9, 10], resolution: ["auto"], ratio: ["16:9", "9:16"] }] },
    {
      id: "gemini-web-music", label: "Gemini Music（Lyria）", type: "audio", mode: ["text", ["imageReference:10", "videoReference:1"]], audio: true,
      rules: [
        { type: "select", field: "duration", title: "音乐长度", value: "short", options: [{ label: "短曲（约 1 分钟）", value: "short" }, { label: "完整曲（约 2–3 分钟）", value: "full" }] },
        { type: "select", field: "vocals", title: "人声", value: "auto", options: [{ label: "自动", value: "auto" }, { label: "纯音乐", value: "instrumental" }, { label: "包含人声", value: "vocal" }] },
        { type: "input", field: "genre", title: "流派", value: "", props: { placeholder: "例如：lo-fi、电影配乐、爵士" }, effect: { required: false } },
      ],
    },
  ],
  async generateImage(this: Context, request: ImageRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.gemini) throw new Error("当前运行环境不支持内置 Gemini 网页引擎");
    if (!request.prompt?.trim()) throw new Error("请输入图片生成提示词");
    if ((request.images?.length ?? 0) > 10) throw new Error("Gemini 生图最多支持 10 张参考图");
    const prompt = request.prompt.trim().replace(/\{\{\s*ref\s*(\d+)\s*\}\}/gi, "reference image $1").replace(/参考图\s*(\d+)/g, "reference image $1").replace(/参考\s*(\d+)/g, "reference $1");
    return this.tool.gemini.generateImage({ prompt, ratio: request.ratio, images: request.images, signal: this.signal });
  },
  async generateVideo(this: Context, request: VideoRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.gemini) throw new Error("当前运行环境不支持内置 Gemini 网页引擎");
    if (!request.prompt?.trim()) throw new Error("请输入视频生成提示词");
    if ((request.images?.length ?? 0) > 5) throw new Error("Gemini 生视频最多支持 5 张参考图");
    if ((request.videos?.length ?? 0) > 1) throw new Error("Gemini 生视频最多支持 1 个参考视频");
    const duration = request.duration ?? 10;
    if (!Number.isInteger(duration) || duration < 3 || duration > 10) throw new Error("Gemini Pro 生视频时长须为 3–10 秒，Ultra 账号可在页面能力探测后使用 15 秒");
    const prompt = request.prompt.trim().replace(/\{\{\s*ref\s*(\d+)\s*\}\}/gi, "reference $1").replace(/参考图\s*(\d+)/g, "reference image $1").replace(/参考\s*(\d+)/g, "reference $1");
    return this.tool.gemini.generateVideo({ prompt, duration, ratio: request.ratio, images: request.images, videos: request.videos, signal: this.signal });
  },
  async generateAudio(this: Context, request: { model: string; prompt?: string; text?: string; images?: MediaInput[]; videos?: MediaInput[]; audios?: MediaInput[]; duration?: string; other?: Record<string, unknown> }): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.gemini) throw new Error("当前运行环境不支持内置 Gemini 网页引擎");
    const prompt = request.prompt?.trim() || request.text?.trim();
    if (!prompt) throw new Error("请输入音乐生成提示词");
    const duration = request.other?.duration === "full" || request.duration === "full" ? "full" : "short";
    const vocals = request.other?.vocals === "instrumental" || request.other?.vocals === "vocal" ? request.other.vocals : undefined;
    const rawGenre = typeof request.other?.genre === "string" ? request.other.genre.trim().slice(0, 160) : "";
    const genre = rawGenre ? translateGenreHint(rawGenre) : "";
    const details = [
      duration === "full" ? "full-length track (about 2-3 minutes)" : "short track (about 1 minute)",
      vocals === "instrumental" ? "instrumental only, no vocals" : vocals === "vocal" ? "with suitable vocals" : "",
      genre ? `genre: ${genre}` : "",
    ].filter(Boolean).join(", ");
    return this.tool.gemini.generateAudio({
      prompt: `${prompt}\nStyle and format: ${details}.`,
      images: request.images,
      videos: request.videos,
      audios: request.audios,
      duration,
    });
  },
};
