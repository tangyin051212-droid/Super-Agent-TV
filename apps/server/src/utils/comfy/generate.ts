import { join } from "node:path";
import { mkdir, readFile, writeFile } from "@super-agent-tv/file";
import type { MediaGenerationRequest, MediaModel } from "@super-agent-tv/tools-scaffold/runtime";
import { detectMimeType } from "@/utils/media/priceReference";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import {
  fetchComfyOutput,
  getComfyObjectInfo,
  getComfySettings,
  listComfyWorkflows,
  runComfyWorkflow,
  type ComfyProgressCallback,
  type ComfySubmittedCallback,
  type ComfyWorkflow,
} from "@/utils/comfy";
import {
  analyzeComfyWorkflow,
  disconnectUpstreamNode,
  applyComfyOverrides,
  prunePromptToOutputs,
  type ApiPrompt,
} from "@/utils/comfy/workflow";
import { applyMjStyleLoaders, mjStyleWorkflowId, supportsMjStyleSource } from "./mjStyle";

const imageRatios = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"];

/** 本地视频模型用百万像素档位（ResolutionSelector 的 megapixels）描述分辨率，而不是 720P / 1080P。 */
const comfyVideoResolutions = ["0.1MP", "0.2MP", "0.3MP", "0.4MP", "0.5MP", "0.6MP", "0.7MP", "0.8MP", "0.9MP", "1MP"];
/** MiniMax H3 以 24fps 的 17k+5 帧网格出片，训练范围约 124–362 帧（≈5–15 秒），因此本地视频时长上限 15 秒。 */
const comfyVideoDurations = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
/** 兼容旧画布里保存的 p 制分辨率：按短边估算总像素后取最近的百万像素档位（如 720P → 0.9MP、1080P → 1MP、480P → 0.4MP）。 */
function normalizeComfyResolution(resolution: string | undefined): string | undefined {
  const raw = resolution?.trim();
  if (!raw) return undefined;
  if (/^\d+(\.\d+)?\s*mp$/i.test(raw)) {
    const value = Number.parseFloat(raw);
    const matched = comfyVideoResolutions.find(item => Number.parseFloat(item) === value);
    return matched ?? `${value}MP`;
  }
  const shortSide = Number(/^(\d+)\s*p$/i.exec(raw)?.[1]);
  if (!Number.isFinite(shortSide)) return undefined;
  // 16:9 下短边为 h 时总像素 ≈ h² × 16 / 9；720P ≈ 0.92MP、1080P ≈ 2.07MP。
  const megapixels = (shortSide * shortSide * 16) / 9 / 1_000_000;
  const nearest = [...comfyVideoResolutions].sort((left, right) =>
    Math.abs(Number.parseFloat(left) - megapixels) - Math.abs(Number.parseFloat(right) - megapixels))[0];
  return nearest ?? "0.5MP";
}

/** 把画布节点选择的分辨率（如 0.4MP）换算成 ResolutionSelector 的 megapixels 输入值。 */
export function comfyMegapixelsOf(resolution: string | undefined): number | undefined {
  const normalized = normalizeComfyResolution(resolution);
  return normalized ? Number.parseFloat(normalized) : undefined;
}

/** 旧画布保存的 p 制分辨率映射到新的百万像素档位；本身就是档位的原样返回。 */
export function comfyResolutionLabel(resolution: string | undefined): string | undefined {
  return normalizeComfyResolution(resolution);
}

function mediaTypeOf(mode: ComfyWorkflow["mode"]): "image" | "video" {
  return mode === "textToVideo" || mode === "imageToVideo" || mode === "videoUpscale" || mode === "multimodalVideo"
    ? "video"
    : "image";
}

function isRegionOnlyWorkflow(workflow: ComfyWorkflow, hints = workflow.prompt ? analyzeComfyWorkflow(workflow.prompt) : undefined): boolean {
  return workflow.mode === "regionEdit" || Boolean(hints?.hasBoundingBoxes);
}

type MediaMode = string | string[];
type ReferenceCounts = { image: number; video: number; audio: number };
type ComfyMediaRoute = {
  workflow: ComfyWorkflow;
  prompt: ApiPrompt;
  hints: ReturnType<typeof analyzeComfyWorkflow>;
  counts: ReferenceCounts;
  hasFrames: boolean;
  h3ReferenceId?: string;
  supplementalImages: number;
  priority: number;
};
type ComfyMediaGroup = {
  id: string;
  label: string;
  type: "image" | "video";
  routes: ComfyMediaRoute[];
  legacyIds: Set<string>;
};
type ComfyMediaReferences = Pick<MediaGenerationRequest, "images" | "videos" | "audios" | "firstFrame" | "lastFrame">;

const imageOutputClasses = /^(SaveImage(?:Advanced)?|PreviewImage)$/;
const videoOutputClasses = /^(SaveVideo|VHS_VideoCombine|SaveWEBM|SaveAnimated)/;
const frameModes = new Set(["startEndRequired", "endFrameOptional", "startFrameOptional"]);
const rgbaWorkflow = /rgba|透明底/i;

function workflowWeights(prompt: ApiPrompt) {
  return Object.values(prompt).flatMap(node => {
    const weight = node.inputs.unet_name ?? node.inputs.ckpt_name;
    return typeof weight === "string" && weight ? [weight] : [];
  });
}

function identifyComfyModel(workflow: ComfyWorkflow, prompt: ApiPrompt) {
  const weights = workflowWeights(prompt);
  const joined = weights.join(" ").toLowerCase();
  // SeedVR2（VOSR2）自定义节点的模型经 model_bundle 加载，不产出 unet_name；
  // 以图片超分节点 TESpeedVOSR2Image 直接识别，按输出类型拆成图片/视频两个模型条目。
  // 注意：老照片修复等工作流同时含 Qwen 扩散与 VOSR2 超分，修复仍是主模型，
  // 只有纯 VSR 工作流（无扩散模型权重）才判为图片放大。
  const hasImageVsrNode = Object.values(prompt).some(node => node.class_type === "TESpeedVOSR2Image");
  const hasDiffusion = /qwen[_ -]?image[_ -]?2[._ -]1|moss[_ -]?image|ming[_ -]?image|seedream|flux|sdxl/i.test(joined);
  if (hasImageVsrNode && !hasDiffusion) return { id: "local-seedvr2-3b-image-upscale", label: "SeedVR2 3B · 图片放大" };
  if (/minimax[_ -]?h3/.test(joined) || Object.values(prompt).some(node => /^MiniMaxH3(?:TextToVideo|ImageToVideo|ReferenceToVideo)$/.test(node.class_type))) {
    return { id: "local-minimax-h3", label: "MiniMax H3" };
  }
  // 同一 SeedVR2 3B 模型按输出类型拆成两个模型条目：视频放大走视频节点，图片放大走图片节点。
  const isImageVsr = /VOSR2Image/.test(joined) || Object.values(prompt).some(node => node.class_type === "TESpeedVOSR2Image");
  if (/seedvr2[_ -]?3b/.test(joined) && isImageVsr) return { id: "local-seedvr2-3b-image-upscale", label: "SeedVR2 3B · 图片放大" };
  if (/seedvr2[_ -]?3b/.test(joined)) return { id: "local-seedvr2-3b", label: "SeedVR2 3B · 视频放大" };
  if (/qwen[_ -]?image[_ -]?2[._ -]1/.test(joined)) {
    return /修复|restor/i.test(workflow.name)
      ? { id: "local-qwen-image-2-1-restore", label: "Qwen Image 2.1 · 老照片修复" }
      : { id: "local-qwen-image-2-1", label: "Qwen Image 2.1" };
  }
  if (/ming[_ -]?image[_ -]?0[._ -]2/.test(joined)) {
    return rgbaWorkflow.test(workflow.name)
      ? { id: "local-ming-image-0-2-rgba", label: "Ming Image 0.2 · 透明底" }
      : { id: "local-ming-image-0-2", label: "Ming Image 0.2" };
  }
  if (/moss[_ -]?image/.test(joined)) return { id: "local-moss-image", label: "MOSS-Image" };
  const weight = weights[0]?.split(/[\\/]/).at(-1)?.replace(/\.[^.]+$/, "");
  return { id: workflow.id, label: weight ?? workflow.name };
}

