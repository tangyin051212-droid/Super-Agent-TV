// 自由画布（可控编辑生图）核心逻辑：移植自 Infinte-Canvas 的 free-board。
// 所有图层使用相对画板的归一化坐标（0-1），导出时按输出像素换算。
export type BoardImage = { id: string; name: string; src: string; naturalWidth: number; naturalHeight: number; referenceIndex?: number };
export type BoardRect = { x: number; y: number; width: number; height: number };
export type BoardLayer = BoardRect & {
  id: string;
  kind: "image" | "object" | "text";
  /** 文字框内的文字内容 */
  text: string;
  /** 选框提示词：该区域要怎么改 */
  description: string;
  color?: string;
  fontSize?: number;
  fontFamily?: string;
  textColor?: string;
  bold?: boolean;
  italic?: boolean;
  textAlign?: "left" | "center" | "right";
  lineHeight?: number;
  image?: BoardImage;
  /** 隐藏（不参与绘制与导出） */
  hidden?: boolean;
};
export type FreeBoard = { background: string; layers: BoardLayer[]; baseImageId?: string };
export type BoardSnapshot = { board: FreeBoard; width: number; height: number; prompt?: string };
export type BoardCorner = "nw" | "ne" | "sw" | "se";
export type BoardView = { zoom: number; x: number; y: number };
export type BoardPoint = { x: number; y: number };

export const boardPresets = {
  "16:9": [1344, 768], "9:16": [768, 1344], "1:1": [1024, 1024], "4:3": [1024, 768],
  "3:4": [768, 1024], "3:2": [1152, 768], "2:3": [768, 1152], "21:9": [1344, 576],
} as const;
export const boardResolutionSizes = ["1K", "2K", "3K", "4K"] as const;
const boardLongEdges = { "1K": 1024, "2K": 2048, "3K": 3072, "4K": 4096 } as const;
export const BOX_COLORS = ["#2574bd", "#d97706", "#059669", "#dc2626", "#7c3aed", "#0891b2", "#db2777", "#65a30d"] as const;
export const DEFAULT_EDIT_PROMPT = "按照画面中各编号选框的位置及选框提示词进行修改，其余未提及区域保持与原图一致。";

export const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function createBoardState(): BoardSnapshot & { prompt: string } {
  const [width, height] = boardResolutionDimensions("16:9", "1K");
  return { board: { background: "#ffffff", layers: [] }, width, height, prompt: "" };
}

export function boardResolutionDimensions(ratio: keyof typeof boardPresets, resolution: (typeof boardResolutionSizes)[number]): [number, number] {
  const [width = 1, height = 1] = ratio.split(":").map(Number);
  return fitBoardDimensions(width, height, resolution);
}

export function getBoardResolution(width: number, height: number) {
  return boardResolutionSizes.find(resolution => boardLongEdges[resolution] === Math.max(width, height));
}

export function fitBoardDimensions(width: number, height: number, resolution: (typeof boardResolutionSizes)[number]): [number, number] {
  const scale = boardLongEdges[resolution] / Math.max(width, height);
  const snap = (value: number) => Math.max(256, Math.round(value * scale / 32) * 32);
  return [snap(width), snap(height)];
}

// ---------- 几何 ----------
export function moveLayer(rect: BoardRect, dx: number, dy: number, image: boolean, width: number, height: number): BoardRect {
  const visibleX = image ? Math.min(rect.width, 16 / width) : rect.width;
  const visibleY = image ? Math.min(rect.height, 16 / height) : rect.height;
  return {
    x: clamp(rect.x + dx, visibleX - rect.width, 1 - visibleX),
    y: clamp(rect.y + dy, visibleY - rect.height, 1 - visibleY),
    width: rect.width, height: rect.height,
  };
}

