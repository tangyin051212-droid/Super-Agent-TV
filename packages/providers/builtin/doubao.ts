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
  videos?: MediaInput[];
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
  ratio?: string;
};

type Context = {
  signal?: AbortSignal;
  tool: {
    doubao?: {
      resumeTask?(data: Record<string, unknown>): Promise<MediaAsset[]>;
      generateMusic?(params: { model?: string; modelId?: string; platform?: "doubao" | "dola"; prompt: string }): Promise<MediaAsset[]>;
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
  "seedream-5.5-dola": "Seedream 5.5",
  "seedream-4.5-dola": "Seedream 4.5",
};

const videoModelNames: Record<string, string> = {
  "seedance-2.6": "Seedance 2.6",
  "seedance-2.6-flash": "Seedance 2.6 Flash",
  "seedance-2.5": "Seedance 2.5",
  "seedance-2.5-flash": "Seedance 2.5 Flash",
  "seedance-2.0": "Seedance 2.0",
  "seedance-2.0-fast": "Seedance 2.0 Fast",
  "seedance-2.0-mini": "Seedance 2.0 Mini",
  "seedance-2.0-fast-dola": "Dreamina Seedance 2.0 Fast",
  "seedance-1.0-dola": "Dreamina Seedance 1.0",
};

function mapDoubaoPrompt(prompt: string, referenceOrder: ReferenceOrderItem[] | undefined, imageOffset = 0): string {
  let out = prompt;
  if (referenceOrder?.length) {
    out = out.replace(/\{\{\s*ref\s*(\d+)\s*\}\}/gi, (match, rawIndex: string) => {
      const target = referenceOrder[Number(rawIndex) - 1];
      if (!target) return match;
      if (target.type === "image") return `reference image ${target.index + 1 + imageOffset}`;
      if (target.type === "video") return `reference video ${target.index + 1}`;
      if (target.type === "audio") return `reference audio ${target.index + 1}`;
      if (target.type === "firstFrame") return "the first frame image";
      if (target.type === "lastFrame") return "the last frame image";
      if (target.type === "text") return `reference ${Number(rawIndex)}`;
      return match;
    });
  }
  // 无 referenceOrder 时把 {{ref N}} 统一转换为英文 reference N（供 Muse/Gemini/ChatGPT/Doubao 生图与工具指令通用）
  out = out.replace(/\{\{\s*ref\s*(\d+)\s*\}\}/gi, (_m, n: string) => `reference ${n}`);
  out = out.replace(/参考图\s*(\d+)/g, "reference image $1").replace(/参考\s*(\d+)/g, "reference $1");
  return out;
}

function resolvePlatform(modelId: string): "doubao" | "dola" {
  return modelId.endsWith("-dola") ? "dola" : "doubao";
}

function roundPoints(value: number): number {
  return Math.round(value * 100) / 100;
}

const doubaoRatios = ["auto", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];

export default {
  id: "doubao",
  label: "豆包 / Dola",
  version: "1.6.3",
  readme: "内置 **豆包 (`doubao.com`) / Dola (`dola.com`)** 独立账号池引擎，生图、生视频、生音乐均在后台无头浏览器静默完成，不在前端显示或创建任务。\n\n- **账号分开管理**：豆包模型只调度「设置 → 豆包账号」中的账号；Dola 模型只调度「设置 → Dola 账号」中的账号，互不混用。\n- **豆包点数估算**：豆包已取消每日免费额度，生图/生视频均按官方额度点数扣减；节点展示「点数估算：约 X 点」（参考官方额度消耗明细实测：Seedream 4.5 为 6 点/张、5.5 为 12 点/张；Seedance 2.0 Mini 约 53.04 点/秒、2.0 Fast 84.62 点/秒），实际扣点以豆包官网额度消耗明细为准。\n- **无水印原图取回**：在取回阶段通过 `/im/chain/single` 与官方无水印接口获取 `image_ori_raw` / `cgen_wm0` 无损原图与原画视频，并自动归档后台新建的官方会话（只归档不删除，不污染网页会话列表）。\n- **参考图上限**：豆包视频最多 9 张，Dola 视频最多 10 张；生图最多 10 张。",
  rules: [],
  models: [
    {
      "id": "seedream-5.5",
      "label": "Seedream 5.5",
      "type": "image",
      "mode": [
        "text",
        "singleImage",
        [
          "imageReference:10"
        ]
      ],
      "imageSizes": [
        "2K"
      ],
      "imageRatios": [
        "auto",
        "1:1",
        "16:9",
        "9:16",
        "4:3",
        "3:4",
        "3:2",
        "2:3",
        "21:9",
        "9:21"
      ]
    },
    {
      "id": "seedream-5.0-pro",
      "label": "Seedream 5.0 Pro",
      "type": "image",
      "mode": [
        "text",
        "singleImage",
        [
          "imageReference:10"
        ]
      ],
      "imageSizes": [
        "2K"
      ],
      "imageRatios": [
        "auto",
        "1:1",
        "16:9",
        "9:16",
        "4:3",
        "3:4",
        "3:2",
        "2:3",
        "21:9",
        "9:21"
      ]
    },
    {
      "id": "seedream-5.0-flash",
      "label": "Seedream 5.0 Flash",
      "type": "image",
      "mode": [
        "text",
        "singleImage",
        [
          "imageReference:10"
        ]
      ],
      "imageSizes": [
        "2K"
      ],
      "imageRatios": [
        "auto",
        "1:1",
        "16:9",
        "9:16",
        "4:3",
        "3:4",
        "3:2",
        "2:3",
        "21:9",
        "9:21"
      ]
    },
    {
      "id": "seedream-4.5",
      "label": "Seedream 4.5",
      "type": "image",
      "mode": [
        "text",
        "singleImage",
        [
          "imageReference:10"
        ]
      ],
      "imageSizes": [
        "2K"
      ],
      "imageRatios": [
        "auto",
        "1:1",
        "16:9",
        "9:16",
        "4:3",
        "3:4",
        "3:2",
        "2:3",
        "21:9",
        "9:21"
      ]
    },
    {
      "id": "seedream-4.0",
      "label": "Seedream 4.0",
      "type": "image",
      "mode": [
        "text",
        "singleImage",
        [
          "imageReference:10"
        ]
      ],
      "imageSizes": [
        "2K"
      ],
      "imageRatios": [
        "auto",
        "1:1",
        "16:9",
        "9:16",
        "4:3",
        "3:4",
        "3:2",
        "2:3",
        "21:9",
        "9:21"
      ],
      "legacyModelIds": [
        "seedream-3.0"
      ]
    },
    {
      "id": "seedream-5.5-dola",
      "label": "Seedream 5.5 (Dola)",
      "type": "image",
      "mode": ["text", "singleImage", ["imageReference:10"]],
      "imageSizes": ["2K"],
      "imageRatios": [
        "auto",
        "1:1",
        "16:9",
        "9:16",
        "4:3",
        "3:4",
        "3:2",
        "2:3"
      ]
    },
    {
      "id": "seedream-5.0-pro-dola",
      "label": "Seedream 5.0 Pro (Dola)",
      "type": "image",
      "mode": ["text", "singleImage", ["imageReference:10"]],
      "imageSizes": ["2K"],
      "imageRatios": [
        "auto",
        "1:1",
        "16:9",
        "9:16",
        "4:3",
        "3:4",
        "3:2",
        "2:3"
      ]
    },
    {
      "id": "seedream-4.5-dola",
      "label": "Seedream 4.5 (Dola)",
      "type": "image",
      "mode": ["text", "singleImage", ["imageReference:10"]],
      "imageSizes": ["2K"],
      "imageRatios": [
        "auto",
        "1:1",
        "16:9",
        "9:16",
        "4:3",
        "3:4",
        "3:2",
        "2:3"
      ]
    },
    {
      "id": "seedance-2.6",
      "label": "Seedance 2.6",
      "type": "video",
      "mode": [
        "text",
        "singleImage",
        "endFrameOptional",
        [
          "imageReference:9"
        ]
      ],
      "durationResolutionMap": [
        {
          "duration": [
            4,
            5,
            6,
            7,
            8,
            9,
            10,
            11,
            12,
            13,
            14,
            15,
            16,
            17,
            18,
            19,
            20,
            21,
            22,
            23,
            24,
            25,
            26,
            27,
            28,
            29,
            30
          ],
          "resolution": [
            "720p",
            "1080p",
            "4k"
          ],
          "ratio": [
            "auto",
            "16:9",
            "9:16",
            "4:3",
            "3:4",
            "21:9",
            "1:1"
          ]
        }
      ]
    },
    {
      "id": "seedance-2.6-flash",
      "label": "Seedance 2.6 Flash",
      "type": "video",
      "mode": [
        "text",
        "singleImage",
        "endFrameOptional",
        [
          "imageReference:9"
        ]
      ],
      "durationResolutionMap": [
        {
          "duration": [
            4,
            5,
            6,
            7,
            8,
            9,
            10,
            11,
            12,
            13,
            14,
            15,
            16,
            17,
            18,
            19,
            20,
            21,
            22,
            23,
            24,
            25,
            26,
            27,
            28,
            29,
            30
          ],
          "resolution": [
            "720p",
            "1080p"
          ],
          "ratio": [
            "auto",
            "16:9",
            "9:16",
            "4:3",
            "3:4",
            "21:9",
            "1:1"
          ]
        }
      ]
    },
    {
      "id": "seedance-2.5",
      "label": "Seedance 2.5",
      "type": "video",
      "mode": [
        "text",
        "singleImage",
        "endFrameOptional",
        [
          "imageReference:9"
        ]
      ],
      "durationResolutionMap": [
        {
          "duration": [
            4,
            5,
            6,
            7,
            8,
            9,
            10,
            11,
            12,
            13,
            14,
            15,
            16,
            17,
            18,
            19,
            20,
            21,
            22,
            23,
            24,
            25,
            26,
            27,
            28,
            29,
            30
          ],
          "resolution": [
            "720p",
            "1080p"
          ],
          "ratio": [
            "auto",
            "16:9",
            "9:16",
            "4:3",
            "3:4",
            "21:9",
            "1:1"
          ]
        }
      ]
    },
    {
      "id": "seedance-2.5-flash",
      "label": "Seedance 2.5 Flash",
      "type": "video",
      "mode": [
        "text",
        "singleImage",
        "endFrameOptional",
        [
          "imageReference:9"
        ]
      ],
      "durationResolutionMap": [
        {
          "duration": [
            4,
            5,
            6,
            7,
            8,
            9,
            10,
            11,
            12,
            13,
            14,
            15,
            16,
            17,
            18,
            19,
            20,
            21,
            22,
            23,
            24,
            25,
            26,
            27,
            28,
            29,
            30
          ],
          "resolution": [
            "720p"
          ],
          "ratio": [
            "auto",
            "16:9",
            "9:16",
            "4:3",
            "3:4",
            "21:9",
            "1:1"
          ]
        }
      ]
    },
    {
      "id": "seedance-2.0",
      "label": "Seedance 2.0",
      "type": "video",
      "mode": [
        "text",
        "singleImage",
        "endFrameOptional",
        [
          "imageReference:9"
        ]
      ],
      "durationResolutionMap": [
        {
          "duration": [
            4,
            5,
            6,
            7,
            8,
            9,
            10,
            11,
            12,
            13,
            14,
            15
          ],
          "resolution": [
            "720p"
          ],
          "ratio": [
            "auto",
            "16:9",
            "9:16",
            "4:3",
            "3:4",
            "21:9",
            "1:1"
          ]
        }
      ]
    },
    {
      "id": "seedance-2.0-fast",
      "label": "Seedance 2.0 Fast",
      "type": "video",
      "mode": [
        "text",
        "singleImage",
        "endFrameOptional",
        [
          "imageReference:9"
        ]
      ],
      "durationResolutionMap": [
        {
          "duration": [
            4,
            5,
            6,
            7,
            8,
            9,
            10,
            11,
            12,
            13,
            14,
            15
          ],
          "resolution": [
            "720p"
          ],
          "ratio": [
            "auto",
            "16:9",
            "9:16",
            "4:3",
            "3:4",
            "21:9",
            "1:1"
          ]
        }
      ]
    },
    {
      "id": "seedance-2.0-mini",
      "label": "Seedance 2.0 Mini",
      "type": "video",
      "mode": [
        "text",
        "singleImage",
        "endFrameOptional",
        [
          "imageReference:9"
        ]
      ],
      "durationResolutionMap": [
        {
          "duration": [
            4,
            5,
            6,
            7,
            8,
            9,
            10,
            11,
            12,
            13,
            14,
            15
          ],
          "resolution": [
            "720p"
          ],
          "ratio": [
            "auto",
            "16:9",
            "9:16",
            "4:3",
            "3:4",
            "21:9",
            "1:1"
          ]
        }
      ]
    },
    {
      "id": "seedance-2.0-fast-dola",
      "label": "Dreamina Seedance 2.0 Fast (Dola)",
      "type": "video",
      "mode": [
        "text",
        "singleImage",
        "endFrameOptional",
        [
          "imageReference:10"
        ]
      ],
      "durationResolutionMap": [
        {
          "duration": [
            4,
            5,
            6,
            7,
            8,
            9,
            10
          ],
          "resolution": [
            "720p"
          ],
          "ratio": [
            "auto",
            "16:9",
            "9:16",
            "4:3",
            "3:4",
            "21:9",
            "1:1"
          ]
        }
      ]
    },
    {
      "id": "seedance-1.0-dola",
      "label": "Dreamina Seedance 1.0 (Dola)",
      "type": "video",
      "mode": [
        "text",
        "singleImage",
        "endFrameOptional",
        [
          "imageReference:10"
        ]
      ],
      "durationResolutionMap": [
        {
          "duration": [
            4,
            5,
            6,
            7,
            8,
            9,
            10
          ],
          "resolution": [
            "720p"
          ],
          "ratio": [
            "auto",
            "16:9",
            "9:16",
            "4:3",
            "3:4",
            "21:9",
            "1:1"
          ]
        }
      ]
    },
    {
      "id": "doubao-music",
      "label": "SeedMusic 音乐",
      "type": "audio",
      "mode": [
        "text"
      ],
      "audio": true
    }
  ],

  async getPrice(request: PriceRequest): Promise<{ price: string; tips: string; totalAmount?: number } | null> {
    const id = (request.model ?? "").trim().toLowerCase();
    if (id.endsWith("-dola")) {
      return {
        price: "按 Dola 官方免费次数计",
        tips: "Dola 按官方每日 / 近 7 天免费次数规则计次（图片与视频各自计次），不消耗豆包额度点数，也不涉及本应用钱包扣费。",
      };
    }
    if (request.type === "audio" || id === "doubao-music") {
      return {
        price: "点数估算：按官方实际扣点",
        tips: "使用豆包官方音乐生成技能（SeedMusic），从豆包账号额度点数中扣减（豆包无每日免费额度）。本应用不扣钱包余额，实际扣点以豆包官网「订阅与额度管理 → 额度消耗明细」为准。",
      };
    }
    if (request.type === "image") {
      // 与 apps/server/src/utils/doubao/types.ts calcImageQuotaPoints 保持一致
      let base = 9;
      if (id.includes("5.5")) base = 12;
      else if (id.includes("5.0-pro") || (id.includes("pro") && !id.includes("flash"))) base = 24;
      else if (id.includes("5.0-flash") || id.includes("flash")) base = 9;
      else if (id.includes("4.5")) base = 6;
      else if (id.includes("4.0") || id.includes("3.0")) base = 4;
      const size = String((request as { size?: string; other?: Record<string, unknown> }).size ?? (request as { other?: Record<string, unknown> }).other?.size ?? "").toLowerCase();
      const pts = size.includes("4k") || size.includes("2160") ? roundPoints(base * 2) : base;
      return {
        price: `点数估算：约 ${pts} 点`,
        totalAmount: pts,
        tips: `按豆包官方点数标准估算（2K 基准：Seedream 4.5 为 6 点/张、5.0 Flash 为 9 点/张、5.5 为 12 点/张、5.0 Pro 为 24 点/张，取自豆包官方额度消耗明细）。豆包已无每日免费额度，直接扣减账号额度点（套餐或赠送点数）；实际扣点以豆包官网消耗明细为准，不涉及本应用钱包扣费。`,
      };
    }

    if (request.type === "video") {
      // 与 apps/server/src/utils/doubao/types.ts calcVideoQuotaPoints 保持一致
      const duration = Math.max(4, Math.min(30, Math.round(request.duration ?? 5)));
      const res = (request.resolution ?? "").trim().toLowerCase();
      const is4k = res.includes("4k") || res.includes("2160");
      const is1080p = res.includes("1080");
      const resFactor = is4k ? 9 : is1080p ? 2.25 : 1;
      let rate720 = 84.6213;
      if (id.includes("2.0-mini")) rate720 = 53.04;
      else if (id.includes("2.6-flash")) rate720 = 126.93;
      else if (id.includes("2.6")) rate720 = 253.86;
      else if (id.includes("2.5-flash")) rate720 = 126.93;
      else if (id.includes("2.5")) rate720 = 190.4;
      else if (id.includes("2.0-fast")) rate720 = 84.6213;
      else if (id.includes("2.0")) rate720 = 169.24;
      const perSecond = rate720 * resFactor;
      const totalPoints = roundPoints(duration * perSecond);
      const perSecondLabel = (Math.round(perSecond * 100) / 100).toString();
      const resLabel = is4k ? "4K" : is1080p ? "1080P" : "720P";
      return {
        price: `点数估算：约 ${totalPoints} 点`,
        totalAmount: totalPoints,
        tips: `按豆包官方点数标准估算：${duration} 秒 × ${perSecondLabel} 点每秒（${resLabel}）≈ ${totalPoints} 点。参考豆包官方额度消耗明细实测：Seedance 2.0 Mini 约 53.04 点/秒（5s=265.20 点）、2.0 Fast（seedance_v2.0）84.62 点/秒（4s=338.49 点、15s=1269.32 点），2.0 标准版与其他档位按模型定位与分辨率折算。豆包已无每日免费额度；实际扣点以豆包官网额度消耗明细为准，不涉及本应用钱包扣费。`,
      };
    }

    return null;
  },

  async resumeTask(this: Context, data: Record<string, unknown>): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.doubao?.resumeTask) throw new Error("无法续取豆包原图，请检查原会话，未重复提交");
    return this.tool.doubao.resumeTask(data);
  },

  async generateImage(this: Context, request: ImageRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.doubao) throw new Error("当前运行环境不支持内置豆包 / Dola 引擎");
    const prompt = mapDoubaoPrompt(request.prompt?.trim() ?? "", undefined);
    if (!prompt) throw new Error("请输入图片生成提示词");
    const images = request.images ?? [];
    if (images.length > 10) throw new Error(`豆包 / Dola 参考图最多支持 10 张（当前 ${images.length} 张）`);
    const model = imageModelNames[request.model];
    if (!model) throw new Error(`不支持的豆包 / Dola 图片模型：${request.model}`);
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

    const model = videoModelNames[request.model];
    if (!model) throw new Error(`不支持的豆包 / Dola 视频模型：${request.model}`);
    const platform = resolvePlatform(request.model);

    const images: MediaInput[] = [];
    let extra = "";
    if (request.firstFrame || request.lastFrame) {
      if (request.firstFrame) images.push(request.firstFrame);
      if (request.lastFrame) images.push(request.lastFrame);
      if (request.firstFrame && request.lastFrame) {
        extra = "Use the first reference image (Image 1) as the first frame and the second reference image (Image 2) as the target last frame, transitioning naturally.";
      } else if (request.lastFrame) {
        extra = "Use the reference image as the target last frame of the video.";
      }
    } else if (request.images?.length) {
      images.push(...request.images);
    }
    const maxVideoRefs = platform === "dola" ? 10 : 9;
    if (images.length > maxVideoRefs) {
      throw new Error(platform === "dola"
        ? `Dola 视频参考图最多支持 10 张（当前 ${images.length} 张）`
        : `豆包视频官方生成工具限制单次最多 9 张参考图（当前 ${images.length} 张）`);
    }

    const maxDuration = platform === "dola" ? 10 : (request.model.startsWith("seedance-2.5") || request.model.startsWith("seedance-2.6")) ? 30 : 15;
    const duration = Math.min(maxDuration, Math.max(4, Math.round(request.duration ?? maxDuration)));
    const reqRes = request.resolution?.trim().toLowerCase() || "";
    let resolution: string;
    if (platform === "dola") {
      resolution = "720p";
    } else if (request.model === "seedance-2.6") {
      resolution = reqRes === "4k" ? "4k" : reqRes === "1080p" ? "1080p" : "720p";
    } else if (request.model === "seedance-2.6-flash" || request.model === "seedance-2.5") {
      resolution = reqRes === "1080p" ? "1080p" : "720p";
    } else if (request.model === "seedance-2.5-flash") {
      resolution = "720p";
    } else {
      resolution = "720p";
    }

    const prompt = mapDoubaoPrompt(rawPrompt, request.referenceOrder, request.firstFrame || request.lastFrame ? 0 : 0);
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

  async generateAudio(this: Context, request: { model: string; prompt?: string; text?: string; other?: Record<string, unknown> }): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!this.tool.doubao?.generateMusic) throw new Error("当前运行环境不支持内置豆包音乐引擎");
    const prompt = (request.prompt?.trim() || request.text?.trim() || "");
    if (!prompt) throw new Error("请输入音乐生成提示词");
    if (resolvePlatform(request.model) !== "doubao") throw new Error("Dola 网页暂无音乐生成技能");
    return this.tool.doubao.generateMusic({ model: "Doubao Music (SeedMusic)", modelId: request.model, platform: "doubao", prompt });
  },
};
