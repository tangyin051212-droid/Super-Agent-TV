import { readFile } from "@super-agent-tv/file";

/**
 * 把 ComfyUI 界面格式工作流（nodes / links / subgraphs）转换成 /prompt 需要的 API 格式。
 *
 * 完整对齐 ComfyUI 前端的 graphToPrompt 规则：
 * 1. 基于实时 /object_info 映射所有 socketless widget（包括 SaveVideo、CreateVideo、KSamplerSelect、
 *    RandomNoise、ManualSigmas、LoadAudio、LoadVideo、Seed (rgthree)、COMFY_DYNAMICCOMBO_V3 嵌套输入等）；
 * 2. 支持对象形态的 widgets_values（如 VHS_LoadVideoFFmpeg）；
 * 3. 正确展开子图：按 sub.inputs 名称匹配外层连线，按 widget 顺序将外层 widgets_values 注入未连线的子图槽位；
 * 4. 正确处理虚拟/控制节点：SetNode/GetNode 无线连线、Reroute 透传、mode=4 Bypass 透传、mode=2 Mute 断连、
 *    并剔除不在 /object_info 中的纯 UI 节点（MarkdownNote、Fast Groups Bypasser 等）。
 */

export type UiInput = { name: string; type?: string; link?: number | null; widget?: { name: string }; label?: string };
export type UiNode = {
  id: number | string;
  type: string;
  inputs?: UiInput[];
  outputs?: { name: string; type?: string; links?: number[] | null }[];
  widgets_values?: unknown;
  widgets_values_named?: Record<string, unknown>;
  mode?: number;
  title?: string;
  properties?: Record<string, unknown>;
};
type UiLinkObject = { id: number; origin_id: number; origin_slot: number; target_id: number; target_slot: number; type?: string };
type UiSubgraphInput = { id: string; name: string; type: string; label?: string; linkIds?: number[] };
type UiSubgraphOutput = { id: string; name: string; type: string; label?: string; linkIds?: number[] };
type UiSubgraph = {
  id: string;
  name?: string;
  nodes?: UiNode[];
  links?: (unknown[] | UiLinkObject)[];
  inputs?: UiSubgraphInput[];
  outputs?: UiSubgraphOutput[];
};
export type UiGraph = { nodes?: UiNode[]; links?: (unknown[] | UiLinkObject)[]; definitions?: { subgraphs?: UiSubgraph[] } };

export type ComfyInputSpec = [string | string[], Record<string, unknown>?];
export type ComfyObjectInfoEntry = {
  input?: {
    required?: Record<string, ComfyInputSpec>;
    optional?: Record<string, ComfyInputSpec>;
    hidden?: Record<string, unknown>;
  };
  input_order?: {
    required?: string[];
    optional?: string[];
    hidden?: string[];
  };
  output_node?: boolean;
};
export type ComfyObjectInfo = Record<string, ComfyObjectInfoEntry>;

export type ApiNode = { class_type: string; inputs: Record<string, unknown> };
export type ApiPrompt = Record<string, ApiNode>;
export type WorkflowParameter = { nodeId: string; name: string; value: unknown; type: string };

// 纯界面或虚拟连线节点，不提交给 /prompt。
const uiOnlyTypes = new Set([
  "MarkdownNote",
  "Note",
  "PrimitiveNode",
  "Reroute",
  "Reroute (rgthree)",
  "SetNode",
  "GetNode",
  "Fast Groups Bypasser (rgthree)",
  "Fast Groups Muter (rgthree)",
  "Fast Bypasser (rgthree)",
  "Fast Muter (rgthree)",
  "Bookmark (rgthree)",
  "Label (rgthree)",
  "ImageCompare",
]);
// 常见界面专用输入名。
const ignoredInputs = new Set(["control_after_generate", "upload", "image_upload", "audio_upload", "video_upload", "videopreview", "audiopreview"]);
// 子图端口节点的固定 id。
const subgraphInputId = -10;
const subgraphOutputId = -20;

const controlAfterGenerateValues = new Set(["fixed", "increment", "decrement", "randomize"]);
const widgetPrimitiveTypes = new Set(["INT", "FLOAT", "STRING", "BOOLEAN", "COMBO", "COMFY_DYNAMICCOMBO_V3", "BOUNDING_BOXES", "COLORS"]);
const uiOnlyWidgetTypes = new Set(["RESOLUTION_PREVIEW", "IMAGECOMPARE", "VHS_AUDIO_PREVIEW", "VHS_VIDEO_PREVIEW"]);

type Link = { originId: number; originSlot: number; targetId: number; targetSlot: number };
type Resolved = { kind: "link"; nodeId: string; slot: number } | { kind: "value"; value: unknown };

function readLinks(source: { links?: (unknown[] | UiLinkObject)[] }) {
  const map = new Map<number, Link>();
  for (const item of source.links ?? []) {
    if (Array.isArray(item)) {
      const [id, originId, originSlot, targetId, targetSlot] = item as number[];
      if ([id, originId, originSlot, targetId, targetSlot].every(Number.isFinite)) {
        map.set(id!, { originId: originId!, originSlot: originSlot!, targetId: targetId!, targetSlot: targetSlot! });
      }
      continue;
    }
    if (item && typeof item === "object" && "id" in item) {
      const link = item as UiLinkObject;
      map.set(link.id, { originId: link.origin_id, originSlot: link.origin_slot, targetId: link.target_id, targetSlot: link.target_slot });
    }
  }
  return map;
}