export function resizeLayer(rect: BoardRect, corner: BoardCorner, dx: number, dy: number, image: boolean, freeAspect: boolean, width: number, height: number): BoardRect {
  const west = corner.endsWith("w"), north = corner.startsWith("n");
  const anchorX = west ? rect.x + rect.width : rect.x;
  const anchorY = north ? rect.y + rect.height : rect.y;
  const w = rect.width + (west ? -dx : dx), h = rect.height + (north ? -dy : dy);
  const minSize = image ? 16 : 1;
  let nextW = clamp(w, minSize / width, image ? Infinity : west ? anchorX : 1 - anchorX);
  let nextH = clamp(h, minSize / height, image ? Infinity : north ? anchorY : 1 - anchorY);
  if (image && !freeAspect) {
    const px = rect.width * width, py = rect.height * height;
    const scale = Math.max(minSize / px, minSize / py, (w * width * px + h * height * py) / (px * px + py * py));
    nextW = rect.width * scale;
    nextH = rect.height * scale;
  }
  return { x: west ? anchorX - nextW : anchorX, y: north ? anchorY - nextH : anchorY, width: nextW, height: nextH };
}

/** from/to 均为相对视口中心的 CSS 像素坐标 */
export function zoomAt(view: BoardView, zoom: number, from: BoardPoint, to: BoardPoint = from): BoardView {
  const ratio = zoom / view.zoom;
  return { zoom, x: to.x - (from.x - view.x) * ratio, y: to.y - (from.y - view.y) * ratio };
}

export function fittedImageRect(nw: number | undefined, nh: number | undefined, bw: number, bh: number, scaleFactor = 0.5, cx = 0.5, cy = 0.5): BoardRect {
  const ratio = nw && nh ? nw / nh : 1;
  const maxW = bw * scaleFactor, maxH = bh * scaleFactor;
  const wPx = ratio >= maxW / maxH ? maxW : maxH * ratio;
  const hPx = wPx / ratio;
  const width = wPx / bw, height = hPx / bh;
  return { x: cx - width / 2, y: cy - height / 2, width, height };
}

export function coverImageRect(nw: number | undefined, nh: number | undefined, bw: number, bh: number): BoardRect {
  const ratio = nw && nh ? nw / nh : bw / bh;
  const boardRatio = bw / bh;
  if (Math.abs(ratio - boardRatio) < 0.01) return { x: 0, y: 0, width: 1, height: 1 };
  const width = ratio > boardRatio ? ratio / boardRatio : 1;
  const height = ratio > boardRatio ? 1 : boardRatio / ratio;
  return { x: (1 - width) / 2, y: (1 - height) / 2, width, height };
}

export function toPixels(layer: BoardRect, width: number, height: number): BoardRect {
  return { x: Math.round(layer.x * width), y: Math.round(layer.y * height), width: Math.max(1, Math.round(layer.width * width)), height: Math.max(1, Math.round(layer.height * height)) };
}

export function getBaseLayer(board: FreeBoard) {
  const explicit = board.baseImageId ? board.layers.find(l => l.id === board.baseImageId && l.kind === "image") : undefined;
  return explicit ?? board.layers.find(l => l.kind === "image");
}

/** 底图 → 叠加图 → 标注框 */
export function orderedLayers(board: FreeBoard) {
  const base = getBaseLayer(board);
  const visible = board.layers.filter(l => !l.hidden);
  return [
    ...(base && !base.hidden ? [base] : []),
    ...visible.filter(l => l.kind === "image" && l.id !== base?.id),
    ...visible.filter(l => l.kind !== "image"),
  ];
}

/** 只有标注框（选框/文字）才有编号 */
export function boxNumbers(board: FreeBoard) {
  const map = new Map<string, number>();
  for (const layer of board.layers) if (layer.kind !== "image" && !layer.hidden) map.set(layer.id, map.size + 1);
  return map;
}

export const boxColor = (layer: Pick<BoardLayer, "color">, num = 1) => layer.color || BOX_COLORS[(Math.max(1, num) - 1) % BOX_COLORS.length];

export function createLayer(kind: BoardLayer["kind"], rect: BoardRect, image?: BoardImage): BoardLayer {
  return { id: crypto.randomUUID(), kind, ...rect, text: kind === "text" ? "文字" : "", description: "", ...(image ? { image } : {}) };
}

