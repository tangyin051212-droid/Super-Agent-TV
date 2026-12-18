import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdir } from "@super-agent-tv/file";
import { MuseCdpClient } from "@/utils/muse/cdpClient";

type AccountWindow = { port: number; browserWsUrl: string; browserContextId?: string; downloadDir: string };
type Host = {
  ready: Promise<AccountWindow>;
  done: Promise<void>;
  finish: () => void;
  users: number;
  closing: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
};
type TaskTabOptions = {
  /** 任务结束后保活宿主浏览器的时长（毫秒），避免连续任务反复冷启 Chrome。 */
  idleMs?: number;
  /** 为每个任务打开独立无头窗口，避免后台标签页被 Chromium 挂起渲染/懒加载，并消除同账号跨任务前台锁竞争。 */
  isolatedWindow?: boolean;
};
const hosts = new Map<string, Host>();
const pageHosts = new WeakMap<MuseCdpClient, string>();
const isolatedPages = new WeakSet<MuseCdpClient>();
const foregroundQueues = new Map<string, Promise<void>>();

// 同一账号浏览器的多个标签页共享窗口焦点。页面准备与上传期间按账号排队前置，生成和等待结果仍并行。
// 若任务位于独立无头窗口（isolatedPages），本身已是唯一前景页，无需与同账号其他任务争抢窗口焦点。
export async function withForeground<T>(page: MuseCdpClient, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (isolatedPages.has(page)) {
    signal?.throwIfAborted();
    return run();
  }
  const key = pageHosts.get(page) ?? "default";
  const previous = foregroundQueues.get(key) ?? Promise.resolve();
  const gate = Promise.withResolvers<void>();
  const tail = previous.then(() => gate.promise);
  foregroundQueues.set(key, tail);
  try {
    await previous;
    signal?.throwIfAborted();
    await page.send("Page.bringToFront", undefined, 5000).catch(() => {});
    signal?.throwIfAborted();
    return await run();
  } finally {
    gate.resolve();
    if (foregroundQueues.get(key) === tail) foregroundQueues.delete(key);
  }
}

async function shutdownHost(key: string, host: Host): Promise<void> {
  if (host.idleTimer) {
    clearTimeout(host.idleTimer);
    host.idleTimer = undefined;
  }
  if (!host.closing) {
    host.closing = true;
    host.finish();
  }
  await host.done.catch(() => {});
  if (hosts.get(key) === host) hosts.delete(key);
}

/** 立即关闭处于空闲保活状态的任务浏览器宿主（不传 key 时关闭全部或按前缀过滤）。 */
export async function closeIdleTaskHosts(prefix?: string): Promise<void> {
  const targets: Array<[string, Host]> = [];
  for (const [key, host] of hosts.entries()) {
    if (prefix && !key.startsWith(prefix)) continue;
    if (host.users === 0) targets.push([key, host]);
  }
  await Promise.all(targets.map(([key, host]) => shutdownHost(key, host)));
}

// 每个账号只启动一个浏览器环境；页面生命周期由任务管理，最后一个页面释放后按 idleMs 保活或立即关闭环境。
export async function withTaskTab<T>(key: string, open: (hold: (window: AccountWindow) => Promise<void>) => Promise<void>,
  run: (ctx: { page: MuseCdpClient; downloadDir: string }) => Promise<T>, signal?: AbortSignal, options?: TaskTabOptions): Promise<T> {
  signal?.throwIfAborted();
  let host = hosts.get(key);
  if (host?.closing) {
    await host.done.catch(() => {});
    return withTaskTab<T>(key, open, run, signal, options);
  }
  if (host?.idleTimer) {
    clearTimeout(host.idleTimer);
    host.idleTimer = undefined;
  }
  if (!host) {
    const ready = Promise.withResolvers<AccountWindow>();
    const idle = Promise.withResolvers<void>();
    const done = open(window => { ready.resolve(window); return idle.promise; }).catch(error => ready.reject(error));
    host = { ready: ready.promise, finish: idle.resolve, done, users: 0, closing: false };
    hosts.set(key, host);
  }
  host.users++;
  const control = new MuseCdpClient();
  const page = new MuseCdpClient();
  let targetId = "";
  let hostBroken = false;
  try {
    let window: AccountWindow;
    try {
      window = await host.ready;
      signal?.throwIfAborted();
      await control.connect(window.browserWsUrl, 8000);
    } catch (connectErr) {
      hostBroken = true;
      // 若复用的保活浏览器已异常退出，销毁旧宿主后透明重建一次。
      if (host.users === 1 && !signal?.aborted) {
        host.users--;
        await shutdownHost(key, host);
        return withTaskTab<T>(key, open, run, signal, options);
      }
      throw connectErr;
    }
    const downloadDir = join(window.downloadDir, randomUUID());
    await mkdir(downloadDir, { recursive: true });
    let isolated = false;
    let target: Record<string, unknown>;
    if (options?.isolatedWindow) {
      target = await control.send("Target.createTarget", {
        url: "about:blank",
        ...(window.browserContextId ? { browserContextId: window.browserContextId } : {}),
        newWindow: true,
        background: true,
        width: 1280,
        height: 900,
      }, 15000).then(res => {
        isolated = true;
        return res;
      }).catch(() => control.send("Target.createTarget", {
        url: "about:blank",
        browserContextId: window.browserContextId,
        background: true,
      }, 15000));
    } else {
      // 新标签页默认置后，避免并发任务创建页面时抢走前台焦点；需要交互时再按账号前置。
      target = await control.send("Target.createTarget", { url: "about:blank", browserContextId: window.browserContextId, background: true }, 15000)
        .catch(() => control.send("Target.createTarget", { url: "about:blank", browserContextId: window.browserContextId }, 15000));
    }
    targetId = String(target.targetId ?? "");
    if (!targetId) throw new Error("创建任务页面失败");
    await page.connect(`ws://127.0.0.1:${window.port}/devtools/page/${targetId}`);
    for (const domain of ["Page", "Runtime", "DOM", "Network"]) await page.send(`${domain}.enable`);
    pageHosts.set(page, key);
    if (isolated) isolatedPages.add(page);
    signal?.throwIfAborted();
    console.info(`[任务页] ${key.slice(-6)} 页面 ${targetId.slice(-8)} 打开${isolated ? "(独立窗口)" : ""} ${Date.now()}`);
    return await run({ page, downloadDir });
  } finally {
    page.close();
    if (targetId) await control.send("Target.closeTarget", { targetId }, 5000).catch(() => {});
    control.close();
    if (!hostBroken || host.users > 0) {
      host.users = Math.max(0, host.users - 1);
      if (host.users === 0 && hosts.get(key) === host) {
        const idleMs = hostBroken ? 0 : (options?.idleMs ?? 0);
        if (idleMs > 0) {
          host.idleTimer = setTimeout(() => {
            if (host.users === 0 && hosts.get(key) === host) {
              void shutdownHost(key, host);
            }
          }, idleMs);
        } else {
          await shutdownHost(key, host);
        }
      }
    }
  }
}

// Chromium 的下载目录可能由同一浏览器的多个标签共享。仅原生下载期间独占，生成和等待仍并行。
const downloads = new Map<string, Promise<void>>();
export async function withNativeDownload<T>(page: MuseCdpClient, directory: string, run: () => Promise<T>) {
  const key = join(directory, "..");
  const previous = downloads.get(key);
  const next = Promise.withResolvers<void>();
  downloads.set(key, next.promise);
  try {
    await previous;
    await page.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: directory });
    return await run();
  } finally {
    next.resolve();
    if (downloads.get(key) === next.promise) downloads.delete(key);
  }
}
