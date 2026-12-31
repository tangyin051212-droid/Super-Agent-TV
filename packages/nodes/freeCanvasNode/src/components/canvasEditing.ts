import { z } from "@super-agent-tv/nodes-scaffold/runtime";

const id = z.string().min(1).max(128);
const color = z.string().regex(/^#[\da-f]{6}$/i);
const point = z.strictObject({ x: z.number().min(0).max(8192), y: z.number().min(0).max(8192) });
const length = z.number().positive().max(8192);
const rectangle = point.extend({ width: length, height: length });
const text = z.string().max(20000);
const style = z.strictObject({
  fontSize: z.union([z.literal(0), z.number().min(6).max(400)]), fontFamily: z.string().max(256),
  lineHeight: z.union([z.literal(0), z.number().min(0.6).max(4)]), letterSpacing: z.number().min(-50).max(200),
  align: z.enum(["", "left", "center", "right"]), bold: z.boolean(), color: color.or(z.literal("")),
});
const region = rectangle.extend({ prompt: text, character: z.boolean().optional(), hidden: z.boolean().optional(), locked: z.boolean().optional() });
const textBox = rectangle.extend({ text, autoWidth: z.boolean(), style });
const layerFields = z.strictObject({
  name: z.string().trim().min(1).max(120), x: z.number().min(-8192).max(8192), y: z.number().min(-8192).max(8192),
  width: length, height: length, rotation: z.number().min(-360).max(360), opacity: z.number().min(0).max(1),
  hidden: z.boolean(), locked: z.boolean(),
  groupId: id, groupName: z.string().trim().max(120), regionId: id,
}).partial();
const brush = z.strictObject({ color: color.optional(), brushSize: z.number().int().min(1).max(200).optional(), softBrush: z.boolean().optional() });
const dimension = z.int().min(1).max(8192);
const size = z.strictObject({ width: dimension, height: dimension });
const asset = z.string().min(1).max(4096).refine(path => !/[:\\\x00-\x1f]/.test(path) && path.split("/").every(part => part && part !== "." && part !== ".."), "请使用工作区相对路径");
const layer = layerFields.extend({ id, name: z.string().min(1).max(120), edited: z.boolean().optional(), path: asset.optional() });
export const draftSchema = size.extend({
  version: z.literal(1), revision: z.uuid(), layers: z.array(layer).min(1).max(32), activeLayer: z.int().nonnegative(),
  baseKey: asset.optional(), sourceKey: asset.optional(), hasBase: z.boolean(),
  regions: z.array(region.extend({ id })).max(128), texts: z.array(textBox.extend({ id, width: z.number().min(0).max(8192) })).max(128),
  prompt: text, model: z.string().max(2048), ratio: z.string().max(64), size: z.string().max(64), mjStyle: z.boolean(),
});
export type Draft = z.infer<typeof draftSchema>;
export type Layer = Omit<Draft["layers"][number], "path"> & { canvas: HTMLCanvasElement };
export type Board = Omit<Draft, "layers"> & { layers: Layer[]; background?: HTMLCanvasElement };
export const revision = z.uuid().describe("使用 getCanvasState 最新 revision，防止覆盖其他编辑");
export const editSchema = z.strictObject({
  expectedRevision: revision,
  operations: z.array(z.discriminatedUnion("op", [
    size.extend({ op: z.literal("resize") }),
    size.extend({ op: z.literal("reset"), discard: z.literal(true) }),
    z.strictObject({ op: z.literal("base"), key: asset.nullable().describe("使用 sourceKey 或 references 的 url；null 移除连线底图，保留绘制和布局") }),
    region.extend({ op: z.literal("addRegion"), prompt: text.default("") }),
    region.partial().extend({ op: z.literal("updateRegion"), id }),
    rectangle.extend({ op: z.literal("addText"), text: text.min(1), autoWidth: z.boolean().optional(), style: style.partial().optional() }),
    textBox.partial().extend({ op: z.literal("updateText"), id, style: style.partial().optional() }),
    z.strictObject({ op: z.literal("deleteRegion"), id }),
    z.strictObject({ op: z.literal("deleteText"), id }),
    layerFields.extend({ op: z.literal("addLayer"), path: asset.optional().describe("工作区图片相对路径；省略创建透明图层") }),
    layerFields.extend({ op: z.literal("updateLayer"), id, index: z.int().nonnegative().optional().describe("从底到顶，背景层固定在 0") }),
    z.strictObject({ op: z.literal("deleteLayer"), id }),
    z.strictObject({ op: z.literal("selectLayer"), id }),
    z.strictObject({ op: z.literal("groupLayers"), ids: z.array(id).min(2).max(32), name: z.string().trim().min(1).max(120).optional() }),
    z.strictObject({ op: z.literal("ungroupLayers"), groupIds: z.array(id).min(1).max(32) }),
    z.strictObject({ op: z.literal("mergeLayers"), ids: z.array(id).min(2).max(32) }),
    brush.extend({ op: z.literal("stroke"), tool: z.enum(["brush", "eraser"]), layerId: id.optional(), points: z.array(point).min(1).max(2048) }),
    z.strictObject({ op: z.literal("fill"), regionId: id, layerId: id.optional(), color }),
    z.strictObject({ op: z.literal("erase"), regionId: id, layerId: id.optional() }),
    z.strictObject({ op: z.literal("prompt"), prompt: text }),
  ])).min(1).max(64),
});
export const viewSchema = brush.extend({
  visible: z.boolean().optional(), tool: z.enum(["move", "pan", "brush", "eraser", "select", "text"]).optional(),
  regionId: id.optional(), textId: id.optional(), zoom: z.number().min(0.1).max(4).optional(),
  offset: z.strictObject({ x: z.number().min(-32768).max(32768), y: z.number().min(-32768).max(32768) }).optional(),
  fit: z.boolean().optional(), resultNodeId: id.nullable().optional(),
});

// ACT: 限制单节点像素缓冲区；历史记录只保留工作区 PNG 路径，不将位图塞进画布 JSON。
export function checkDimensions(width: number, height: number, count: number) {
  if (width > 8192 || height > 8192 || width * height > 16777216 || count > 32 || width * height * count > 50331648) {
    throw new Error("自由画布超出限制：单边 8192、单层 16MP、最多 32 层，含底图总计 48MP");
  }
}

export function canvasWithContext(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("画布尚未就绪");
  return { canvas, context };
}

export function drawLayer(context: CanvasRenderingContext2D, layer: Layer) {
  if (layer.hidden || layer.opacity === 0) return;
  const { width = layer.canvas.width, height = layer.canvas.height, x = 0, y = 0 } = layer;
  context.save();
  context.globalAlpha = layer.opacity ?? 1;
  context.translate(x + width / 2, y + height / 2);
  context.rotate((layer.rotation ?? 0) * Math.PI / 180);
  context.drawImage(layer.canvas, -width / 2, -height / 2, width, height);
  context.restore();
}

export function editable(layer: Layer) {
  return !layer.locked && !layer.hidden && !layer.x && !layer.y && !layer.rotation
    && (!layer.width || layer.width === layer.canvas.width) && (!layer.height || layer.height === layer.canvas.height);
}

export type LayerTransformPatch = Partial<Pick<Layer, "x" | "y" | "width" | "height" | "rotation">>;

type LayerListState = { layers: Layer[]; activeLayer: number };

/** 调整图层顺序（layers 从底到顶排列，背景层 index 0 固定不动）。 */
export function moveLayerTo(layers: Layer[], fromIndex: number, toIndex: number) {
  if (!Number.isInteger(fromIndex) || fromIndex <= 0 || fromIndex >= layers.length) throw new Error("背景层固定在底部，不可移动");
  if (!Number.isInteger(toIndex) || toIndex < 1 || toIndex >= layers.length) throw new Error("图层序号无效或背景层不可移动");
  if (fromIndex === toIndex) return fromIndex;
  const [layer] = layers.splice(fromIndex, 1);
  layers.splice(toIndex, 0, layer!);
  return toIndex;
}

export function nextRegionLayerName(layers: { name: string }[]) {
  const existing = new Set(layers.map(layer => layer.name));
  let index = 1;
  while (existing.has(`图层 ${index}`)) index++;
  return `图层 ${index}`;
}

/** 保持选框与图层一一对应：背景图对应 index 0 的背景图层（默认锁定），每个选框对应一个图层。 */
export function syncRegionLayers(board: { width: number; height: number; layers: Layer[]; regions: { id: string; hidden?: boolean; locked?: boolean }[]; activeLayer: number }) {
  if (!board.layers.length) {
    board.layers.push({ id: crypto.randomUUID(), name: "背景图层", locked: true, canvas: canvasWithContext(board.width, board.height).canvas });
  }
  if (board.layers[0]!.name === "背景") board.layers[0]!.name = "背景图层";
  if (board.layers[0]!.locked === undefined) board.layers[0]!.locked = true;
  const regionIds = new Set(board.regions.map(region => region.id));
  for (let i = board.layers.length - 1; i >= 1; i--) {
    const layer = board.layers[i]!;
    if (layer.regionId && !regionIds.has(layer.regionId)) board.layers.splice(i, 1);
  }
  for (const region of board.regions) {
    if (board.layers.some(layer => layer.regionId === region.id)) continue;
    board.layers.push({
      id: crypto.randomUUID(), name: nextRegionLayerName(board.layers), regionId: region.id,
      opacity: 1, hidden: !!region.hidden, locked: !!region.locked,
      canvas: canvasWithContext(board.width, board.height).canvas,
    });
  }
  if (board.activeLayer < 0 || board.activeLayer >= board.layers.length) board.activeLayer = board.layers.length - 1;
}

/** 将非背景图层归入同一编组并保持相邻，相对叠放次序不变。 */
export function groupLayersInBoard(board: LayerListState, ids: string[], groupId: string, groupName: string) {
  const idSet = new Set(ids);
  const selectedIndices = board.layers.map((layer, index) => index > 0 && idSet.has(layer.id) ? index : -1).filter(index => index >= 0);
  if (selectedIndices.length < 2) throw new Error("请至少选择 2 个非背景图层进行编组");
  const currentActive = board.layers[board.activeLayer];
  const members = selectedIndices.map(index => board.layers[index]!);
  const anchorOriginal = selectedIndices.at(-1)!;
  for (let i = selectedIndices.length - 1; i >= 0; i--) board.layers.splice(selectedIndices[i]!, 1);
  const insertAt = anchorOriginal - (selectedIndices.length - 1);
  for (const layer of members) {
    layer.groupId = groupId;
    layer.groupName = groupName.slice(0, 120) || "编组";
  }
  board.layers.splice(insertAt, 0, ...members);
  const nextActive = currentActive && members.includes(currentActive) ? currentActive : members.at(-1)!;
  board.activeLayer = board.layers.indexOf(nextActive);
  return { groupId, groupName: members[0]!.groupName!, activeLayer: board.activeLayer };
}

export function ungroupLayersInBoard(board: LayerListState, groupIds: string[]) {
  const groupSet = new Set(groupIds);
  for (const layer of board.layers) {
    if (!layer.groupId || !groupSet.has(layer.groupId)) continue;
    delete layer.groupId;
    delete layer.groupName;
  }
}

/** 按叠放顺序（从底到顶）合并指定索引的图层到最底层目标图层，返回合并后的活动图层索引。 */
export function mergeLayerIndices(board: LayerListState & { width: number; height: number; background?: HTMLCanvasElement; regions?: { id: string }[] }, indices: number[]) {
  const unique = [...new Set(indices)].sort((a, b) => a - b);
  if (unique.length < 2) throw new Error("请至少选择 2 个图层进行合并");
  for (const index of unique) {
    if (!Number.isInteger(index) || index < 0 || index >= board.layers.length) throw new Error("合并图层序号无效");
  }
  const target = board.layers[unique[0]!]!;
  if (unique.some(index => board.layers[index]!.locked)) throw new Error("请先取消图层固定（解锁）再合并");
  const { canvas: merged, context } = canvasWithContext(board.width, board.height);
  for (const index of unique) drawLayer(context, board.layers[index]!);
  target.canvas = merged;
  target.x = undefined;
  target.y = undefined;
  target.width = undefined;
  target.height = undefined;
  target.rotation = undefined;
  target.opacity = 1;
  target.hidden = false;
  target.edited = true;
  const removedIndices = new Set(unique.slice(1));
  for (let i = board.layers.length - 1; i >= 0; i--) {
    if (removedIndices.has(i)) board.layers.splice(i, 1);
  }
  board.activeLayer = board.layers.indexOf(target);
  if (board.regions) {
    const aliveRegionIds = new Set(board.layers.map(layer => layer.regionId).filter(Boolean));
    for (let i = board.regions.length - 1; i >= 0; i--) {
      if (!aliveRegionIds.has(board.regions[i]!.id)) board.regions.splice(i, 1);
    }
  }
  checkDimensions(board.width, board.height, board.layers.length + Number(!!board.background));
  return board.activeLayer;
}

type Point = { x: number; y: number };
export function paint(context: CanvasRenderingContext2D, points: Point[], erase: boolean, background: boolean, settings: Required<z.infer<typeof brush>>) {
  context.save();
  if (erase && !background) context.globalCompositeOperation = "destination-out";
  context.strokeStyle = erase ? background ? "#ffffff" : "#000000" : settings.color;
  context.lineWidth = settings.brushSize;
  context.lineCap = "round";
  context.lineJoin = "round";
  if (settings.softBrush) {
    context.shadowBlur = settings.brushSize / 2;
    context.shadowColor = context.strokeStyle;
  }
  context.beginPath();
  const first = points[0];
  if (points.every(point => point.x === first.x && point.y === first.y)) {
    context.fillStyle = context.strokeStyle;
    context.arc(first.x, first.y, settings.brushSize / 2, 0, Math.PI * 2);
    context.fill();
  } else {
    context.moveTo(first.x, first.y);
    for (const point of points) context.lineTo(point.x, point.y);
    context.stroke();
  }
  context.restore();
}

function indexOf(items: { id: string }[], id: string) {
  const index = items.findIndex(item => item.id === id);
  if (index < 0) throw new Error(`自由画布对象不存在：${id}`);
  return index;
}

function checkBox(box: Point & { width: number; height: number }, board: Board) {
  if (box.x + box.width > board.width || box.y + box.height > board.height) throw new Error("选区或文字框超出画布边界");
}

export async function editBoard(board: Board, operations: z.infer<typeof editSchema>["operations"], options: {
  load: (path: string, width: number, height: number, fit: boolean) => Promise<HTMLCanvasElement>;
  sourceKey?: string; references: string[]; brush: Required<z.infer<typeof brush>>; style: z.infer<typeof style>; signal?: AbortSignal;
}) {
  // 调用方传入独立元数据快照。仅首次改写像素时复制对应图层，整批成功后再替换编辑器状态。
  const changed = new WeakSet<HTMLCanvasElement>();
  const created: { op: string; id: string }[] = [];
  let totalPoints = 0;
  if (operations.filter(item => item.op === "resize" || item.op === "reset").length > 1) throw new Error("每批最多调整一次画布尺寸");
  if (operations.slice(1).some(item => item.op === "reset")) throw new Error("重置画布必须是首项操作");
  for (const item of operations) {
    options.signal?.throwIfAborted();
    const { width, height, layers, regions, texts } = board;
    switch (item.op) {
      case "reset": {
        checkDimensions(item.width, item.height, 1);
        const { canvas } = canvasWithContext(item.width, item.height);
        board.width = item.width;
        board.height = item.height;
        board.layers = [{ id: crypto.randomUUID(), name: "背景图层", locked: true, canvas }];
        board.activeLayer = 0;
        board.baseKey = undefined;
        board.background = undefined;
        board.hasBase = false;
        board.sourceKey = options.sourceKey;
        board.prompt = "";
        board.regions = [];
        board.texts = [];
        break;
      }
      case "resize": {
        checkDimensions(item.width, item.height, layers.length + Number(!!board.background));
        const sx = item.width / width;
        const sy = item.height / height;
        const scale = (source: HTMLCanvasElement) => {
          const { canvas, context } = canvasWithContext(item.width, item.height);
          context.drawImage(source, 0, 0, item.width, item.height);
          return canvas;
        };
        for (const layer of layers) {
          if (layer.locked) throw new Error("请先解锁图层再缩放画布");
          layer.canvas = scale(layer.canvas);
          if (layer.width) layer.width *= sx;
          if (layer.height) layer.height *= sy;
          if (layer.x) layer.x *= sx;
          if (layer.y) layer.y *= sy;
        }
        for (const box of [...regions, ...texts]) {
          box.x *= sx; box.y *= sy; box.width *= sx; box.height *= sy;
        }
        if (board.background) board.background = scale(board.background);
        board.width = item.width;
        board.height = item.height;
        break;
      }
      case "base": {
        if (item.key && item.key !== options.sourceKey && !options.references.includes(item.key)) throw new Error("请使用当前底图或已连接图片的真实路径");
        checkDimensions(width, height, layers.length + Number(!!item.key));
        board.background = item.key ? await options.load(item.key, width, height, false) : undefined;
        board.baseKey = item.key ?? undefined;
        board.sourceKey = options.sourceKey;
        board.hasBase = !!item.key;
        break;
      }
      case "addRegion": {
        checkDimensions(width, height, layers.length + 2 + Number(!!board.background));
        const { op, ...fields } = item;
        checkBox(fields, board);
        const id = crypto.randomUUID();
        regions.push({ ...fields, id });
        created.push({ op, id });
        break;
      }
      case "updateRegion": {
        const { op, id, ...patch } = item;
        const box = regions[indexOf(regions, id)];
        if ((box.locked || layers.find(layer => layer.regionId === id)?.locked) && (patch.x !== undefined || patch.y !== undefined || patch.width !== undefined || patch.height !== undefined || patch.prompt !== undefined)) {
          throw new Error("选框图层已锁定，请先解锁后再编辑");
        }
        Object.assign(box, patch);
        checkBox(box, board);
        const linked = layers.find(layer => layer.regionId === id);
        if (linked) {
          if (patch.hidden !== undefined) linked.hidden = patch.hidden;
          if (patch.locked !== undefined) linked.locked = patch.locked;
        }
        break;
      }
      case "deleteRegion": {
        const regionIndex = indexOf(regions, item.id);
        const regionId = regions[regionIndex]!.id;
        regions.splice(regionIndex, 1);
        const layerIndex = layers.findIndex(layer => layer.regionId === regionId);
        if (layerIndex > 0) {
          layers.splice(layerIndex, 1);
          if (board.activeLayer >= layers.length) board.activeLayer = Math.max(0, layers.length - 1);
        }
        break;
      }
      case "addText": {
        const { op, style, ...fields } = item;
        checkBox(fields, board);
        const id = crypto.randomUUID();
        texts.push({ autoWidth: false, ...fields, id, style: { ...options.style, ...style } });
        created.push({ op, id });
        break;
      }
      case "updateText": {
        const { op, id, style, ...patch } = item;
        const box = texts[indexOf(texts, id)];
        Object.assign(box, patch);
        Object.assign(box.style, style);
        checkBox(box, board);
        break;
      }
      case "deleteText": texts.splice(indexOf(texts, item.id), 1); break;
      case "addLayer": {
        checkDimensions(width, height, layers.length + 1 + Number(!!board.background));
        const { op, path, ...fields } = item;
        const id = crypto.randomUUID();
        // 显式给出目标框时让图片精确贴合该框；省略框时等比居中。
        const fit = fields.width === undefined && fields.height === undefined;
        const canvas = path ? await options.load(path, width, height, fit) : canvasWithContext(width, height).canvas;
        layers.push({ id, name: `图层 ${layers.length + 1}`, ...fields, canvas, edited: !!path });
        board.activeLayer = layers.length - 1;
        created.push({ op, id });
        break;
      }
      case "updateLayer": {
        const { op, id, index, ...patch } = item;
        const current = indexOf(layers, id);
        const layer = layers[current];
        if (layer.locked && patch.locked !== false) throw new Error("请先解锁图层");
        Object.assign(layer, patch);
        if (index !== undefined && index !== current) {
          if (!current || !index || index >= layers.length) throw new Error("图层序号无效或背景层不可移动");
          layers.splice(current, 1);
          layers.splice(index, 0, layer);
        }
        const linked = layer.regionId ? regions.find(region => region.id === layer.regionId) : undefined;
        if (linked) {
          if (patch.hidden !== undefined) linked.hidden = patch.hidden;
          if (patch.locked !== undefined) linked.locked = patch.locked;
        }
        board.activeLayer = index ?? current;
        break;
      }
      case "deleteLayer": {
        const index = indexOf(layers, item.id);
        if (!index || layers[index].locked) throw new Error("不能删除背景层或已锁定的图层");
        const regionId = layers[index].regionId;
        layers.splice(index, 1);
        if (regionId) {
          const regionIndex = regions.findIndex(region => region.id === regionId);
          if (regionIndex >= 0) regions.splice(regionIndex, 1);
        }
        if (board.activeLayer >= index) board.activeLayer--;
        if (board.activeLayer >= layers.length) board.activeLayer = Math.max(0, layers.length - 1);
        break;
      }
      case "selectLayer": board.activeLayer = indexOf(layers, item.id); break;
      case "groupLayers": {
        const groupId = crypto.randomUUID();
        const groupCount = new Set(layers.map(layer => layer.groupId).filter(Boolean)).size;
        groupLayersInBoard(board, item.ids, groupId, item.name ?? `编组 ${groupCount + 1}`);
        created.push({ op: item.op, id: groupId });
        break;
      }
      case "ungroupLayers": ungroupLayersInBoard(board, item.groupIds); break;
      case "mergeLayers": mergeLayerIndices(board, item.ids.map(layerId => indexOf(layers, layerId))); break;
      case "stroke": case "fill": case "erase": {
        if (item.layerId) board.activeLayer = indexOf(layers, item.layerId);
        const layer = layers[board.activeLayer];
        if (!editable(layer)) throw new Error("不能在锁定、隐藏或变换后的图层绘制，请另建绘制层");
        if (!changed.has(layer.canvas)) {
          const copy = canvasWithContext(width, height);
          copy.context.drawImage(layer.canvas, 0, 0);
          layer.canvas = copy.canvas;
          changed.add(copy.canvas);
        }
        layer.edited = true;
        const context = layer.canvas.getContext("2d")!;
        const background = board.activeLayer === 0 && !!board.background;
        if (item.op === "stroke") {
          totalPoints += item.points.length;
          if (totalPoints > 8192 || item.points.some(p => p.x > width || p.y > height)) throw new Error("笔迹越界或整批超过 8192 个点");
          paint(context, item.points, item.tool === "eraser", background, { ...options.brush, ...item });
        } else {
          const box = regions[indexOf(regions, item.regionId)];
          if (item.op === "erase" && !background) context.clearRect(box.x, box.y, box.width, box.height);
          else {
            context.fillStyle = item.op === "fill" ? item.color : "#ffffff";
            context.fillRect(box.x, box.y, box.width, box.height);
          }
        }
        break;
      }
      case "prompt": board.prompt = item.prompt; break;
    }
  }
  syncRegionLayers(board);
  return created;
}
