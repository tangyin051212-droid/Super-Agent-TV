type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };
type MediaAsset = { mediaType: "image"; type: "base64"; data: string; mimeType: string };
type ReferenceOrderItem =
  | { type: "image" | "video" | "audio"; index: number }
  | { type: "firstFrame" | "lastFrame" | "text" };
type ImageRequest = { model: string; prompt: string; ratio?: string; images?: MediaInput[]; other?: Record<string, unknown>; referenceOrder?: ReferenceOrderItem[] };
type ProgressEvent = {
  stage: "preparing" | "submitting" | "queued" | "generating" | "downloading" | "saving";
  percent?: number;
  exact?: boolean;
  message?: string;
  notice?: { id: string; type?: "warning" | "info"; title?: string; message: string };
};
type Context = {
  signal?: AbortSignal;
  reportProgress?: (progress: ProgressEvent) => void;
  tool: {
    chatgpt?: {
      generateImage(params: {
        prompt: string;
        ratio?: string;
        images?: MediaInput[];
        accountId?: string;
        signal?: AbortSignal;
        onProgress?: (progress: ProgressEvent) => void;
      }): Promise<MediaAsset[]>;
    };
  };
};

export default {
  id: "chatgptWeb",
  label: "ChatGPT 网页版",
  version: "0.4.2",
  readme: `直接使用用户在「设置 → ChatGPT 账号」中登录的 ChatGPT 网页账号与额度进行生图，无需任何 API Key 或第三方接口地址。

- 模型 GPT Image：支持文生图与图生图（改图），最多可上传 10 张参考图。
- 多账号池自动切换：某账号额度达到上限时自动将其纳入冷却并切换下一个可用账号重新提交；仅当所有账号均达到限额时显示限额提示；版权或内容政策等拒绝生成时直接显示 GPT 原文，不切换账号。
- 免费账号每 24 小时 4 张额度，用满后冷却满 24 小时自动恢复；订阅账号按 5 小时窗口与每周限额管理，每 5 小时自动识别额度并在每次生图后更新。`,
  rules: [],
  models: [
    {
      id: "chatgpt-web-image",
      label: "GPT Image",
      type: "image",
      mode: ["text", ["imageReference:10"]],
      imageRatios: ["auto", "1:1", "16:9", "9:16", "4:3", "3:4"],
    },
  ],
  async generateImage(this: Context, request: ImageRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!request.prompt?.trim()) throw new Error("请输入图片提示词");
    if ((request.images?.length ?? 0) > 10) throw new Error("GPT Image 最多支持 10 张参考图");
    if (!this.tool.chatgpt) throw new Error("当前运行环境不支持内置 ChatGPT 网页引擎");
    const accountId = String(request.other?.accountId || "").trim() || undefined;
    const prompt = request.prompt.trim().replace(/\{\{\s*ref\s*(\d+)\s*\}\}/gi, "reference image $1").replace(/参考图\s*(\d+)/g, "reference image $1").replace(/参考\s*(\d+)/g, "reference $1");
    return this.tool.chatgpt.generateImage({
      prompt,
      ratio: request.ratio,
      images: request.images,
      accountId,
      signal: this.signal,
      onProgress: this.reportProgress,
    });
  },
};
