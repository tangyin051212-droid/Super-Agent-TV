import { inject, nextTick, watch, type Ref } from "vue";
import { useVueFlow, type GraphNode, type Node, type XYPosition } from "@vue-flow/core";
import { useNodeEvent, useNodeToolsContext, validateConnection } from "@super-agent-tv/nodes-scaffold/runtime";
import { canvasSchemas, isNodeToolAllowed, type CanvasContext, type CanvasToolCall } from "@super-agent-tv/tool-canvas/runtime";
import { asrRequestSchema } from "@super-agent-tv/tools-scaffold/runtime";
import { pluginDevelopmentSchema, type PluginInstallPreview, type PluginUploadDraft } from "@super-agent-tv/server/pluginDevelopment";
import { isBrowserAudioAsrSupported, transcribeBrowserAudio } from "@super-agent-tv/asr";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import http from "@/lib/http";
import { confirmPluginInstall } from "@/lib/pluginInstallConfirmation";
import { openPluginUploadKey } from "@/components/settings/panels/pluginMarket/marketUpload";
import { useWorkspaceStore } from "@/stores/workspace";
import { agentNodeToolPermissions } from "@/stores/settings";
import { arrangeCanvas } from "./arrangeCanvas";
import { alignSelection } from "./arrangeSelection";
import { canvasEdgeSummary, canvasNodeSummary, createCanvasQueries, isCanvasRead } from "./canvasQueries";
import { remapNodeReferences } from "./canvasFiles";
import { getSelectionRoots, getSelectionTree } from "./selectionNodes";

