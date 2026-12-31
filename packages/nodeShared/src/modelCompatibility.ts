/** 节点当前连接到的各类参考素材数量。 */
export type ReferenceCounts = { image: number; video: number; audio: number };
export type MediaKind = "image" | "video" | "audio";

export const emptyReferenceCounts: ReferenceCounts = { image: 0, video: 0, audio: 0 };

/**
 * 只依赖结构字段，不依赖某个包里的 NodeMediaModel 类型身份。
 * 不同节点包各自解析 @super-agent-tv/nodes-scaffold 时类型可能来自不同副本，
 * 用结构类型可以避免“同形不同名”导致的赋值错误。
 */
export type CompatibleModel = {
  providerId: string;
  providerLabel: string;
  modelId: string;
  label: string;
  type: "image" | "video" | "audio";
  mode?: unknown;
  imageSizes?: string[];
  imageRatios?: string[];
  durationResolutionMap?: { duration: number[]; resolution: string[]; ratio?: string[] }[];
  audio?: boolean | "optional";
};

function modesOf(model: CompatibleModel): (string | string[])[] | undefined {
  const raw = model.mode;
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((item): item is string | string[] => typeof item === "string" || Array.isArray(item));
}

/** 模型声明中是否出现某类参考（文本枚举也算：singleImage / multiReference 即图片参考）。 */
export function declaresReference(mode: string | string[], type: keyof ReferenceCounts): boolean {
  if (Array.isArray(mode)) return mode.some(item => typeof item === "string" && item.startsWith(`${type}Reference:`));
  if (type === "image") return mode === "singleImage" || mode === "multiReference" || mode === "startEndRequired" || mode === "endFrameOptional" || mode === "startFrameOptional";
  return false;
}

/**
 * 模型是否在「未接入任何参考」时可选：必须显式声明无参考 mode（text）。
 * 只声明了参考生图 / 图生视频能力的模型，在空节点上一律过滤。
 * 显式声明 mode: [] 的模型视为不可用；未声明 mode 的老供应商模型保持可用。
 */
export function supportsNoReference(model: CompatibleModel): boolean {
  const modes = modesOf(model);
  if (modes === undefined) return true;
  if (!modes.length) return false;
  return modes.some(mode => mode === "text");
}

/**
 * 判断某个 mode 声明是否适用于当前引用组合。
 * - 字符串：ImageMode / VideoMode 的固定枚举。
 * - 数组：视频混合参考，如 ["imageReference:12", "videoReference:3"]。
 * 规则：节点接入了什么类型的参考，模型就必须声明该类型的参考能力；
 * 数组模式只校验「已接入类型」的上限，未接入的类型不要求声明（可选输入不强制使用）。
 */
function modeMatches(mode: string | string[], counts: ReferenceCounts, kind: MediaKind): boolean {
  const total = counts.image + counts.video + counts.audio;
  const connected = (Object.keys(counts) as (keyof ReferenceCounts)[]).filter(type => counts[type] > 0);
  if (Array.isArray(mode)) {
    if (total <= 0) return false;
    // Provider metadata may encode one mixed-reference mode as a nested array.
    // Flatten one level before checking each connected media type and its limit.
    const declarations = mode.flatMap(item => Array.isArray(item) ? item : [item]);
    return connected.every(type => {
      const declaration = declarations.find(item => typeof item === "string" && item.startsWith(`${type}Reference:`));
      const limit = Number(declaration?.split(":")[1] ?? 0);
      return counts[type] <= limit;
    });
  }
  if (kind === "image") {
    if (mode === "text") return total === 0;
    if (mode === "singleImage") return counts.image === 1 && counts.video === 0 && counts.audio === 0;
    if (mode === "multiReference") return counts.image >= 1 && counts.video === 0 && counts.audio === 0;
    return false;
  }
  if (kind === "audio") {
    // 音频模型同样使用 text / singleImage / multiReference 描述参考能力。
    if (mode === "text") return total === 0;
    if (mode === "singleImage") return total === 1;
    if (mode === "multiReference") return total >= 1;
    return false;
  }
  // video：固定枚举只描述纯文生视频与图片（首帧/尾帧/参考图），不支持视频/音频参考。
  if (counts.video || counts.audio) return false;  if (mode === "text") return total === 0;
  if (mode === "singleImage") return counts.image === 1;
  if (mode === "startEndRequired") return counts.image === 2;
  if (mode === "endFrameOptional" || mode === "startFrameOptional") return counts.image >= 1 && counts.image <= 2;
  return false;
}

