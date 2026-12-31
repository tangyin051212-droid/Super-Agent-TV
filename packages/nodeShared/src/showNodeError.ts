import { h } from "vue";
import { ElButton } from "element-plus";

type InlineErrorEntry = { message: string; title: string; at: number };

const storeKey = Symbol.for("superAgentTv.nodeInlineErrors.v1");
const lastClickKey = Symbol.for("superAgentTv.lastClickedNodeId.v1");

type InlineStoreHost = typeof globalThis & {
  [storeKey]?: Map<string, InlineErrorEntry>;
  [lastClickKey]?: { nodeId: string; at: number };
};

const host = globalThis as InlineStoreHost;
if (!host[storeKey]) host[storeKey] = new Map<string, InlineErrorEntry>();

const errorMap = host[storeKey]!;
const listeners = new Set<() => void>();
const versionKey = Symbol.for("superAgentTv.nodeInlineErrorsVersion.v1");
const vHost = globalThis as typeof globalThis & { [versionKey]?: { value: number } };
if (!vHost[versionKey]) {
  // 轻量自增版本对象 + 订阅回调，避免跨 UMD 包响应式实例不一致
  vHost[versionKey] = { value: 0 };
}

function notifyChange() {
  if (vHost[versionKey]) vHost[versionKey]!.value += 1;
  for (const fn of [...listeners]) fn();
}

export function subscribeNodeInlineErrors(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getNodeInlineError(nodeId: string): InlineErrorEntry | undefined {
  void vHost[versionKey]?.value;
  return errorMap.get(nodeId);
}

export function setNodeInlineError(nodeId: string, message: string, title = "生成未完成") {
  const clean = String(message || title).trim();
  if (!clean || !nodeId) return;
  errorMap.set(nodeId, { message: clean.slice(0, 800), title, at: Date.now() });
  notifyChange();
}

export function clearNodeInlineError(nodeId: string) {
  if (!nodeId) return;
  if (errorMap.delete(nodeId)) notifyChange();
}

if (typeof document !== "undefined" && !(globalThis as typeof globalThis & { __nodeInlineClickBound?: boolean }).__nodeInlineClickBound) {
  (globalThis as typeof globalThis & { __nodeInlineClickBound?: boolean }).__nodeInlineClickBound = true;
  const recordClick = (event: Event) => {
    const target = event.target as HTMLElement | null;
    if (!target || typeof target.closest !== "function") return;
    // Vue Flow 节点外层带有 data-id；文档挂载态下回退到最近交互的节点。
    const flowNode = target.closest(".vue-flow__node[data-id], [data-node-id]");
    const id = flowNode?.getAttribute("data-id") || flowNode?.getAttribute("data-node-id");
    if (id) host[lastClickKey] = { nodeId: id, at: Date.now() };
  };
  document.addEventListener("pointerdown", recordClick, true);
  document.addEventListener("click", recordClick, true);
}

/**
 * 节点报错统一在节点卡片内联展示，绝不弹出右上角 ElNotification 打断后台静默任务。
 */
export function showNodeError(error: unknown, title: string, explicitNodeId?: string) {
  if (error instanceof Error && error.name === "AbortError") return;
  const failure = error as { code?: unknown; data?: { code?: unknown }; response?: { data?: { message?: unknown; data?: { code?: unknown } } } } | null;
  const response = failure?.response?.data;
  const missingFfmpeg = (response?.data?.code ?? failure?.data?.code ?? failure?.code) === "FFMPEG_REQUIRED";
  if (missingFfmpeg && typeof window !== "undefined" && !window.dispatchEvent(new Event("superAgentTv:ffmpeg-required", { cancelable: true }))) return;

  const detail = response?.message;
  const message = typeof detail === "string" && detail.trim() ? detail
    : error instanceof Error ? error.message : typeof error === "string" ? error : title;
  const interrupted = error instanceof Error && error.name === "DoubaoTaskInterrupted";
  const resolvedTitle = interrupted ? "生成任务处理中" : title;

  const recentClick = host[lastClickKey];
  const targetNodeId = explicitNodeId
    || (recentClick && Date.now() - recentClick.at < 120_000 ? recentClick.nodeId : "")
    || "__global__";

  setNodeInlineError(targetNodeId, message || resolvedTitle, resolvedTitle);

  // 自定义节点若不在 Vue Flow 内（或全局工具报错），在页面底部渲染轻量、自动消失、不抢焦点的内联小条（非 ElNotification）。
  if (targetNodeId === "__global__" && typeof document !== "undefined") {
    const bannerId = "__superAgentTv_inlineErrorBar";
    let bar = document.getElementById(bannerId);
    if (!bar) {
      bar = document.createElement("div");
      bar.id = bannerId;
      bar.style.cssText = "position:fixed;right:20px;bottom:20px;z-index:2000;max-width:360px;padding:10px 14px;border-radius:10px;background:var(--el-bg-color-overlay,#fff);border:1px solid var(--el-color-danger-light-5,#fab6b6);box-shadow:0 6px 20px rgba(0,0,0,.14);font-size:12px;color:var(--el-text-color-primary,#303133);pointer-events:auto;";
      document.body.appendChild(bar);
    }
    bar.textContent = `${resolvedTitle}：${(message || resolvedTitle).slice(0, 180)}`;
    const timerKey = Symbol.for("superAgentTv.inlineErrorBarTimer");
    const hGlobal = globalThis as typeof globalThis & { [timerKey]?: ReturnType<typeof setTimeout> };
    if (hGlobal[timerKey]) clearTimeout(hGlobal[timerKey]!);
    hGlobal[timerKey] = setTimeout(() => { bar?.remove(); }, 6000);
  }
  void h;
  void ElButton;
}
