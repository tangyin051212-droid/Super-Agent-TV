import { t, translateMessage } from "@/lib/i18n";
import { mkdir, readFile, realpath, stat, unlink } from "@super-agent-tv/file";
import { ASSET_ROOT } from "@super-agent-tv/asset-paths";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import { aspectRatioPattern, getQuoteTotal, type Provider, type ProviderProgress, type ProviderTaskData } from "@super-agent-tv/providers";
import type { GeneratedMedia, MediaGenerationRequest, MediaModel, MediaReference } from "@super-agent-tv/tools-scaffold/runtime";
import conf from "@/utils/conf";
import { getAccountProvider } from "@/utils/ai/provider";
import { getMediaProvider, listMediaProviders, loadMediaProviderSource } from "@/utils/media/provider";
import { safeFetch } from "@/utils/media/safeFetch";
import { lockWorkspaceFiles, resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";
import { createWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { beginGeneration, getProviderPrice } from "@/utils/media/billing";
import { detectMimeType, readPriceReference } from "@/utils/media/priceReference";
import { applyModelSelection } from "@/utils/media/modelSelection";
import { modelGateway } from "@/utils/multiTenant/gateway";
import { generateComfyMedia, listComfyMediaModels, mimeFromName } from "@/utils/comfy/generate";
import { checkComfyPrompt, fetchComfyOutput } from "@/utils/comfy";

const maxMediaSize = 100 * 1024 * 1024;
export type MediaGenerationCheckpoint = {
  providerData?: ProviderTaskData;
  assets?: Extract<MediaAsset, { type: "url" }>[];
  assetCount?: number;
  files?: (GeneratedMedia & { index: number; hash: string })[];
};

type MediaGenerationTask = {
  taskId: string;
  resume: boolean;
  checkpoint: MediaGenerationCheckpoint;
  modelRouteCipher?: string;
  onProgress?: (progress: ProviderProgress) => void;
  save: (patch: Partial<MediaGenerationCheckpoint>) => Promise<void>;
};
const notSubmittedFailures = new WeakSet<object>();

export function isMediaNotSubmitted(cause: unknown) {
  return !!cause && typeof cause === "object" && notSubmittedFailures.has(cause);
}
const mediaExtensions: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
  "image/avif": "avif", "image/bmp": "bmp", "image/tiff": "tiff",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/ogg": "ogv",
  "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg", "audio/webm": "webm",
  "audio/flac": "flac", "audio/aac": "aac", "audio/mp4": "m4a", "audio/opus": "opus", "audio/pcm": "pcm",
};

function invalid(message: string): never {
  throw Object.assign(new Error(message), { status: 400 });
}

function requireGenerationMode(task?: MediaGenerationTask) {
  if (modelGateway.enabled()) {
    if (!task?.modelRouteCipher) invalid("多租户媒体生成必须通过持久任务提交");
  } else if (task?.modelRouteCipher) {
    throw Object.assign(new Error("多租户模型路由尚未开启"), { status: 403 });
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function imageOptions(value: unknown, pattern: RegExp) {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string" && item.length <= 64 && item === item.trim() && pattern.test(item)))] : undefined;
}

export async function listMediaModels(options?: { includeHidden?: boolean }): Promise<MediaModel[]> {
  const comfy = await listComfyMediaModels().catch(() => []);
  if (modelGateway.enabled()) return [...comfy, ...await modelGateway.catalog(["image", "video", "audio"])];
  const installedProviders = await listMediaProviders();
  installedProviders.sort((left, right) => Number(right.id === "toonflow") - Number(left.id === "toonflow"));
  // ACT: 模型能力以已安装源码为准，读取目录不请求在线预设；旧源码需更新后才能获得新增能力。
  const all: MediaModel[] = [...comfy, ...installedProviders.filter(provider => provider.id !== "toonflow" || !!getAccountProvider()).flatMap(provider => provider.models.flatMap(model => {
    if (model.type !== "image" && model.type !== "video" && model.type !== "audio") return [];
    return [{
      providerId: provider.id, providerLabel: provider.label, modelId: model.id, label: model.label, type: model.type,
      ...(Array.isArray(model.legacyModelIds) && model.legacyModelIds.length
        ? { legacyModelIds: model.legacyModelIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0) }
        : {}),
      supportsPrice: "supportsPrice" in provider && provider.supportsPrice === true,
      rules: model.rules,
      mode: model.mode, durationResolutionMap: model.durationResolutionMap, audio: model.audio,
      ...(model.type === "audio" ? { voices: model.voices } : {}),
      ...(model.type === "image" ? {
        imageSizes: imageOptions(model.imageSizes, /^[^\u0000-\u001f\u007f]+$/),
        imageRatios: imageOptions(model.imageRatios, aspectRatioPattern),
      } : {}),
    } as MediaModel];
  }))];
  // 保持原有的类型交错顺序（未配置模型选择管理时列表与旧版完全一致），
  // 只在各自类型内部应用「模型选择管理」的隐藏与排序。
  const buckets: Record<"image" | "video" | "audio", MediaModel[]> = { image: [], video: [], audio: [] };
  for (const item of all) buckets[item.type].push(item);
  const ordered: Record<"image" | "video" | "audio", MediaModel[]> = {
    image: applyModelSelection("image", buckets.image, options),
    video: applyModelSelection("video", buckets.video, options),
    audio: applyModelSelection("audio", buckets.audio, options),
  };
  const cursors: Record<"image" | "video" | "audio", number> = { image: 0, video: 0, audio: 0 };
  const result: MediaModel[] = [];
  for (const item of all) {
    const next = ordered[item.type][cursors[item.type]++];
    if (next) result.push(next);
  }
  return result;
}

export async function readReference(cwd: string, reference: MediaReference, mediaType: string, signal?: AbortSignal): Promise<Extract<MediaInput, { type: "base64" }>> {
  signal?.throwIfAborted();
  const { path } = await resolveWorkspacePath(cwd, reference.path);
  const info = await stat(path);
  if (!info.isFile() || info.size > maxMediaSize) invalid("参考媒体须为不超过 100 MB 的文件");
  const bytes = await readFile(path, { signal });
  if (!bytes.length || bytes.length > maxMediaSize) invalid("参考媒体为空或超过 100 MB");
  const mimeType = detectMimeType(bytes, reference.mimeType);
  if (!mimeType.startsWith(`${mediaType}/`)) invalid(t`参考媒体类型须为 ${mediaType}`);
  return { type: "base64", data: bytes.toString("base64"), mimeType, name: reference.path };
}

async function downloadAsset(url: string, signal?: AbortSignal, onDownloadRatio?: (ratio: number) => void) {
  if (!/^https?:\/\//i.test(url)) invalid("生成结果必须使用 HTTP 或 HTTPS 地址");
  const response = await safeFetch(url, { signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error(t`下载生成结果失败（HTTP ${response.status}）`), {
      code: [401, 403, 404, 410].includes(response.status) ? "MEDIA_ASSET_URL_EXPIRED" : "MEDIA_ASSET_DOWNLOAD_FAILED",
    });
  }
  const totalBytes = Number(response.headers.get("content-length")) || 0;
  if (totalBytes > maxMediaSize) {
    await response.body?.cancel();
    invalid("生成文件不能超过 100 MB");
  }
  const reader = response.body?.getReader();
  if (!reader) invalid("生成结果为空");
  const chunks: Uint8Array[] = [];
  let size = 0;
  let lastReportedRatio = -1;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxMediaSize) invalid("生成文件不能超过 100 MB");
      chunks.push(value);
      if (totalBytes > 0 && onDownloadRatio) {
        const ratio = Math.min(1, size / totalBytes);
        if (ratio - lastReportedRatio >= 0.05 || ratio >= 1) {
          lastReportedRatio = ratio;
          onDownloadRatio(ratio);
        }
      }
    }
  } finally { await reader.cancel(); }
  return { bytes: Buffer.concat(chunks, size), mimeType: response.headers.get("content-type") ?? "" };
}

