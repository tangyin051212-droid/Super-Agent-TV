import { getNodeModelKey, type NodeMediaModel, type NodeGenerationProgress, type NodeMediaProgressStage } from "@super-agent-tv/nodes-scaffold/runtime";
import { isModelCompatible } from "@super-agent-tv/node-shared/modelCompatibility";

export type CanvasMode = "text" | "layout" | "edit" | "editLayout";
type ComfyVariant = {
  requiresImage: boolean;
  regionStrategy: "boxes" | "instructions" | "none";
  layoutProfile: "mossLayout" | "qwenEdit" | "generic";
  maxReferences: number;
};
export type ComfyCanvasModel = {
  providerId: "comfyui";
  modelId: string;
  label: string;
  legacyModelIds?: string[];
  supportsMjStyle: boolean;
  modes: Partial<Record<CanvasMode, ComfyVariant>>;
};
type CanvasInputs = { hasImage: boolean; hasLayout: boolean; referenceCount: number };
export type CanvasModel = NodeMediaModel & (
  | { kind: "comfy"; key: string; variant: ComfyVariant }
  | { kind: "media"; key: string; composeImage: boolean }
);

export function modelsForCanvas(comfy: ComfyCanvasModel[], media: NodeMediaModel[], inputs: CanvasInputs) {
  const { hasImage, hasLayout, referenceCount } = inputs;
  const edit = hasImage || referenceCount > 0;
  const mode: CanvasMode = edit ? hasLayout ? "editLayout" : "edit" : hasLayout ? "layout" : "text";
  const models: CanvasModel[] = [];
  // 保持与图片节点一致的模型来源和顺序：本地 ComfyUI 与云端模型统一由媒体模型列表决定。
  for (const model of media) {
    if (model.providerId === "comfyui") {
      const region = comfy.find(item => item.modelId === model.modelId || item.legacyModelIds?.includes(model.modelId));
      const variant = region?.modes[mode];
      if (variant && referenceCount <= variant.maxReferences) models.push({ ...model, kind: "comfy", key: getNodeModelKey(model), variant });
      continue;
    }
    const canUse = (image: number) => isModelCompatible(model, { image, video: 0, audio: 0 }, "image");
    // 无底图时，选框本身不应让仅支持改图的模型出现在列表里。
    if (!canUse(referenceCount + Number(hasImage))) continue;
    const composeImage = hasImage || (hasLayout && canUse(referenceCount + 1));
    models.push({ ...model, kind: "media", key: getNodeModelKey(model), composeImage });
  }
  return models;
}

type Box = { x: number; y: number; width: number; height: number };
type PromptBox = Box & { prompt: string; text?: string; palette?: string[] };

export function mediaCanvasPrompt(input: {
  prompt: string;
  boxes: PromptBox[];
  baseReference?: string;
  hasSourceImage: boolean;
  referenceLabels: string[];
  width: number;
  height: number;
}) {
  const { prompt, boxes, baseReference, hasSourceImage, referenceLabels, width, height } = input;
  if (!boxes.length && !referenceLabels.length && (!baseReference || !prompt.includes(baseReference))) return prompt;
  const section = [
    prompt,
    hasSourceImage ? "输入图 1 是整张画布的布局或底图。" : "生成一张完整画面。",
    ...referenceLabels.map((label, index) => `${label} 对应输入图 ${index + (hasSourceImage ? 2 : 1)}。`),
    baseReference && hasSourceImage ? `${baseReference} 对应作为底图的输入图 1。` : "",
  ];
  if (boxes.length) {
    const percent = (value: number, total: number) => `${(100 * value / total).toFixed(1)}%`;
    const position = (box: Box) => `距左 ${percent(box.x, width)}，距顶 ${percent(box.y, height)}，宽 ${percent(box.width, width)}，高 ${percent(box.height, height)}`;
    section.push(`按整张画布的坐标布局生成，画布原始尺寸 ${width} × ${height}。`);
    if (hasSourceImage) section.push("编号和边框用于标记区域，请从结果中移除。");
    for (const [index, box] of boxes.entries()) {
      const content = box.text === undefined ? box.prompt : [`写入文字 ${JSON.stringify(box.text)}`, box.prompt, ...(box.palette ?? [])].filter(Boolean).join("，");
      section.push(`区域 ${index + 1}（${position(box)}）：${content}`);
    }
  }
  return section.filter(Boolean).join("\n");
}

export function nearestCanvasRatio(model: NodeMediaModel, width: number, height: number) {
  const desired = width / height;
  return (model.imageRatios ?? []).map(ratio => {
    const [horizontal, vertical] = ratio.split(":").map(Number);
    return { ratio, distance: Math.abs(Math.log(horizontal! / vertical! / desired)) };
  }).filter(item => Number.isFinite(item.distance)).sort((first, second) => first.distance - second.distance)[0]?.ratio;
}

type RegionProgress = { stage: NodeMediaProgressStage; percent?: number; exact?: boolean; message?: string };
type RegionResult = { dataUrl: string };
type RegionEvent = { type: "progress"; progress: RegionProgress } | { type: "result"; data: RegionResult } | { type: "error"; message: string };

export async function runComfyCanvas(input: object, signal: AbortSignal, onProgress: (progress: RegionProgress) => void): Promise<Blob> {
  const response = await fetch("/api/comfy/generateRegion", {
    method: "POST",
    headers: { Accept: "application/x-ndjson", "Content-Type": "application/json", "x-super-agent-tv-workspace": "1" },
    body: JSON.stringify(input),
    signal,
  });
  if (!response.ok || !response.headers.get("Content-Type")?.includes("application/x-ndjson")) {
    const result = await response.json();
    if (!response.ok || result?.code !== 200 || !result.data?.dataUrl) throw new Error(result?.message || "ComfyUI 生成失败");
    return fetch(result.data.dataUrl, { signal }).then(result => result.blob());
  }
  if (!response.body) throw new Error("ComfyUI 未返回生成进度");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      const lines = (pending + (value ?? "")).split("\n");
      pending = done ? "" : lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as RegionEvent;
        if (event.type === "error") throw new Error(event.message);
        if (event.type === "progress") onProgress(event.progress);
        if (event.type === "result") return fetch(event.data.dataUrl, { signal }).then(result => result.blob());
      }
      if (done) throw new Error("ComfyUI 连接已关闭，未收到生成结果");
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export type GenerateMediaCanvasInput = {
  providerId: string;
  modelId: string;
  prompt: string;
  image?: Blob;
  referenceKeys?: string[];
  size?: string;
  ratio?: string;
};

export type MediaCanvasGeneration = (input: GenerateMediaCanvasInput, signal?: AbortSignal) => Promise<{ blob: Blob; path: string; nodeId?: string }>;
export type MediaCanvasProgress = NodeGenerationProgress | null | undefined;