export async function readBoardImage(file: File): Promise<BoardImage> {
  const src = URL.createObjectURL(file);
  const image = new Image();
  image.src = src;
  try { await image.decode(); } catch { URL.revokeObjectURL(src); throw new Error(`${file.name}：无法读取该图片`); }
  return { id: crypto.randomUUID(), name: file.name, src, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight };
}

export async function loadImages(board: FreeBoard, cache: Map<string, Promise<HTMLImageElement>>) {
  const assets = new Map(board.layers.flatMap(l => l.image && !l.hidden ? [[l.image.id, l.image] as const] : []));
  for (const key of cache.keys()) if (!assets.has(key)) cache.delete(key);
  const loaded = await Promise.all([...assets].map(async ([id, asset]) => {
    let promise = cache.get(id);
    if (!promise) {
      promise = (async () => { const image = new Image(); image.src = asset.src; await image.decode(); return image; })();
      cache.set(id, promise);
    }
    try { return [id, await promise] as const; } catch { cache.delete(id); return undefined; }
  }));
  return new Map(loaded.filter((entry): entry is readonly [string, HTMLImageElement] => !!entry));
}

// ---------- 绘制 ----------
function hexToRgba(hex: string, alpha: number) {
  const clean = hex.replace("#", "");
  const full = clean.length === 3 ? clean.split("").map(c => c + c).join("") : clean;
  if (!/^[0-9a-f]{6}$/i.test(full)) return `rgba(37,116,189,${alpha})`;
  return `rgba(${parseInt(full.slice(0, 2), 16)},${parseInt(full.slice(2, 4), 16)},${parseInt(full.slice(4, 6), 16)},${alpha})`;
}

function contrastText(hex: string) {
  const clean = hex.replace("#", "");
  const full = clean.length === 3 ? clean.split("").map(c => c + c).join("") : clean;
  if (!/^[0-9a-f]{6}$/i.test(full)) return "#ffffff";
  const r = parseInt(full.slice(0, 2), 16), g = parseInt(full.slice(2, 4), 16), b = parseInt(full.slice(4, 6), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b > 155 ? "#111111" : "#ffffff";
}

function drawBadge(ctx: CanvasRenderingContext2D, x: number, y: number, label: string, color: string, base: number) {
  const size = Math.max(14, Math.round(base));
  ctx.font = `700 ${size}px system-ui, -apple-system, sans-serif`;
  const padX = Math.round(size * 0.45), padY = Math.round(size * 0.2);
  ctx.fillStyle = color;
  ctx.fillRect(x, y, Math.ceil(ctx.measureText(label).width) + padX * 2, size + padY * 2);
  ctx.fillStyle = contrastText(color);
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(label, x + padX, y + padY);
}

export function textFontSize(layer: BoardLayer, rect: BoardRect, boardHeight: number) {
  return clamp(Math.round(layer.fontSize || Math.min(boardHeight / 12, rect.height * 0.65)), 8, 320);
}

function getTextLayout(layer: BoardLayer, rect: BoardRect, boardHeight: number) {
  const lineHeight = layer.lineHeight ?? 1.4;
  return {
    size: textFontSize(layer, rect, boardHeight),
    family: layer.fontFamily?.trim() || '"Microsoft YaHei", "PingFang SC", sans-serif',
    color: layer.textColor || "#24231e",
    bold: layer.bold ?? false,
    italic: layer.italic ?? false,
    align: layer.textAlign ?? "left",
    lineHeight: Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 1.4,
  };
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number) {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const ch of paragraph) {
      if (line && ctx.measureText(line + ch).width > maxWidth) { lines.push(line); line = ch; } else line += ch;
    }
    lines.push(line);
  }
  return lines;
}