async function assetBytes(asset: MediaAsset, mediaType: "image" | "video" | "audio", signal?: AbortSignal, onDownloadRatio?: (ratio: number) => void) {
  if (!asset || asset.mediaType !== mediaType) invalid("供应商返回的媒体类型不正确");
  let bytes: Uint8Array;
  let mimeType = asset.mimeType ?? "";
  if (asset.type === "url") {
    const result = await downloadAsset(asset.url, signal, onDownloadRatio);
    bytes = result.bytes;
    const responseMimeType = result.mimeType.split(";")[0].trim().toLowerCase();
    mimeType = responseMimeType && responseMimeType !== "application/octet-stream" ? result.mimeType : mimeType;
  } else if (asset.type === "base64") {
    const data = /^data:([^;,]+);base64,([\s\S]+)$/.exec(asset.data);
    const content = (data?.[2] ?? asset.data).replace(/\s/g, "");
    if (content.length > Math.ceil(maxMediaSize / 3) * 4 || !/^[a-zA-Z0-9+/]*={0,2}$/.test(content) || content.length % 4 === 1) invalid("生成结果的 base64 内容无效或超过 100 MB");
    bytes = Buffer.from(content, "base64");
    mimeType = data?.[1] ?? mimeType;
  } else if (asset.type === "binary" && ArrayBuffer.isView(asset.data) && asset.data.BYTES_PER_ELEMENT === 1) {
    bytes = asset.data;
  } else { return invalid("供应商返回了无效的媒体结果"); }
  if (!bytes.byteLength || bytes.byteLength > maxMediaSize) invalid("生成文件为空或超过 100 MB");
  mimeType = detectMimeType(bytes, mimeType);
  if (!mimeType.startsWith(`${mediaType}/`) || !mediaExtensions[mimeType]) invalid("生成结果不是支持的图片、视频或音频格式");
  return { bytes, mimeType };
}