function widgetValuesArray(node: UiNode): unknown[] {
  if (Array.isArray(node.widgets_values)) return node.widgets_values;
  return node.widgets_values === undefined ? [] : [node.widgets_values];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isWidgetSpec(spec: ComfyInputSpec | undefined): boolean {
  if (!spec || !Array.isArray(spec)) return false;
  const [typeOrOptions, config] = spec;
  if (config?.forceInput === true) return false;
  if (Array.isArray(typeOrOptions)) return true;
  if (typeof typeOrOptions !== "string") return false;
  if (uiOnlyWidgetTypes.has(typeOrOptions)) return false;
  if (typeOrOptions === "COMFY_AUTOGROW_V3") return false;
  if (config?.socketless === true && typeOrOptions !== "BOUNDING_BOXES") return false;
  return widgetPrimitiveTypes.has(typeOrOptions);
}

function hasControlAfterGenerate(name: string, spec: ComfyInputSpec): boolean {
  const [typeOrOptions, config] = spec;
  if (config?.control_after_generate === true) return true;
  if (config?.control_after_generate === false) return false;
  return typeOrOptions === "INT" && /(?:^|\.)(?:noise_)?seed$/.test(name);
}

function setNodeName(node: UiNode): string {
  const raw = Array.isArray(node.widgets_values) ? node.widgets_values[0] : undefined;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return (node.title ?? "").replace(/^(?:Set|Get)_/i, "").trim();
}

type Scope = {
  nodes: Map<string, UiNode>;
  links: Map<number, Link>;
  prefix: string;
  subgraphs: Map<string, UiSubgraph>;
  setNodes: Map<string, UiNode>;
  outer?: (inputIndex: number) => Resolved | undefined;
};

function createScope(graph: UiGraph | UiSubgraph, prefix: string, subgraphs: Map<string, UiSubgraph>, outer?: Scope["outer"]): Scope {
  const nodes = new Map<string, UiNode>();
  const setNodes = new Map<string, UiNode>();
  for (const node of graph.nodes ?? []) {
    nodes.set(String(node.id), node);
    if (node.type === "SetNode" && node.mode !== 2) {
      const key = setNodeName(node);
      if (key) setNodes.set(key, node);
    }
  }
  return { nodes, links: readLinks(graph), prefix, subgraphs, setNodes, outer };
}

/** 从子图节点的外层 widgets_values 抽出每个子图输入槽位对应的提升值。 */
function buildSubgraphOuterResolver(parentScope: Scope, outerNode: UiNode, subgraph: UiSubgraph, depth: number): Scope["outer"] {
  const subInputs = subgraph.inputs ?? [];
  const rawValues = Array.isArray(outerNode.widgets_values) ? outerNode.widgets_values : [];
  const promotedValues = new Map<number, unknown>();
  let cursor = 0;
  for (let slot = 0; slot < subInputs.length; slot++) {
    const subInput = subInputs[slot]!;
    if (!widgetPrimitiveTypes.has(subInput.type)) continue;
    if (cursor < rawValues.length) {
      promotedValues.set(slot, rawValues[cursor]);
      cursor++;
      if (
        subInput.type === "INT"
        && /(?:^|\.)(?:noise_)?seed(?:_\d+)?$/.test(subInput.name)
        && cursor < rawValues.length
        && typeof rawValues[cursor] === "string"
        && controlAfterGenerateValues.has(rawValues[cursor] as string)
      ) {
        cursor++;
      }
    }
  }

  return (inputIndex: number): Resolved | undefined => {
    const subInput = subInputs[inputIndex];
    if (!subInput) {
      const fallback = outerNode.inputs?.[inputIndex];
      return typeof fallback?.link === "number" ? resolveLink(parentScope, fallback.link, depth + 1) : undefined;
    }
    const outerInput = outerNode.inputs?.find(item => item.name === subInput.name)
      ?? (outerNode.inputs?.[inputIndex]?.name === subInput.name ? outerNode.inputs[inputIndex] : undefined);
    if (typeof outerInput?.link === "number") {
      return resolveLink(parentScope, outerInput.link, depth + 1);
    }
    if (promotedValues.has(inputIndex)) {
      return { kind: "value", value: promotedValues.get(inputIndex) };
    }
    return undefined;
  };
}

/** 找出被 Bypass（mode=4）或 Reroute 节点对应输出槽位的直通输入连线。 */
function resolvePassthroughInput(scope: Scope, node: UiNode, outputSlot: number, depth: number): Resolved | undefined {
  const outputs = node.outputs ?? [];
  const inputs = node.inputs ?? [];
  const outType = outputs[outputSlot]?.type;
  const linkedInputs = inputs.filter(item => typeof item.link === "number");
  if (!linkedInputs.length) return undefined;
  const sameSlot = inputs[outputSlot];
  if (sameSlot && typeof sameSlot.link === "number" && (!outType || !sameSlot.type || sameSlot.type === outType)) {
    return resolveLink(scope, sameSlot.link, depth + 1);
  }
  if (outType) {
    const sameType = linkedInputs.find(item => item.type === outType);
    if (sameType && typeof sameType.link === "number") return resolveLink(scope, sameType.link, depth + 1);
  }
  return resolveLink(scope, linkedInputs[0]!.link!, depth + 1);
}

/** 解析某条连线在当前作用域里的真实来源（可能是节点输出，也可能是子图提升的 widget 值）。 */
function resolveLink(scope: Scope, linkId: number, depth = 0): Resolved | undefined {
  if (depth > 48) return undefined;
  const link = scope.links.get(linkId);
  if (!link) return undefined;
  return resolveOrigin(scope, link.originId, link.originSlot, depth);
}

function resolveOrigin(scope: Scope, originId: number, originSlot: number, depth: number): Resolved | undefined {
  if (depth > 48) return undefined;
  // 内层输入端口：交给外层对应的输入或提升 widget 值。
  if (originId <= subgraphInputId) return scope.outer?.(Math.abs(originSlot)) ?? scope.outer?.(originSlot);
  const originNode = scope.nodes.get(String(originId));
  if (!originNode) return undefined;
  // Muted 节点：彻底断连，不能留下指向不存在节点的悬空引用。
  if (originNode.mode === 2) return undefined;
  // Bypassed 节点或 Reroute：直接透传上游连线。
  if (originNode.mode === 4 || originNode.type === "Reroute" || originNode.type === "Reroute (rgthree)") {
    return resolvePassthroughInput(scope, originNode, originSlot, depth);
  }
  // GetNode（KJNodes 无线连线）：找到同作用域里的 SetNode 并继续回溯。
  if (originNode.type === "GetNode") {
    const key = setNodeName(originNode);
    const setter = key ? scope.setNodes.get(key) : undefined;
    if (!setter) return undefined;
    const setterLink = setter.inputs?.find(item => typeof item.link === "number")?.link;
    return typeof setterLink === "number" ? resolveLink(scope, setterLink, depth + 1) : undefined;
  }
  // SetNode 一般不直接作为来源，若出现则透传其输入。
  if (originNode.type === "SetNode") {
    const setterLink = originNode.inputs?.find(item => typeof item.link === "number")?.link;
    return typeof setterLink === "number" ? resolveLink(scope, setterLink, depth + 1) : undefined;
  }
  // 来源本身是子图：进入子图内部找输出端口的真实来源。
  const subgraph = scope.subgraphs.get(originNode.type);
  if (subgraph) {
    const outer = buildSubgraphOuterResolver(scope, originNode, subgraph, depth);
    const innerScope = createScope(subgraph, `${scope.prefix}${originNode.id}:`, scope.subgraphs, outer);
    const target = [...innerScope.links.values()].find(item => item.targetId <= subgraphOutputId && item.targetSlot === originSlot);
    if (!target) return undefined;
    return resolveOrigin(innerScope, target.originId, target.originSlot, depth + 1);
  }
  return { kind: "link", nodeId: `${scope.prefix}${originNode.id}`, slot: originSlot };
}

/** 展开所有作用域，返回带全名的真实节点。 */
function collectRealNodes(graph: UiGraph) {
  const subgraphs = new Map((graph.definitions?.subgraphs ?? []).map(item => [item.id, item]));
  const result: { node: UiNode; scope: Scope }[] = [];
  function walk(scope: Scope, depth: number) {
    if (depth > 16) return;
    for (const node of scope.nodes.values()) {
      if (node.mode === 2 || node.mode === 4) continue;
      if (uiOnlyTypes.has(node.type)) continue;
      const subgraph = scope.subgraphs.get(node.type);
      if (subgraph) {
        const outer = buildSubgraphOuterResolver(scope, node, subgraph, depth);
        walk(createScope(subgraph, `${scope.prefix}${node.id}:`, scope.subgraphs, outer), depth + 1);
        continue;
      }
      result.push({ node, scope });
    }
  }
  walk(createScope(graph, "", subgraphs), 0);
  return result;
}

/** ComfyUI /prompt 协议把所有 JSON 数组视为节点连线 [nodeId, slot]；字面量数组 widget（如 BOUNDING_BOXES / COLORS）必须包成 { __value__ }。 */
function wrapLiteralWidgetValue(value: unknown): unknown {
  return Array.isArray(value) ? { __value__: value } : value;
}

/** 按 /object_info 的 required + optional 顺序消费 widgets_values，并递归展开 COMFY_DYNAMICCOMBO_V3。 */
function assignWidgetsFromObjectInfo(
  info: ComfyObjectInfoEntry,
  rawValues: unknown[],
  inputs: Record<string, unknown>,
  linked: Set<string>,
  seedControl: Map<string, string>,
) {
  let cursor = 0;

  const walkGroup = (
    required: Record<string, ComfyInputSpec> | undefined,
    optional: Record<string, ComfyInputSpec> | undefined,
    reqOrder: string[] | undefined,
    optOrder: string[] | undefined,
    prefix: string,
  ) => {
    const entries: [string, ComfyInputSpec][] = [];
    for (const name of reqOrder ?? Object.keys(required ?? {})) {
      const spec = required?.[name];
      if (spec) entries.push([name, spec]);
    }
    for (const name of optOrder ?? Object.keys(optional ?? {})) {
      const spec = optional?.[name];
      if (spec) entries.push([name, spec]);
    }

    for (const [name, spec] of entries) {
      if (!isWidgetSpec(spec)) continue;
      const fullName = prefix ? `${prefix}.${name}` : name;
      const [typeOrOptions, config] = spec;
      const value = cursor < rawValues.length ? rawValues[cursor] : undefined;
      if (cursor < rawValues.length) cursor++;

      if (hasControlAfterGenerate(fullName, spec)) {
        const next = rawValues[cursor];
        if (typeof next === "string" && controlAfterGenerateValues.has(next)) {
          seedControl.set(fullName, next);
          cursor++;
        }
      }

      if (!linked.has(fullName) && !Object.hasOwn(inputs, fullName) && value !== undefined) {
        inputs[fullName] = wrapLiteralWidgetValue(value);
      }

      // 动态下拉（COMFY_DYNAMICCOMBO_V3）：根据当前选中的 option 递归消费子输入（如 SaveVideo.format -> format.codec）。
      if (typeOrOptions === "COMFY_DYNAMICCOMBO_V3" && Array.isArray(config?.options)) {
        const selectedKey = Object.hasOwn(inputs, fullName) && !Array.isArray(inputs[fullName])
          ? inputs[fullName]
          : value;
        const options = config.options as { key?: unknown; inputs?: { required?: Record<string, ComfyInputSpec>; optional?: Record<string, ComfyInputSpec> } }[];
        const chosen = options.find(opt => opt.key === selectedKey || String(opt.key) === String(selectedKey)) ?? options[0];
        if (chosen?.inputs) {
          walkGroup(chosen.inputs.required, chosen.inputs.optional, undefined, undefined, fullName);
        }
      }
    }
  };

  walkGroup(info.input?.required, info.input?.optional, info.input_order?.required, info.input_order?.optional, "");
}

export function uiGraphToApi(graph: UiGraph, objectInfo?: ComfyObjectInfo, signal?: AbortSignal): ApiPrompt {
  const prompt: ApiPrompt = {};
  for (const { node, scope } of collectRealNodes(graph)) {
    signal?.throwIfAborted();
    if (!Number.isFinite(Number(node.id)) && !String(node.id)) continue;
    // 若已拿到实时 objectInfo 且该节点类型不存在于后端（前端专用扩展节点），跳过避免 /prompt 报错。
    const info = objectInfo?.[node.type];
    if (objectInfo && !info) continue;

    const id = `${scope.prefix}${node.id}`;
    const inputs: Record<string, unknown> = {};
    const linked = new Set<string>();
    const promoted = new Set<string>();

    // 1. 解析连线输入（包括子图提升的 widget 常量值）。
    for (const input of node.inputs ?? []) {
      if (typeof input.link !== "number") continue;
      const source = resolveLink(scope, input.link);
      if (!source) continue;
      if (source.kind === "link") {
        inputs[input.name] = [source.nodeId, source.slot];
        linked.add(input.name);
      } else {
        inputs[input.name] = source.value;
        promoted.add(input.name);
      }
    }

    // 2. 填充 widget 值。
    const seedControl = new Map<string, string>();
    if (isPlainObject(node.widgets_values)) {
      const allowed = info
        ? new Set([...Object.keys(info.input?.required ?? {}), ...Object.keys(info.input?.optional ?? {})])
        : undefined;
      for (const [key, value] of Object.entries(node.widgets_values)) {
        if (ignoredInputs.has(key) || linked.has(key) || promoted.has(key) || Object.hasOwn(inputs, key)) continue;
        if (allowed && !allowed.has(key)) continue;
        if (value !== undefined) inputs[key] = value;
      }
    } else if (info) {
      const rawValues = widgetValuesArray(node);
      assignWidgetsFromObjectInfo(info, rawValues, inputs, linked, seedControl);
      // 补齐 object_info 中声明了 default 但旧工作流里缺失的必填 widget（如 SaveVideo 新增字段）。
      for (const [name, spec] of Object.entries(info.input?.required ?? {})) {
        if (Object.hasOwn(inputs, name) || !isWidgetSpec(spec)) continue;
        const [typeOrOptions, config] = spec;
        if (config && "default" in config && config.default !== undefined) {
          inputs[name] = wrapLiteralWidgetValue(config.default);
        } else if (typeOrOptions === "COMFY_DYNAMICCOMBO_V3" && Array.isArray(config?.options) && config.options[0]) {
          const first = config.options[0] as { key?: unknown };
          if (first.key !== undefined) inputs[name] = first.key;
        } else if (Array.isArray(typeOrOptions) && typeOrOptions.length) {
          inputs[name] = typeOrOptions[0];
        }
      }
    } else {
      // 离线兜底（无 objectInfo 时）：按 node.inputs[].widget 顺序 + 常见节点名回填。
      const values = widgetValuesArray(node);
      const cleanValues = values.filter(value => typeof value !== "string" || !controlAfterGenerateValues.has(value));
      let index = 0;
      for (const input of node.inputs ?? []) {
        const name = input.widget?.name;
        if (!name) continue;
        const value = cleanValues[index];
        index++;
        if (linked.has(name) || promoted.has(name) || Object.hasOwn(inputs, name)) continue;
        if (value !== undefined) inputs[name] = value;
      }
      if (!index && values.length) {
        const fallback = fallbackWidgetNames(node.type);
        fallback.forEach((name, slot) => {
          if (slot < values.length && !Object.hasOwn(inputs, name)) inputs[name] = values[slot];
        });
      }
    }

    for (const key of Object.keys(inputs)) {
      if (ignoredInputs.has(key)) delete inputs[key];
    }
    prompt[id] = { class_type: node.type, inputs };
  }

  // 3. 清理悬空连线（指向已被过滤/跳过节点的连线，防止提交给 ComfyUI 时触发无效引用）。
  for (const node of Object.values(prompt)) {
    for (const [key, value] of Object.entries(node.inputs)) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "number" && !prompt[value[0]]) {
        delete node.inputs[key];
      }
    }
  }
  return prompt;
}