/** 返回模型在当前引用组合下可用的全部 mode。 */
export function matchingModes(model: CompatibleModel | undefined, counts: ReferenceCounts, kind: MediaKind): (string | string[])[] {
  if (!model) return [];
  return (modesOf(model) ?? []).filter(mode => modeMatches(mode, counts, kind));
}

/**
 * 模型是否适用于当前引用组合。
 * - 未声明 mode 的模型视为“未声明能力”，保持全部可用，避免误伤老供应商。
 * - 显式声明 mode: [] 的模型视为不可用。
 * - 没有任何参考时：只有声明了「无参考可用」mode 的模型才可选，参考生图 / 图生视频模型全部过滤。
 * - 有参考时：模型必须至少有一个 mode 与当前引用组合匹配。
 */
export function isModelCompatible(model: CompatibleModel, counts: ReferenceCounts, kind: MediaKind): boolean {
  const modes = modesOf(model);
  if (modes === undefined) return true;
  if (!modes.length) return false;
  return modes.some(mode => modeMatches(mode, counts, kind));
}

/** 过滤出当前引用组合下真正可选的模型（这就是要展示在模型下拉框里的列表）。 */
export function compatibleModels<T extends CompatibleModel>(models: readonly T[], counts: ReferenceCounts, kind: MediaKind): T[] {
  const total = counts.image + counts.video + counts.audio;
  return models.filter(model => total === 0 ? supportsNoReference(model) : isModelCompatible(model, counts, kind));
}

/**
 * 当前引用组合下，模型是否只剩一种可选 mode。
 * 用于界面隐藏没有意义的“生成模式”下拉框。
 */
export function hasSingleMode(model: CompatibleModel | undefined, counts: ReferenceCounts, kind: MediaKind): boolean {
  if (!model) return false;
  const modes = modesOf(model) ?? [];
  if (modes.length <= 1) return true;
  return matchingModes(model, counts, kind).length <= 1;
}

/** 画布节点已接入的各类参考数量（只要连线就算，值为空由节点自行提示补齐）。 */
export function referenceCountsOf(items: readonly { dataType?: unknown }[]): ReferenceCounts {
  const counts: ReferenceCounts = { image: 0, video: 0, audio: 0 };
  for (const item of items) {
    if (item.dataType === "IMAGE") counts.image++;
    else if (item.dataType === "VIDEO") counts.video++;
    else if (item.dataType === "AUDIO") counts.audio++;
  }
  return counts;
}

/** 参考超限时保留豆包型号，等用户调整素材或手动换模型，不自动把输入改发给其他供应商。 */
export function incompatibleDoubaoModel(choice: CompatibleModel | undefined, visible: readonly CompatibleModel[]) {
  return choice?.providerId === "doubao" && !choice.modelId.endsWith("-dola") && !visible.includes(choice);
}

/** 模型下拉为空时的提示文案：区分「没有模型」与「当前引用组合没有兼容模型」。 */
export function noCompatibleModelText(counts: ReferenceCounts): string {
  const parts = [] as string[];
  if (counts.image) parts.push(`${counts.image} 张图片`);
  if (counts.video) parts.push(`${counts.video} 段视频`);
  if (counts.audio) parts.push(`${counts.audio} 段音频`);
  return parts.length ? `当前接入的 ${parts.join("、")} 没有兼容的模型，请调整参考或更换模型` : "";
}