function isMjWorkflow(workflow: ComfyWorkflow) {
  return workflow.id === mjStyleWorkflowId || /(?:^|[^\w])mj(?:[^\w]|$)/i.test(workflow.name);
}

function workflowRoutes(workflow: ComfyWorkflow): ComfyMediaRoute[] {
  if (workflow.error || !workflow.prompt || isRegionOnlyWorkflow(workflow)) return [];
  const type = mediaTypeOf(workflow.mode);
  const nodes = Object.entries(workflow.prompt);
  let outputs = nodes.filter(([, node]) => type === "video" ? videoOutputClasses.test(node.class_type) : imageOutputClasses.test(node.class_type));
  const relays = new Set<string>();
  if (type === "image") {
    const saved = outputs.filter(([, node]) => node.class_type === "SaveImage" || node.class_type === "SaveImageAdvanced");
    if (saved.length) outputs = saved;
    // 照片修复模板第一级会额外保存中间图，模型节点只显示完整二级修复的输出。
    if (/修复|restor/i.test(workflow.name)) {
      const processed = outputs.filter(([id]) => workflowWeights(prunePromptToOutputs(workflow.prompt!, [id])).length > 0);
      if (processed.length) {
        for (const [id, node] of outputs) {
          if (node.class_type === "SaveImage" && !processed.some(([outputId]) => outputId === id)) relays.add(id);
        }
        outputs = processed;
      }
    }
  }
  const branches = isMjWorkflow(workflow)
    ? [workflow.prompt]
    : type === "video" && outputs.length > 1
      ? outputs.map(([id]) => prunePromptToOutputs(workflow.prompt!, [id]))
      : [outputs.length ? prunePromptToOutputs(workflow.prompt, outputs.map(([id]) => id)) : workflow.prompt];
  return branches.map(prompt => {
    if (relays.size) {
      prompt = structuredClone(prompt);
      for (const id of relays) {
        const source = prompt[id]?.inputs.images;
        if (!Array.isArray(source)) continue;
        for (const node of Object.values(prompt)) {
          for (const [key, value] of Object.entries(node.inputs)) {
            if (Array.isArray(value) && value[0] === id && value[1] === 0) node.inputs[key] = source;
          }
        }
        delete prompt[id];
      }
    }
    const hints = analyzeComfyWorkflow(prompt);
    const h3ReferenceId = hints.videoGenerators.find(id => prompt[id]?.class_type === "MiniMaxH3ReferenceToVideo");
    return {
      workflow, prompt, hints, h3ReferenceId,
      counts: { image: hints.imageLoaders.length, video: hints.videoLoaders.length, audio: hints.audioLoaders.length },
      hasFrames: Boolean(hints.firstFrameLoader || hints.lastFrameLoader),
      supplementalImages: 0,
      priority: branches.length > 1 ? 1 : 0,
    };
  });
}

function buildComfyMediaGroups(workflows: ComfyWorkflow[]) {
  const groups = new Map<string, ComfyMediaGroup>();
  for (const workflow of workflows) {
    if (isMjWorkflow(workflow)) continue;
    for (const route of workflowRoutes(workflow)) {
      const identity = identifyComfyModel(workflow, route.prompt);
      const type = mediaTypeOf(workflow.mode);
      const key = type + ":" + identity.id;
      let group = groups.get(key);
      if (!group) {
        group = { ...identity, type, routes: [], legacyIds: new Set<string>() };
        groups.set(key, group);
      }
      group.routes.push(route);
      if (workflow.id !== group.id) group.legacyIds.add(workflow.id);
    }
  }
  for (const workflow of workflows) {
    if (!isMjWorkflow(workflow) || !workflow.prompt) continue;
    const identity = identifyComfyModel(workflow, workflow.prompt);
    groups.get("image:" + identity.id)?.legacyIds.add(workflow.id);
  }
  for (const group of groups.values()) {
    if (group.id !== "local-minimax-h3") continue;
    const imageLimit = Math.max(0, ...group.routes.filter(route => route.h3ReferenceId).map(route => route.counts.image));
    for (const route of group.routes) {
      if (route.h3ReferenceId && (route.counts.video || route.counts.audio) && route.counts.image < imageLimit) {
        // 本机多模态模板只预接视频和音频；原生 REF2VA 的图片端口按同组已配置的数量补齐。
        route.supplementalImages = imageLimit - route.counts.image;
        route.counts.image = imageLimit;
      }
    }
  }
  return [...groups.values()];
}

function referenceMode(counts: ReferenceCounts) {
  return (["image", "video", "audio"] as const).flatMap(type => counts[type] ? [type + "Reference:" + counts[type]] : []);
}

function routeModes(route: ComfyMediaRoute): MediaMode[] {
  const { counts, hints, hasFrames } = route;
  if (hasFrames) return [
    ...(hints.firstFrameLoader ? ["singleImage", "endFrameOptional"] : []),
    ...(hints.lastFrameLoader ? ["startFrameOptional"] : []),
    ...(hints.firstFrameLoader && hints.lastFrameLoader ? ["startEndRequired"] : []),
  ];
  if (!counts.image && !counts.video && !counts.audio) return ["text"];
  if (counts.video || counts.audio) return [referenceMode(counts)];
  if (counts.image === 1 && !route.h3ReferenceId) return ["singleImage"];
  return ["singleImage", referenceMode(counts)];
}

function catalogModes(routes: ComfyMediaRoute[]) {
  const modes = [...new Map(routes.flatMap(routeModes).map(mode => [JSON.stringify(mode), mode])).values()];
  return modes.filter(mode => !Array.isArray(mode) || !modes.some(other => Array.isArray(other) && other !== mode
    && mode.every(entry => other.includes(entry))));
}

function mjSourceSupported(routes: ComfyMediaRoute[], template?: ApiPrompt) {
  return !!template && routes.some(route => {
    if (rgbaWorkflow.test(route.workflow.name) || !routeModes(route).includes("text") || !supportsMjStyleSource(route.prompt)) return false;
    try {
      applyMjStyleLoaders(template, route.prompt);
      return true;
    } catch {
      return false;
    }
  });
}

/** 将同一实际模型的文生、参考和首尾帧工作流合并，区域框控仍由自由画布独立提供。 */
export function describeComfyMediaModels(workflows: ComfyWorkflow[]): MediaModel[] {
  const template = workflows.find(workflow => workflow.id === mjStyleWorkflowId && !workflow.error)?.prompt;
  return buildComfyMediaGroups(workflows).map(group => {
    const hasRatioSelector = group.routes.some(route => route.hints.ratioSelector);
    const upscale = group.routes.every(route => route.workflow.mode === "videoUpscale");
    return {
      providerId: "comfyui",
      providerLabel: "ComfyUI 本地",
      modelId: group.id,
      label: group.label,
      type: group.type,
      mode: catalogModes(group.routes),
      legacyModelIds: [...group.legacyIds],
      ...(group.type === "image"
        ? {
            ...(hasRatioSelector ? { imageSizes: ["1K", "2K", "3K", "4K"], imageRatios: [...imageRatios] } : { imageSizes: ["auto"] }),
            supportsMjStyle: mjSourceSupported(group.routes, template),
          }
        : {
            durationResolutionMap: upscale
              ? [{ duration: [5], resolution: ["原画"] }]
              : [{ duration: [...comfyVideoDurations], resolution: [...comfyVideoResolutions], ...(hasRatioSelector ? { ratio: [...imageRatios] } : {}) }],
          }),
    };
  });
}

export async function listComfyMediaModels(signal?: AbortSignal): Promise<MediaModel[]> {
  return describeComfyMediaModels(await listComfyWorkflows(signal));
}

function referenceLimitsMatch(modes: string[], counts: ReferenceCounts) {
  return (["image", "video", "audio"] as const).every(type => {
    const limit = Number(modes.find(mode => mode.startsWith(type + "Reference:"))?.split(":")[1] ?? 0);
    return counts[type] <= limit;
  });
}