// 离线无 objectInfo 时的兜底顺序。
function fallbackWidgetNames(type: string): string[] {
  if (type === "SaveImage" || type === "SaveImageAdvanced") return ["filename_prefix"];
  if (type === "SaveVideo") return ["filename_prefix", "format", "format.codec", "codec"];
  if (type === "LoadImage") return ["image", "upload"];
  if (type === "LoadVideo") return ["file"];
  if (type === "LoadAudio") return ["audio"];
  if (type === "CheckpointLoaderSimple") return ["ckpt_name"];
  if (type === "UNETLoader") return ["unet_name", "weight_dtype"];
  if (type === "CLIPLoader") return ["clip_name", "type", "device"];
  if (type === "VAELoader") return ["vae_name"];
  if (type === "ResolutionSelector") return ["aspect_ratio", "megapixels", "multiple"];
  if (type === "PrimitiveStringMultiline") return ["value"];
  if (type === "PrimitiveFloat" || type === "PrimitiveInt") return ["value"];
  if (type === "KSamplerSelect") return ["sampler_name"];
  if (type === "RandomNoise") return ["noise_seed"];
  if (type === "ManualSigmas") return ["sigmas"];
  if (type === "CreateVideo") return ["fps", "bit_depth", "color_space", "chroma_subsampling", "codec"];
  return [];
}

