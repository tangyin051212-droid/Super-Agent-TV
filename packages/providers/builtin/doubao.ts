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

type PriceRequest = {
  type: "image" | "video" | "audio";
  model: string;
  duration?: number;
  resolution?: string;
};

type Context = {
  signal?: AbortSignal;
  tool: {
    doubao?: {
      generateImage(params: {
        model: string;
        modelId?: string;
        platform?: "doubao" | "dola";
        prompt: string;
        ratio?: string;
        n?: number;
        images?: MediaInput[];
      }): Promise<MediaAsset[]>;
      generateVideo(params: {
        model: string;
        modelId?: string;
        platform?: "doubao" | "dola";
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
  "seedream-3.0": "Seedream 4.0",
  "seedream-5.0-pro-dola": "Seedream 5.0 Pro",
  "seedream-4.5-dola": "Seedream 4.5",
};

const videoModelNames: Record<string, string> = {
  "seedance-2.5": "Seedance 2.5",
  "seedance-2.5-flash": "Seedance 2.5 Flash",
  "seedance-2.0": "Seedance 2.0",
  "seedance-2.0-fast": "Seedance 2.0 Fast",
  "seedance-2.0-mini": "Seedance 2.0 Mini",
  "seedance-2.0-fast-dola": "Dreamina Seedance 2.0 Fast",
  "seedance-1.0-dola": "Dreamina Seedance 1.0",
};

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

function resolvePlatform(modelId: string): "doubao" | "dola" {
  return modelId.endsWith("-dola") ? "dola" : "doubao";
}

export default {
  id: "doubao",
  label: "豆包 / Dola (内置)",
  version: "1.1.0",
  readme: "内置 **豆包 (`doubao.com`) / Dola (`dola.com`)** 双平台生图与生视频引擎，不依赖任何外部桌面端进程。\n\n- **自动订阅识别与双池分级**：登录或重新校验时自动识别豆包套餐档位（高级/加强/标准/工作体验/免费）与官方剩余额度，图片池与视频池独立实行 **A / B / C 三级调度**；免费可用模型按 **免费号 A → 免费号 B → 付费号 A → 付费号 B** 派单，C 级池子当日完全跳过并于次日北京时间 00:00 自动重置回 A 级。\n- **故障自动换号与提醒**：任一账号额度耗尽强制降为 C 级，或遇到人机验证/登录失效/平台异常时，画布自动弹出提示并无缝切换其他可用账号继续完成任务。\n- **豆包图片**：`Seedream 5.5 / 5.0 Pro (VIP) / 5.0 Flash / 4.5 / 4.0`；**Dola 图片（免费）**：`Seedream 5.0 Pro · Dola / 4.5 · Dola`。\n- **豆包视频**：`Seedance 2.5 (VIP, 4–30s, 720p/1080p) / 2.5 Flash (VIP, 4–30s) / 2.0 (VIP, 4–15s) / 2.0 Fast (4–15s) / 2.0 Mini (4–15s)`；**Dola 视频（免费，4–10s）**：`Dreamina Seedance 2.0 Fast · Dola / 1.0 · Dola`。",
  rules: [],
  models: [
    {
      id: "seedream-5.5",
      label: "Seedream 5.5（豆包）",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedream-5.0-pro",
      label: "Seedream 5.0 Pro（豆包VIP）",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedream-5.0-flash",
      label: "Seedream 5.0 Flash（豆包）",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedream-4.5",
      label: "Seedream 4.5（豆包）",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedream-4.0",
      label: "Seedream 4.0（豆包）",
      type: "image",
      legacyModelIds: ["seedream-3.0"],
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedream-5.0-pro-dola",
      label: "Seedream 5.0 Pro · Dola（免费）",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedream-4.5-dola",
      label: "Seedream 4.5 · Dola（免费）",
      type: "image",
      mode: ["text", "singleImage", ["imageReference:12"]],
      imageSizes: ["2K"],
      imageRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
    },
    {
      id: "seedance-2.5",
      label: "Seedance 2.5（豆包VIP）",
      type: "video",
      mode: ["text", "singleImage", "endFrameOptional", ["imageReference:12"]],
      durationResolutionMap: [
        {
          duration: [4, 5, 6, 8, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 25, 26, 28, 30],
          resolution: ["720p", "1080p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        },
      ],
    },
    {
      id: "seedance-2.5-flash",
      label: "Seedance 2.5 Flash（豆包VIP）",
      type: "video",
      mode: ["text", "singleImage", "endFrameOptional", ["imageReference:12"]],
      durationResolutionMap: [
        {
          duration: [4, 5, 6, 8, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 25, 26, 28, 30],
          resolution: ["720p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        },
      ],
    },
    {
      id: "seedance-2.0",
      label: "Seedance 2.0（豆包VIP）",
      type: "video",
      mode: ["text", "singleImage", "endFrameOptional", ["imageReference:12"]],
      durationResolutionMap: [
        {
          duration: [4, 5, 6, 8, 10, 12, 15],
          resolution: ["720p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        },
      ],
    },
    {
      id: "seedance-2.0-fast",
      label: "Seedance 2.0 Fast（豆包）",
      type: "video",
      mode: ["text", "singleImage", "endFrameOptional", ["imageReference:12"]],
      durationResolutionMap: [
        {
          duration: [4, 5, 6, 8, 10, 12, 15],
          resolution: ["720p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        },
      ],
    },
    {
      id: "seedance-2.0-mini",
      label: "Seedance 2.0 Mini（豆包）",
      type: "video",
      mode: ["text", "singleImage", "endFrameOptional", ["imageReference:12"]],
      durationResolutionMap: [
        {
          duration: [4, 5, 6, 8, 10, 12, 15],
          resolution: ["720p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        },
      ],
    },
    {
      id: "seedance-2.0-fast-dola",
      label: "Dreamina Seedance 2.0 Fast · Dola（免费）",
      type: "video",
      mode: ["text", "singleImage", "endFrameOptional", ["imageReference:12"]],
      durationResolutionMap: [
        {
          duration: [4, 5, 6, 7, 8, 9, 10],
          resolution: ["720p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        },
      ],
    },
    {
      id: "seedance-1.0-dola",
      label: "Dreamina Seedance 1.0 · Dola（免费）",
      type: "video",
      mode: ["text", "singleImage", "endFrameOptional", ["imageReference:12"]],
      durationResolutionMap: [
        {
          duration: [4, 5, 6, 7, 8, 9, 10],
          resolution: ["720p"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        },
      ],
    },
  ],

  async getPrice(request: PriceRequest): Promise<{ price: string; tips: string } | null> {
    const id = (request.model ?? "").trim().toLowerCase();
    if (request.type === "image") {
      const imagePoints: Record<string, { pts: number; note: string }> = {
        "seedream-5.5": { pts: 2, note: "豆包免费与付费账号均可用，单次计 2 额度点（图片池独立统计）。" },
        "seedream-5.0-pro": { pts: 4, note: "豆包付费 VIP 专属模型，官方 4 倍消耗，单次计 4 额度点。" },
        "seedream-5.0-flash": { pts: 1.5, note: "豆包免费与付费账号均可用，单次计 1.5 额度点。" },
        "seedream-4.5": { pts: 1, note: "豆包基准生图模型，单次计 1 额度点。" },
        "seedream-4.0": { pts: 1, note: "豆包兼容生图模型，单次计 1 额度点。" },
        "seedream-3.0": { pts: 1, note: "已自动映射至 Seedream 4.0，单次计 1 额度点。" },
        "seedream-5.0-pro-dola": { pts: 4, note: "Dola 免费可用，官方 4 倍消耗，单次计 4 额度点（仅派发给 Dola 账号）。" },
        "seedream-4.5-dola": { pts: 1, note: "Dola 免费基准生图模型，单次计 1 额度点（仅派发给 Dola 账号）。" },
      };
      const entry = imagePoints[id] ?? { pts: 1, note: "仅扣减账号图片池内部额度点，不产生钱包余额费用。" };
      return {
        price: `消耗 ${entry.pts} 额度点`,
        tips: entry.note,
      };
    }

    if (request.type === "video") {
      const duration = Math.max(4, Math.round(request.duration ?? 5));
      const is1080p = /1080/i.test(request.resolution ?? "");
      let rate = 1;
      let note = "豆包免费与付费账号均可用（按 免费A → 免费B → 付费A → 付费B 调度）。";
      if (id === "seedance-2.5") {
        rate = is1080p ? 9 : 5;
        note = is1080p
          ? "豆包 VIP 专属，5× 模型倍率 × 1.8× 1080P 倍率 = 9 点/秒。"
          : "豆包 VIP 专属，5× 模型倍率（720P）= 5 点/秒。";
      } else if (id === "seedance-2.5-flash") {
        rate = 2;
        note = "豆包 VIP 专属，2× 模型倍率（720P）= 2 点/秒，支持最长 30 秒。";
      } else if (id === "seedance-2.0") {
        rate = 2;
        note = "豆包 VIP 专属，2× 模型倍率（720P）= 2 点/秒，支持最长 15 秒。";
      } else if (id === "seedance-2.0-fast") {
        rate = 1;
        note = "豆包免费与付费均可用，1× 基准倍率 = 1 点/秒，支持 4–15 秒。";
      } else if (id === "seedance-2.0-mini") {
        rate = 0.6;
        note = "豆包免费轻量模型，0.6× 倍率 = 0.6 点/秒，支持 4–15 秒。";
      } else if (id === "seedance-2.0-fast-dola") {
        rate = 1;
        note = "Dola 免费可用，1× 倍率 = 1 点/秒，仅支持 4–10 秒 720P。";
      } else if (id === "seedance-1.0-dola") {
        rate = 0.5;
        note = "Dola 免费轻量模型，0.5× 倍率 = 0.5 点/秒，仅支持 4–10 秒 720P。";
      }
      const totalPoints = Math.round(duration * rate * 100) / 100;
      return {
        price: `消耗 ${totalPoints} 额度点`,
        tips: `预计 ${duration} 秒 × ${rate} 点/秒 = ${totalPoints} 额度点。${note}仅扣减账号视频池额度点，不涉及钱包扣费。`,
      };
    }

    return null;
  },

  async generateImage(this: Context, request: ImageRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.doubao) throw new Error("当前运行环境不支持内置豆包 / Dola 引擎");
    const prompt = request.prompt?.trim();
    if (!prompt) throw new Error("请输入图片生成提示词");
    const images = request.images ?? [];
    if (images.length > 12) throw new Error("豆包 / Dola 参考图最多支持 12 张");
    const model = imageModelNames[request.model] ?? "Seedream 4.5";
    const platform = resolvePlatform(request.model);
    const ratio = request.ratio?.trim() || "1:1";
    const n = Math.max(1, Math.min(4, Math.round(request.n ?? 1)));
    return this.tool.doubao.generateImage({
      model,
      modelId: request.model,
      platform,
      prompt,
      ratio,
      n,
      images,
    });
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

    const model = videoModelNames[request.model] ?? "Seedance 2.0 Fast";
    const platform = resolvePlatform(request.model);
    const maxDuration = platform === "dola" ? 10 : request.model.startsWith("seedance-2.5") ? 30 : 15;
    const duration = Math.min(maxDuration, Math.max(4, Math.round(request.duration ?? 5)));
    const resolution = request.model === "seedance-2.5" ? (request.resolution?.trim() || "720p") : "720p";
    const prompt = mapDoubaoPrompt(rawPrompt, request.referenceOrder);
    return this.tool.doubao.generateVideo({
      model,
      modelId: request.model,
      platform,
      prompt,
      ratio: request.ratio?.trim() || "16:9",
      duration,
      resolution,
      images,
      extra: extra || undefined,
    });
  },
};
