import { onScopeDispose, ref, watch } from "vue";
import { useNode, useVueFlow } from "@vue-flow/core";
import { ensureWorkspaceDirectory, useNodeEvent, useNodeFiles } from "@super-agent-tv/nodes-scaffold/runtime";
import { useNodePersistence } from "@super-agent-tv/nodes-scaffold/nodeDocument";
import { canvasWithContext, checkDimensions, draftSchema, type Board, type Draft } from "./canvasEditing";

export function canvasImageBlob(canvas: HTMLCanvasElement, type = "image/png") {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(value => value ? resolve(value) : reject(new Error("无法导出画布图片")), type, 0.94);
  });
}

export function useCanvasDraft(options: {
  snapshot: () => Board;
  display: (board: Board) => void;
  connected: (key: string) => boolean | undefined;
  source: () => string | undefined;
  interacting: () => boolean;
  error: (message: string) => void;
}) {
  const { node, id } = useNode<{ freeCanvasDraft?: Draft }>();
  const { findNode } = useVueFlow();
  const files = useNodeFiles();
  const persistence = useNodePersistence();
  const events = useNodeEvent();
  const paths = new WeakMap<HTMLCanvasElement, string>();
  const revision = ref<string>(node.data.freeCanvasDraft?.revision ?? crypto.randomUUID());
  const undo: Draft[] = [];
  const redo: Draft[] = [];
  let disposed = false;
  let saving = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let loading: Promise<void> | undefined;
  let dirty = false;
  let applying = false;
  const ready = ref(false);
  const writing = ref(false);

  function changed() {
    if (!ready.value || applying || disposed) return;
    revision.value = crypto.randomUUID();
    dirty = true;
    // 人工修改后不允许撤销到旧的 Agent 快照，避免覆盖用户刚编辑的内容。
    undo.length = redo.length = 0;
    clearTimeout(timer);
    timer = setTimeout(() => void flush().catch(error => options.error(String(error))), 450);
  }
  watch(options.snapshot, changed, { deep: true, flush: "sync" });
  function pixelsChanged(canvas: HTMLCanvasElement) {
    paths.delete(canvas);
    changed();
  }

  function guard(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (disposed || findNode(id) !== node) throw new Error("自由画布已关闭或被替换");
  }

  async function load(path: string, width?: number, height?: number, fit = false) {
    const data = await files.getWorkspaceFiles().read(path);
    if (!data.byteLength || data.byteLength > 100 * 1024 * 1024) throw new Error("图片不能为空且不能超过 100 MB");
    const bitmap = await createImageBitmap(new Blob([data]));
    try {
      guard();
      width ??= bitmap.width;
      height ??= bitmap.height;
      checkDimensions(width, height, 1);
      const { canvas, context } = canvasWithContext(width, height);
      const scale = Math.min(width / bitmap.width, height / bitmap.height);
      const w = fit ? bitmap.width * scale : width;
      const h = fit ? bitmap.height * scale : height;
      context.drawImage(bitmap, (width - w) / 2, (height - h) / 2, w, h);
      return canvas;
    } finally { bitmap.close(); }
  }

  async function hydrate(saved: Draft) {
    const draft = draftSchema.parse(saved);
    const { width, height, baseKey } = draft;
    checkDimensions(width, height, draft.layers.length + Number(!!baseKey));
    const layers: Board["layers"] = [];
    for (const { path, ...layer } of draft.layers) {
      const canvas = path ? await load(path, width, height) : canvasWithContext(width, height).canvas;
      if (path) paths.set(canvas, path);
      layers.push({ ...layer, canvas });
    }
    if (!layers[draft.activeLayer]) throw new Error("无效的自由画布活动图层");
    const background = baseKey && options.connected(baseKey) ? await load(baseKey, width, height) : undefined;
    return { ...draft, layers, background, hasBase: baseKey ? !!background : draft.hasBase, baseKey: background ? baseKey : undefined };
  }

  function display(board: Board) {
    guard();
    applying = true;
    try {
      options.display(board);
      revision.value = board.revision;
      ready.value = true;
      dirty = false;
    } finally { applying = false; }
  }

  async function initialize() {
    const saved = node.data.freeCanvasDraft;
    if (saved) {
      display(await hydrate(saved));
      return;
    }
    const key = options.source();
    const background = key ? await load(key) : undefined;
    if (key !== options.source()) throw new Error("底图已变化，请重新读取自由画布");
    const width = background?.width ?? 1280;
    const height = background?.height ?? 720;
    display({ ...options.snapshot(), width, height, background, baseKey: key, sourceKey: key, hasBase: !!key,
      layers: [{ id: crypto.randomUUID(), name: "背景图层", locked: true, canvas: canvasWithContext(width, height).canvas }], revision: revision.value });
  }

  async function ensure() {
    if (!ready.value) await (loading ??= initialize().finally(() => { loading = undefined; }));
    guard();
  }

  function describe(board: Board) {
    const { layers, background, ...metadata } = board;
    return draftSchema.parse({ ...metadata, layers: layers.map(({ canvas, ...fields }) => ({ ...fields, path: paths.get(canvas) })) });
  }

  async function serialize(board: Board, signal?: AbortSignal) {
    checkDimensions(board.width, board.height, board.layers.length + Number(!!board.background));
    const draft = describe(board);
    const context = persistence?.();
    const workspace = files.getWorkspaceFiles();
    let directory: string | undefined;
    for (const [index, layer] of board.layers.entries()) {
      if (!layer.edited || draft.layers[index].path) continue;
      const png = await canvasImageBlob(layer.canvas);
      guard(signal);
      if (!context || context.directory !== persistence?.()?.directory || context.canvasPath !== persistence?.()?.canvasPath) throw new Error("画布已变化，无法保存图层");
      // 草稿像素不要作为生成作品展示；文件名不可变，旧历史只引用旧文件。
      if (!directory) {
        directory = `${files.nodeMediaOutputDirectory(id, "image")}/canvasLayers`;
        await ensureWorkspaceDirectory(workspace, directory);
      }
      guard(signal);
      const path = `${directory}/${crypto.randomUUID()}.png`;
      await workspace.write(path, png, true);
      guard(signal);
      draft.layers[index].path = path;
      if (board.revision === revision.value || writing.value) paths.set(layer.canvas, path);
    }
    return draft;
  }

  function flush() {
    if (!ready.value || applying || writing.value || !dirty) return saving;
    saving = saving.catch(() => {}).then(async () => {
      if (!dirty || disposed) return;
      const current = revision.value;
      const draft = await serialize({ ...options.snapshot(), revision: current });
      guard();
      if (current !== revision.value) return;
      node.data.freeCanvasDraft = draft;
      dirty = false;
    });
    return saving;
  }
  events.on("save", flush);
  events.on("copy", async () => { await flush(); return node.data.freeCanvasDraft ? { freeCanvasDraft: node.data.freeCanvasDraft } : {}; });
  onScopeDispose(() => { disposed = true; clearTimeout(timer); });

  function check(expected: string) {
    guard();
    if (expected !== revision.value) throw new Error("自由画布已改变，请重新读取 getCanvasState 后合并修改");
    if (options.interacting()) throw new Error("用户正在编辑或节点正忙，请稍后重试");
  }

  async function commit(expected: string, action: "undo" | "redo" | ((board: Board) => Promise<unknown>), signal?: AbortSignal) {
    await ensure();
    check(expected);
    if (writing.value) throw new Error("正在更新自由画布");
    await flush();
    check(expected);
    writing.value = true;
    try {
      const previous = { ...options.snapshot(), revision: expected };
      const before = describe(previous);
      const from = action === "undo" ? undo : redo;
      const to = action === "undo" ? redo : undo;
      let board: Board;
      let created: unknown;
      if (typeof action === "function") {
        board = previous;
        created = await action(board);
      } else {
        const saved = from.at(-1);
        if (!saved) throw new Error("没有可撤销或重做的编辑批次");
        board = await hydrate(saved);
      }
      board.revision = crypto.randomUUID();
      const draft = await serialize(board, signal);
      guard(signal);
      check(expected);
      if (board.baseKey && !options.connected(board.baseKey)) throw new Error("底图已断开，请重新读取");
      display(board);
      node.data.freeCanvasDraft = draft;
      if (typeof action === "function") redo.length = 0;
      else from.pop();
      to.push(before);
      if (to.length > 20) to.shift();
      return { revision: draft.revision, created };
    } finally { writing.value = false; }
  }

  return { ensure, flush, revision, ready, writing, changed, pixelsChanged, check, commit, load,
    history: () => ({ undo: undo.length, redo: redo.length }) };
}
