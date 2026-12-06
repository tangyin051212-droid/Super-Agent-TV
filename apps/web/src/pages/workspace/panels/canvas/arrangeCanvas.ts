import { nextTick } from "vue";
import type { useVueFlow } from "@vue-flow/core";
import { graphlib, layout } from "@dagrejs/dagre";
import { getSelectionTree } from "./selectionNodes";

export type ArrangeOptions = {
  /** 只整理这些顶层节点；省略时整理整幅画布。 */
  nodeIds?: string[];
  /** LR 从左到右，TB 从上到下。 */
  direction?: "LR" | "TB";
  /** 节点间距；省略时按节点实际尺寸自动计算。 */
  spacing?: number;
  /** 整理后是否自动适应视图。 */
  fit?: boolean;
};

export type ArrangeResult = {
  snapshot: { id: string; position: { x: number; y: number } }[];
  viewport: { x: number; y: number; zoom: number };
  arrangedNodeIds: string[];
  direction: "LR" | "TB";
  spacing: { nodeGap: number; rankGap: number; groupGap: number };
  fitted: boolean;
};

const DEFAULT_NODE_GAP = 96;
const DEFAULT_RANK_GAP = 160;

export async function arrangeCanvas(
  flow: ReturnType<typeof useVueFlow>,
  signal?: AbortSignal,
  getNodes = () => flow.getNodes.value,
  arrangeOptions: ArrangeOptions = {},
): Promise<ArrangeResult> {
  const direction = arrangeOptions.direction === "TB" ? "TB" : "LR";
  const fit = arrangeOptions.fit !== false;
  signal?.throwIfAborted();
  await nextTick();
  signal?.throwIfAborted();
  flow.updateNodeInternals(getNodes().map((node) => node.id));
  await nextTick();
  signal?.throwIfAborted();

  const allNodes = getNodes();
  const topLevel = allNodes.filter((node) => !node.parentNode);
  // ACT: 子节点始终跟随父节点，局部整理只接受顶层节点作为排列单元。
  const scope = arrangeOptions.nodeIds
    ? resolveScope(arrangeOptions.nodeIds, topLevel, allNodes)
    : new Set(topLevel.map((node) => node.id));
  const nodes = topLevel.filter((node) => scope.has(node.id));
  const snapshot = nodes.map((node) => ({ id: node.id, position: { ...node.position } }));
  const spacing = resolveSpacing(nodes, arrangeOptions.spacing);
  if (!nodes.length) {
    return { snapshot, viewport: { ...flow.viewport.value }, arrangedNodeIds: [], direction, spacing, fitted: false };
  }
  for (const node of nodes) {
    if (node.draggable === false) throw new Error(`节点 ${node.id} 不允许移动`);
    const { width, height } = node.dimensions;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new Error(`节点 ${node.id} 尚未完成尺寸测量，请等待节点显示后重试`);
    }
    if (!Number.isFinite(node.position.x) || !Number.isFinite(node.position.y)) {
      throw new Error(`节点 ${node.id} 的位置无效`);
    }
  }

  const graph = new graphlib.Graph();
  graph.setGraph({ rankdir: direction, rankalign: "top", nodesep: spacing.nodeGap, ranksep: spacing.rankGap, edgesep: 32 });
  graph.setDefaultEdgeLabel(() => ({}));
  nodes.forEach((node) => graph.setNode(node.id, { width: node.dimensions.width, height: node.dimensions.height }));
  const rootIds = new Map<string, string>();
  for (const node of getSelectionTree(allNodes, allNodes)) {
    const rootId = node.parentNode ? rootIds.get(node.parentNode) : node.id;
    if (rootId) rootIds.set(node.id, rootId);
  }
  flow.getEdges.value.forEach((edge) => {
    const source = rootIds.get(edge.source);
    const target = rootIds.get(edge.target);
    // ACT: 局部整理只采用两端都在范围内的连线，避免范围外的节点被拉进同一连通分组。
    if (source && target && source !== target && scope.has(source) && scope.has(target)) graph.setEdge(source, target);
  });
  const groups = graphlib.alg.components(graph).map(ids => {
    const members = new Set(ids);
    const subgraph = graph.filterNodes(id => members.has(id));
    subgraph.setGraph({ ...graph.graph() });
    layout(subgraph);
    return {
      ids,
      graph: subgraph,
      width: subgraph.graph().width as number,
      height: subgraph.graph().height as number,
    };
  });
  const { width, height } = flow.dimensions.value;
  const aspectRatio = width > 0 && height > 0 ? Math.max(0.75, Math.min(2, width / height)) : 1.6;
  const area = groups.reduce((sum, group) => sum + (group.width + spacing.groupGap) * (group.height + spacing.groupGap), 0);
  const rowWidth = Math.max(...groups.map(group => group.width), Math.sqrt(area * aspectRatio));
  const origin = { x: Math.min(...nodes.map(node => node.position.x)), y: Math.min(...nodes.map(node => node.position.y)) };
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  // ACT: 以连通分组分行排布，保持每条流程完整；不追求全局最紧凑的矩形装箱。
  const positions = groups.flatMap(group => {
    if (x > 0 && x + group.width > rowWidth) {
      x = 0;
      y += rowHeight + spacing.groupGap;
      rowHeight = 0;
    }
    const result = group.ids.map(id => {
      const node = group.graph.node(id);
      const position = { x: origin.x + x + node.x - node.width / 2, y: origin.y + y + node.y - node.height / 2 };
      if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) throw new Error(`节点 ${id} 的排列位置无效`);
      return { id, position };
    });
    x += group.width + spacing.groupGap;
    rowHeight = Math.max(rowHeight, group.height);
    return result;
  });
  positions.forEach(({ id, position }) => flow.updateNode(id, { position }));
  await nextTick();
  signal?.throwIfAborted();
  if (fit) {
    await flow.fitView({ duration: 0, nodes: allNodes.map(node => node.id) });
    signal?.throwIfAborted();
  }
  return {
    snapshot,
    viewport: { ...flow.viewport.value },
    arrangedNodeIds: nodes.map((node) => node.id),
    direction,
    spacing,
    fitted: fit,
  };
}