export async function loadWorkflowGraph(path: string): Promise<UiGraph> {
  return JSON.parse(await readFile(path, "utf8")) as UiGraph;
}

export function workflowFromApiOrUi(json: unknown, objectInfo?: ComfyObjectInfo, signal?: AbortSignal): ApiPrompt {
  const data = json as UiGraph & ApiPrompt;
  if (data && typeof data === "object" && Array.isArray((data as UiGraph).nodes)) return uiGraphToApi(data as UiGraph, objectInfo, signal);
  const entries = Object.entries(data ?? {});
  if (entries.length && entries.every(([, value]) => value && typeof value === "object" && typeof (value as ApiNode).class_type === "string")) return data as ApiPrompt;
  throw new Error("无法识别的工作流格式");
}

/** 抽取可编辑参数：文本提示词、画幅、采样步数等，供画布节点覆盖。 */
export function extractWorkflowParameters(graph: UiGraph): WorkflowParameter[] {
  const params: WorkflowParameter[] = [];
  const visit = (source: UiGraph | UiSubgraph, prefix: string) => {
    for (const node of source.nodes ?? []) {
      const values = widgetValuesArray(node);
      if (/CLIPTextEncode|TextEncode/.test(node.type)) {
        const text = values.find(value => typeof value === "string" && value.trim());
        if (typeof text === "string") params.push({ nodeId: `${prefix}${node.id}`, name: "text", value: text, type: "text" });
      }
      if (node.type === "ResolutionSelector" && typeof values[0] === "string") {
        params.push({ nodeId: `${prefix}${node.id}`, name: "aspect_ratio", value: values[0], type: "select" });
      }
      if (/KSampler|SamplerCustom/.test(node.type)) {
        if (typeof values[2] === "number") params.push({ nodeId: `${prefix}${node.id}`, name: "steps", value: values[2], type: "number" });
        if (typeof values[4] === "number") params.push({ nodeId: `${prefix}${node.id}`, name: "cfg", value: values[4], type: "number" });
      }
    }
  };
  visit(graph, "");
  for (const subgraph of graph.definitions?.subgraphs ?? []) visit(subgraph, "");
  return params;
}

