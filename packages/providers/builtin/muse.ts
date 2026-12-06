type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

type MediaAsset =
  | { mediaType: "image" | "video" | "audio"; type: "url"; url: string; mimeType?: string }
  | { mediaType: "image" | "video" | "audio"; type: "base64"; data: string; mimeType: string }
  | { mediaType: "image" | "video" | "audio"; type: "binary"; data: Uint8Array; mimeType: string };

type ReferenceOrderItem =
  | { type: "image" | "video" | "audio"; index: number }
  | { type: "firstFrame" | "lastFrame" | "text" };

type ImageRequest = {
  model: string;
  prompt: string;
  images?: MediaInput[];
  ratio?: string;
  size?: string;
};

type VideoRequest = {
  model: string;
  prompt: string;
  images?: MediaInput[];
  videos?: MediaInput[];
  audios?: MediaInput[];
  firstFrame?: MediaInput;
  lastFrame?: MediaInput;
  duration?: number;
  ratio?: string;
  resolution?: string;
  referenceOrder?: ReferenceOrderItem[];
};

type Context = {
  signal?: AbortSignal;
  tool: {
    muse?: {
      generateImage(params: {
        prompt: string;
        aspectRatio?: string;
        images?: MediaInput[];
      }): Promise<MediaAsset[]>;
      generateVideo(params: {
        prompt: string;
        duration?: number;
        aspectRatio?: string;
        resolution?: string;
        extra?: string;
        images?: MediaInput[];
        videos?: MediaInput[];
        audios?: MediaInput[];
      }): Promise<MediaAsset[]>;
    };
  };
};

function mapMusePrompt(prompt: string, referenceOrder: ReferenceOrderItem[] | undefined): string {
  if (!referenceOrder?.length) return prompt;
  return prompt.replace(/\{\{ref (\d+)\}\}/g, (match, rawIndex: string) => {
    const target = referenceOrder[Number(rawIndex) - 1];
    if (!target) return match;
    if (target.type === "image") return `[图${target.index + 1}]`;
    if (target.type === "video") return `[视频${target.index + 1}]`;
    if (target.type === "audio") return `[音频${target.index + 1}]`;
    if (target.type === "firstFrame") return "[图1]";
    if (target.type === "lastFrame") return "[图2]";
    return match;
  });
}

export default {
  id: "muse",
  label: "Muse (内置)",
  version: "3.0.0",
  readme: "内置 Muse (`muse.ai`) 生图与生视频引擎，不依赖外部 `muse2api` 服务。\n\n- **账号管理**：请打开左上角 **「设置 → Muse 账号」** 直接通过内置浏览器一键登录或导入 Cookie，支持多账号轮换、单账号代理、额度查询与自动保活。\n- **支持能力**：生图（`muse-image`，最多 10 张参考图）与生视频（`muse-video`，支持文生视频、图生视频、首尾帧及最多 10 张图片参考；不支持视频或音频参考）。",
  rules: [],
  models: [
    {
      id: "muse-image",
      label: "Muse Image",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:10"]],
      imageSizes: ["auto"],
      imageRatios: ["1:1", "16:9", "9:16", "4:3", "3:4"],
    },
    {
      id: "muse-video",
      label: "Muse Video",
      type: "video",
      mode: [
        "text",
        "singleImage",
        "endFrameOptional",
        ["imageReference:10"],
      ],
      audio: true,
      durationResolutionMap: [
        {
          duration: [5, 6, 8, 10],
          resolution: ["720p", "1080p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        },
      ],
    },
  ],

  async generateImage(this: Context, request: ImageRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.muse) throw new Error("当前运行环境不支持内置 Muse 引擎");
    const prompt = request.prompt?.trim();
    if (!prompt) throw new Error("请输入图片生成提示词");
    const images = request.images ?? [];
    if (images.length > 10) throw new Error("Muse 参考图最多支持 10 张");
    const aspectRatio = request.ratio?.trim() || (request.size && request.size !== "auto" ? request.size.trim() : undefined);
    return this.tool.muse.generateImage({ prompt, aspectRatio, images });
  },

  async generateVideo(this: Context, request: VideoRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.muse) throw new Error("当前运行环境不支持内置 Muse 引擎");
    const rawPrompt = request.prompt?.trim();
    if (!rawPrompt) throw new Error("请输入视频生成提示词");

    const images: MediaInput[] = [];
    let extra = "";
    if (request.firstFrame || request.lastFrame) {
      if (request.firstFrame) images.push(request.firstFrame);
      if (request.lastFrame) images.push(request.lastFrame);
      if (request.firstFrame && request.lastFrame) {
        extra = "以第 1 张参考图作为首帧画面，第 2 张参考图作为尾帧目标画面平滑过渡";
      } else if (request.lastFrame) {
        extra = "以参考图作为视频尾帧目标画面";
      }
    } else if (request.images?.length) {
      images.push(...request.images);
    }
    const videos = request.videos ?? [];
    const audios = request.audios ?? [];
    // Muse 引擎按图片参考提交；不把视频/音频参考悄悄映射成文字，避免用户误以为模型支持这些输入。
    if (videos.length || audios.length) throw new Error("Muse Video 不支持视频或音频参考，请改用支持相应参考的视频模型");
    const totalRefs = images.length;
    if (totalRefs > 10) throw new Error(`Muse 参考素材总数最多支持 10 个（当前 ${totalRefs} 个）`);

    const prompt = mapMusePrompt(rawPrompt, request.referenceOrder);
    return this.tool.muse.generateVideo({
      prompt,
      duration: Math.round(request.duration ?? 6),
      aspectRatio: request.ratio?.trim() || undefined,
      resolution: request.resolution?.trim() || undefined,
      extra: extra || undefined,
      images,
      videos,
      audios,
    });
  },
};