function resolveScope(nodeIds: string[], topLevel: { id: string }[], allNodes: { id: string; parentNode?: string }[]): Set<string> {
  const topLevelIds = new Set(topLevel.map(node => node.id));
  const byId = new Map(allNodes.map(node => [node.id, node]));
  const scope = new Set<string>();
  for (const nodeId of nodeIds) {
    if (topLevelIds.has(nodeId)) { scope.add(nodeId); continue; }
    const node = byId.get(nodeId);
    if (!node) throw new Error(`节点不存在：${nodeId}`);
    const visited = new Set([nodeId]);
    let rootId = node.parentNode;
    while (rootId && !visited.has(rootId)) {
      visited.add(rootId);
      if (topLevelIds.has(rootId)) { scope.add(rootId); break; }
      rootId = byId.get(rootId)?.parentNode;
    }
    if (!rootId) throw new Error(`节点 ${nodeId} 没有可用于整理的顶层父节点`);
  }
  return scope;
}

function resolveSpacing(nodes: { dimensions: { width: number; height: number } }[], requested?: number) {
  if (requested !== undefined) {
    if (!Number.isFinite(requested) || requested < 16 || requested > 640) throw new Error("节点间距需在 16 到 640 之间");
    return { nodeGap: requested, rankGap: requested, groupGap: requested * 1.5 };
  }
  const widths = nodes.map(node => node.dimensions.width).sort((left, right) => left - right);
  const heights = nodes.map(node => node.dimensions.height).sort((left, right) => left - right);
  const nodeGap = Math.max(DEFAULT_NODE_GAP, Math.min(160, heights[Math.floor(heights.length / 2)]! / 4));
  const rankGap = Math.max(DEFAULT_RANK_GAP, Math.min(320, widths[Math.floor(widths.length / 2)]! / 2));
  return { nodeGap, rankGap, groupGap: Math.max(nodeGap, rankGap) * 1.5 };
}