export type ComfyWorkflowHints = {
  /** 所有“加载参考图”节点 id（顺序即工作流里的顺序）。 */
  imageLoaders: string[];
  /** 首帧 / 尾帧专用的 LoadImage 节点 id（通过下游 first_frame / last_frame 连线识别）。 */
  firstFrameLoader?: string;
  lastFrameLoader?: string;
  /** 视频加载节点 id（LoadVideo / VHS_LoadVideoFFmpeg 等）。 */
  videoLoaders: { id: string; inputName: string }[];
  /** 音频加载节点 id（LoadAudio）。 */
  audioLoaders: { id: string; inputName: string }[];
  /** 语义为“生成提示词”的注入槽位，按优先级排序。 */
  textTargets: { id: string; name: string }[];
  /** 兜底：纯文本节点（PrimitiveStringMultiline）的 value 槽。 */
  textFallback?: { id: string; name: string };
  /** 画幅选择节点的 id 与其 aspect_ratio 输入名。 */
  ratioSelector?: { id: string; name: string };
  /** 视频生成节点（MiniMaxH3*）的 id，用于覆盖时长（秒）。 */
  videoGenerators: string[];
  /** 采样器节点的 id（用于覆盖 steps/cfg）。 */
  sampler?: { id: string; stepsName: string; cfgName: string };
  /** 是否有视频输出节点（SaveVideo / VHS_VideoCombine）。 */
  hasVideoOutput: boolean;
  /** 是否有选区框控节点（CreateBoundingBoxes）。 */
  hasBoundingBoxes: boolean;
  /** 是否有参考图输入槽（如 MiniMaxH3ReferenceToVideo / TextEncodeMingImageEdit / TextEncodeQwenImage21）。 */
  maxRefImages: number;
};

function isLinkValue(value: unknown): value is [string, number] {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "number";
}

function isSystemPromptText(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return /system\s*prompt|you are a|prompt\s*engineer|rewrite the user|expand the user/i.test(value);
}

/** 找出一个节点连线上游对应的 LoadImage 节点（穿过 GetImageSize / Resize 等 1-2 层或直连）。 */
function findUpstreamNodeOfType(prompt: ApiPrompt, value: unknown, classTypes: Set<string>, depth = 0): string | undefined {
  if (depth > 8 || !isLinkValue(value)) return undefined;
  const node = prompt[value[0]];
  if (!node) return undefined;
  if (classTypes.has(node.class_type)) return value[0];
  for (const input of Object.values(node.inputs)) {
    const found = findUpstreamNodeOfType(prompt, input, classTypes, depth + 1);
    if (found) return found;
  }
  return undefined;
}

export function analyzeComfyWorkflow(prompt: ApiPrompt): ComfyWorkflowHints {
  const hints: ComfyWorkflowHints = {
    imageLoaders: [],
    videoLoaders: [],
    audioLoaders: [],
    textTargets: [],
    videoGenerators: [],
    hasVideoOutput: false,
    hasBoundingBoxes: false,
    maxRefImages: 0,
  };
  const encodeTargets: { id: string; name: string }[] = [];
  const multilineValues: { id: string; value: string }[] = [];
  const loadImageSet = new Set(["LoadImage"]);

  for (const [id, node] of Object.entries(prompt)) {
    if (node.class_type === "LoadImage") {
      hints.imageLoaders.push(id);
      continue;
    }
    if (node.class_type === "LoadVideo") {
      hints.videoLoaders.push({ id, inputName: "file" });
      continue;
    }
    if (/^VHS_LoadVideo/.test(node.class_type)) {
      hints.videoLoaders.push({ id, inputName: "video" });
      continue;
    }
    if (node.class_type === "LoadAudio") {
      hints.audioLoaders.push({ id, inputName: "audio" });
      continue;
    }
    if (/^SaveVideo|^VHS_VideoCombine|^SaveWEBM|^SaveAnimated/.test(node.class_type)) {
      hints.hasVideoOutput = true;
    }
    if (node.class_type === "CreateBoundingBoxes") {
      hints.hasBoundingBoxes = true;
    }
    if (node.class_type === "ResolutionSelector") {
      if ("aspect_ratio" in node.inputs) hints.ratioSelector = { id, name: "aspect_ratio" };
      continue;
    }
    if (/KSampler|SamplerCustom/.test(node.class_type)) {
      const names = Object.keys(node.inputs);
      const stepsName = names.find(name => /steps|step/.test(name)) ?? "steps";
      const cfgName = names.find(name => /cfg/.test(name)) ?? "cfg";
      hints.sampler = { id, stepsName, cfgName };
      continue;
    }
    if (/^MiniMaxH3(?:ImageToVideo|ReferenceToVideo|TextToVideo)$/.test(node.class_type)) {
      hints.videoGenerators.push(id);
    }
    if (node.class_type === "MiniMaxH3ImageToVideo") {
      const first = findUpstreamNodeOfType(prompt, node.inputs.first_frame, loadImageSet);
      const last = findUpstreamNodeOfType(prompt, node.inputs.last_frame, loadImageSet);
      if (first) hints.firstFrameLoader ??= first;
      if (last) hints.lastFrameLoader ??= last;
    }
    if (node.class_type === "MiniMaxH3ReferenceToVideo") {
      hints.maxRefImages = Math.max(hints.maxRefImages, 3);
    }
    if (/^TextEncodeMingImageEdit$|^TextEncodeQwenImage21$/.test(node.class_type)) {
      hints.maxRefImages = Math.max(hints.maxRefImages, 4);
    }
    // 生成节点的 prompt 输入是最优先的注入点（TextGenerate / TextGenerateV2 / MiniMaxH3* / TextEncode*）。
    if ("prompt" in node.inputs) {
      hints.textTargets.push({ id, name: "prompt" });
      continue;
    }
    if (/TextEncode|CLIPTextEncode/.test(node.class_type) && "text" in node.inputs) {
      // 跳过负面提示词（以 score_1 / worst quality / nsfw 开头且未连线的负面编码器）。
      const text = node.inputs.text;
      if (typeof text === "string" && /^\s*(?:score_1|nsfw|worst quality|low quality|bad anatomy)/i.test(text)) continue;
      encodeTargets.push({ id, name: "text" });
      continue;
    }
    if (node.class_type === "PrimitiveStringMultiline" && "value" in node.inputs) {
      const val = typeof node.inputs.value === "string" ? node.inputs.value : "";
      if (!isSystemPromptText(val)) multilineValues.push({ id, value: val });
    }
  }
  hints.textTargets.push(...encodeTargets);
  hints.maxRefImages = Math.max(hints.maxRefImages, hints.imageLoaders.length);
  if (multilineValues.length) {
    const fallback = multilineValues.sort((a, b) => {
      const aEmpty = !a.value.trim() ? 0 : 1;
      const bEmpty = !b.value.trim() ? 0 : 1;
      return aEmpty - bEmpty || a.value.length - b.value.length;
    })[0]!;
    hints.textFallback = { id: fallback.id, name: "value" };
  }
  return hints;
}

