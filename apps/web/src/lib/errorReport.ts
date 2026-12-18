import { h, isVNode } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { translate } from "@super-agent-tv/i18n/vue";
import { errorHints, type ErrorKind } from "@super-agent-tv/i18n/errors";
import errorNotice from "@super-agent-tv/node-shared/errorNotice";
import { actualPlatform } from "./platform";

type ErrorEventDetail = { kind: ErrorKind; time: number; source: string; element: HTMLElement };

// 只截取提示文字的独立 DOM 片段。使用受控纯文本和排版，不克隆祖先、子树、背景图或输入值。
async function captureSummary(element: HTMLElement, text: string) {
  if (element.textContent !== text) return null;
  const { width, height } = element.getBoundingClientRect();
  if (!width || !height || width > 800 || height > 320) return null;
  const style = getComputedStyle(element);
  const fragment = document.createElement("div");
  fragment.textContent = text;
  Object.assign(fragment.style, {
    width: `${Math.ceil(width)}px`, fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight,
    letterSpacing: style.letterSpacing, lineHeight: style.lineHeight, color: style.color, overflowWrap: "anywhere",
  });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width) + 32;
  canvas.height = Math.ceil(height) + 32;
  const context = canvas.getContext("2d");
  if (!context) return null;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${canvas.width}" height="${canvas.height}"><foreignObject x="16" y="16" width="${canvas.width - 16}" height="${canvas.height - 16}">${new XMLSerializer().serializeToString(fragment)}</foreignObject></svg>`;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  context.fillStyle = document.documentElement.classList.contains("dark") ? "#1d1e21" : "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0);
  return canvas.toDataURL("image/png");
}

let reporting = false;
async function report(event: Event) {
  if (reporting || !(event instanceof CustomEvent)) return;
  const detail = event.detail as ErrorEventDetail;
  if (!detail || !Object.hasOwn(errorHints, detail.kind) || !(detail.element instanceof HTMLElement)) return;
  reporting = true;
  try {
    const { kind, time, source, element } = detail;
    const log = {
      time: new Date(time).toISOString(), version: import.meta.env.appVersion,
      client: actualPlatform.isDesktop ? "desktop" : actualPlatform.isMobile ? "mobile" : "web",
      page: location.hash.match(/^#\/(hello|home|workspace|canvas)\b/)?.[1] ?? "other", source, kind,
    };
    const screenshot = await captureSummary(element, translate(errorHints[kind])).catch(() => null);
    const status = await fetch("/api/feedback/status", {
      headers: { "x-super-agent-tv-workspace": "1" }, signal: AbortSignal.timeout(12000), redirect: "error",
    }).then(async response => response.ok ? (await response.json()).data : null).catch(() => null);
    if (!status?.ready) {
      ElMessage.warning(status?.transport === "cli" ? translate("当前 GitHub 账号未能确认写入权限，请检查登录和网络。") : translate("本机反馈服务不可用，未提交。"));
      return;
    }
    const preview = h("div", [
      h("p", translate("以下内容将公开提交到 GitHub 的 tangyin051212-droid/Super-Agent-TV 仓库（bug-reports 分支）。")),
      status.transport === "cli" ? h("p", translate("本次提交将使用本机 GitHub CLI 登录账号，提交者身份将公开。")) : null,
      h("pre", { style: { fontSize: "12px", whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "12px 0" } }, JSON.stringify(log, null, 2)),
      screenshot ? h("img", { src: screenshot, alt: translate("报错提示截图"), style: { maxWidth: "100%" } })
        : h("p", translate("无法截取提示，本次仅发送上方诊断日志。")),
    ]);
    const confirmed = await ElMessageBox.confirm(preview, translate("反馈到 GitHub"), {
      confirmButtonText: translate("确认提交"), cancelButtonText: translate("取消"), closeOnClickModal: false, autofocus: false,
    }).then(() => true, () => false);
    if (!confirmed) return;
    const pending = ElMessage({ message: translate("正在后台提交反馈…"), duration: 0 });
    try {
      const result = await fetch("/api/feedback/submit", {
        method: "POST", headers: { "Content-Type": "application/json", "x-super-agent-tv-workspace": "1", "x-report-confirmed": status.transport },
        body: JSON.stringify({ log, screenshot }), signal: AbortSignal.timeout(35000), redirect: "error",
      });
      if (result.ok && (await result.json()).code === 200) ElMessage.success(translate("反馈已提交到 GitHub"));
      else if (result.status === 503) ElMessage.warning(translate("尚未配置反馈服务，未提交。"));
      else if (result.status === 429) ElMessage.warning(translate("提交过于频繁，请稍后重试。"));
      else if (result.status === 403) ElMessage.warning(translate("请在本机客户端提交反馈。"));
      else ElMessage.warning(translate("未能确认提交结果，请稍后重试。"));
    } catch {
      ElMessage.warning(translate("未能确认提交结果，请检查网络。"));
    } finally { pending.close(); }
  } finally { reporting = false; }
}

export function showRuntimeError(error: unknown) {
  if (error instanceof Error && error.name === "AbortError") return;
  ElMessage({ type: "error", message: h(errorNotice, { message: error, source: "runtime" }), duration: 8000, showClose: true, grouping: true });
}

export function registerErrorReports() {
  // 宿主和动态加载的节点共享 Element Plus；保留原有关闭回调与定位参数。
  const original = ElMessage.error;
  ElMessage.error = (input, context) => {
    const options = input && typeof input === "object" && !isVNode(input) ? input : { message: input };
    return original({ duration: 8000, showClose: true, ...options, dangerouslyUseHTMLString: false,
      message: h(errorNotice, { message: options.message, source: "notice" }) }, context);
  };
  const onError = (event: ErrorEvent) => { if (event.error) showRuntimeError(event.error); };
  const onRejection = (event: PromiseRejectionEvent) => showRuntimeError(event.reason);
  window.addEventListener("superAgentTv:report-error", report);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  if (import.meta.hot) import.meta.hot.dispose(() => {
    ElMessage.error = original;
    window.removeEventListener("superAgentTv:report-error", report);
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  });
}
