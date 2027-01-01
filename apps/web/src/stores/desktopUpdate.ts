import axios from "axios";
import { computed, ref, shallowRef, watch } from "vue";
import type { updateSnapshot } from "@super-agent-tv/server/desktop";
import { ElMessage } from "element-plus";
import { translate } from "@super-agent-tv/i18n/vue";
import { saveSettings, settings } from "@/stores/settings";
import { publicWeb } from "@/stores/multiTenant";
import { actualPlatform } from "@/lib/platform";

export const desktopAutoUpdate = computed(() => settings.value.desktopAutoUpdate !== false);
export const desktopAutoUpdateSaving = ref(false);
export const desktopUpdateDialogMode = ref<"startup" | "manual" | null>(null);
export const desktopUpdateStarting = ref(false);
export const desktopUpdateCustomUrl = computed(() => typeof settings.value.desktopUpdateCustomUrl === "string" ? settings.value.desktopUpdateCustomUrl : "");
export const desktopUpdateSource = computed(() => settings.value.desktopUpdateSource === "custom" && desktopUpdateCustomUrl.value ? "custom" : "github");
export const desktopUpdateKey = computed(() => desktopUpdateSource.value === "custom" ? `custom:${desktopUpdateCustomUrl.value}` : desktopUpdateSource.value);
export const desktopUpdateSnapshot = shallowRef<updateSnapshot | null>(null);
export const desktopReleasePageUrl = computed(() => desktopUpdateSnapshot.value?.releaseUrl || "https://github.com/tangyin051212-droid/Super-Agent-TV/releases/latest");
export const desktopUpdateAction = ref<"read" | "check" | "download" | "apply" | null>(null);
export const desktopUpdateChecking = computed(() => desktopUpdateAction.value === "check");
export const desktopUpdateChecked = ref(false);
export const desktopUpdateError = ref("");
export const hasDesktopUpdate = computed(() => desktopUpdateSnapshot.value?.channel !== "dev"
  && !!(desktopUpdateSnapshot.value?.updateAvailable || desktopUpdateSnapshot.value?.updateReady));

watch(desktopUpdateKey, () => {
  desktopUpdateDialogMode.value = null;
  if (desktopUpdateSnapshot.value) desktopUpdateSnapshot.value = {
    ...desktopUpdateSnapshot.value, latestVersion: "", latestHash: "", error: "", updateAvailable: false, updateReady: false, updateProgress: undefined,
    releaseNotes: undefined, resumable: false, releaseUrl: undefined,
  };
  desktopUpdateChecked.value = false;
  desktopUpdateError.value = "";
}, { flush: "sync" });

let pendingUpdate: Promise<updateSnapshot> | undefined;
let updateController: AbortController | undefined;

function getUpdateError(error: unknown) {
  return axios.isAxiosError<{ message?: string }>(error) ? error.response?.data?.message || error.message : String(error);
}

function publishUpdate(snapshot: updateSnapshot, source: string) {
  desktopUpdateSnapshot.value = desktopUpdateKey.value === source ? snapshot : {
    ...snapshot, latestVersion: "", latestHash: "", error: snapshot.installFailure?.message || "", updateAvailable: false, updateReady: false, updateProgress: undefined,
    releaseNotes: undefined, resumable: false, releaseUrl: undefined,
  };
  desktopUpdateError.value = desktopUpdateSnapshot.value.error;
  return snapshot;
}

function waitForUpdateRead(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, 1500);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

async function readUpdate(source: string, signal: AbortSignal, attempts = 3, timeout = 10000): Promise<updateSnapshot> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { data } = await axios.get<{ data: updateSnapshot }>("/api/desktop/update", { signal, timeout });
      signal.throwIfAborted();
      return publishUpdate(data.data, source);
    } catch (error) {
      if (signal.aborted || attempt >= attempts) throw error;
      await waitForUpdateRead(signal);
    }
  }
}

async function observeDownloadProgress(source: string, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      await waitForUpdateRead(signal);
      await readUpdate(source, signal, 1);
    } catch {
      // ACT: 下载请求负责最终结果；进度查询短暂失败只等下一次读取，不重发下载。
    }
  }
}

async function observeUpdate(snapshot: updateSnapshot, source: string, signal: AbortSignal) {
  // ACT: 仅重复读取状态，最多观察三分钟；短暂断连不代表宿主已成功退出，不重发更新请求。
  const deadline = performance.now() + 180000;
  while (snapshot.updating && !snapshot.installFailure) {
    if (performance.now() >= deadline) throw new Error("暂时无法确认更新结果，请稍后重新读取状态，或重新打开客户端。");
    await waitForUpdateRead(signal);
    if (performance.now() >= deadline) continue;
    try { snapshot = await readUpdate(source, signal, 1, Math.max(1, Math.min(10000, deadline - performance.now()))); }
    catch (error) { if (signal.aborted) throw error; }
  }
  return snapshot;
}

export function stopDesktopUpdateObservation() {
  updateController?.abort();
}

export async function saveDesktopAutoUpdate(enabled: boolean) {
  if (desktopAutoUpdateSaving.value || enabled === desktopAutoUpdate.value) return;
  desktopAutoUpdateSaving.value = true;
  try {
    await saveSettings(() => ({ desktopAutoUpdate: enabled }));
    if (!enabled && desktopUpdateDialogMode.value === "startup") desktopUpdateDialogMode.value = null;
  } catch {
    ElMessage.error(translate("设置保存失败，请稍后重试"));
  } finally {
    desktopAutoUpdateSaving.value = false;
  }
}

