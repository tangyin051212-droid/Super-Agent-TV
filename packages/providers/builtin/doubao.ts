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
  n?: number;
  ratio?: string;
  size?: string;
};

type VideoRequest = {
  model: string;
  prompt: string;
  images?: MediaInput[];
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
    doubao?: {
      generateImage(params: {
        model: string;
        prompt: string;
        ratio?: string;
        n?: number;
        images?: MediaInput[];
      }): Promise<MediaAsset[]>;
      generateVideo(params: {
        model: string;
        prompt: string;
        ratio?: string;
        duration?: number;
        resolution?: string;
        images?: MediaInput[];
        extra?: string;
      }): Promise<MediaAsset[]>;
    };
  };
};

const imageModelNames: Record<string, string> = {
  "seedream-5.5": "Seedream 5.5",
  "seedream-5.0-pro": "Seedream 5.0 Pro",
  "seedream-5.0-flash": "Seedream 5.0 Flash",
  "seedream-4.5": "Seedream 4.5",
  "seedream-4.0": "Seedream 4.0",
  "seedream-3.0": "Seedream 3.0",
};

const videoModelNames: Record<string, string> = {
  "seedance-2.5": "Seedance 2.5",
  "seedance-2.5-flash": "Seedance 2.5 Flash",
  "seedance-2.0": "Seedance 2.0",
  "seedance-2.0-fast": "Seedance 2.0 Fast",
  "seedance-2.0-mini": "Seedance 2.0 Mini",
};

/** 需要订阅（VIP）账号才能使用的视频模型；引擎按账号订阅等级分层派发。 */
const vipVideoModels = new Set(["seedance-2.5", "seedance-2.5-flash", "seedance-2.0"]);
void vipVideoModels;

function mapDoubaoPrompt(prompt: string, referenceOrder: ReferenceOrderItem[] | undefined): string {
  if (!referenceOrder?.length) return prompt;
  return prompt.replace(/\{\{ref (\d+)\}\}/g, (match, rawIndex: string) => {
    const target = referenceOrder[Number(rawIndex) - 1];
    if (!target) return match;
    if (target.type === "image") return `图${target.index + 1}`;
    if (target.type === "firstFrame") return "首帧图";
    if (target.type === "lastFrame") return "尾帧图";
    return match;
  });
}