/** 预览与导出共用同一套绘制；exportForModel 时不绘制半透明填充与文字内容（文字由提示词描述）。 */
export function drawBoard(canvas: HTMLCanvasElement, board: FreeBoard, width: number, height: number, images: Map<string, HTMLImageElement>, scale = 1, exportForModel = false) {
  const bw = Math.max(1, Math.round(width * scale)), bh = Math.max(1, Math.round(height * scale));
  if (canvas.width !== bw) canvas.width = bw;
  if (canvas.height !== bh) canvas.height = bh;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("浏览器无法绘制自由画布");
  ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = board.background;
  ctx.fillRect(0, 0, width, height);
  const numbers = boxNumbers(board);
  const stroke = Math.max(2, Math.round(Math.min(width, height) / 300));
  const badge = Math.max(16, Math.round(Math.min(width, height) / 36));
  for (const layer of orderedLayers(board)) {
    const r = toPixels(layer, width, height);
    const num = numbers.get(layer.id);
    ctx.save();
    ctx.beginPath();
    ctx.rect(r.x, r.y, r.width, r.height);
    ctx.clip();
    if (layer.kind === "image") {
      const image = layer.image && images.get(layer.image.id);
      if (image) ctx.drawImage(image, r.x, r.y, r.width, r.height);
    } else if (layer.kind === "object") {
      const accent = boxColor(layer, num);
      if (!exportForModel) { ctx.fillStyle = hexToRgba(accent, 0.18); ctx.fillRect(r.x, r.y, r.width, r.height); }
      ctx.strokeStyle = accent;
      ctx.lineWidth = stroke * 2;
      ctx.strokeRect(r.x, r.y, r.width, r.height);
      if (num !== undefined) drawBadge(ctx, r.x, r.y, String(num), accent, badge);
    } else {
      const accent = boxColor(layer, num);
      ctx.strokeStyle = hexToRgba(accent, 0.55);
      ctx.lineWidth = stroke;
      ctx.setLineDash([stroke * 3, stroke * 2]);
      ctx.strokeRect(r.x + stroke / 2, r.y + stroke / 2, Math.max(1, r.width - stroke), Math.max(1, r.height - stroke));
      ctx.setLineDash([]);
      if (!exportForModel) {
        const layout = getTextLayout(layer, r, height);
        ctx.font = `${layout.italic ? "italic " : ""}${layout.bold ? 700 : 400} ${layout.size}px ${layout.family}`;
        ctx.fillStyle = layout.color;
        ctx.textAlign = layout.align;
        ctx.textBaseline = "top";
        const x = r.x + r.width * { left: 0, center: 0.5, right: 1 }[layout.align];
        const top = r.y + (num !== undefined ? Math.round(badge * 1.35) : 0);
        wrapText(ctx, layer.text, r.width).forEach((line, index) => ctx.fillText(line, x, top + index * layout.size * layout.lineHeight));
      }
      if (num !== undefined) drawBadge(ctx, r.x, r.y, String(num), accent, badge);
    }
    ctx.restore();
  }
}

export async function composeBoardBlob(board: FreeBoard, width: number, height: number) {
  const sizeError = boardSizeError(width, height);
  if (sizeError) throw new Error(sizeError);
  const images = await loadImages(board, new Map());
  const missing = board.layers.find(layer => layer.kind === "image" && !layer.hidden && (!layer.image || !images.has(layer.image.id)));
  if (missing) throw new Error(`无法读取图片「${missing.image?.name || "未命名"}」，请重新添加后发送`);
  const canvas = document.createElement("canvas");
  drawBoard(canvas, board, width, height, images, 1, true);
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("无法导出自由画布，请检查输出宽高")), "image/png"));
}

// ---------- 提示词 ----------
export function boardImageLabel(image: BoardImage): string {
  return image.referenceIndex === undefined ? image.name : `@图片${image.referenceIndex}`;
}

function boardReferenceMentions(prompt: string, board: FreeBoard) {
  const text = [prompt, ...orderedLayers(board).map(layer => layer.description)].join("\n");
  return [...new Set(text.match(/@图片[0-9]+/g) ?? [])];
}

function boardReferenceImages(board: FreeBoard) {
  const images = new Map<string, BoardImage>();
  for (const { image } of board.layers) {
    if (image?.referenceIndex !== undefined) images.set(boardImageLabel(image), image);
  }
  return images;
}