export function openDesktopUpdate() {
  if (!actualPlatform.isLocalDesktop || publicWeb.value) return;
  desktopUpdateDialogMode.value = "manual";
  const snapshot = desktopUpdateSnapshot.value;
  if (desktopUpdateAction.value || snapshot?.updateReady || (snapshot?.resumable && !snapshot.installFailure)) return;
  if (snapshot?.channel === "dev") {
    desktopUpdateError.value = translate("开发版本不提供更新检查，请使用正式桌面客户端。");
    return;
  }
  void runDesktopUpdate("check").catch(() => { /* 弹窗显示检查错误。 */ });
}

let startupStarted = false;
export async function startDesktopUpdate() {
  if (startupStarted || !actualPlatform.isLocalDesktop || publicWeb.value) return;
  startupStarted = true;
  desktopUpdateStarting.value = true;
  const source = desktopUpdateKey.value;
  const reminderKey = "desktopUpdateReminderShown";
  try {
    // 先核对上次安装结果；已准备好的更新不能被新一轮检查覆盖。
    const local = await runDesktopUpdate("read");
    if (!desktopAutoUpdate.value || !local.version || !local.channel || local.channel === "dev" || local.installFailure
      || local.updating || source !== desktopUpdateKey.value) return;
    try {
      if (sessionStorage.getItem(reminderKey)) return;
    } catch { /* WebView 存储不可用时仍按当前页面去重。 */ }
    const result = local.updateReady || desktopUpdateChecked.value ? local : await runDesktopUpdate("check");
    if (!desktopAutoUpdate.value || desktopUpdateDialogMode.value || source !== desktopUpdateKey.value || result.error || result.installFailure
      || result.updating || !hasDesktopUpdate.value || !result.latestVersion || !result.version) return;
    if (result.latestVersion === result.version && (!result.latestHash || result.latestHash === result.hash)) return;
    desktopUpdateDialogMode.value = "startup";
    try { sessionStorage.setItem(reminderKey, "1"); } catch { /* 当前页面只执行一次启动检查。 */ }
  } catch {
    // 启动检查失败不弹窗，仍可从关于页手动重试。
  } finally {
    desktopUpdateStarting.value = false;
  }
}

export function runDesktopUpdate(nextAction: NonNullable<typeof desktopUpdateAction.value>) {
  if (!actualPlatform.isLocalDesktop || publicWeb.value) {
    desktopUpdateError.value = actualPlatform.isDesktop ? "连接其他设备时无法更新本机客户端，请断开并独立运行后重试。" : "请在桌面客户端中检查更新。";
    return Promise.reject(new Error(desktopUpdateError.value));
  }
  if (pendingUpdate) return pendingUpdate;
  // 上轮观察超时后只能重新读取，不能因客户端没有收到结果而再次提交安装。
  if (desktopUpdateSnapshot.value?.updating) nextAction = "read";
  const source = desktopUpdateKey.value;
  const controller = new AbortController();
  updateController = controller;
  desktopUpdateAction.value = nextAction;
  desktopUpdateError.value = "";
  pendingUpdate = (async () => {
    if (nextAction === "read") {
      const snapshot = await readUpdate(source, controller.signal);
      return observeUpdate(snapshot, source, controller.signal);
    }
    let snapshot: updateSnapshot;
    if ((nextAction === "download" || nextAction === "apply") && desktopUpdateSnapshot.value)
      desktopUpdateSnapshot.value = { ...desktopUpdateSnapshot.value, updating: true, updateProgress: desktopUpdateSnapshot.value.resumable ? desktopUpdateSnapshot.value.updateProgress : undefined };
    const progressController = nextAction === "download" ? new AbortController() : undefined;
    const progressTask = progressController && observeDownloadProgress(source, AbortSignal.any([controller.signal, progressController.signal]));
    try {
      const { data } = await axios.post<{ data: updateSnapshot }>(`/api/desktop/update/${nextAction}`, null, {
        headers: { "x-super-agent-tv-desktop": "1" }, signal: controller.signal,
        timeout: nextAction === "check" ? 75000 : nextAction === "apply" ? 180000 : 0,
      }).finally(async () => {
        progressController?.abort();
        await progressTask;
      });
      controller.signal.throwIfAborted();
      snapshot = publishUpdate(data.data, source);
      if (nextAction === "check" && desktopUpdateKey.value === source) {
        desktopUpdateChecked.value = !snapshot.error && snapshot.channel !== "dev";
        if (snapshot.channel === "dev") desktopUpdateError.value = translate("开发版本不提供更新检查，请使用正式桌面客户端。");
      }
    } catch (error) {
      if (controller.signal.aborted) throw error;
      // POST 断连也可能已经交接，只读回查；请求随 App 存活，不随关于页卸载而取消。
      try { snapshot = await readUpdate(source, controller.signal); }
      catch (readError) {
        if (!desktopUpdateSnapshot.value?.updating || controller.signal.aborted) throw readError;
        return observeUpdate(desktopUpdateSnapshot.value, source, controller.signal);
      }
      if (!snapshot.updating && !snapshot.error && !snapshot.installFailure) throw error;
    }
    return observeUpdate(snapshot, source, controller.signal);
  })().catch(error => {
    // 切源后丢弃旧源的检查错误，已经交接或核验失败的安装结果仍需显示。
    if (!controller.signal.aborted && (nextAction !== "check" || desktopUpdateKey.value === source
      || desktopUpdateSnapshot.value?.updating || desktopUpdateSnapshot.value?.installFailure))
      desktopUpdateError.value = desktopUpdateSnapshot.value?.installFailure?.message || getUpdateError(error);
    throw error;
  }).finally(() => {
    pendingUpdate = undefined;
    updateController = undefined;
    desktopUpdateAction.value = null;
  });
  return pendingUpdate;
}