export function useCanvasTools(options: {
  availableNodes: Ref<{ type: string; label: string }[]>;
  nodes: Ref<GraphNode[]>;
  findNode(id: string): GraphNode | undefined;
  flushSave(): Promise<void>;
  reloadPlugin(type: "node" | "tool", name: string): Promise<void>;
  menu(): {
    getCanvases(signal?: AbortSignal): Promise<{ id: string; name: string }[]>;
    peekCanvases(): { id: string; name: string }[];
    addCanvas(name?: string, signal?: AbortSignal): Promise<string>;
    switchCanvas(canvasId: string, signal?: AbortSignal): Promise<void>;
    renameCanvas(canvasId: string, name: string, signal?: AbortSignal): Promise<void>;
  };
  getCanvasBinding(): { id: string; signal: AbortSignal };
  resolveCanvasContext?(id: string, signal?: AbortSignal): Promise<CanvasContext | undefined>;
}) {
  const flow = useVueFlow();
  const workspaceStore = useWorkspaceStore();
  const openPluginUpload = inject(openPluginUploadKey)!;
  const getNodeTools = useNodeToolsContext();
  let nodeRevision = 0;
  let edgeRevision = 0;
  // ACT: 同一实例的所有 Agent/MCP 上下文共用队列；不同画布各自执行，互不等待。
  let callQueue = Promise.resolve();
  // 只跟踪列表结构，不深读节点 data；批量更新合并到同一 tick。
  watch(options.nodes, () => nodeRevision++);
  watch(flow.edges, () => edgeRevision++, { deep: 1 });
  const readCanvas = createCanvasQueries({
    nodes: () => options.nodes.value,
    edges: () => flow.edges.value,
    findNode: options.findNode,
    viewport: () => flow.viewport.value,
    selectedCount: () => flow.getSelectedNodes.value.length,
    nodeRevision: () => nodeRevision,
    edgeRevision: () => edgeRevision,
    canvases: signal => options.menu().getCanvases(signal),
    nodeTypes: () => options.availableNodes.value,
    nodeTools: getNodeTools,
    nodeToolPermissions: () => agentNodeToolPermissions.value,
  });

  function findNode(nodeId: string) {
    const node = options.findNode(nodeId);
    if (!node) throw new Error(`节点不存在：${nodeId}`);
    return node;
  }

  function nodeInfo(nodeId: string) {
    const node = findNode(nodeId);
    return { node: { ...canvasNodeSummary(node), position: { x: node.position.x, y: node.position.y }, size: { width: node.dimensions?.width ?? 0, height: node.dimensions?.height ?? 0 }, ...(node.parentNode ? { parentNode: node.parentNode } : {}) } };
  }

  function withNodeSize(node: GraphNode, width: number, height: number) {
    const style = typeof node.style === "function" ? node.style(node) : node.style;
    return { ...(style ?? {}), width: `${width}px`, height: `${height}px` };
  }

  function nodePosition(position: XYPosition) {
    if (!flow.snapToGrid.value) return position;
    const [x, y] = flow.snapGrid.value;
    return { x: Math.round(position.x / x) * x, y: Math.round(position.y / y) * y };
  }

  return { createCanvasContext, getNodeRevision: () => nodeRevision };

  function createCanvasContext(id: string, canvasSignal: AbortSignal, workspaceSignal: AbortSignal): CanvasContext {
    let redirected: CanvasContext | undefined;
    return {
      get id() { return redirected?.id ?? options.getCanvasBinding().id; },
      // 函数定义通过 getNodeTools 按需发现，初始化消息不携带节点清单。
      tools: [],
      getNodeLabel(nodeId) {
        if (redirected) return redirected.getNodeLabel?.(nodeId);
        const node = options.findNode(nodeId);
        const label = node?.data.label ?? node?.label;
        return typeof label === "string" && label.trim() ? label : undefined;
      },
      async call(request, signal) {
        const changesCanvas = request.name === "addCanvas" || request.name === "switchCanvas" || request.name === "renameCanvas";
        let callSignal: AbortSignal | undefined;
        let cancel = () => {};
        try {
          workspaceSignal.throwIfAborted();
          signal?.throwIfAborted();
          if (request.name !== "switchCanvas" && Object.hasOwn(canvasSchemas, request.name) && request.args.canvasId !== undefined) {
            const { canvasId: targetId, ...args } = request.args;
            if (typeof targetId !== "string" || !targetId || targetId.length > 256) throw new Error("画布 ID 无效");
            const targetSignal = AbortSignal.any([workspaceSignal, ...(signal ? [signal] : [])]);
            const target = await options.resolveCanvasContext?.(targetId, targetSignal);
            targetSignal.throwIfAborted();
            if (!target) throw new Error("目标画布不可用");
            return await target.call({ name: request.name, args }, targetSignal);
          }
          if (redirected) return await redirected.call(request, signal);
          canvasSignal.throwIfAborted();
          // ACT: 转写按音频时长运行；节点批量/音频后期长任务允许 10 分钟，普通命令 2 分钟。
          const timeoutMs = request.name === "transcribeAudio" ? undefined : request.name === "nodeTools" || request.name === "batchNodeTools" ? 600000 : request.name === "developPlugin" ? 360000 : 120000;
          callSignal = AbortSignal.any([workspaceSignal, ...(changesCanvas ? [] : [canvasSignal]), ...(timeoutMs === undefined ? [] : [AbortSignal.timeout(timeoutMs)]), ...(signal ? [signal] : [])]);
          callSignal.throwIfAborted();
          const executionSignal = callSignal;
          const pending = callQueue.then(async () => {
            executionSignal.throwIfAborted();
            canvasSignal.throwIfAborted();
            id = options.getCanvasBinding().id;
            const result = await execute(request, executionSignal, id);
            executionSignal.throwIfAborted();
            if (!isCanvasRead(request.name) && !["selectNodes", "transcribeAudio", "developPlugin", "setCanvasViewport"].includes(request.name)) await options.flushSave();
            executionSignal.throwIfAborted();
            return result;
          });
          // 取消可以立即回传，但队列仍等待已开始的操作收尾，避免同画布交叉写入。
          callQueue = pending.then(() => {}, () => {});
          let result = await Promise.race([
            pending,
            new Promise<never>((_resolve, reject) => {
              cancel = () => reject(executionSignal.reason);
              executionSignal.addEventListener("abort", cancel, { once: true });
            }),
          ]);
          callSignal.throwIfAborted();
          if (changesCanvas) {
            // 释放原画布队列后再读取目标，避免切换/重命名时嵌套等待同一队列。
            const nextContext = await options.resolveCanvasContext?.(String(result), callSignal);
            callSignal.throwIfAborted();
            if (nextContext) {
              redirected = nextContext;
              return await nextContext.call({ name: "getCanvas", args: {} }, callSignal);
            }
            const binding = options.getCanvasBinding();
            if (binding.id !== result) throw Object.assign(new Error("画布已再次切换，请重新发送消息"), { code: "CANVAS_UNAVAILABLE" });
            id = binding.id;
            canvasSignal = binding.signal;
            result = await execute({ name: "getCanvas", args: {} }, callSignal, id);
          }
          canvasSignal.throwIfAborted();
          return result;
        } catch (error) {
          if (workspaceSignal.aborted) throw Object.assign(new Error("工作区已关闭或切换，本轮画布操作已停止"), { code: "WORKSPACE_UNAVAILABLE" });
          if (signal?.aborted) throw signal.reason;
          if (canvasSignal.aborted || callSignal?.aborted) {
            throw Object.assign(new Error(error instanceof Error ? error.message : "画布已不可用，请重新发送消息"), { code: "CANVAS_UNAVAILABLE" });
          }
          throw error;
        } finally {
          callSignal?.removeEventListener("abort", cancel);
        }
      },
    };
  }

  async function execute(request: CanvasToolCall, signal: AbortSignal, canvasId: string): Promise<unknown> {
    signal.throwIfAborted();
    if (!canvasId && !["getCanvas", "addCanvas", "switchCanvas", "developPlugin"].includes(request.name)) throw new Error("请先选择画布");
    if (isCanvasRead(request.name)) {
      await nextTick();
      signal.throwIfAborted();
      return readCanvas(request, canvasId, signal);
    }
    switch (request.name) {
      case "developPlugin": {
        const args = pluginDevelopmentSchema.parse(request.args);
        const directory = workspaceStore.project?.directory;
        if (!directory) throw new Error("请先选择工作目录");
        const develop = <T>(action: typeof args.action | "previewInstall" = args.action, installDigest?: string) =>
          http<T>({ method: "POST", url: "/api/plugins/develop", data: { directory, ...args, action, installDigest }, signal, timeout: 360000 });
        if (args.action === "upload") return openPluginUpload(() => develop<PluginUploadDraft>(), signal);
        if (args.action !== "install") return develop();
        const preview = await develop<PluginInstallPreview>("previewInstall");
        if (!preview || (preview.type !== "node" && preview.type !== "tool") || !preview.fileName || !/^[a-f0-9]{64}$/.test(preview.digest)) throw new Error("安装接口未返回有效的插件名称");
        const allowed = await confirmPluginInstall({ type: preview.type, name: preview.fileName, source: `${directory}/${args.path}` }, signal);
        signal.throwIfAborted();
        if (!allowed) return { installed: false, status: "declined" };
        const result = await develop<Record<string, unknown>>("install", preview.digest);
        try {
          signal.throwIfAborted();
          const { type, name } = result;
          if ((type !== "node" && type !== "tool") || typeof name !== "string" || !/^[a-z][a-zA-Z0-9]*$/.test(name)) {
            throw new Error("安装接口未返回有效的插件名称");
          }
          await options.reloadPlugin(type, name);
          return { ...result, installed: true, refreshed: true, ...(type === "tool" ? { nextTurn: true } : {}) };
        } catch (error) {
          return { ...result, installed: true, refreshed: false, refreshError: error instanceof Error ? error.message : String(error) };
        }
      }
      case "transcribeAudio": {
        const { path, lang } = asrRequestSchema.parse(request.args);
        if (!isBrowserAudioAsrSupported()) throw new Error("当前浏览器或 WebView 不支持音频文件语音识别");
        const directory = workspaceStore.project?.directory;
        if (!directory) throw new Error("请先选择工作目录");
        const content = await useWorkspaceFiles(directory).read(path);
        signal.throwIfAborted();
        if (!content.byteLength || content.byteLength > 100 * 1024 * 1024) throw new Error("音频不能为空且不能超过 100 MB");
        const url = URL.createObjectURL(new Blob([content]));
        try {
          return await transcribeBrowserAudio(url, { lang, signal });
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      case "addCanvas": {
        const { name } = canvasSchemas.addCanvas.parse(request.args);
        return options.menu().addCanvas(name, signal);
      }
      case "switchCanvas": {
        const { canvasId: targetId } = canvasSchemas.switchCanvas.parse(request.args);
        await options.menu().switchCanvas(targetId, signal);
        return targetId;
      }
      case "renameCanvas": {
        const { canvasId: targetId = canvasId, name } = canvasSchemas.renameCanvas.parse(request.args);
        const nextName = name.trim();
        const renamedId = options.menu().peekCanvases().find(canvas => canvas.id === targetId)?.name === nextName
          ? targetId : `${targetId.slice(0, targetId.lastIndexOf("/") + 1)}${nextName}.json`;
        await options.menu().renameCanvas(targetId, nextName, signal);
        return targetId === canvasId ? renamedId : canvasId;
      }
      case "addNode": {
        const args = canvasSchemas.addNode.parse(request.args);
        const type = options.availableNodes.value.find(node => node.type === args.type);
        if (!type) throw new Error("节点类型未启用或尚未加载，请先查询 getCanvas");
        const id = crypto.randomUUID();
        // 新建节点默认 440×272，可用 size 自定义初始尺寸。
        const style = args.size ? { width: `${args.size.width}px`, height: `${args.size.height}px` } : { width: "440px", height: "272px" };
        flow.addNodes({ id, type: type.type, position: nodePosition(args.position), style, data: { label: args.label ?? type.label } });
        await nextTick();
        signal.throwIfAborted();
        return nodeInfo(id);
      }
      case "addNodes": {
        const { nodes } = canvasSchemas.addNodes.parse(request.args);
        // ACT: 先整体校验再一次提交，任一项类型无效则不产生半批节点。
        const entries = nodes.map(entry => {
          const type = options.availableNodes.value.find(node => node.type === entry.type);
          if (!type) throw new Error(`节点类型未启用或尚未加载：${entry.type}，请先查询 getCanvas`);
          return { id: crypto.randomUUID(), type: type.type, position: nodePosition(entry.position), label: entry.label ?? type.label, size: entry.size };
        });
        flow.addNodes(entries.map(entry => ({
          id: entry.id, type: entry.type, position: entry.position,
          style: entry.size ? { width: `${entry.size.width}px`, height: `${entry.size.height}px` } : { width: "440px", height: "272px" },
          data: { label: entry.label },
        })));
        await nextTick();
        signal.throwIfAborted();
        return { nodes: entries.map(entry => nodeInfo(entry.id)), addedCount: entries.length };
      }
      case "deleteNodes": {
        const { nodeIds } = canvasSchemas.deleteNodes.parse(request.args);
        const idSet = new Set(nodeIds);
        const nodes = nodeIds.map(findNode);
        nodes.forEach(node => {
          if (node.deletable === false) throw new Error(`节点不允许删除：${node.id}`);
          if (flow.getNodes.value.some(item => item.parentNode === node.id && !idSet.has(item.id))) {
            throw new Error(`请先删除此节点的子节点：${node.id}`);
          }
          if (flow.getConnectedEdges(node.id).some(edge => edge.deletable === false)) throw new Error(`节点存在不可删除的连接：${node.id}`);
        });
        for (const node of nodes) {
          await useNodeEvent(node.id, flow).emit("delete");
          signal.throwIfAborted();
          if (flow.findNode(node.id) !== node) throw new Error("节点已被替换，请重新查询画布");
        }
        const edgeIds = flow.getEdges.value.filter(edge => idSet.has(edge.source) || idSet.has(edge.target)).map(edge => edge.id);
        flow.removeNodes(nodeIds, true);
        await nextTick();
        return { nodeIds, removedEdgeIds: edgeIds.slice(0, 100), removedEdgeCount: edgeIds.length, truncated: edgeIds.length > 100 };
      }
      case "moveNodes": {
        const { moves } = canvasSchemas.moveNodes.parse(request.args);
        moves.forEach(move => { if (findNode(move.nodeId).draggable === false) throw new Error(`节点不允许移动：${move.nodeId}`); });
        moves.forEach(move => flow.updateNode(move.nodeId, { position: nodePosition(move.position) }));
        await nextTick();
        return { nodes: moves.map(move => nodeInfo(move.nodeId)) };
      }
      case "resizeNodes": {
        const { resizes } = canvasSchemas.resizeNodes.parse(request.args);
        const targets = resizes.map(item => {
          const node = findNode(item.nodeId);
          if (node.draggable === false || node.resizing) throw new Error(`节点不允许调整尺寸或正在缩放：${item.nodeId}`);
          return { item, node };
        });
        for (const { item, node } of targets) flow.updateNode(item.nodeId, { style: withNodeSize(node, item.width, item.height) });
        await nextTick();
        flow.updateNodeInternals(resizes.map(item => item.nodeId));
        await nextTick();
        signal.throwIfAborted();
        return { nodes: resizes.map(item => nodeInfo(item.nodeId)) };
      }
      case "renameNodes": {
        const { renames } = canvasSchemas.renameNodes.parse(request.args);
        renames.forEach(rename => findNode(rename.nodeId));
        renames.forEach(rename => flow.updateNodeData(rename.nodeId, { label: rename.label }));
        await nextTick();
        return { nodes: renames.map(rename => nodeInfo(rename.nodeId)) };
      }
      case "connectNodes": {
        const { connections } = canvasSchemas.connectNodes.parse(request.args);
        const edges = [...flow.getEdges.value];
        const entries = connections.map(connection => {
          const sourceNode = findNode(connection.source);
          const targetNode = findNode(connection.target);
          if (!flow.nodesConnectable.value || sourceNode.connectable === false || targetNode.connectable === false) {
            throw new Error(`节点不允许连接：${connection.source} -> ${connection.target}`);
          }
          const existing = edges.find(edge => edge.source === connection.source && edge.target === connection.target
            && edge.sourceHandle === connection.sourceHandle && edge.targetHandle === connection.targetHandle);
          if (existing) return { id: existing.id, connection, isNew: false };
          if (!validateConnection(connection, { sourceNode, targetNode, nodes: flow.getNodes.value, edges })) {
            throw new Error(`连接无效：${connection.source} -> ${connection.target}，请检查端口方向、数据类型以及目标节点的连接规则`);
          }
          const id = crypto.randomUUID();
          // ACT: 候选边只参与本批校验，全部通过后再一次提交画布。
          edges.push({
            ...connection, id, type: "default", selected: false, data: {}, events: {}, sourceNode, targetNode,
            sourceX: sourceNode.computedPosition.x, sourceY: sourceNode.computedPosition.y,
            targetX: targetNode.computedPosition.x, targetY: targetNode.computedPosition.y,
          });
          return { id, connection, isNew: true };
        });
        flow.addEdges(entries.filter(entry => entry.isNew).map(entry => ({ id: entry.id, ...entry.connection })));
        await nextTick();
        return { edges: entries.map(entry => canvasEdgeSummary(flow.findEdge(entry.id)!)) };
      }
      case "deleteEdges": {
        const { edgeIds } = canvasSchemas.deleteEdges.parse(request.args);
        edgeIds.forEach(edgeId => {
          const edge = flow.findEdge(edgeId);
          if (!edge) throw new Error(`连线不存在：${edgeId}`);
          if (edge.deletable === false) throw new Error(`连线不允许删除：${edgeId}`);
        });
        const nodeIds = [...new Set(edgeIds.flatMap(id => {
          const edge = flow.findEdge(id)!;
          return [edge.source, edge.target];
        }))];
        flow.removeEdges(edgeIds);
        await nextTick();
        return { edgeIds, nodes: nodeIds.map(id => nodeInfo(id)) };
      }
      case "updateEdges": {
        const { updates } = canvasSchemas.updateEdges.parse(request.args);
        const targets = updates.map(update => {
          const edge = flow.findEdge(update.edgeId);
          if (!edge) throw new Error(`连线不存在：${update.edgeId}`);
          return { update, edge };
        });
        for (const { update, edge } of targets) {
          if (update.label !== undefined) edge.label = update.label?.trim() || undefined;
          if (update.animated !== undefined) edge.animated = update.animated;
          if (update.hidden !== undefined) edge.hidden = update.hidden;
        }
        await nextTick();
        signal.throwIfAborted();
        return { edges: updates.map(update => canvasEdgeSummary(flow.findEdge(update.edgeId)!)) };
      }
      case "selectNodes": {
        const { nodeIds } = canvasSchemas.selectNodes.parse(request.args);
        const nodes = nodeIds.map(findNode);
        if (nodes.some(node => node.selectable === false)) throw new Error("节点不允许选择");
        flow.removeSelectedElements();
        flow.addSelectedNodes(nodes);
        await nextTick();
        const selected = flow.getSelectedNodes.value;
        return { selectedNodeIds: selected.slice(0, 100).map(node => node.id), selectedCount: selected.length, truncated: selected.length > 100 };
      }
      case "setCanvasViewport": {
        const args = canvasSchemas.setCanvasViewport.parse(request.args);
        await nextTick();
        signal.throwIfAborted();
        if (args.fit) {
          const targetIds = args.nodeIds ?? options.nodes.value.map(node => node.id);
          targetIds.forEach(findNode);
          flow.updateNodeInternals(targetIds);
          await nextTick();
          const fitted = await flow.fitView({ nodes: targetIds, padding: args.padding, duration: 0 });
          signal.throwIfAborted();
          return { fitted, viewport: { ...flow.viewport.value } };
        }
        const current = flow.viewport.value;
        await flow.setViewport({ x: args.x ?? current.x, y: args.y ?? current.y, zoom: args.zoom ?? current.zoom }, { duration: 0 });
        signal.throwIfAborted();
        return { viewport: { ...flow.viewport.value } };
      }
      case "alignNodes": {
        const args = canvasSchemas.alignNodes.parse(request.args);
        const targets = args.nodeIds.map(findNode);
        alignSelection(flow, targets, args.mode, args.spacing ?? 80);
        await nextTick();
        signal.throwIfAborted();
        return { mode: args.mode, alignedCount: targets.length, alignedNodeIds: args.nodeIds.slice(0, 100), truncated: args.nodeIds.length > 100, nodes: args.nodeIds.slice(0, 20).map(id => nodeInfo(id)) };
      }
      case "groupNodes": {
        const args = canvasSchemas.groupNodes.parse(request.args);
        const selected = args.nodeIds.map(findNode);
        const roots = getSelectionRoots(selected, flow.getNodes.value);
        if (!roots.length) throw new Error("没有可分组的有效节点");
        const rootIds = new Set(roots.map(node => node.id));
        const minX = Math.min(...roots.map(node => node.computedPosition.x));
        const minY = Math.min(...roots.map(node => node.computedPosition.y));
        const maxX = Math.max(...roots.map(node => node.computedPosition.x + (node.dimensions.width || 320)));
        const maxY = Math.max(...roots.map(node => node.computedPosition.y + (node.dimensions.height || 272)));
        const bounds = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
        const parentNode = roots.every(node => node.parentNode === roots[0]!.parentNode) ? roots[0]!.parentNode : undefined;
        const parentPosition = (parentNode ? flow.findNode(parentNode)?.computedPosition : undefined) ?? { x: 0, y: 0 };
        const position = { x: bounds.x - 24, y: bounds.y - 40 };
        const id = crypto.randomUUID();
        const group: Node = {
          id,
          type: "canvasGroup",
          ...(parentNode ? { parentNode } : {}),
          position: { x: position.x - parentPosition.x, y: position.y - parentPosition.y },
          style: {
            width: `${bounds.width + 48}px`, height: `${bounds.height + 64}px`,
            "--groupColor": args.color ?? "#3b82f6",
            "--groupOpacity": `${Math.round((args.opacity ?? 0.25) * 100)}%`,
          },
          connectable: false,
          expandParent: false,
          data: { label: args.label ?? "分组" },
        };
        const nodes: Node[] = flow.getNodes.value.map(node => rootIds.has(node.id) ? {
          ...node,
          parentNode: id,
          position: { x: node.computedPosition.x - position.x, y: node.computedPosition.y - position.y },
          extent: undefined,
          expandParent: false,
        } : node);
        nodes.splice(nodes.findIndex(node => rootIds.has(node.id)), 0, group);
        flow.setNodes(nodes);
        await nextTick();
        flow.updateNodeInternals([id, ...rootIds]);
        signal.throwIfAborted();
        return { groupId: id, nodeIds: [...rootIds] };
      }
      case "ungroupNodes": {
        const { groupIds } = canvasSchemas.ungroupNodes.parse(request.args);
        const selectedGroups = groupIds.map(findNode);
        for (const node of selectedGroups) if (node.type !== "canvasGroup") throw new Error(`目标不是分组节点：${node.id}`);
        const groups = new Map(selectedGroups.map(node => [node.id, node]));
        const promoted: string[] = [];
        for (const node of flow.getNodes.value) {
          if (!node.parentNode || !groups.has(node.parentNode) || groups.has(node.id)) continue;
          const visited = new Set<string>();
          let parentNode: string | undefined = node.parentNode;
          while (parentNode && groups.has(parentNode) && !visited.has(parentNode)) {
            visited.add(parentNode);
            parentNode = groups.get(parentNode)!.parentNode;
          }
          if (parentNode && visited.has(parentNode)) parentNode = undefined;
          const parentPosition = (parentNode ? flow.findNode(parentNode)?.computedPosition : undefined) ?? { x: 0, y: 0 };
          flow.updateNode(node.id, {
            parentNode,
            position: { x: node.computedPosition.x - parentPosition.x, y: node.computedPosition.y - parentPosition.y },
            extent: undefined,
            expandParent: false,
          });
          promoted.push(node.id);
        }
        flow.removeNodes([...groups.keys()], true, false);
        await nextTick();
        signal.throwIfAborted();
        return { removedGroupIds: [...groups.keys()], nodeIds: promoted };
      }
      case "duplicateNodes": {
        const { nodeIds, offset, withEdges } = canvasSchemas.duplicateNodes.parse(request.args);
        const selected = nodeIds.map(findNode);
        const nodes = getSelectionTree(selected, flow.getNodes.value);
        const roots = getSelectionRoots(selected, flow.getNodes.value);
        const ids = new Map(nodes.map(node => [node.id, crypto.randomUUID()]));
        const delta = offset ?? { x: 40, y: 40 };
        const snapshot = flow.toObject();
        const savedNodes = new Map(snapshot.nodes.map(node => [node.id, node]));
        const copies: Node[] = [];
        for (const node of nodes) {
          const patch = await useNodeEvent(node.id, flow).emit("copy");
          signal.throwIfAborted();
          const saved = savedNodes.get(node.id)!;
          const copy = JSON.parse(JSON.stringify({ ...saved, data: { ...saved.data, ...patch } })) as Node;
          remapNodeReferences(copy, ids);
          Reflect.deleteProperty(copy, "initialized");
          copy.id = ids.get(node.id)!;
          const mappedParent = saved.parentNode ? ids.get(saved.parentNode) : undefined;
          if (mappedParent) {
            copy.parentNode = mappedParent;
            copy.position = { ...saved.position };
          } else if (saved.parentNode && flow.findNode(saved.parentNode)) {
            copy.parentNode = saved.parentNode;
            copy.position = { x: saved.position.x + delta.x, y: saved.position.y + delta.y };
          } else {
            Reflect.deleteProperty(copy, "parentNode");
            copy.position = { x: node.computedPosition.x + delta.x, y: node.computedPosition.y + delta.y };
          }
          copy.data = { ...copy.data, label: `${copy.data?.label || "未命名节点"} - 副本` };
          copies.push(copy);
        }
        signal.throwIfAborted();
        if (nodes.some(node => flow.findNode(node.id) !== node)) throw new Error("节点已变化，请重新创建副本");
        const edges = withEdges ? snapshot.edges.filter(edge => ids.has(edge.target) && (ids.has(edge.source) || flow.findNode(edge.source))).map(edge => ({
          ...JSON.parse(JSON.stringify(edge)),
          id: crypto.randomUUID(),
          source: ids.get(edge.source) ?? edge.source,
          target: ids.get(edge.target)!,
          selected: false,
        })) : [];
        flow.addNodes(copies);
        if (edges.length) flow.addEdges(edges);
        await nextTick();
        flow.updateNodeInternals([...ids.values()]);
        return {
          nodes: [...ids.values()].slice(0, 100).map(id => nodeInfo(id)),
          rootNodeIds: roots.map(node => ids.get(node.id)!),
          idMap: Object.fromEntries(ids),
          copiedCount: ids.size, addedEdgeCount: edges.length, truncated: ids.size > 100,
        };
      }
      case "arrangeCanvas": {
        const args = canvasSchemas.arrangeCanvas.parse(request.args);
        const { arrangedNodeIds, viewport, direction, spacing, fitted } = await arrangeCanvas(flow, signal, () => options.nodes.value, {
          nodeIds: args.nodeIds,
          direction: args.direction,
          spacing: args.spacing,
          fit: args.fit,
        });
        return {
          arrangedNodeIds: arrangedNodeIds.slice(0, 100), arrangedCount: arrangedNodeIds.length, truncated: arrangedNodeIds.length > 100,
          direction, spacing, fitted, viewport,
        };
      }
      case "fitCanvas": {
        const { nodeIds } = canvasSchemas.fitCanvas.parse(request.args);
        nodeIds?.forEach(findNode);
        await nextTick();
        signal.throwIfAborted();
        const targetIds = nodeIds ?? options.nodes.value.map(node => node.id);
        flow.updateNodeInternals(targetIds);
        const fitted = await flow.fitView({ nodes: targetIds, padding: 0.2, duration: 0 });
        signal.throwIfAborted();
        return { fitted, nodeIds: nodeIds?.slice(0, 100), nodeCount: targetIds.length, truncated: (nodeIds?.length ?? 0) > 100, viewport: { ...flow.viewport.value } };
      }
      case "nodeTools": {
        const args = canvasSchemas.nodeTools.parse(request.args);
        if (!isNodeToolAllowed(args.name, agentNodeToolPermissions.value)) throw new Error(`Agent 已禁止调用节点函数 ${args.name}，请在顶部节点工具控制中调整权限`);
        return getNodeTools().call(args, signal);
      }
      case "batchNodeTools": {
        const { calls, stopOnError, concurrency } = canvasSchemas.batchNodeTools.parse(request.args);
        // ACT: 权限按整批先行校验，避免执行到中途才发现被禁止的函数。
        for (const call of calls) {
          if (!isNodeToolAllowed(call.name, agentNodeToolPermissions.value)) throw new Error(`Agent 已禁止调用节点函数 ${call.name}，请在顶部节点工具控制中调整权限`);
        }
        type BatchResult = { nodeId: string; name: string; result?: unknown; error?: string };
        const slots: (BatchResult | undefined)[] = new Array(calls.length);
        let failedCount = 0;
        let stopped = false;
        const runOne = async (index: number, call: { nodeId: string; name: `node:${string}`; args: Record<string, unknown> }) => {
          try {
            const result = await getNodeTools().call(call, signal);
            slots[index] = { nodeId: call.nodeId, name: call.name, result };
          } catch (error) {
            failedCount++;
            slots[index] = { nodeId: call.nodeId, name: call.name, error: error instanceof Error ? error.message : String(error) };
            if (stopOnError) stopped = true;
          }
        };
        if (concurrency === 1) {
          for (let index = 0; index < calls.length; index++) {
            signal.throwIfAborted();
            if (stopped) break;
            await runOne(index, calls[index]!);
          }
        } else {
          // ACT: 信号量限流 + 按 nodeId 串行链：不同节点并发执行，同一节点严格保持输入顺序且互不重叠。
          let activeCount = 0;
          const waiters: (() => void)[] = [];
          const acquire = () => activeCount < concurrency ? (activeCount++, Promise.resolve()) : new Promise<void>(resolve => waiters.push(resolve));
          const release = () => { const next = waiters.shift(); if (next) next(); else activeCount--; };
          const chains = new Map<string, Promise<void>>();
          const pending: Promise<void>[] = [];
          calls.forEach((call, index) => {
            const previous = chains.get(call.nodeId) ?? Promise.resolve();
            const next = previous.then(async () => {
              if (stopped || signal.aborted) return;
              await acquire();
              try { if (!stopped && !signal.aborted) await runOne(index, call); }
              finally { release(); }
            });
            chains.set(call.nodeId, next);
            pending.push(next);
          });
          await Promise.all(pending);
          signal.throwIfAborted();
        }
        const results = slots.filter((item): item is BatchResult => item !== undefined);
        const succeededCount = results.filter(item => item.error === undefined).length;
        if (failedCount > 0 && stopOnError) {
          const summary = {
            message: "batchNodeTools 遇错已停止派发新调用（已执行的调用不会自动回滚，请核对 results 后仅补缺失败项，不要整批重放）",
            callCount: calls.length, succeededCount, failedCount, skippedCount: calls.length - results.length,
            firstErrorIndex: slots.findIndex(item => item?.error !== undefined),
            results: results.map(item => item.error !== undefined ? item : { nodeId: item.nodeId, name: item.name, resultPreview: JSON.stringify(item.result ?? null)?.slice(0, 400) }),
          };
          throw new Error(JSON.stringify(summary));
        }
        return { results, callCount: calls.length, succeededCount, failedCount };
      }
      default: throw new Error(`未知画布操作：${request.name}`);
    }
  }
}
