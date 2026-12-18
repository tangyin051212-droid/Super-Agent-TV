import { inject, nextTick } from "vue";
import { useNode, useVueFlow, type GraphNode } from "@vue-flow/core";
import type { ImageInpaint } from "./imageInpaint";
import { isTypeCompatible, validateConnection, type NodeHandle } from "@super-agent-tv/nodes-scaffold/connection";

type VariationReference = { source: string; sourceHandle: string; dataType: string | string[] };


export function useImageVariationNode() {
  const { id, node } = useNode();
  const { addNodes, addEdges, removeNodes, findNode, getNodes, nodeTypes, removeSelectedElements, addSelectedNodes } = useVueFlow();
  const batchHistory = inject<(action: () => Promise<void>) => Promise<void>>("batchCanvasHistory", action => action());

  return async function createVariation(input: { label: string; prompt: string; model: string; size: string; ratio: string; nodeId?: string; inpaint?: ImageInpaint; select?: boolean; references?: VariationReference[] }, signal?: AbortSignal) {
    const type = "remote-imageGenerationNode";
    signal?.throwIfAborted();
    if (!nodeTypes?.value?.[type]) throw new Error("请先启用图片生成节点插件");
    if (findNode(id) !== node) throw new Error("原节点已变化，请重新操作");
    const nodeId = input.nodeId ?? crypto.randomUUID();
    const edgeId = crypto.randomUUID();
    const { label, prompt, model, size, ratio } = input;
    const [ratioWidth = 0, ratioHeight = 0] = ratio.split(":").map(Number);
    const outputWidth = Number.isFinite(ratioWidth / ratioHeight) && ratioWidth > 0 && ratioHeight > 0 ? Math.max(320, 240 * ratioWidth / ratioHeight + 18) : 320;
    const x = node.computedPosition.x + (node.dimensions.width || 320) + 80;
    let y = node.computedPosition.y;
    for (const other of [...getNodes.value].sort((left, right) => left.computedPosition.y - right.computedPosition.y)) {
      const position = other.computedPosition;
      if (position.x < x + outputWidth && position.x + (other.dimensions.width || 320) > x && position.y < y + 300 && position.y + (other.dimensions.height || 300) > y) {
        y = position.y + (other.dimensions.height || 300) + 40;
      }
    }
    await batchHistory(async () => {
      signal?.throwIfAborted();
      try {
        addNodes({ id: nodeId, type, position: { x, y }, data: { label: `${node.data.label || "图片"} · ${label}`, model, size, ratio, prompt, promptModel: prompt.split("\n").map(text => [{ type: "Write", text }]), ...(input.inpaint ? { inpaint: input.inpaint } : {}) } });
        addEdges({ id: edgeId, source: id, sourceHandle: "image", target: nodeId, targetHandle: "in" });
        // 原图始终是新版本的第一个输入，其余参考按编辑面板顺序复制。
        const component = nodeTypes.value![type] as { handles?: NodeHandle[] };
        const handles = component.handles ?? [];
        const targetHandle = handles.find(handle => handle.type === "target" && handle.id === "in")!;
        const targetNode = { id: nodeId, type, position: { x, y }, data: { handles }, connectable: true } as GraphNode;
        const copiedReferences = (input.references ?? []).filter(reference => reference.source !== id).map(reference => {
          const sourceNode = findNode(reference.source);
          const sourceHandle = sourceNode?.data.handles?.find((handle: NodeHandle) => handle.type === "source" && handle.id === reference.sourceHandle);
          const connection = { source: reference.source, sourceHandle: reference.sourceHandle, target: nodeId, targetHandle: "in" };
          if (!sourceNode || !sourceHandle || !isTypeCompatible(reference.dataType, sourceHandle.dataType) || !validateConnection(connection, { sourceNode, targetNode, nodes: getNodes.value, edges: [] })) throw new Error("参考图片的连接已变化，请重新选择");
          return connection;
        });
        const referenceOrder = copiedReferences.map(reference => encodeURIComponent(JSON.stringify([reference.source, reference.sourceHandle])));
        const created = findNode(nodeId);
        if (!created) throw new Error("新版本节点创建失败");
        created.data.referenceOrder = { in: [encodeURIComponent(JSON.stringify([id, "image"])), ...referenceOrder] };
        addEdges(copiedReferences.map(reference => ({ ...reference, id: crypto.randomUUID() })));
      } catch (error) {
        removeNodes(nodeId, true, false);
        throw error;
      }
      await nextTick();
      if (input.select !== false) {
        removeSelectedElements();
        const created = findNode(nodeId);
        if (created) addSelectedNodes([created]);
      }
    });
    return { nodeId, edgeId };
  };
}