async function constrainVideoDuration(directory: string, bytes: Uint8Array, duration: number, signal?: AbortSignal) {
  const token = crypto.randomUUID().replaceAll("-", "");
  const input = join(directory, `.gemini-video-trim-${token}.mp4`);
  const output = join(directory, `.gemini-video-trim-${token}-out.mp4`);
  try {
    await writeWorkspaceFile(input, bytes, true);
    const ffmpeg = await createWorkspaceFfmpeg(directory, signal);
    await new Promise<void>((resolve, reject) => {
      ffmpeg(input)
        .setStartTime(0)
        .duration(duration)
        .videoCodec("libx264")
        .audioCodec("aac")
        .format("mp4")
        .on("end", () => resolve())
        .on("error", reject)
        .save(output);
    });
    return new Uint8Array(await readFile(output, { signal }));
  } finally {
    await unlink(input).catch(() => {});
    await unlink(output).catch(() => {});
  }
}

function resumableAssets(assets: MediaAsset[], mediaType: "image" | "video" | "audio") {
  for (const asset of assets) {
    if (!asset || asset.mediaType !== mediaType || !["url", "base64", "binary"].includes(asset.type)) invalid("供应商返回的媒体类型不正确");
    if (asset.type === "url" && (typeof asset.url !== "string" || !/^https?:\/\//i.test(asset.url))) invalid("生成结果必须使用 HTTP 或 HTTPS 地址");
  }
  return assets.every(asset => asset.type === "url") ? assets.map(asset => {
    const value = asset as Extract<MediaAsset, { type: "url" }>;
    return { type: "url" as const, mediaType, url: value.url, ...(typeof value.mimeType === "string" ? { mimeType: value.mimeType } : {}) };
  }) : undefined;
}

async function prepareRequest<T>(directory: string | undefined, mediaType: "image" | "video" | "audio", request: MediaGenerationRequest,
  read: (cwd: string, reference: MediaReference, type: string, signal?: AbortSignal) => Promise<T>, signal?: AbortSignal) {
  // ACT: 仅向已适配引用映射的内置供应商传递，其他第三方适配器仍接收原有公共参数。
  const referenceOrder = mediaType === "video" && ["toonflow", "apiMart", "metaso", "compshare", "agnes", "muse", "doubao"].includes(request.providerId) ? request.referenceOrder : undefined;
  if (referenceOrder) {
    const media = { image: request.images, video: request.videos, audio: request.audios };
    for (const [index, reference] of referenceOrder.entries()) {
      const available = reference.type === "text" || ("index" in reference
        ? Number.isSafeInteger(reference.index) && reference.index >= 0 && !!media[reference.type]?.[reference.index]
        : !!request[reference.type]);
      if (!available) invalid(`参考 ${index + 1} 指向的素材不存在，请重新选择引用`);
    }
    for (const match of request.prompt.matchAll(/\{\{ref (\d+)\}\}/g)) {
      if (!referenceOrder[Number(match[1]) - 1]) invalid(`引用标记 ${match[0]} 没有对应素材，请重新选择引用`);
    }
  }
  const references = async (items: MediaReference[] | undefined, type: string) => {
    if (!items?.length) return items ? [] : undefined;
    if (!directory) invalid("参考媒体需要工作目录");
    // ACT: 单次请求顺序处理引用，避免数十个参考媒体同时启动探测进程。
    const result: T[] = [];
    for (const item of items) result.push(await read(directory, item, type, signal));
    return result;
  };
  const images = await references(request.images, "image");
  if (mediaType === "audio") return {
    type: "audio" as const, model: request.modelId, text: request.prompt, images, videos: await references(request.videos, "video"), audios: await references(request.audios, "audio"), other: request.other,
    voice: request.voice, speed: request.speed, volume: request.volume, pitch: request.pitch, language: request.language, format: request.format, sampleRate: request.sampleRate,
  };
  if (mediaType === "image") return { type: "image" as const, model: request.modelId, prompt: request.prompt, images, ratio: request.ratio, size: request.size, other: request.other };
  return {
    type: "video" as const, model: request.modelId, prompt: request.prompt, images, other: request.other,
    ...(referenceOrder ? { referenceOrder } : {}),
    videos: await references(request.videos, "video"), audios: await references(request.audios, "audio"),
    firstFrame: (await references(request.firstFrame ? [request.firstFrame] : undefined, "image"))?.[0],
    lastFrame: (await references(request.lastFrame ? [request.lastFrame] : undefined, "image"))?.[0],
    ratio: request.ratio, resolution: request.resolution, duration: request.duration, generateAudio: request.generateAudio, mode: request.mode,
  };
}

async function configuredProvider(request: MediaGenerationRequest, mediaType: "image" | "video" | "audio", signal?: AbortSignal, directory?: string,
  saveTaskData?: (data: ProviderTaskData) => Promise<void>, resume = false, modelRouteCipher?: string, reportProgress?: (progress: ProviderProgress) => void) {
  if (modelGateway.enabled() || modelRouteCipher) {
    const { upstream } = await modelGateway.resolve(mediaType, request.providerId, request.modelId, modelRouteCipher, request);
    const provider = await loadMediaProviderSource(upstream.source, upstream.config, signal, undefined, directory, saveTaskData, upstream.cloud, reportProgress);
    return { provider, request: { ...request, providerId: provider.id, modelId: upstream.upstreamModelId } };
  }
  const info = await getMediaProvider(request.providerId);
  if (!resume && !info.models.some(model => model.id === request.modelId && model.type === mediaType)) invalid("所选媒体模型不存在或类型不匹配，请重新选择");
  const configurations = record(conf.get("settings", {}).mediaProviderConfigs);
  const provider = await loadMediaProviderSource(info.source, record(configurations[info.id]), signal, undefined, directory, saveTaskData, false, reportProgress);
  return { provider, request };
}

async function preparePriceRequest(directory: string | undefined, mediaType: "image" | "video" | "audio", request: MediaGenerationRequest, signal?: AbortSignal) {
  // ACT: 估价的瓶颈是读参考媒体信息（本地 ComfyUI 满载时尤其慢）。
  // 本地 provider 不产生费用，估价失败不影响提交，放宽到 15 秒避免拖慢界面；
  // 计费 provider 仍用 5 秒，超时即提示重试。
  const deadline = AbortSignal.timeout(request.providerId === "comfyui" ? 15000 : 5000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const prepared = await prepareRequest(directory, mediaType, request, readPriceReference, combined);
    if (prepared.type === "video") delete prepared.referenceOrder;
    return prepared;
  }
  catch (error) {
    signal?.throwIfAborted();
    if (deadline.aborted) throw new Error("读取参考媒体信息超时，请稍后重试");
    throw error;
  }
}

export async function getMediaPrice(directory: string | undefined, mediaType: "image" | "video" | "audio", request: MediaGenerationRequest, signal?: AbortSignal, fresh = false, videoDurations?: number[]) {
  signal?.throwIfAborted();
  if (modelGateway.enabled()) {
    const quote = await modelGateway.quoteRequest(mediaType, request.providerId, request.modelId, request);
    return { ...quote, price: `${quote.amount} ${quote.currency}`, tips: translateMessage("平台售价，按实际用量结算"), totalAmount: getQuoteTotal(quote.amount) };
  }
  const { provider } = await configuredProvider(request, mediaType, signal, directory);
  if (!provider.getPrice) return null;
  const prepared = await preparePriceRequest(directory, mediaType, request, signal);
  signal?.throwIfAborted();
  // 参考视频提交前会被截取时，按截取后的时长估价，不超过文件实际时长。
  if (prepared.type === "video" && videoDurations) prepared.videos = prepared.videos?.map((video, index) => videoDurations[index] === undefined ? video
    : { ...video, duration: Math.min(video.duration ?? Infinity, videoDurations[index]) });
  return getProviderPrice(provider, prepared, fresh);
}

export async function generateMedia(
  cwd: string,
  mediaType: "image" | "video" | "audio",
  request: MediaGenerationRequest,
  signal?: AbortSignal,
  task?: MediaGenerationTask,
): Promise<GeneratedMedia[]> {
  requireGenerationMode(task);
  const checkpoint = task?.checkpoint;
  let submitted = task?.resume === true || !!checkpoint?.providerData || checkpoint?.assetCount !== undefined || !!checkpoint?.files?.length;
  try {
    return await executeMedia(cwd, mediaType, request, signal, task, () => { submitted = true; });
  } catch (cause) {
    // ACT: 仅宿主确认尚未调用供应商的异常证明未提交；供应商错误码不能伪造此证据。
    if (!task?.modelRouteCipher || submitted) throw cause;
    const failure = cause instanceof Error ? cause : new Error(String(cause));
    notSubmittedFailures.add(failure);
    throw failure;
  }
}

async function executeMedia(
  cwd: string,
  mediaType: "image" | "video" | "audio",
  request: MediaGenerationRequest,
  signal: AbortSignal | undefined,
  task: MediaGenerationTask | undefined,
  markSubmitted: () => void,
): Promise<GeneratedMedia[]> {
  signal?.throwIfAborted();
  if (!request.prompt.trim()) invalid("请输入生成提示词");
  const modelRouteCipher = task?.modelRouteCipher;
  const directory = await realpath(cwd);
  // 画布节点均显式传入「资产/<画布名>/<类型>/<nodeId>」，此处仅为兜底。
  const outputDirectory = request.outputDirectory ?? `${ASSET_ROOT}/生成`;
  await resolveWorkspacePath(directory, outputDirectory, true);
  const checkpoint = task?.checkpoint;
  const saved = new Map<number, GeneratedMedia>();
  for (const file of checkpoint?.files ?? []) {
    const expected = join(outputDirectory, `${mediaType}${task!.taskId.replaceAll("-", "")}${file.index}.${mediaExtensions[file.mimeType]}`).replace(/\\/g, "/");
    if (file.path !== expected || file.mediaType !== mediaType) invalid("任务结果文件记录与原生成请求不匹配");
    const { path } = await resolveWorkspacePath(directory, file.path);
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size > maxMediaSize) invalid("任务结果文件已被修改，不能覆盖");
      const bytes = await readFile(path, { signal });
      if (createHash("sha256").update(bytes).digest("hex") !== file.hash) invalid("任务结果文件已被修改，不能覆盖");
      saved.set(file.index, { path: file.path, mimeType: file.mimeType, mediaType });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  if (checkpoint?.assetCount && saved.size === checkpoint.assetCount && [...saved.keys()].every(index => index >= 0 && index < checkpoint.assetCount!)) {
    return Array.from({ length: checkpoint.assetCount }, (_, index) => saved.get(index)!);
  }
  let finish = () => {};
  const report = (progress: ProviderProgress) => {
    try { task?.onProgress?.(progress); }
    catch { /* 进度上报不影响主生成流程 */ }
  };
  const resumeAssets = async () => {
    // ComfyUI 提交后已落盘 promptId：先只读复查队列/历史，绝不重新提交工作流。
    const savedPromptId = (checkpoint?.providerData as { promptId?: unknown } | undefined)?.promptId;
    if (request.providerId === "comfyui" && typeof savedPromptId === "string" && savedPromptId && !checkpoint?.assets) {
      const check = await checkComfyPrompt(savedPromptId, signal, report);
      if (check.state === "running" || check.state === "queued") {
        // 仍在执行/排队：持续轮询直到完成或取消，不重新提交。
        for (;;) {
          signal?.throwIfAborted();
          await new Promise(resolve => setTimeout(resolve, 3000));
          const next = await checkComfyPrompt(savedPromptId, signal, report);
          if (next.state === "completed") {
            const assets: MediaAsset[] = [];
            for (const item of next.items ?? []) {
              const bytes = await fetchComfyOutput(item, signal);
              if (!bytes?.byteLength) continue;
              const mimeType = detectMimeType(bytes, mimeFromName(item.filename));
              if (!mimeType.startsWith(`${mediaType}/`)) continue;
              assets.push({ mediaType, type: "binary", data: bytes, mimeType });
            }
            if (!assets.length) invalid("ComfyUI 恢复任务未返回可用的生成结果");
            return assets;
          }
          if (next.state === "error") throw new Error(next.message || "ComfyUI 恢复任务执行失败");
          if (next.state === "missing") throw new Error(next.message || "ComfyUI 任务已不在队列与历史中，无法恢复");
        }
      }
      if (check.state === "error") throw new Error(check.message || "ComfyUI 任务执行失败");
      if (check.state === "missing") throw new Error(check.message || "ComfyUI 任务已不在队列与历史中，请重新生成");
      // completed：继续走下方通用的取回流程。
    }
    const { provider } = await configuredProvider(request, mediaType, signal, directory, data => task!.save({ providerData: data }), true, modelRouteCipher, report);
    if (!checkpoint?.providerData || !provider.resumeTask) {
      throw Object.assign(new Error("该任务没有可恢复的供应商凭据，无法查询原任务"), { code: "MEDIA_RESUME_UNAVAILABLE" });
    }
    requireGenerationMode(task);
    finish();
    if (!modelRouteCipher) finish = beginGeneration(provider);
    report({ stage: "generating", percent: 20, message: "正在恢复查询任务进度…" });
    // 豆包首轮有时只返回确认询问，恢复时使用原任务选定的模型和画幅。
    if (mediaType === "image" && request.providerId === "doubao" && checkpoint.providerData.browserResult === "doubaoImage") {
      return provider.resumeTask({ model: request.modelId, ratio: request.ratio ?? "auto", ...checkpoint.providerData });
    }
    // 恢复只使用已保存的凭据，不重新读取参考文件、预处理或提交生成。
    return provider.resumeTask(checkpoint.providerData);
  };
  const written: string[] = [];
  const result: GeneratedMedia[] = [];
  try {
    signal?.throwIfAborted();
    let assets: MediaAsset[] | undefined;
    if (checkpoint?.assets?.length && !task?.resume) {
      // 前次已拿到供应商成品地址、仅下载/保存中断：直接复用地址取回，不重复提交生成。
      assets = checkpoint.assets;
    } else if (task?.resume && (checkpoint?.assets?.length || checkpoint?.providerData || checkpoint?.assetCount !== undefined)) {
      assets = checkpoint?.assets ?? await resumeAssets();
    } else if (request.providerId === "comfyui") {
      signal?.throwIfAborted();
      if (mediaType === "audio") invalid("ComfyUI 不支持音频生成");
      requireGenerationMode(task);
      markSubmitted();
      report({ stage: "preparing", percent: 2, message: "正在准备 ComfyUI 工作流…" });
      // 提交成功立刻把 promptId 写入检查点：断线/重启后按 ID 只读恢复，绝不重复提交。
      assets = await generateComfyMedia(directory, mediaType as "image" | "video", request, signal, report,
        promptId => task?.save({ providerData: { promptId } }));
    } else {
      const { provider, request: upstreamRequest } = await configuredProvider(request, mediaType, signal, directory,
        task ? data => task.save({ providerData: data }) : undefined, false, modelRouteCipher, report);
      const generate = mediaType === "image" ? provider.generateImage : mediaType === "video" ? provider.generateVideo : provider.generateAudio;
      if (typeof generate !== "function") invalid(t`此供应商不支持${translateMessage({ image: "图片", video: "视频", audio: "音频" }[mediaType])}生成`);
      const rules = Array.isArray(provider.rules) ? provider.rules : [];
      if (provider.id !== "toonflow" && rules.some(rule => rule.field === "apiKey")
        && (typeof provider.config.apiKey !== "string" || !provider.config.apiKey.trim())
        && (typeof provider.config.backupApiKeys !== "string" || !provider.config.backupApiKeys.trim())) invalid("请先在媒体模型设置中配置供应商 API Key");
      const hasRefs = Boolean(
        upstreamRequest.images?.length
        || ("videos" in upstreamRequest && upstreamRequest.videos?.length)
        || ("audios" in upstreamRequest && upstreamRequest.audios?.length)
        || ("firstFrame" in upstreamRequest && upstreamRequest.firstFrame)
        || ("lastFrame" in upstreamRequest && upstreamRequest.lastFrame)
      );
      if (hasRefs) report({ stage: "preparing", percent: 5, message: "正在准备参考素材…" });
      const { type, ...parameters } = await prepareRequest(directory, mediaType, upstreamRequest, readReference, signal);
      signal?.throwIfAborted();
      requireGenerationMode(task);
      if (!modelRouteCipher) finish = beginGeneration(provider);
      markSubmitted();
      report({ stage: "submitting", percent: 10, message: "正在提交生成请求…" });
      assets = type === "audio" ? await provider.generateAudio!(parameters as AudioRequest)
        : type === "image" ? await provider.generateImage!(parameters as ImageRequest) : await provider.generateVideo!(parameters as VideoRequest);
    }
    if (!Array.isArray(assets) || !assets.length) invalid("供应商未返回生成结果");
    if (task?.resume && checkpoint?.assetCount !== undefined && checkpoint.assetCount !== assets.length) invalid("恢复任务的结果数量发生变化");
    // ACT: 只持久化下载地址；二进制直接落盘，避免把大媒体复制进任务 JSON。未落盘部分由 resumeTask 重新取回。
    await task?.save({ assetCount: assets.length, assets: resumableAssets(assets, mediaType) });
    let refreshed = false;
    for (let index = 0; index < assets.length; index++) {
      signal?.throwIfAborted();
      const existing = saved.get(index);
      if (existing) { result.push(existing); continue; }
      const totalAssets = assets.length;
      const downloadBase = 90 + Math.floor((index / totalAssets) * 8);
      const downloadSpan = Math.max(1, Math.floor(8 / totalAssets));
      if (assets[index]?.type === "url") {
        report({ stage: "downloading", percent: downloadBase, exact: true, message: totalAssets > 1 ? `正在下载结果 (${index + 1}/${totalAssets})…` : "正在下载生成结果…" });
      }
      const onRatio = (ratio: number) => {
        report({
          stage: "downloading",
          percent: Math.min(98, downloadBase + Math.round(ratio * downloadSpan)),
          exact: true,
          message: totalAssets > 1 ? `正在下载结果 (${index + 1}/${totalAssets})` : "正在下载结果",
        });
      };
      let content: Awaited<ReturnType<typeof assetBytes>>;
      try { content = await assetBytes(assets[index]!, mediaType, signal, onRatio); }
      catch (cause) {
        if (refreshed || !checkpoint?.providerData || (cause as { code?: string } | null)?.code !== "MEDIA_ASSET_URL_EXPIRED") throw cause;
        // 下载地址过期时只重新查询原任务一次，不重提生成，也不无限重试同一失效地址。
        assets = await resumeAssets();
        refreshed = true;
        if (!Array.isArray(assets) || assets.length !== checkpoint.assetCount) invalid("恢复任务的结果数量发生变化");
        await task!.save({ assets: resumableAssets(assets, mediaType) });
        content = await assetBytes(assets[index]!, mediaType, signal, onRatio);
      }
      let { bytes, mimeType } = content;
      // Gemini's webpage can return its native 10/20 second clip even when the
      // prompt asked for a shorter duration.  Keep the requested node setting
      // authoritative by trimming the downloaded MP4 before it reaches the
      // canvas.  Other media types and providers keep their original bytes.
      if (mediaType === "video" && request.providerId === "geminiWeb" && request.duration && request.duration > 0 && mimeType === "video/mp4") {
        bytes = await constrainVideoDuration(directory, bytes, request.duration, signal);
        mimeType = "video/mp4";
      }
      signal?.throwIfAborted();
      report({ stage: "saving", percent: 99, exact: true, message: "正在保存到画布…" });
      const output = await resolveWorkspacePath(directory, outputDirectory, true);
      const file = join(outputDirectory, `${mediaType}${task ? `${task.taskId.replaceAll("-", "")}${index}` : crypto.randomUUID()}.${mediaExtensions[mimeType]}`);
      const { path } = await resolveWorkspacePath(directory, file, true);
      // 只锁本次写入的文件：同一节点的批量任务会同时写入同一输出目录，文件名已按任务区分；目录仍不能在写入期间被删改。
      const release = lockWorkspaceFiles([path]);
      try {
        await mkdir(output.path, { recursive: true });
        const outputFile = { path: relative(directory, path).replace(/\\/g, "/"), mimeType, mediaType };
        if (task) {
          const fileRecord = { ...outputFile, index, hash: createHash("sha256").update(bytes).digest("hex") };
          await task.save({ files: [...(checkpoint?.files ?? []).filter(item => item.index !== index), fileRecord] });
        }
        signal?.throwIfAborted();
        await writeWorkspaceFile(path, bytes, true);
        written.push(path);
        result.push(outputFile);
      } finally { release(); }
    }
    signal?.throwIfAborted();
    return result;
  } catch (err) {
    // ACT: 只回滚本次创建的文件，保留目录中已有的节点资源。
    if (!task && !modelRouteCipher) await Promise.all(written.map(path => unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; })));
    throw err;
  } finally { finish(); }
}
