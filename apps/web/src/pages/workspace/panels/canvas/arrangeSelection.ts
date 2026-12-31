import type { GraphNode, useVueFlow } from "@vue-flow/core";
import { fitGroupBounds, getSelectionRoots } from "./selectionNodes";

export type ArrangeSelectionMode = "horizontal" | "vertical" | "grid";
export type AlignNodesMode = "left" | "centerX" | "right" | "top" | "centerY" | "bottom" | "distributeX" | "distributeY" | "row" | "column" | "grid";

type FlowInstance = ReturnType<typeof useVueFlow>;
type Position = { x: number; y: number };

function collectLayoutItems(flow: FlowInstance, selection: GraphNode[]) {
  const nodes = flow.getNodes.value;
  const roots = getSelectionRoots(selection, nodes);
  if (!roots.length) throw new Error("没有可参与排列的节点");
  const byId = new Map(nodes.map(node => [node.id, node]));
  const affected = new Set<GraphNode>();
  const items = roots.map(node => {
    if (byId.get(node.id) !== node) throw new Error("节点已变化，请重新选择后整理");
    if (node.draggable === false) throw new Error(`节点 ${node.id} 不允许移动`);
    const { width, height } = node.dimensions;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new Error(`节点 ${node.id} 尚未完成尺寸测量，请等待节点显示后重试`);
    }
    const position = { ...node.position };
    const parentPosition = { x: 0, y: 0 };
    const visited = new Set([node.id]);
    let parentId = node.parentNode;
    while (parentId) {
      const parent = byId.get(parentId);
      if (!parent || visited.has(parentId)) throw new Error(`节点 ${node.id} 的分组关系无效`);
      visited.add(parentId);
      parentPosition.x += parent.position.x;
      parentPosition.y += parent.position.y;
      if (parent.type === "canvasGroup") affected.add(parent);
      parentId = parent.parentNode;
    }
    position.x += parentPosition.x;
    position.y += parentPosition.y;
    if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) throw new Error(`节点 ${node.id} 的位置无效`);
    return { node, position, parentPosition };
  });
  return { items, nodes, affected };
}

export function arrangeSelection(flow: FlowInstance, selection: GraphNode[], mode: ArrangeSelectionMode, spacing = 80) {
  const { items, nodes, affected } = collectLayoutItems(flow, selection);
  if (items.length < 2) return;
  items.sort((a, b) => mode === "horizontal"
    ? a.position.x - b.position.x || a.position.y - b.position.y
    : a.position.y - b.position.y || a.position.x - b.position.x);
  const origin = { x: Math.min(...items.map(item => item.position.x)), y: Math.min(...items.map(item => item.position.y)) };
  const columns = mode === "horizontal" ? items.length : mode === "vertical" ? 1 : Math.ceil(Math.sqrt(items.length));
  const columnWidths = Array<number>(columns).fill(0);
  const rowHeights = Array<number>(Math.ceil(items.length / columns)).fill(0);
  items.forEach(({ node }, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    columnWidths[column] = Math.max(columnWidths[column]!, node.dimensions.width);
    rowHeights[row] = Math.max(rowHeights[row]!, node.dimensions.height);
  });
  let x = origin.x;
  const columnPositions = columnWidths.map(width => {
    const position = x;
    x += width + spacing;
    return position;
  });
  let y = origin.y;
  const rowPositions = rowHeights.map(height => {
    const position = y;
    y += height + spacing;
    return position;
  });
  const positions = items.map(({ node, parentPosition }, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const position = {
      x: columnPositions[column]! + (mode === "vertical" ? (columnWidths[column]! - node.dimensions.width) / 2 : 0) - parentPosition.x,
      y: rowPositions[row]! + (mode === "horizontal" ? (rowHeights[row]! - node.dimensions.height) / 2 : 0) - parentPosition.y,
    };
    if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) throw new Error(`节点 ${node.id} 的排列位置无效`);
    return { node, position };
  });
  positions.forEach(({ node, position }) => { node.position = position; });
  // ACT: 整理只贴合原分组边界，不执行拖动结束时按相交关系重新归组。
  fitGroupBounds(nodes, affected);
}

/** 精确对齐与等距分布：按当前视觉包围盒计算，保持父子归属与相对分组边界。 */
export function alignSelection(flow: FlowInstance, selection: GraphNode[], mode: AlignNodesMode, spacing = 80) {
  if (mode === "row" || mode === "column" || mode === "grid") {
    arrangeSelection(flow, selection, mode === "row" ? "horizontal" : mode === "column" ? "vertical" : "grid", spacing);
    return;
  }
  const { items, nodes, affected } = collectLayoutItems(flow, selection);
  if (items.length < 2) throw new Error("对齐或等距分布至少需要 2 个不同顶层节点");
  const left = Math.min(...items.map(item => item.position.x));
  const right = Math.max(...items.map(item => item.position.x + item.node.dimensions.width));
  const top = Math.min(...items.map(item => item.position.y));
  const bottom = Math.max(...items.map(item => item.position.y + item.node.dimensions.height));

  if (mode === "distributeX" || mode === "distributeY") {
    const horizontal = mode === "distributeX";
    const sorted = [...items].sort((a, b) => horizontal
      ? a.position.x - b.position.x || a.position.y - b.position.y
      : a.position.y - b.position.y || a.position.x - b.position.x);
    const span = horizontal ? right - left : bottom - top;
    const totalSize = sorted.reduce((sum, item) => sum + (horizontal ? item.node.dimensions.width : item.node.dimensions.height), 0);
    const gap = (span - totalSize) / (sorted.length - 1);
    let cursor = horizontal ? left : top;
    for (const item of sorted) {
      const size = horizontal ? item.node.dimensions.width : item.node.dimensions.height;
      const target = cursor - (horizontal ? item.parentPosition.x : item.parentPosition.y);
      item.node.position = horizontal
        ? { x: target, y: item.node.position.y }
        : { x: item.node.position.x, y: target };
      cursor += size + gap;
    }
  } else {
    for (const item of items) {
      const { width, height } = item.node.dimensions;
      let x = item.position.x;
      let y = item.position.y;
      if (mode === "left") x = left;
      else if (mode === "centerX") x = (left + right - width) / 2;
      else if (mode === "right") x = right - width;
      else if (mode === "top") y = top;
      else if (mode === "centerY") y = (top + bottom - height) / 2;
      else if (mode === "bottom") y = bottom - height;
      item.node.position = { x: x - item.parentPosition.x, y: y - item.parentPosition.y } as Position;
    }
  }
  fitGroupBounds(nodes, affected);
}