/** 仅保留指定输出节点集合及其全部上游依赖，裁剪掉多合一工作流里的无关分支（如 pikah3-画质提升lora）。 */
export function prunePromptToOutputs(prompt: ApiPrompt, outputIds: string[]): ApiPrompt {
  const keep = new Set<string>();
  const queue = [...outputIds.filter(id => !!prompt[id])];
  while (queue.length) {
    const id = queue.pop()!;
    if (keep.has(id)) continue;
    keep.add(id);
    const node = prompt[id];
    if (!node) continue;
    for (const value of Object.values(node.inputs)) {
      if (isLinkValue(value) && prompt[value[0]] && !keep.has(value[0])) queue.push(value[0]);
    }
  }
  const pruned: ApiPrompt = {};
  for (const id of keep) pruned[id] = prompt[id]!;
  return pruned;
}

/** 断开指向指定上游节点 ID 的下游输入连线（用于单图时移除未使用的尾帧或多余参考图槽位）。 */
export function disconnectUpstreamNode(prompt: ApiPrompt, targetNodeId: string) {
  for (const node of Object.values(prompt)) {
    for (const [key, value] of Object.entries(node.inputs)) {
      if (isLinkValue(value) && value[0] === targetNodeId) {
        delete node.inputs[key];
      }
    }
  }
  delete prompt[targetNodeId];
}

export type ComfyOverrides = {
  text: string;
  ratio?: string;
  size?: string;
  duration?: number;
  imageNames: string[];
  firstFrameName?: string;
  lastFrameName?: string;
  videoNames?: string[];
  audioNames?: string[];
  ratioOptions?: string[];
  outputPrefix?: string;
  randomizeSeeds?: boolean;
  /** 本地视频的百万像素档位（如 0.4MP → 0.4），写入 ResolutionSelector.megapixels。 */
  megapixels?: number;
  /** 视频放大倍率（SeedVR2 的 resize_type.multiplier）。 */
  scaleMultiplier?: number;
};

/** 写入提示词：若目标槽位连着上游 PrimitiveStringMultiline，则一并覆盖上游文本节点以惠及多路共用。 */
function writePromptSlot(result: ApiPrompt, nodeId: string, inputName: string, text: string) {
  const node = result[nodeId];
  if (!node) return;
  const current = node.inputs[inputName];
  if (isLinkValue(current)) {
    const upstream = result[current[0]];
    if (upstream?.class_type === "PrimitiveStringMultiline" && !isSystemPromptText(upstream.inputs.value)) {
      upstream.inputs.value = text;
      return;
    }
  }
  node.inputs[inputName] = text;
}