function requestReferences(route: ComfyMediaRoute, request: MediaGenerationRequest): ComfyMediaReferences | undefined {
  const { images = [], videos = [], audios = [], mode } = request;
  let { firstFrame, lastFrame } = request;
  const imageCount = images.length + Number(Boolean(firstFrame)) + Number(Boolean(lastFrame));
  const total = imageCount + videos.length + audios.length;
  if (route.hasFrames) {
    if (videos.length || audios.length || !imageCount || imageCount > 2 || mode === "text" || Array.isArray(mode)) return;
    if (images.length && (firstFrame || lastFrame)) return;
    if (images.length === 1 && mode === "startFrameOptional") lastFrame = images[0];
    else if (images.length) [firstFrame, lastFrame] = images;
    if ((firstFrame && !route.hints.firstFrameLoader) || (lastFrame && !route.hints.lastFrameLoader)) return;
    if ((mode === "singleImage" && imageCount !== 1) || (mode === "startEndRequired" && (!firstFrame || !lastFrame))
      || (mode === "endFrameOptional" && !firstFrame) || (mode === "startFrameOptional" && !lastFrame)) return;
    return { firstFrame, lastFrame };
  }

  if (firstFrame || lastFrame || (typeof mode === "string" && frameModes.has(mode))) return;
  if (mode === "text" && total || mode === "singleImage" && (imageCount !== 1 || total !== 1)) return;
  if (!total) return Array.isArray(mode) || Object.values(route.counts).some(Boolean) ? undefined : {};
  const counts = { image: imageCount, video: videos.length, audio: audios.length };
  if (Array.isArray(mode) && !referenceLimitsMatch(mode, counts)) return;
  if (imageCount > route.counts.image || videos.length > route.counts.video || audios.length > route.counts.audio) return;
  return { images, videos, audios };
}

function withSupplementalH3Images(route: ComfyMediaRoute, count: number) {
  const missing = count - route.hints.imageLoaders.length;
  if (!route.h3ReferenceId || !route.supplementalImages || missing <= 0) return route.prompt;
  const prompt = structuredClone(route.prompt);
  const target = prompt[route.h3ReferenceId]!;
  for (let index = 0; index < missing; index++) {
    let id = "superAgentTv_h3_image_" + index;
    while (prompt[id]) id += "_";
    prompt[id] = { class_type: "LoadImage", inputs: { image: "" } };
    const position = route.hints.imageLoaders.length + index;
    target.inputs["ref_images.ref_image_" + position] = [id, 0];
  }
  return prompt;
}