export default {
  id: "doubao",
  label: "豆包 / Dola (内置)",
  version: "1.0.0",
  readme: "内置 **豆包 (`doubao.com`) / Dola (`dola.com`)** 双平台生图与生视频引擎，不依赖任何外部桌面端进程。\n\n- **账号管理**：请打开左上角 **「设置 → 豆包 / Dola 账号」** 直接通过内置浏览器扫码/网页登录或导入 Cookie，支持多账号加权轮换、单账号代理、健康检测、冷却/额度熔断与一键打开过人机验证。\n- **订阅分层**：在账号卡片上可把已开通订阅的账号标记为 **VIP**；`Seedance 2.5 / 2.5 Flash / 2.0` 等订阅模型只会派发给 VIP 账号，免费账号不参与，页面检测时也会自动识别订阅状态。\n- **生图模型**：`Seedream 5.5 / 5.0 Pro / 5.0 Flash / 4.5 / 4.0 / 3.0·豆包/dola`（支持文生图与最多 12 张参考图生图）。\n- **生视频模型**：`Seedance 2.5`（10–30 秒）、`Seedance 2.5 Flash`、`Seedance 2.0`（订阅）、`Seedance 2.0 Fast`、`Seedance 2.0 Mini`（免费，4–15 秒），支持文生视频、图生视频、首尾帧、最多 12 张参考图及无水印原画 MP4 自动解析。",
  rules: [],
  models: [
    {
      id: "seedream-5.5",
      label: "Seedream 5.5·豆包/dola",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedream-5.0-pro",
      label: "Seedream 5.0 Pro·豆包/dola",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedream-5.0-flash",
      label: "Seedream 5.0 Flash·豆包/dola",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedream-4.5",
      label: "Seedream 4.5·豆包/dola",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedream-4.0",
      label: "Seedream 4.0·豆包/dola",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedream-3.0",
      label: "Seedream 3.0·豆包/dola",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedance-2.5",
      label: "Seedance 2.5·豆包/dola（订阅）",
      type: "video",
      mode: ["text", "singleImage", "endFrameOptional", ["imageReference:12"]],
      durationResolutionMap: [
        {
          // Seedance 2.5 最长 30 秒，最短 10 秒（<10 秒由引擎自动切到 Seedance 2.0 Fast）。
          duration: [10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 25, 26, 28, 30],
          resolution: ["720p", "1080p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        },
      ],
    },
    {
      id: "seedance-2.5-flash",
      label: "Seedance 2.5 Flash·豆包/dola（订阅）",
      type: "video",
      mode: ["text", "singleImage", "endFrameOptional", ["imageReference:12"]],
      durationResolutionMap: [
        {
          duration: [10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 25, 26, 28, 30],
          resolution: ["720p", "1080p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        },
      ],
    },
    {
      id: "seedance-2.0",
      label: "Seedance 2.0·豆包/dola（订阅）",
      type: "video",
      mode: ["text", "singleImage", "endFrameOptional", ["imageReference:12"]],
      durationResolutionMap: [
        {
          duration: [4, 5, 6, 8, 10, 12, 15],
          resolution: ["720p", "1080p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        },
      ],
    },
    {
      id: "seedance-2.0-fast",
      label: "Seedance 2.0 Fast·豆包/dola",
      type: "video",
      mode: ["text", "singleImage", "endFrameOptional", ["imageReference:12"]],
      durationResolutionMap: [
        {
          duration: [4, 5, 6, 8, 10, 12, 15],
          resolution: ["720p", "1080p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        },
      ],
    },
    {
      id: "seedance-2.0-mini",
      label: "Seedance 2.0 Mini·豆包/dola",
      type: "video",
      mode: ["text", "singleImage", "endFrameOptional", ["imageReference:12"]],
      durationResolutionMap: [
        {
          duration: [4, 5, 6, 8, 10, 12, 15],
          resolution: ["720p", "1080p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        },
      ],
    },
  ],

  async generateImage(this: Context, request: ImageRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.doubao) throw new Error("当前运行环境不支持内置豆包 / Dola 引擎");
    const prompt = request.prompt?.trim();
    if (!prompt) throw new Error("请输入图片生成提示词");
    const images = request.images ?? [];
    if (images.length > 12) throw new Error("豆包 / Dola 参考图最多支持 12 张");
    const model = imageModelNames[request.model] ?? "Seedream 4.5";
    const ratio = request.ratio?.trim() || "1:1";
    const n = Math.max(1, Math.min(4, Math.round(request.n ?? 1)));
    return this.tool.doubao.generateImage({ model, prompt, ratio, n, images });
  },

  async generateVideo(this: Context, request: VideoRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.doubao) throw new Error("当前运行环境不支持内置豆包 / Dola 引擎");
    const rawPrompt = request.prompt?.trim();
    if (!rawPrompt) throw new Error("请输入视频生成提示词");

    const images: MediaInput[] = [];
    let extra = "";
    if (request.firstFrame || request.lastFrame) {
      if (request.firstFrame) images.push(request.firstFrame);
      if (request.lastFrame) images.push(request.lastFrame);
      if (request.firstFrame && request.lastFrame) {
        extra = "以第 1 张参考图作为首帧画面，第 2 张参考图作为尾帧目标画面自然过渡";
      } else if (request.lastFrame) {
        extra = "以参考图作为视频尾帧目标画面";
      }
    } else if (request.images?.length) {
      images.push(...request.images);
    }
    if (images.length > 12) throw new Error(`豆包 / Dola 视频参考图最多支持 12 张（当前 ${images.length} 张）`);

    const model = videoModelNames[request.model] ?? "Seedance 2.0";
    const prompt = mapDoubaoPrompt(rawPrompt, request.referenceOrder);
    return this.tool.doubao.generateVideo({
      model,
      prompt,
      ratio: request.ratio?.trim() || "16:9",
      duration: Math.round(request.duration ?? 5),
      resolution: request.resolution?.trim() || undefined,
      images,
      extra: extra || undefined,
    });
  },
};