/** 把画布节点的提示词、画幅、参考媒体、输出前缀覆盖到 API 格式工作流里。 */
export function applyComfyOverrides(prompt: ApiPrompt, hints: ComfyWorkflowHints, overrides: ComfyOverrides): ApiPrompt {
  const result: ApiPrompt = structuredClone(prompt);
  const entries = Object.entries(result);

  // 1. 输出前缀：覆盖 SaveImage / SaveImageAdvanced / SaveVideo / VHS_VideoCombine。
  if (overrides.outputPrefix) {
    for (const [, node] of entries) {
      if (/^(?:SaveImage(?:Advanced)?|SaveVideo|VHS_VideoCombine|SaveWEBM|SaveAnimatedWEBP|SaveAnimatedPNG)$/.test(node.class_type)) {
        if (!isLinkValue(node.inputs.filename_prefix)) {
          node.inputs.filename_prefix = overrides.outputPrefix;
        }
      }
    }
  }

  // 2. 提示词注入：
  //    对于把同一提示词送到多处（如 TextGenerate + TextEncode 开关、MOSS + Krea2 双采）的工作流，
  //    优先更新共享的 PrimitiveStringMultiline，同时覆盖所有直接接受用户 prompt 的主节点。
  if (overrides.text.trim()) {
    const targets = hints.textTargets.length ? hints.textTargets : hints.textFallback ? [hints.textFallback] : [];
    const writtenSources = new Set<string>();
    for (const target of targets) {
      const node = result[target.id];
      if (!node) continue;
      const current = node.inputs[target.name];
      if (isLinkValue(current)) {
        const up = result[current[0]];
        if (up?.class_type === "PrimitiveStringMultiline" && !isSystemPromptText(up.inputs.value)) {
          up.inputs.value = overrides.text;
          writtenSources.add(current[0]);
          continue;
        }
        // 如果上游是 TextGenerate / Switch（提示词扩写链），不要破坏它与扩写节点的连线，只覆盖最上游的输入即可。
        if (up && /TextGenerate|Switch|AnySwitch|ImpactSwitch|BuildJsonPrompt/.test(up.class_type)) {
          continue;
        }
      }
      writePromptSlot(result, target.id, target.name, overrides.text);
    }
    // 兜底：若目标全是连线且未命中任何 PrimitiveStringMultiline，仍直接覆盖第一个目标。
    if (!writtenSources.size && targets.length === 1) {
      const first = targets[0]!;
      const cur = result[first.id]?.inputs[first.name];
      if (isLinkValue(cur)) writePromptSlot(result, first.id, first.name, overrides.text);
    }
  }

  // 3. 首尾帧 / 参考图注入：
  if (overrides.firstFrameName || overrides.lastFrameName) {
    // 显式首尾帧模式（MiniMaxH3ImageToVideo 等）：按连线角色精确赋值，未提供尾帧时断开硬编码尾帧。
    if (hints.firstFrameLoader && result[hints.firstFrameLoader]) {
      if (overrides.firstFrameName) {
        result[hints.firstFrameLoader]!.inputs.image = overrides.firstFrameName;
      } else {
        disconnectUpstreamNode(result, hints.firstFrameLoader);
      }
    }
    if (hints.lastFrameLoader && result[hints.lastFrameLoader]) {
      if (overrides.lastFrameName) {
        result[hints.lastFrameLoader]!.inputs.image = overrides.lastFrameName;
      } else {
        disconnectUpstreamNode(result, hints.lastFrameLoader);
      }
    }
  } else if (overrides.imageNames.length) {
    // 通用参考图：优先首帧位（若有），其余按顺序填入 LoadImage；多余的硬编码 LoadImage 若连在可选槽位则断开。
    const orderedLoaders: string[] = [];
    if (hints.firstFrameLoader && result[hints.firstFrameLoader]) orderedLoaders.push(hints.firstFrameLoader);
    if (hints.lastFrameLoader && result[hints.lastFrameLoader] && !orderedLoaders.includes(hints.lastFrameLoader)) {
      orderedLoaders.push(hints.lastFrameLoader);
    }
    for (const id of hints.imageLoaders) {
      if (!orderedLoaders.includes(id) && result[id]) orderedLoaders.push(id);
    }
    orderedLoaders.forEach((id, index) => {
      const node = result[id];
      if (!node) return;
      if (index < overrides.imageNames.length) {
        node.inputs.image = overrides.imageNames[index];
      } else {
        // 用户只传了 1 张图，断开工作流里预填的第 2 张示例图，防止混入陌生示例素材。
        disconnectUpstreamNode(result, id);
      }
    });
  } else if (hints.imageLoaders.length && ((overrides.videoNames?.length ?? 0) > 0 || (overrides.audioNames?.length ?? 0) > 0)) {
    // 多模态工作流但用户只传了视频或音频时，断开工作流里预填的示例图片加载器，避免报错或混入示例图。
    for (const id of hints.imageLoaders) disconnectUpstreamNode(result, id);
  }

  // 4. 视频参考注入（如 seedvr2_3b视频放大、pika_h3_多模态参考生视频）：
  const videoNames = overrides.videoNames ?? [];
  if (videoNames.length) {
    hints.videoLoaders.forEach((loader, index) => {
      const node = result[loader.id];
      if (!node) return;
      if (index < videoNames.length) node.inputs[loader.inputName] = videoNames[index];
      else disconnectUpstreamNode(result, loader.id);
    });
  } else if (hints.videoLoaders.length && (overrides.imageNames.length || overrides.audioNames?.length)) {
    // 多模态工作流但用户没传视频时，断开示例视频加载器。
    for (const loader of hints.videoLoaders) disconnectUpstreamNode(result, loader.id);
  }

  // 5. 音频参考注入（如 pika_h3_多模态参考生视频）：
  const audioNames = overrides.audioNames ?? [];
  if (audioNames.length) {
    hints.audioLoaders.forEach((loader, index) => {
      const node = result[loader.id];
      if (!node) return;
      if (index < audioNames.length) node.inputs[loader.inputName] = audioNames[index];
      else disconnectUpstreamNode(result, loader.id);
    });
  } else if (hints.audioLoaders.length && (overrides.imageNames.length || videoNames.length)) {
    for (const loader of hints.audioLoaders) disconnectUpstreamNode(result, loader.id);
  }

  // 6. 画幅覆盖：把 16:9 之类的比例转换成 ResolutionSelector 的选项值，或更新视频宽/高。
  if (hints.ratioSelector && result[hints.ratioSelector.id] && overrides.ratio) {
    const current = String(result[hints.ratioSelector.id]!.inputs[hints.ratioSelector.name] ?? "");
    const options = overrides.ratioOptions ?? [];
    const matched = matchRatioOption(overrides.ratio, options, current);
    if (matched) result[hints.ratioSelector.id]!.inputs[hints.ratioSelector.name] = matched;
  }

  // 7. 分辨率覆盖：图片节点的尺寸（1K/2K/3K/4K）映射为 megapixels；视频节点直接写入百万像素档位（如 0.4MP → 0.4）。
  if (hints.ratioSelector && result[hints.ratioSelector.id] && overrides.size) {
    const megapixels = { "1K": 1, "2K": 4, "3K": 9, "4K": 16 }[overrides.size];
    if (megapixels !== undefined && hints.ratioSelector.name === "aspect_ratio") {
      const input = result[hints.ratioSelector.id]!.inputs;
      if (typeof input.megapixels === "number") input.megapixels = megapixels;
    }
  }
  if (hints.ratioSelector && result[hints.ratioSelector.id]
    && overrides.megapixels !== undefined && overrides.megapixels > 0 && hints.ratioSelector.name === "aspect_ratio") {
    const input = result[hints.ratioSelector.id]!.inputs;
    if (typeof input.megapixels === "number") input.megapixels = overrides.megapixels;
  }

  // 7d. 画布节点显式选择输出尺寸（1K/2K/3K/4K）时，覆盖「宽高跟随输入图」的图生图工作流：
  //     老照片修复等的 EmptyLatentImage 宽高来自 GetImageSize（输入图尺寸）。选择了固定档位就断开
  //     宽高链接，按工作流中可静态确定的比例（Resize 类节点的 width/height）与目标百万像素算出宽高
  //     直接写入；"follow" 表示跟随原图，跳过覆盖。比例无法静态确定时按 1:1，用户可用 ratio 指定。
  //
  //     仅处理 GetImageSize 驱动的 EmptyLatentImage。宽高由 ResolutionSelector（aspect_ratio +
  //     megapixels）驱动的工作流必须跳过——它们的比例由第 6/7 段写入 ResolutionSelector，
  //     若在此处断开宽高链接会把用户选择的比例覆盖成 1:1。
  if (overrides.size && overrides.size !== "follow" && !hints.ratioSelector) {
    const targetMegapixels = { "1K": 1, "2K": 4, "3K": 9, "4K": 16 }[overrides.size];
    if (targetMegapixels !== undefined) {
      // 先从工作流收集可静态确定的比例（Resize / ImageScale 类节点的 width/height 输入）
      let ratio = 0;
      for (const candidate of Object.values(result)) {
        if (!/Resize|ImageScale/.test(candidate.class_type)) continue;
        const w = candidate.inputs.width, h = candidate.inputs.height;
        if (typeof w === "number" && typeof h === "number" && w > 0 && h > 0) { ratio = w / h; break; }
      }
      const multiple = 8;
      const longEdge = Math.sqrt(targetMegapixels * 1024 * 1024 * (ratio > 0 ? ratio : 1));
      const shortEdge = longEdge / (ratio > 0 ? ratio : 1);
      for (const node of Object.values(result)) {
        if (node.class_type !== "EmptyLatentImage" && node.class_type !== "EmptySD3LatentImage") continue;
        // 只覆盖确实连着 GetImageSize 的宽高；静态数值（如 qwen_image_2_1_image_edit）保持原样，
        // 避免把工作流作者预设的画幅改坏。
        const widthFromImage = isLinkValue(node.inputs.width)
          && result[node.inputs.width[0]]?.class_type === "GetImageSize";
        const heightFromImage = isLinkValue(node.inputs.height)
          && result[node.inputs.height[0]]?.class_type === "GetImageSize";
        if (!widthFromImage && !heightFromImage) continue;
        if (widthFromImage) node.inputs.width = Math.max(64, Math.round(longEdge / multiple) * multiple);
        if (heightFromImage) node.inputs.height = Math.max(64, Math.round(shortEdge / multiple) * multiple);
      }
    }
  }

  // 7b. 视频时长覆盖：MiniMaxH3 的 length 输入来自「秒 → 帧数」的 ComfyMathExpression（上游 PrimitiveFloat 为秒），
  //     把该 PrimitiveFloat 改成用户选择的秒数即可；length 直接是数字时按 24fps 的 17k+5 网格换算。
  if (overrides.duration !== undefined && overrides.duration > 0) {
    for (const id of hints.videoGenerators) {
      const node = result[id];
      if (!node) continue;
      const length = node.inputs.length;
      if (isLinkValue(length)) {
        const expression = result[length[0]];
        const secondsInput = expression && Object.values(expression.inputs).find(isLinkValue);
        const secondsNode = secondsInput && isLinkValue(secondsInput) ? result[secondsInput[0]] : undefined;
        if (secondsNode && secondsNode.class_type === "PrimitiveFloat") {
          secondsNode.inputs.value = overrides.duration;
          continue;
        }
      }
      if (typeof length === "number") {
        node.inputs.length = Math.max(5, Math.round(overrides.duration * 24 / 17) * 17 + 5);
      }
    }
  }

  // 7c. 放大倍率：视频放大（SeedVR2 3B 子图）写 resize_type.multiplier；
  //     图片放大（TESpeedVOSR2Image）的倍率输入名是 scale（INT，工作流常通过 easy int / PrimitiveInt 连线传入）。
  //     若槽位连向上游常量数值节点，优先在仅服务当前节点时更新上游数值节点，否则直接覆写当前槽位字面量。
  if (overrides.scaleMultiplier !== undefined && overrides.scaleMultiplier > 0) {
    const writeScaleInput = (node: ApiNode, field: string, value: number) => {
      const current = node.inputs[field];
      if (isLinkValue(current)) {
        const upstreamId = current[0];
        const upstream = result[upstreamId];
        const upstreamNumericField = upstream
          ? (["value", "int", "float", "number"] as const).find(key => typeof upstream.inputs[key] === "number")
          : undefined;
        const upstreamHasOtherLinks = upstream
          ? Object.values(upstream.inputs).some(isLinkValue)
          : false;
        // 统计全图引用该上游节点的次数，避免误改被其他参数共享的常量节点
        let refCount = 0;
        for (const candidate of Object.values(result)) {
          for (const inputVal of Object.values(candidate.inputs)) {
            if (isLinkValue(inputVal) && inputVal[0] === upstreamId) refCount++;
          }
        }
        if (upstream && upstreamNumericField && !upstreamHasOtherLinks && refCount === 1) {
          upstream.inputs[upstreamNumericField] = value;
          return;
        }
        // 上游非简单常量节点或被多处共享：直接断开连线并写入目标倍率
        node.inputs[field] = value;
        return;
      }
      if (typeof current === "number" || current === undefined) {
        node.inputs[field] = value;
      }
    };

    const intScale = Math.max(1, Math.min(4, Math.round(overrides.scaleMultiplier)));
    for (const node of Object.values(result)) {
      if (node.class_type === "TESpeedVOSR2Image") {
        writeScaleInput(node, "scale", intScale);
        continue;
      }
      for (const field of ["resize_type.multiplier", "resize_type.multiplier_1", "scale_multiplier", "multiplier"]) {
        if (field in node.inputs && (typeof node.inputs[field] === "number" || isLinkValue(node.inputs[field]))) {
          writeScaleInput(node, field, overrides.scaleMultiplier);
        }
      }
    }
  }

  // 8. 刷新随机种子：避免相同提示词反复命中 ComfyUI 缓存。
  if (overrides.randomizeSeeds !== false) {
    for (const node of Object.values(result)) {
      for (const field of ["seed", "noise_seed"]) {
        const value = node.inputs[field];
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
          node.inputs[field] = Math.floor(Math.random() * 2_000_000_000) + 1;
        }
      }
    }
  }

  return result;
}

function matchRatioOption(ratio: string, options: string[], current: string): string | undefined {
  const want = ratio.trim();
  if (!want) return undefined;
  const find = (text: string) => /^[1-9]\d{0,3}:[1-9]\d{0,3}/.exec(text)?.[0];
  const target = find(want);
  if (!target) return undefined;
  const direct = options.find(option => find(option) === target);
  if (direct) return direct;
  const currentRatio = find(current);
  if (currentRatio === target) return current;
  return undefined;
}
