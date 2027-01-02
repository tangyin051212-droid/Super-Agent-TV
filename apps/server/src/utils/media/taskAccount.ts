import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "@super-agent-tv/file";
import { assertDesktopVisible, findFreePort, openControlledBrowser, type ControlledBrowserSession } from "@/utils/muse/browserSession";
import { MuseCdpClient } from "@/utils/muse/cdpClient";
import { MuseProxyRelay } from "@/utils/muse/proxyRelay";
import type { MuseProxyConfig } from "@/utils/muse/types";

type OpenLiveAccount = (checkCurrent: () => void, windowId: string) => Promise<void>;
export type AccountPage = {
  executablePath: string;
  proxy?: MuseProxyConfig | null;
  url: string;
  prepare: (page: MuseCdpClient) => Promise<void>;
};
type TaskViewer = { browser: ControlledBrowserSession; targetId: string; url: string };

// 信号只关联本次执行的实时页面。账号 ID 由任务层单独保存，解绑页面不撤销账号分配。
const assignments = new WeakMap<AbortSignal, { taskId: string; assign: (accountId: string) => boolean; open?: OpenLiveAccount }>();
const windows = new Set<Promise<ControlledBrowserSession>>();
const viewers = new Map<string, TaskViewer>();
const openings = new Map<string, Promise<void>>();

export function assignedTaskId(signal?: AbortSignal) {
  return signal && assignments.get(signal)?.taskId;
}

export function trackTaskAccount(signal: AbortSignal, taskId: string, assign: (accountId: string) => boolean) {
  assignments.set(signal, { taskId, assign });
  return () => assignments.delete(signal);
}

export function bindTaskAccount(signal: AbortSignal | undefined, accountId: string, open?: OpenLiveAccount) {
  const binding = signal && !signal.aborted ? assignments.get(signal) : undefined;
  if (!binding?.assign(accountId)) return () => {};
  binding.open = open;
  return () => {
    if (binding.open === open) binding.open = undefined;
  };
}

export function openTaskAccount(
  windowId: string, providerId: string, accountId: string, signal: AbortSignal | undefined,
  path: string | undefined, checkCurrent: () => void,
) {
  const pending = openings.get(windowId);
  if (pending) return pending;
  const opening = assertDesktopVisible().then(async () => {
    checkCurrent();
    const live = signal && !signal.aborted ? assignments.get(signal)?.open : undefined;
    if (live) return live(checkCurrent, windowId);
    // 不复用已经关闭的生成页。重新读取指定账号的本机登录信息，不走调度、登录或生成流程。
    if (providerId === "chatgptWeb") {
      const { showChatGptTaskAccount } = await import("@/utils/chatgpt/generate");
      return showChatGptTaskAccount(accountId, checkCurrent);
    }
    let page: AccountPage;
    if (providerId === "muse") page = await (await import("@/utils/muse/engine")).museTaskPage(accountId, path);
    else if (providerId === "doubao") page = await (await import("@/utils/doubao/engine")).doubaoTaskPage(accountId, path);
    else if (providerId === "geminiWeb") page = await (await import("@/utils/gemini/generate")).geminiTaskPage(accountId);
    else throw Object.assign(new Error("此渠道不支持查看任务账号"), { status: 409 });
    return showTaskBrowser(windowId, checkCurrent, page);
  }).finally(() => openings.delete(windowId));
  openings.set(windowId, opening);
  return opening;
}

// 临时浏览器不占用生成页或登录目录，退出时只清理本次创建的目录和代理。
async function openViewer(executablePath: string, proxy?: MuseProxyConfig | null) {
  const relay = proxy?.server ? new MuseProxyRelay(proxy) : undefined;
  const profileDir = await mkdtemp(join(tmpdir(), "superAgentTvAccount"));
  const cleanup = async () => {
    await relay?.stop().catch(() => {});
    await rm(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 300 }).catch(() => {});
  };
  try {
    const browser = await openControlledBrowser({
      executablePath, profileDir, port: await findFreePort(), startUrl: "about:blank",
      nativeProfile: true, privateWindow: true, proxyServer: await relay?.start(),
    });
    browser.onExit(() => { void cleanup(); });
    return browser;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function navigateViewer(wsUrl: string, url: string, checkCurrent: () => void, prepare?: AccountPage["prepare"]) {
  const page = await new MuseCdpClient().connect(wsUrl, 6000);
  try {
    if (prepare) {
      await page.send("Network.enable");
      checkCurrent();
      await prepare(page);
    }
    checkCurrent();
    const navigation = await page.send("Page.navigate", { url }, 15000);
    if (navigation.errorText) throw new Error("账号页面加载失败，请稍后重试");
  } finally {
    page.close();
  }
}

export function bindTaskBrowser(signal: AbortSignal | undefined, accountId: string, resolvePage: () => Promise<AccountPage>) {
  return bindTaskAccount(signal, accountId, async (checkCurrent, windowId) => showTaskBrowser(windowId, checkCurrent, await resolvePage()));
}

async function showTaskBrowser(windowId: string, checkCurrent: () => void, { executablePath, proxy, url, prepare }: AccountPage) {
  const viewer = viewers.get(windowId);
  checkCurrent();
  if (viewer && !viewer.browser.exited) {
    // 第一次点击时平台可能还没返回会话地址。再次点击只更新本任务打开的标签页。
    if (viewer.url !== url) {
      const target = (await viewer.browser.listPages()).find(item => item.id === viewer.targetId);
      if (target) {
        await navigateViewer(target.wsUrl, url, checkCurrent);
        viewer.url = url;
      }
    }
    checkCurrent();
    if (await viewer.browser.focusWindow(viewer.targetId)) return;
  }
  checkCurrent();
  // 应用退出时也要等到已启动、尚未就绪的窗口完成创建并关闭。
  const opening = openViewer(executablePath, proxy);
  windows.add(opening);
  const forget = () => windows.delete(opening);
  void opening.then(browser => browser.onExit(forget), forget);
  const browser = await opening;
  try {
    checkCurrent();
    let target = (await browser.listPages()).find(item => item.url === "about:blank");
    for (let attempt = 0; !target && !browser.exited && attempt < 20; attempt++) {
      await Bun.sleep(100);
      checkCurrent();
      target = (await browser.listPages()).find(item => item.url === "about:blank");
    }
    if (!target) throw new Error("账号窗口未就绪，请重试");
    await navigateViewer(target.wsUrl, url, checkCurrent, prepare);
    checkCurrent();
    viewers.set(windowId, { browser, targetId: target.id, url });
    browser.onExit(() => {
      if (viewers.get(windowId)?.browser === browser) viewers.delete(windowId);
    });
    await browser.focusWindow(target.id);
  } catch (error) {
    await browser.close();
    throw error;
  }
}

export async function closeTaskAccountWindows() {
  const closing = [...windows].map(async opening => (await opening).close());
  await Promise.allSettled([...openings.values(), ...closing]);
}
