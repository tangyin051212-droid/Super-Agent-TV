import type { ApiNode, ApiPrompt } from "./workflow";

export const mjStyleWorkflowId = "Qwen image 2.1+Krea2 双采MJ风格.json";

// 只替换 MJ 工作流第一段的加载器。第二段有自己的 Krea2 UNET、CLIP 和 VAE。
const mjLoaderSlots = [
  { id: "1", classType: "UNETLoader", required: ["unet_name"], optional: ["weight_dtype"] },
  { id: "2", classType: "CLIPLoader", required: ["clip_name", "type"], optional: ["device"] },
  { id: "3", classType: "VAELoader", required: ["vae_name"], optional: [] },
] as const;

const conditioningTypes = new Set(["CLIPTextEncode", "TextEncodeQwenImage21", "TextEncodeMingImageEdit"]);

function clipNodeId(input: unknown) {
  return Array.isArray(input) && typeof input[0] === "string" ? input[0] : undefined;
}

function readSourceLoaders(source: ApiPrompt) {
  const entries = Object.entries(source);
  // 扩写模型也可能有独立的 CLIPLoader，只取主图像条件编码器实际使用的 CLIP。
  const conditioningClips = new Set(entries.flatMap(([, node]) => {
    if (!conditioningTypes.has(node.class_type)) return [];
    const id = clipNodeId(node.inputs.clip);
    return id ? [id] : [];
  }));

  return mjLoaderSlots.map(slot => {
    const matches = entries.filter(([id, node]) => node.class_type === slot.classType
      && (slot.classType !== "CLIPLoader" || conditioningClips.has(id)));
    if (matches.length !== 1) return;
    const loader = matches[0]?.[1];
    if (loader && slot.required.every(field => typeof loader.inputs[field] === "string" && loader.inputs[field].trim())) {
      return loader;
    }
  });
}

export function supportsMjStyleSource(source?: ApiPrompt): boolean {
  return source !== undefined && readSourceLoaders(source).every(loader => loader !== undefined);
}

export function applyMjStyleLoaders(template: ApiPrompt, source: ApiPrompt): ApiPrompt {
  const loaders = readSourceLoaders(source);
  if (loaders.some(loader => loader === undefined)) {
    throw Object.assign(new Error("所选普通文生图工作流没有唯一可用的 UNET、主 CLIP 和 VAE 加载配置，无法应用 MJ 风格"), { status: 400 });
  }

  const prompt = structuredClone(template);
  for (const [index, slot] of mjLoaderSlots.entries()) {
    const target = prompt[slot.id];
    if (target?.class_type !== slot.classType) {
      throw Object.assign(new Error(`MJ 工作流的首段节点 ${slot.id} 不是 ${slot.classType}，请检查本机 MJ 双采模板`), { status: 503 });
    }
    const loader = loaders[index] as ApiNode;
    for (const field of [...slot.required, ...slot.optional]) {
      const value = loader.inputs[field];
      if (typeof value === "string" && value.trim()) target.inputs[field] = value;
    }
  }
  return prompt;
}