function invalidComfyMedia(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

/** 旧工作流 ID 固定原模板，新模型 ID 按实际输入挑选可执行分支。 */
export function selectComfyMediaRoute(workflows: ComfyWorkflow[], mediaType: "image" | "video", request: MediaGenerationRequest) {
  const id = request.modelId.replace(/^comfy:/, "");
  const direct = workflows.find(workflow => workflow.id === id);
  if (direct && (direct.error || !direct.prompt)) invalidComfyMedia(direct.error || "所选 ComfyUI 工作流无法解析");
  if (direct && mediaTypeOf(direct.mode) !== mediaType) invalidComfyMedia("所选 ComfyUI 工作流与当前节点类型不匹配");
  if (direct && isRegionOnlyWorkflow(direct)) invalidComfyMedia("所选 ComfyUI 工作流为区域框控排版专用，请在自由画布节点中使用");
  const group = direct ? undefined : buildComfyMediaGroups(workflows).find(item => item.id === id && item.type === mediaType);
  if (!direct && !group) invalidComfyMedia("所选 ComfyUI 模型或工作流不存在", 404);
  const routes = direct ? workflowRoutes(direct) : group!.routes;
  const usesMjStyle = request.other?.mjStyle === true && !(direct && isMjWorkflow(direct));
  if (usesMjStyle && (mediaType !== "image" || request.images?.length)) invalidComfyMedia("MJ 风格仅支持无参考图的图片生成");

  const candidates = routes.flatMap(route => {
    const references = requestReferences(route, request);
    return references ? [{ route, references }] : [];
  });
  const preferFrames = mediaType === "video" && request.images?.length === 1 && !Array.isArray(request.mode);
  candidates.sort((left, right) => (
    (preferFrames ? -1 : 1) * (Number(left.route.hasFrames) - Number(right.route.hasFrames))
    || left.route.priority - right.route.priority
    || Number(left.route.supplementalImages > 0) - Number(right.route.supplementalImages > 0)
    || left.route.workflow.id.localeCompare(right.route.workflow.id)
  ));
  const choice = usesMjStyle
    ? candidates.find(({ route }) => !rgbaWorkflow.test(route.workflow.name) && supportsMjStyleSource(route.prompt))
    : candidates[0];
  if (!choice) {
    const label = direct?.name ?? group?.label ?? id;
    invalidComfyMedia(usesMjStyle ? "所选 ComfyUI 模型没有可用于 MJ 风格的文生图工作流" : "「" + label + "」不支持当前生成方式或参考素材组合");
  }
  const { route, references } = choice;
  let prompt = withSupplementalH3Images(route, references.images?.length ?? 0);
  if (references.lastFrame && !references.firstFrame && route.hints.firstFrameLoader && route.hints.lastFrameLoader) {
    // 首尾帧模板从首帧读取尺寸；只传尾帧时保留尾帧锚点，同时用它提供画面尺寸。
    prompt = structuredClone(prompt);
    for (const node of Object.values(prompt)) {
      const image = node.inputs.image;
      if (node.class_type === "GetImageSize" && Array.isArray(image) && image[0] === route.hints.firstFrameLoader) {
        node.inputs.image = [route.hints.lastFrameLoader, image[1]];
      }
    }
  }
  let workflowId = route.workflow.id;
  if (usesMjStyle) {
    const template = workflows.find(workflow => workflow.id === mjStyleWorkflowId && !workflow.error)?.prompt;
    if (!template) invalidComfyMedia("未找到可用的本地 MJ 风格工作流", 503);
    prompt = applyMjStyleLoaders(template, prompt);
    workflowId = mjStyleWorkflowId;
  }
  return { workflow: route.workflow, workflowId, prompt, references, mjStyled: usesMjStyle || isMjWorkflow(route.workflow) };
}

export function mimeFromName(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return (
    {
      png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
      mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska",
      wav: "audio/wav", mp3: "audio/mpeg", flac: "audio/flac", ogg: "audio/ogg",
    }[ext] ?? ""
  );
}

/** 上传图片/视频/音频到 ComfyUI input 目录，返回可在 LoadImage/LoadVideo/LoadAudio 中使用的文件名。 */
async function uploadComfyAsset(bytes: Uint8Array, mimeType: string, signal?: AbortSignal): Promise<string> {
  const { baseUrl, root } = getComfySettings();
  const ext = (mimeType.split("/")[1] ?? "bin")
    .replace("jpeg", "jpg")
    .replace("quicktime", "mov")
    .replace("mpeg", "mp3")
    .replace("x-wav", "wav");
  const name = `superAgentTv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const form = new FormData();
  form.append("image", new Blob([new Uint8Array(bytes)], { type: mimeType }), name);
  form.append("overwrite", "true");
  try {
    const response = await fetch(`${baseUrl}/upload/image`, { method: "POST", body: form, signal });
    if (response.ok) {
      const data = await response.json() as { name?: string };
      if (data.name) return data.name;
    }
  } catch { /* 对非图片格式如遇 /upload/image 拒绝，回退到直接写入本地 input 目录 */ }
  signal?.throwIfAborted();
  const inputDir = join(root, "input");
  await mkdir(inputDir, { recursive: true });
  await writeFile(join(inputDir, name), bytes);
  return name;
}

async function listResolutionSelectorOptions(signal?: AbortSignal): Promise<string[] | undefined> {
  const info = await getComfyObjectInfo(signal);
  const entry = info?.ResolutionSelector?.input?.required?.aspect_ratio;
  if (Array.isArray(entry) && entry.length > 1) {
    const options = (entry[1] as { options?: unknown } | undefined)?.options;
    if (Array.isArray(options)) return options.filter((option): option is string => typeof option === "string");
  }
  return undefined;
}

/**
 * 执行 ComfyUI 工作流：上传参考素材 → 用提示词/画幅/参考覆盖工作流 → 提交 → 取回输出文件。
 * 返回 binary 类型的媒体资源，交给上层统一的落盘流程。
 */
export async function generateComfyMedia(
  cwd: string,
  mediaType: "image" | "video",
  request: MediaGenerationRequest,
  signal?: AbortSignal,
  onProgress?: ComfyProgressCallback,
  onSubmitted?: ComfySubmittedCallback,
): Promise<MediaAsset[]> {
  signal?.throwIfAborted();
  if (mediaType !== "image" && mediaType !== "video") throw new Error("ComfyUI 仅支持图片与视频生成");
  onProgress?.({ stage: "preparing", percent: 2, message: "正在读取 ComfyUI 工作流…" });
  const workflows = await listComfyWorkflows(signal);
  const { workflow, workflowId, prompt: basePrompt, references, mjStyled } = selectComfyMediaRoute(workflows, mediaType, request);

  const uploadRef = async (ref: { path: string; mimeType: string }) => {
    signal?.throwIfAborted();
    const { path } = await resolveWorkspacePath(cwd, ref.path);
    const bytes = await readFile(path, { signal });
    return uploadComfyAsset(bytes, ref.mimeType, signal);
  };

  const uploadTotal = (references.images?.length ?? 0) + (references.firstFrame ? 1 : 0) + (references.lastFrame ? 1 : 0)
    + (references.videos?.length ?? 0) + (references.audios?.length ?? 0);
  let uploaded = 0;
  const uploadRefTracked = async (ref: { path: string; mimeType: string }) => {
    // 上传参考素材占 2–8：按素材数量推进，不与后续执行段冲突。
    onProgress?.({ stage: "preparing", percent: 2 + Math.round((uploaded / Math.max(1, uploadTotal)) * 6), exact: true, message: `正在上传参考素材 (${uploaded + 1}/${uploadTotal})…` });
    const name = await uploadRef(ref);
    uploaded += 1;
    return name;
  };
  const imageNames: string[] = [];
  for (const reference of references.images ?? []) imageNames.push(await uploadRefTracked(reference));
  const firstFrameName = references.firstFrame ? await uploadRefTracked(references.firstFrame) : undefined;
  const lastFrameName = references.lastFrame ? await uploadRefTracked(references.lastFrame) : undefined;
  const videoNames: string[] = [];
  for (const reference of references.videos ?? []) videoNames.push(await uploadRefTracked(reference));
  const audioNames: string[] = [];
  for (const reference of references.audios ?? []) audioNames.push(await uploadRefTracked(reference));

  const hints = analyzeComfyWorkflow(basePrompt);
  const ratioOptions = await listResolutionSelectorOptions(signal).catch(() => undefined);
  // 本地视频分辨率用百万像素档位：把 0.4MP 这类档位写入 ResolutionSelector.megapixels（默认 0.9MP ≈ 720P）。
  const videoMegapixels = mediaType === "video" ? comfyMegapixelsOf(request.resolution) : undefined;
  const isRgbaWorkflow = rgbaWorkflow.test(workflow.name);
  const effectiveText = isRgbaWorkflow && request.prompt.trim() && !/rgba|transparent\s+background/i.test(request.prompt)
    ? `RGBA, 4-channel, transparent background, ${request.prompt.trim()}`
    : request.prompt;
  // 放大模型（SeedVR2 3B）的倍率由节点 UI 指定，取值 1（原画）/ 1.5 / 2 / 3 / 4。
  // 视频放大走 videoUpscale 工作流；图片放大（TESpeedVOSR2Image）同样读取该倍率。
  const scaleMultiplier = mediaType === "video" && workflow.mode === "videoUpscale"
    ? Math.max(1, Math.min(4, Number(request.other?.rescale ?? 1) || 1))
    : mediaType === "image" && Object.values(basePrompt).some(node => node.class_type === "TESpeedVOSR2Image")
      ? Math.max(1, Math.min(4, Number(request.other?.rescale ?? 1) || 1))
      : undefined;
  const prompt = applyComfyOverrides(basePrompt, hints, {
    text: effectiveText,
    ratio: request.ratio,
    size: "size" in request ? request.size : undefined,
    duration: "duration" in request ? Math.min(15, Math.max(4, Math.round(request.duration ?? 5))) : undefined,
    imageNames,
    firstFrameName,
    lastFrameName,
    videoNames,
    audioNames,
    ratioOptions,
    megapixels: mediaType === "video" ? videoMegapixels ?? 0.9 : undefined,
    scaleMultiplier,
    outputPrefix: `superAgentTv_${Date.now().toString(36)}`,
  });

  signal?.throwIfAborted();
  const result = await runComfyWorkflow({ workflowId, prompt }, signal, onProgress, onSubmitted);
  const assets: MediaAsset[] = [];
  for (const item of result.items) {
    signal?.throwIfAborted();
    if (mjStyled && item.type !== "output") continue;
    const bytes = await fetchComfyOutput(item, signal);
    if (!bytes?.byteLength) continue;
    const mimeType = detectMimeType(bytes, mimeFromName(item.filename));
    if (!mimeType.startsWith(`${mediaType}/`)) continue;
    assets.push({ mediaType, type: "binary", data: bytes, mimeType });
  }
  if (!assets.length) throw new Error("ComfyUI 未返回可用的生成结果");
  return assets;
}

type RegionRectangle = { x: number; y: number; width: number; height: number };
type PromptedRegion = RegionRectangle & { prompt: string; kind?: "object" | "text"; text?: string; palette?: string[]; character?: boolean };
type RegionImageUpload = { nodeId: string; dataUrl: string };
type RegionProfile = "mossLayout" | "qwenEdit" | "generic";
type RegionMode = "text" | "layout" | "edit" | "editLayout";

export type ComfyRegionInput = {
  workflowId?: string;
  providerId?: "comfyui";
  modelId?: string;
  hasBaseImage?: boolean;
  mjStyle?: boolean;
  size?: string;
  prompt: string;
  image?: string;
  baseReference?: string;
  references?: { label: string; image: string }[];
  placements?: (RegionRectangle & { label: string })[];
  enhancerImage?: string;
  enhancePrompt?: boolean;
  selection?: RegionRectangle;
  regions?: PromptedRegion[];
  ratio?: string;
  imageWidth?: number;
  imageHeight?: number;
  canvasWidth?: number;
  canvasHeight?: number;
};

function invalidRegion(message: string): never {
  throw Object.assign(new Error(message), { status: 400 });
}

function dataUrlBytes(value: string): { bytes: Buffer; mimeType: string } {
  const match = /^data:(image\/[a-z0-9][a-z0-9.+-]*);base64,([a-z0-9+/=\s]+)$/i.exec(value.trim());
  if (!match) invalidRegion("底图必须是图片 data URL");
  const bytes = Buffer.from(match[2]!, "base64");
  const mimeType = detectMimeType(bytes, match[1]!);
  if (!bytes.byteLength || !mimeType.startsWith("image/")) invalidRegion("底图不是有效的图片");
  return { bytes, mimeType };
}

function inputLink(value: unknown): [string, number] | undefined {
  if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "number") {
    return [value[0], value[1]];
  }
}

function nativeRegionLayouts(prompt: ApiPrompt) {
  return Object.entries(prompt).flatMap(([id, node]) => {
    if (node.class_type !== "MOSSImageLayoutPrompt" && node.class_type !== "BuildJsonPromptIdeogram") return [];
    const link = inputLink(node.inputs.element);
    return link && link[1] === 2 && prompt[link[0]]?.class_type === "CreateBoundingBoxes"
      ? [{ id, boxId: link[0], moss: node.class_type === "MOSSImageLayoutPrompt" }]
      : [];
  });
}

export function getComfyRegionCapabilities(prompt?: ApiPrompt): { regionStrategy: "boxes" | "instructions" | "none"; requiresImage: boolean; layoutProfile: RegionProfile } {
  if (!prompt) return { regionStrategy: "none", requiresImage: false, layoutProfile: "generic" };
  const hints = analyzeComfyWorkflow(prompt);
  const requiresImage = hints.imageLoaders.length > 0;
  if (hints.hasVideoOutput) return { regionStrategy: "none", requiresImage, layoutProfile: "generic" };
  const layouts = nativeRegionLayouts(prompt);
  if (layouts.some(layout => layout.moss)) return { regionStrategy: "boxes", requiresImage: false, layoutProfile: "mossLayout" };
  if (layouts.length) return { regionStrategy: "boxes", requiresImage, layoutProfile: "generic" };
  const nodes = Object.values(prompt);
  if (requiresImage && nodes.some(node => node.class_type === "TextEncodeQwenImage21" && ("images.image_2" in node.inputs
    || nodes.some(candidate => candidate.class_type === "BatchImagesNode")))) {
    return { regionStrategy: "instructions", requiresImage, layoutProfile: "qwenEdit" };
  }
  return { regionStrategy: requiresImage && (hints.textTargets.length || hints.textFallback) ? "instructions" : "none", requiresImage, layoutProfile: "generic" };
}

type RegionVariant = ReturnType<typeof getComfyRegionCapabilities> & { maxReferences: number };
type RegionRoute = { workflow: ComfyWorkflow; capability: RegionVariant };
type RegionModel = {
  providerId: "comfyui";
  modelId: string;
  label: string;
  legacyModelIds: string[];
  supportsMjStyle: boolean;
  modes: Partial<Record<RegionMode, RegionVariant>>;
};

function regionModelGroups(workflows: ComfyWorkflow[]) {
  const ordinary = new Map(describeComfyMediaModels(workflows).filter(model => model.type === "image").map(model => [model.modelId, model]));
  const groups = new Map<string, { model: RegionModel; routes: Partial<Record<RegionMode, RegionRoute>> }>();
  for (const workflow of workflows) {
    if (workflow.error || !workflow.prompt || mediaTypeOf(workflow.mode) !== "image" || isMjWorkflow(workflow)) continue;
    const { id, label } = identifyComfyModel(workflow, workflow.prompt);
    const capability = getComfyRegionCapabilities(workflow.prompt);
    const ming = capability.requiresImage && Object.values(workflow.prompt).some(node => node.class_type === "TextEncodeMingImageEdit");
    const variant = { ...capability, maxReferences: capability.layoutProfile === "qwenEdit" ? 15 : ming ? 7 : 0 };
    let group = groups.get(id);
    if (!group) {
      const entry = ordinary.get(id);
      group = {
        model: { providerId: "comfyui", modelId: id, label, legacyModelIds: [...(entry?.legacyModelIds ?? [])], supportsMjStyle: entry?.supportsMjStyle === true, modes: {} },
        routes: {},
      };
      groups.set(id, group);
    }
    if (workflow.id !== id && !group.model.legacyModelIds.includes(workflow.id)) group.model.legacyModelIds.push(workflow.id);
    const { requiresImage, regionStrategy } = capability;
    const modes: RegionMode[] = [];
    if (requiresImage) {
      modes.push("edit");
      if (regionStrategy !== "none") {
        modes.push("editLayout");
        if (id !== "local-qwen-image-2-1-restore") modes.push("layout");
      }
    } else {
      modes.push("text");
      if (regionStrategy === "boxes") modes.push("layout");
    }
    for (const mode of modes) {
      const previous = group.routes[mode]?.capability;
      const preferBoxes = mode === "layout" || mode === "editLayout";
      if (previous && (previous.regionStrategy === "boxes") === preferBoxes) continue;
      if (previous && (regionStrategy === "boxes") !== preferBoxes) continue;
      group.routes[mode] = { workflow, capability: variant };
      group.model.modes[mode] = variant;
    }
  }
  return [...groups.values()];
}

export function describeComfyRegionModels(workflows: ComfyWorkflow[]): RegionModel[] {
  return regionModelGroups(workflows).map(group => group.model);
}

/** 以画布真实内容选工作流；旧调用仍可以直接指定具体工作流。 */
export function selectComfyRegionWorkflow(workflows: ComfyWorkflow[], input: ComfyRegionInput) {
  if (!input.modelId) {
    const workflow = workflows.find(item => item.id === input.workflowId);
    if (!workflow) invalidComfyMedia("所选 ComfyUI 工作流不存在", 404);
    if (workflow.error || !workflow.prompt) invalidRegion(workflow.error || "ComfyUI 工作流无法解析");
    if (mediaTypeOf(workflow.mode) !== "image") invalidRegion("自由画布请选择图片工作流");
    if (input.mjStyle && !isMjWorkflow(workflow)) invalidRegion("请使用本地模型目录启用 MJ 风格");
    return { workflowId: workflow.id, prompt: workflow.prompt, mjStyled: isMjWorkflow(workflow) };
  }
  if (input.providerId !== "comfyui") invalidRegion("自由画布请选择 ComfyUI 本地模型");
  const modelId = input.modelId.replace(/^comfy:/, "");
  const group = regionModelGroups(workflows).find(({ model }) => model.modelId === modelId || model.legacyModelIds.includes(modelId));
  if (!group) invalidRegion("所选 ComfyUI 模型不存在");
  const referenceCount = input.references?.length ?? 0;
  const hasLayout = !!(input.regions?.length || input.selection || input.placements?.length);
  const hasBase = input.hasBaseImage ?? Boolean(input.image);
  const mode: RegionMode = hasBase || input.baseReference || referenceCount || input.placements?.length
    ? hasLayout ? "editLayout" : "edit"
    : hasLayout ? "layout" : "text";
  if (input.mjStyle && (mode !== "text" || input.enhancerImage)) invalidRegion("MJ 风格只支持纯文本生成");
  const route = group.routes[mode];
  if (!route) invalidRegion(mode === "layout" || mode === "editLayout" ? "所选本地模型不支持当前布局" : "所选本地模型不支持当前底图或参考素材");
  if (referenceCount > route.capability.maxReferences) invalidRegion(`当前生成方式最多支持 ${route.capability.maxReferences} 张独立参考图`);
  if (input.enhancerImage && route.capability.layoutProfile !== "mossLayout") invalidRegion("所选本地模型不支持提示词增强参考图");
  if (input.mjStyle) {
    if (!group.model.supportsMjStyle) invalidRegion("所选本地模型不支持 MJ 风格");
    const choice = selectComfyMediaRoute(workflows, "image", {
      providerId: "comfyui", modelId: group.model.modelId, prompt: input.prompt, other: { mjStyle: true },
    });
    return { workflowId: choice.workflowId, prompt: choice.prompt, mjStyled: choice.mjStyled };
  }
  const { workflow } = route;
  const prompt = workflow.mode === "regionEdit" ? workflow.prompt! : workflowRoutes(workflow)[0]?.prompt ?? workflow.prompt!;
  return { workflowId: workflow.id, prompt, mjStyled: false };
}

function getBoxDimension(prompt: ApiPrompt, value: unknown, fallback: number): number {
  if (typeof value === "number" && value > 0) return value;
  const link = inputLink(value);
  const upstream = link && prompt[link[0]];
  if (!upstream) return fallback;
  if (upstream.class_type === "PrimitiveInt" && typeof upstream.inputs.value === "number" && upstream.inputs.value > 0) {
    return upstream.inputs.value;
  }
  if (upstream.class_type === "ResolutionSelector") {
    const ratio = /^(\d+):(\d+)/.exec(String(upstream.inputs.aspect_ratio));
    const scale = Number(upstream.inputs.megapixels ?? 1);
    const multiple = Number(upstream.inputs.multiple ?? 8);
    const [width, height] = [Number(ratio?.[1]), Number(ratio?.[2])];
    if (width > 0 && height > 0 && scale > 0 && multiple > 0) {
      const unit = Math.sqrt(scale * 1024 * 1024 / (width * height));
      return Math.round((link[1] === 0 ? width : height) * unit / multiple) * multiple;
    }
  }
  return fallback;
}

function updateMossDimensions(prompt: ApiPrompt, layout: ApiPrompt[string], boxes: ApiPrompt[string], width: number, height: number) {
  const matches = (left: unknown, right: unknown) => {
    const lhs = inputLink(left);
    const rhs = inputLink(right);
    return lhs && rhs ? lhs[0] === rhs[0] && lhs[1] === rhs[1] : left === right;
  };
  const latent = Object.values(prompt).filter(node => /^Empty.*LatentImage$/.test(node.class_type)
    && node.inputs.width !== undefined && node.inputs.height !== undefined
    && matches(node.inputs.width, layout.inputs.width) && matches(node.inputs.height, layout.inputs.height));
  if (!latent.length) return;
  // 保持框控画布、布局编码与实际采样尺寸一致，同时保留工作流其它分支。
  for (const node of [layout, boxes, ...latent]) {
    node.inputs.width = width;
    node.inputs.height = height;
  }
}

function dependsOnNode(prompt: ApiPrompt, input: unknown, target: string, visited = new Set<string>()): boolean {
  const link = inputLink(input);
  if (!link || visited.has(link[0])) return false;
  if (link[0] === target) return true;
  visited.add(link[0]);
  const node = prompt[link[0]];
  return !!node && Object.values(node.inputs).some(value => dependsOnNode(prompt, value, target, visited));
}

function buildMingRegionPrompt({ width, height }: { width: number; height: number }, globalPrompt: string, regions: PromptedRegion[]) {
  const layers = [{
    description: globalPrompt || "保持原图中未明确要求修改的区域。",
    coordinates: "cx: 0.500, cy: 0.500, w: 1.000, h: 1.000",
    hierarchy_and_relation: "Base layer: fills the whole canvas, behind every other layer.",
    color_specs: [],
  }];
  for (const region of regions) {
    const cx = ((region.x + region.width / 2) / width).toFixed(5);
    const cy = ((region.y + region.height / 2) / height).toFixed(5);
    const w = (region.width / width).toFixed(5);
    const h = (region.height / height).toFixed(5);
    layers.push({
      description: region.kind === "text" ? `准确生成文字 ${JSON.stringify(region.text)}。${region.prompt}` : region.prompt,
      coordinates: `cx: ${cx}, cy: ${cy}, w: ${w}, h: ${h}`,
      hierarchy_and_relation: "Sits above the layers listed before it.",
      color_specs: [],
    });
  }
  // Ming 原工作流的 Ideogram 转接器用正则解码并固定循环 12 次。直接提供同结构的 JSON，避免截断文本或生成空层。
  return JSON.stringify({
    canvas_settings: { aspect_ratio: `${width}:${height}, ${width} × ${height} px`, ambient_lighting: "", image_style: "" },
    layers,
  });
}

function regionInstructions(globalPrompt: string, regions: PromptedRegion[], width: number, height: number) {
  if (!regions.length) return globalPrompt;
  let objectNumber = 0;
  return [
    globalPrompt && `全局修改要求：${globalPrompt}`,
    `底图尺寸为 ${width}×${height} 像素。按编号完成各选区的修改，保留没有要求修改的区域，最终去除标注数字和边框。`,
    ...regions.map(region => regionDescription(region, region.kind === "text" ? 0 : ++objectNumber)),
  ].filter(Boolean).join("\n\n");
}

function regionDescription({ x, y, width, height, kind, text, prompt }: PromptedRegion, number: number) {
  const position = `左上角 ${Math.round(x)}、${Math.round(y)}，宽 ${Math.round(width)}，高 ${Math.round(height)}`;
  return kind === "text"
    ? `文字框（${position}）：准确生成文字 ${JSON.stringify(text)}。${prompt}`
    : `选区 ${number}（${position}）：${prompt}`;
}

function addRegionNode(prompt: ApiPrompt, node: ApiPrompt[string]) {
  let index = Object.keys(prompt).length + 1;
  while (Object.hasOwn(prompt, String(index))) index++;
  const id = String(index);
  prompt[id] = node;
  return id;
}

function addRegionImage(prompt: ApiPrompt, uploads: RegionImageUpload[], dataUrl: string): [string, number] {
  const nodeId = addRegionNode(prompt, { class_type: "LoadImage", inputs: { image: "" } });
  uploads.push({ nodeId, dataUrl });
  return [nodeId, 0];
}

function onlyRegionOutput(prompt: ApiPrompt, targetIds: string[]) {
  const outputs = Object.entries(prompt).filter(([, node]) => /^SaveImage(?:Advanced)?$/.test(node.class_type)
    && targetIds.some(id => dependsOnNode(prompt, node.inputs.images, id)));
  return outputs.length ? prunePromptToOutputs(prompt, [outputs[0]![0]]) : prompt;
}

function prepareQwenBoard(prompt: ApiPrompt, input: ComfyRegionInput, regions: PromptedRegion[], width: number, height: number) {
  if (!input.image) invalidRegion("Qwen 布局改图需要合成底图");
  const references = input.references ?? [];
  const slots = new Map<string, number>();
  if (input.baseReference) slots.set(input.baseReference, 1);
  for (const [index, reference] of references.entries()) {
    if (slots.has(reference.label)) invalidRegion(`重复的参考图片：${reference.label}`);
    slots.set(reference.label, index + 2);
  }
  const replaceReferences = (text: string) => text.replace(/@?图片([1-9]\d*)/g, (_, number: string) => {
    const slot = slots.get(`图片${number}`);
    if (!slot) invalidRegion(`缺少连接的参考图片「图片${number}」`);
    return `<image${slot}>`;
  });
  const regionList = regions.map(region => ({ ...region, prompt: replaceReferences(region.prompt) }));
  const hasObjectBoxes = regionList.some(region => region.kind !== "text");
  const hasTextBoxes = regionList.some(region => region.kind === "text");
  const placementLines = (input.placements ?? []).map(({ label, x, y, width: placementWidth, height: placementHeight }) => {
    const slot = slots.get(label);
    if (!slot || x < 0 || y < 0 || x + placementWidth > width || y + placementHeight > height) invalidRegion(`布局参考「${label}」位置无效`);
    return `<image${slot}> 摆放于左上角 ${Math.round(x)}、${Math.round(y)}，宽 ${Math.round(placementWidth)}，高 ${Math.round(placementHeight)}。按该位置和尺寸将主体自然融入场景。`;
  });
  const promptText = [
    `<image1> 是 ${width}×${height} 像素的当前画布${hasObjectBoxes ? "，带有编号的编辑区域边框" : "底图"}。根据全局要求和各区域描述输出一张完整作品，保留未要求修改的内容、构图和光影。`,
    hasObjectBoxes && "按编号及像素坐标处理区域，最终画面去除所有选框边框和编号。",
    hasTextBoxes && "按位置、排版和指定字形生成引号中的准确文字。",
    references.length && `其余 ${references.map((_, index) => `<image${index + 2}>`).join("、")} 是参考原图。若为多视图设定图，仅提取目标主体的外观，按底图的构图、姿态和光影融入。`,
    ...placementLines,
    input.prompt.trim() && `全局要求：${replaceReferences(input.prompt.trim())}`,
  ].filter(Boolean).join("\n");
  let objectNumber = 0;
  const description = [promptText, ...regionList.map(region => regionDescription(region, region.kind === "text" ? 0 : ++objectNumber))].join("\n");
  const encoderIds = Object.entries(prompt).flatMap(([id, node]) => node.class_type === "TextEncodeQwenImage21" ? [id] : []);
  for (const id of analyzeComfyWorkflow(prompt).imageLoaders) disconnectUpstreamNode(prompt, id);
  const uploads: RegionImageUpload[] = [];
  const images = [input.image, ...references.map(reference => reference.image)].map(image => addRegionImage(prompt, uploads, image));
  for (const id of encoderIds) {
    const encoder = prompt[id]!;
    const preview = prompt[inputLink(encoder.inputs.prompt)?.[0] ?? ""];
    const promptSwitch = preview?.class_type === "PreviewAny" ? prompt[inputLink(preview.inputs.source)?.[0] ?? ""] : preview;
    const enhancer = prompt[inputLink(promptSwitch?.inputs.on_true)?.[0] ?? ""];
    const batch = prompt[inputLink(enhancer?.inputs.image)?.[0] ?? ""];
    if (input.enhancePrompt && promptSwitch?.class_type === "ComfySwitchNode" && enhancer?.class_type === "TextGenerate" && batch?.class_type === "BatchImagesNode") {
      for (const key of Object.keys(batch.inputs)) if (key.startsWith("images.")) delete batch.inputs[key];
      images.forEach((image, index) => { batch.inputs[`images.image${index}`] = image; });
      promptSwitch.inputs.on_false = description;
      promptSwitch.inputs.switch = true;
      enhancer.inputs.prompt = description;
      enhancer.inputs.thinking = false;
      const clipLoader = prompt[inputLink(enhancer.inputs.clip)?.[0] ?? ""];
      if (clipLoader?.class_type === "CLIPLoader" && clipLoader.inputs.clip_name === "qwen3.5_9b_qwen_image_2.1_pe_t2i.int8_convrot.safetensors") {
        clipLoader.inputs.clip_name = "qwen3.5_9b_qwen_image_2.1_pe_i2i.int8_convrot.safetensors";
      }
    } else {
      encoder.inputs.prompt = description;
    }
    for (const key of Object.keys(encoder.inputs)) if (key.startsWith("images.")) delete encoder.inputs[key];
    images.forEach((image, index) => { encoder.inputs[`images.image_${index + 1}`] = image; });
    encoder.inputs.resolution = 0;
    for (const node of Object.values(prompt)) {
      const link = inputLink(node.inputs.on_false);
      const latent = prompt[inputLink(node.inputs.on_true)?.[0] ?? ""];
      if (node.class_type === "ComfySwitchNode" && link?.[0] === id && link[1] === 2 && latent?.class_type === "EmptyLatentImage") {
        node.inputs.switch = true;
        // Qwen 的显式输出可按 8 像素对齐，参考图分辨率仍由其编码器独立处理。
        Object.assign(latent.inputs, { width: Math.max(8, Math.round(width / 8) * 8), height: Math.max(8, Math.round(height / 8) * 8), batch_size: 1 });
      }
    }
  }
  return { prompt: onlyRegionOutput(prompt, encoderIds), uploads };
}

function withMingReferenceInstructions(input: ComfyRegionInput, width: number, height: number): ComfyRegionInput {
  const references = input.references ?? [];
  const slots = new Map<string, number>();
  if (input.baseReference) slots.set(input.baseReference, 1);
  for (const [index, reference] of references.entries()) {
    if (slots.has(reference.label)) invalidRegion(`重复的参考图片：${reference.label}`);
    slots.set(reference.label, index + 2);
  }
  const replace = (text: string) => text.replace(/@?图片([1-9]\d*)/g, (_, number: string) => {
    const slot = slots.get(`图片${number}`);
    if (!slot) invalidRegion(`缺少连接的参考图片「图片${number}」`);
    return `第 ${slot} 张输入图`;
  });
  const placements = (input.placements ?? []).map(({ label, x, y, width: placementWidth, height: placementHeight }) => {
    const slot = slots.get(label);
    if (!slot || x < 0 || y < 0 || x + placementWidth > width || y + placementHeight > height) invalidRegion(`布局参考「${label}」位置无效`);
    return `把第 ${slot} 张输入图的主体自然融入底图的左上角 ${Math.round(x)}、${Math.round(y)} 处，宽 ${Math.round(placementWidth)}、高 ${Math.round(placementHeight)} 像素。`;
  });
  return {
    ...input,
    prompt: [
      replace(input.prompt),
      references.length && "第 1 张输入图是当前画布底图，其余是按编号引用的图片。保留底图中未要求修改的内容。",
      ...placements,
    ].filter(Boolean).join("\n"),
    regions: input.regions?.map(region => ({ ...region, prompt: replace(region.prompt) })),
  };
}

function applyRegionTextDimensions(prompt: ApiPrompt, selectorId: string, canvasWidth: number, canvasHeight: number, size?: string) {
  const megapixels = { "1K": 1, "2K": 4, "3K": 9, "4K": 16 }[size ?? ""];
  const scale = megapixels ? Math.sqrt(megapixels * 1024 * 1024 / (canvasWidth * canvasHeight)) : 1;
  const factor = Math.min(scale, 4096 / Math.max(canvasWidth, canvasHeight));
  for (const node of Object.values(prompt)) {
    if (!/^Empty.*LatentImage$/.test(node.class_type) || !dependsOnNode(prompt, node.inputs.width, selectorId)
      || !dependsOnNode(prompt, node.inputs.height, selectorId)) continue;
    const multiple = node.class_type === "EmptyLatentImage" ? 8 : 16;
    node.inputs.width = Math.max(64, Math.round(canvasWidth * factor / multiple) * multiple);
    node.inputs.height = Math.max(64, Math.round(canvasHeight * factor / multiple) * multiple);
  }
}

/** 根据调用方的画布和指令构建最终工作流，上传和执行由调用入口负责。 */
export function buildComfyRegionWorkflow(basePrompt: ApiPrompt, input: ComfyRegionInput, ratioOptions?: string[]) {
  const hints = analyzeComfyWorkflow(basePrompt);
  const capabilities = getComfyRegionCapabilities(basePrompt);
  if (hints.hasVideoOutput) invalidRegion("自由画布请选择图片工作流");
  if ((input.canvasWidth !== undefined && input.imageWidth !== undefined && input.canvasWidth !== input.imageWidth)
    || (input.canvasHeight !== undefined && input.imageHeight !== undefined && input.canvasHeight !== input.imageHeight)) {
    invalidRegion("画布尺寸与底图尺寸不一致");
  }
  const canvasWidth = input.canvasWidth ?? input.imageWidth;
  const canvasHeight = input.canvasHeight ?? input.imageHeight;
  const usingMingReferences = input.modelId && capabilities.requiresImage && Object.values(basePrompt).some(node => node.class_type === "TextEncodeMingImageEdit")
    && !!(input.references?.length || input.baseReference || input.placements?.length);
  if (usingMingReferences) input = withMingReferenceInstructions(input, canvasWidth ?? 0, canvasHeight ?? 0);
  const globalPrompt = input.prompt.trim();
  const regions = (input.regions ?? []).map(region => ({ ...region, prompt: region.prompt.trim(), text: region.text?.trim() }));
  if (regions.some(region => region.kind === "text" ? !region.text : !region.prompt)) invalidRegion("请填写每个框的提示词或文字内容");
  if (!globalPrompt && !regions.length && !input.placements?.length) invalidRegion("请输入全局提示词或填写选区提示词");
  if (regions.length) {
    if (!canvasWidth || !canvasHeight) invalidRegion("选区生成需要画布宽度和高度");
    if (capabilities.regionStrategy === "none") invalidRegion("所选 ComfyUI 工作流不支持选区生成");
    for (const [index, { x, y, width, height }] of regions.entries()) {
      if (x < 0 || y < 0 || x + width > canvasWidth || y + height > canvasHeight) invalidRegion(`选区 ${index + 1} 超出画布范围`);
    }
  }
  const imageLoaderId = hints.imageLoaders[0];
  if (capabilities.requiresImage && !input.image) invalidRegion("所选 ComfyUI 工作流需要底图");
  const layouts = nativeRegionLayouts(basePrompt);
  const nativePrompt = layouts.length || capabilities.layoutProfile === "qwenEdit";
  const prompt = applyComfyOverrides(basePrompt, hints, {
    text: nativePrompt ? "" : regionInstructions(globalPrompt, regions, canvasWidth ?? 0, canvasHeight ?? 0),
    ratio: input.ratio,
    size: input.size,
    imageNames: [],
    ratioOptions,
    outputPrefix: `superAgentTv_region_${Date.now().toString(36)}`,
    randomizeSeeds: true,
  });
  if (capabilities.layoutProfile === "qwenEdit") {
    if (!canvasWidth || !canvasHeight) invalidRegion("Qwen 布局改图需要画布宽度和高度");
    return prepareQwenBoard(prompt, input, regions, canvasWidth, canvasHeight);
  }
  if (input.modelId && !capabilities.requiresImage && !nativePrompt && hints.ratioSelector && canvasWidth && canvasHeight) {
    applyRegionTextDimensions(prompt, hints.ratioSelector.id, canvasWidth, canvasHeight, input.size);
  }
  const uploads: RegionImageUpload[] = [];
  const isMoss = capabilities.layoutProfile === "mossLayout";
  for (const id of isMoss ? hints.imageLoaders : hints.imageLoaders.slice(1)) disconnectUpstreamNode(prompt, id);
  if (!isMoss && imageLoaderId && input.image) uploads.push({ nodeId: imageLoaderId, dataUrl: input.image });
  if (usingMingReferences) {
    const images = (input.references ?? []).map(({ image }) => addRegionImage(prompt, uploads, image));
    for (const node of Object.values(prompt)) {
      if (node.class_type !== "TextEncodeMingImageEdit") continue;
      images.forEach((image, index) => { node.inputs[`images.image_${index + 2}`] = image; });
    }
  }
  let enhancerImage: [string, number] | undefined;
  const mingEncoders = new Set<string>();
  for (const { id, boxId, moss } of layouts) {
    const layout = prompt[id]!;
    const boxes = prompt[boxId]!;
    const sizeWidth = canvasWidth ?? 1024;
    const sizeHeight = canvasHeight ?? 1024;
    if (moss && canvasWidth && canvasHeight) {
      const align = (value: number) => Math.max(64, Math.min(16384, Math.round(value / 16) * 16));
      updateMossDimensions(prompt, layout, boxes, align(canvasWidth), align(canvasHeight));
    }
    const boxWidth = getBoxDimension(prompt, boxes.inputs.width, sizeWidth);
    const boxHeight = getBoxDimension(prompt, boxes.inputs.height, sizeHeight);
    const sourceWidth = canvasWidth ?? boxWidth;
    const sourceHeight = canvasHeight ?? boxHeight;
    const boxList: PromptedRegion[] = input.regions === undefined
      ? input.selection ? [{ ...input.selection, prompt: globalPrompt }] : []
      : regions;
    const scale = (start: number, length: number, source: number, target: number) => {
      const min = Math.max(0, Math.min(target - 1, Math.round(start / source * target)));
      const max = Math.min(target, Math.round((start + length) / source * target));
      return { start: min, length: Math.max(1, max - min) };
    };
    boxes.inputs.editor_state = { __value__: boxList.map(region => {
      const horizontal = scale(region.x, region.width, sourceWidth, boxWidth);
      const vertical = scale(region.y, region.height, sourceHeight, boxHeight);
      return {
        x: horizontal.start, y: vertical.start, width: horizontal.length, height: vertical.length,
        metadata: { type: region.kind === "text" ? "text" : "obj", text: region.text ?? "", desc: region.prompt, palette: region.palette ?? [] },
      };
    }) };
    delete boxes.inputs.bboxes;
    delete boxes.inputs.last_incoming;
    if (moss) {
      layout.inputs.prompt = globalPrompt;
      layout.inputs.character_boxes = boxList.flatMap((region, index) => region.kind !== "text" && region.character ? [index + 1] : []).join(",");
      for (const node of Object.values(prompt)) {
        if (node.class_type !== "ComfySwitchNode" || !dependsOnNode(prompt, node.inputs.on_false, id)) continue;
        const directEnhancer = inputLink(node.inputs.on_true);
        const enhancer = prompt[directEnhancer?.[0] ?? ""];
        if (!directEnhancer || enhancer?.class_type !== "TextGenerate") continue;
        // 扩写只改全局场景描述。再次应用原生布局，保留物体、文字框及坐标。
        const enhanced = addRegionNode(prompt, { class_type: layout.class_type, inputs: { ...layout.inputs, prompt: directEnhancer } });
        node.inputs.on_true = [enhanced, 0];
        node.inputs.switch = Boolean(input.enhancerImage || input.enhancePrompt);
        enhancer.inputs.prompt = globalPrompt;
        enhancer.inputs.thinking = false;
        if (input.enhancerImage) {
          enhancerImage ??= addRegionImage(prompt, uploads, input.enhancerImage);
          enhancer.inputs.image = enhancerImage;
        }
      }
    } else {
      layout.inputs.high_level_description = globalPrompt;
      if (input.regions !== undefined) layout.inputs.background = "";
      for (const [encoderId, node] of Object.entries(prompt)) {
        if (node.class_type !== "TextEncodeMingImageEdit") continue;
        const link = inputLink(node.inputs.prompt);
        const adapter = link && prompt[link[0]];
        if (adapter?.class_type === "StringFormat" && typeof adapter.inputs.f_string === "string"
          && adapter.inputs.f_string.includes('"canvas_settings"') && adapter.inputs.f_string.includes('"layers"')
          && dependsOnNode(prompt, node.inputs.prompt, id)) {
          node.inputs.prompt = boxList.length
            ? buildMingRegionPrompt({ width: sourceWidth, height: sourceHeight }, globalPrompt, boxList)
            : globalPrompt;
          mingEncoders.add(encoderId);
        }
      }
    }
  }
  if (mingEncoders.size) {
    const imageOutputs = Object.entries(prompt).filter(([, node]) => /^(SaveImage(?:Advanced)?|PreviewImage)$/.test(node.class_type)
      && [...mingEncoders].some(id => dependsOnNode(prompt, node.inputs.images, id)));
    const savedOutputs = imageOutputs.filter(([, node]) => node.class_type !== "PreviewImage");
    const outputs = savedOutputs.length ? savedOutputs : imageOutputs;
    if (!outputs.length) invalidRegion("Ming 区域框控工作流没有连接到生成结果的图片输出");
    // ComfyUI 也会执行独立的预览输出。只执行实际生成图的分支，避免预览重新触发旧的固定次数循环。
    const result = prunePromptToOutputs(prompt, outputs.map(([id]) => id));
    return { prompt: result, uploads: uploads.filter(upload => !!result[upload.nodeId]) };
  }
  if (isMoss && input.enhancerImage && !enhancerImage) invalidRegion("所选 MOSS 工作流没有可接收参考图的提示词增强节点");
  return { prompt: isMoss ? onlyRegionOutput(prompt, layouts.map(layout => layout.id)) : prompt, uploads };
}

export async function generateRegion(
  input: ComfyRegionInput,
  signal?: AbortSignal,
  onProgress?: ComfyProgressCallback,
  onSubmitted?: ComfySubmittedCallback,
): Promise<{ dataUrl: string; mimeType: string }> {
  signal?.throwIfAborted();
  onProgress?.({ stage: "preparing", percent: 2, message: "正在读取 ComfyUI 工作流…" });
  const workflows = await listComfyWorkflows(signal);
  const { workflowId, prompt: basePrompt, mjStyled } = selectComfyRegionWorkflow(workflows, input);
  const ratioOptions = input.ratio ? await listResolutionSelectorOptions(signal).catch(() => undefined) : undefined;
  const { prompt, uploads } = buildComfyRegionWorkflow(basePrompt, input, ratioOptions);
  const images = uploads.map(({ nodeId, dataUrl }) => ({ nodeId, ...dataUrlBytes(dataUrl) }));
  for (const [index, { nodeId, bytes, mimeType }] of images.entries()) {
    signal?.throwIfAborted();
    onProgress?.({ stage: "preparing", percent: 2 + Math.round(index / images.length * 6), exact: true, message: `正在上传参考素材 (${index + 1}/${images.length})…` });
    if (prompt[nodeId]) prompt[nodeId]!.inputs.image = await uploadComfyAsset(bytes, mimeType, signal);
  }

  signal?.throwIfAborted();
  const result = await runComfyWorkflow({ workflowId, prompt }, signal, onProgress, onSubmitted);
  for (const item of result.items) {
    signal?.throwIfAborted();
    if (mjStyled && item.type !== "output") continue;
    const output = await fetchComfyOutput(item, signal);
    if (!output?.byteLength) continue;
    const outputMime = detectMimeType(output, mimeFromName(item.filename));
    if (!outputMime.startsWith("image/")) continue;
    return { dataUrl: `data:${outputMime};base64,${Buffer.from(output).toString("base64")}`, mimeType: outputMime };
  }
  throw new Error("ComfyUI 未返回可用的图片结果");
}
