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
      resumeTask?(data: Record<string, unknown>): Promise<MediaAsset[]>;
    };
  };
};

function mapMusePrompt(prompt: string, { referenceOrder, firstFrame, lastFrame }: VideoRequest): string {
  if (!referenceOrder?.length) return prompt.replace(/\{\{\s*ref\s*(\d+)\s*\}\}/gi, "reference $1");
  const frameCount = Number(!!firstFrame) + Number(!!lastFrame);
  return prompt.replace(/\{\{ref (\d+)\}\}/g, (match, rawIndex: string) => {
    const target = referenceOrder[Number(rawIndex) - 1];
    if (!target) return match;
    if (target.type === "image") return `[Image ${frameCount + target.index + 1}]`;
    if (target.type === "video") return `[Video ${target.index + 1}]`;
    if (target.type === "audio") return `[Audio ${target.index + 1}]`;
    if (target.type === "firstFrame") return "[Image 1]";
    if (target.type === "lastFrame") return firstFrame ? "[Image 2]" : "[Image 1]";
    return match;
  });
}

export default {
  id: "muse",
  label: "Muse",
  version: "3.2.2",
  readme: "内置 Muse (`muse.ai`) 生图与生视频引擎，不依赖外部 `muse2api` 服务。\n\n- **账号管理**：请打开左上角 **「设置 → Muse 账号」** 直接通过内置浏览器一键登录或导入 Cookie，支持多账号轮换、单账号代理、词元额度查询。\n- **Muse Image**（`muse-image`）：最多 10 张参考图。\n- **Muse Video 2**（`muse-video`）：支持文生视频、图生视频、首尾帧和混合参考。时长 4–30 秒（整秒，默认 10 秒），720p、24 fps、MP4（H.264 + AAC），支持 16:9、9:16、1:1、4:3、3:4、21:9。\n- **视频生成参考**：最多 20 张图片、5 段音频（合计不超过 128 MiB，人声建议每段 10–12 秒）、5 段视频（每段至少 4 秒，合计不超过 30 秒）。参考视频须为 MP4 或 MOV、24 fps、无旋转元数据，混合参考默认跟随首段视频画幅。若尺寸与目标不同，仅对上传副本等比缩放并居中补边，原素材保持不变。",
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
      label: "Muse Video 2",
      type: "video",
      mode: [
        "text",
        "singleImage",
        "endFrameOptional",
        ["imageReference:20", "videoReference:5", "audioReference:5"],
      ],
      audio: true,
      defaultDuration: 10,
      durationResolutionMap: [
        {
          duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
          resolution: ["720p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        },
      ],
    },
  ],

  async generateImage(this: Context, request: ImageRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.muse) throw new Error("当前运行环境不支持内置 Muse 引擎");
    const prompt = request.prompt?.trim().replace(/\{\{\s*ref\s*(\d+)\s*\}\}/gi, "reference image $1");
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
    if (request.firstFrame) images.push(request.firstFrame);
    if (request.lastFrame) images.push(request.lastFrame);
    images.push(...(request.images ?? []));
    const videos = request.videos ?? [];
    const audios = request.audios ?? [];
    if (images.length > 20) throw new Error("Muse Video 参考图最多支持 20 张（含首尾帧）");
    if (videos.length > 5) throw new Error("Muse Video 参考视频最多支持 5 段");
    if (audios.length > 5) throw new Error("Muse Video 参考音频最多支持 5 段");
    const duration = request.duration ?? 10;
    const aspectRatio = request.ratio?.trim() || "16:9";
    const resolution = request.resolution?.trim().toLowerCase() || "720p";
    if (!Number.isInteger(duration) || duration < 4 || duration > 30) throw new Error("Muse Video 时长须为 4–30 秒的整数");
    if (resolution !== "720p") throw new Error("Muse Video 仅支持 720p");
    if (!["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].includes(aspectRatio)) throw new Error("Muse Video 不支持该画幅比例");

    let extra = "";
    if (request.firstFrame && request.lastFrame) extra = "Use reference image 1 ([Image 1]) as the first frame and reference image 2 ([Image 2]) as the target last frame, transitioning smoothly.";
    else if (request.firstFrame) extra = "Use reference image 1 ([Image 1]) as the first frame of the video.";
    else if (request.lastFrame) extra = "Use reference image 1 ([Image 1]) as the target last frame of the video.";
    return this.tool.muse.generateVideo({
      prompt: mapMusePrompt(rawPrompt, request),
      duration,
      aspectRatio,
      resolution,
      extra: extra || undefined,
      images,
      videos,
      audios,
    });
  },

  async resumeTask(this: Context, data: Record<string, unknown>): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.muse?.resumeTask) throw new Error("当前运行环境不支持 Muse 原任务续取，请检查原会话，未重复提交");
    return this.tool.muse.resumeTask(data);
  },
};