export function collectBoardReferences(prompt: string, board: FreeBoard): BoardImage[] {
  const images = boardReferenceImages(board);
  return boardReferenceMentions(prompt, board).flatMap(mention => {
    const image = images.get(mention);
    return image ? [image] : [];
  });
}

function boardSizeError(width: number, height: number) {
  if (![width, height].every(value => Number.isInteger(value) && value > 0 && value <= boardLongEdges["4K"] && value % 8 === 0)) {
    return "输出宽高须为不超过 4096 的 8 的正整数倍";
  }
  return "";
}

export function validateBoard(board: FreeBoard, width: number, height: number, prompt = "") {
  const sizeError = boardSizeError(width, height);
  if (sizeError) return sizeError;
  if (!board.layers.some(l => !l.hidden)) return "画板还是空的：请先添加图片或绘制选框";
  const empty = board.layers.find(l => l.kind === "object" && !l.hidden && !l.description.trim());
  if (empty) return `选框 ${boxNumbers(board).get(empty.id)} 还没有填写提示词`;
  const images = boardReferenceImages(board);
  const missing = boardReferenceMentions(prompt, board).find(mention => !images.has(mention));
  if (missing) return `找不到参考图 ${missing}，请添加图片或修改引用`;
  return "";
}

export function buildEditPrompt(prompt: string, board: FreeBoard, width: number, height: number) {
  const numbers = boxNumbers(board);
  const base = getBaseLayer(board);
  const visible = orderedLayers(board);
  const boxes = visible.filter(l => l.kind !== "image");
  const overlays = visible.filter(l => l.kind === "image" && l.id !== base?.id);
  const references = new Map(collectBoardReferences(prompt, board).map((image, index) => [boardImageLabel(image), `第 ${index + 2} 张参考图`]));
  const replaceReferences = (text: string) => text.replace(/@图片[0-9]+/g, mention => references.get(mention) ?? mention);
  const lines = [
    base && !base.hidden && base.description.trim() ? `底图要求：${replaceReferences(base.description)}` : "",
    ...overlays.map(l => {
      const r = toPixels(l, width, height);
      return `置入图片「${l.image?.name || "图片"}」，像素位置 ${[r.x, r.y, r.width, r.height].join(", ")}${l.description ? "，" + replaceReferences(l.description) : ""}`;
    }),
    ...boxes.map(l => {
      const r = toPixels(l, width, height);
      const head = l.kind === "text" ? `选框 ${numbers.get(l.id)}（文字 "${l.text}"）` : `选框 ${numbers.get(l.id)}（编辑区域）`;
      const layout = l.kind === "text" ? getTextLayout(l, r, height) : undefined;
      const typography = layout ? `，字体 ${layout.family}，字号 ${layout.size} px，颜色 ${layout.color}，${layout.bold ? "粗体" : "常规字重"}，${layout.italic ? "斜体" : "正体"}，${{ left: "左对齐", center: "居中对齐", right: "右对齐" }[layout.align]}，行距 ${layout.lineHeight} 倍` : "";
      return `${head}，像素位置 ${[r.x, r.y, r.width, r.height].join(", ")}${typography}${l.description ? "，" + replaceReferences(l.description) : ""}`;
    }),
  ];
  const textRule = boxes.some(l => l.kind === "text") ? "文字选框需在对应位置按框内排版生成文字内容，输出画面不保留任何选框边框与数字编号。" : "";
  const guide = boxes.length
    ? `编辑规则：输入的第 1 张图片是带有编号选框标注的待编辑画布底图。请同时执行全局编辑指令与各编号选框区域的修改要求，保留未要求改动区域的原有场景与构图，并在最终输出中完全去除所有选框边框与数字编号。${textRule}`
    : "编辑规则：输入的第 1 张图片是待编辑的当前画布原图。请按指令编辑，保持未要求改动区域的原有场景、背景、构图与光影一致。";
  return [replaceReferences(prompt.trim()) || DEFAULT_EDIT_PROMPT, guide, ...lines].filter(Boolean).join("\n");
}
