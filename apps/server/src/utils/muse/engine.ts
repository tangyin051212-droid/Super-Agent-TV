import { imageFingerprint, imageFingerprintPattern, nearlySameImage } from "@/utils/media/imageFingerprint";
import { validateVideo } from "@/utils/media/validateVideo";
import { captureTurn, inspectReply, threadPath } from "./reply";
import { z } from "zod";
import { withTaskTab, withNativeDownload, withForeground } from "@/utils/media/taskTabs";
import { visibleLogin, loginFromProfile, readAccountPanel } from "@/utils/media/loginIdentity";
import { maskedLogin } from "@super-agent-tv/providers/loginAccount";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import net, { type AddressInfo } from "node:net";
import { join } from "node:path";
import { existsSync, mkdir, readdir, readFile, rm, stat, writeFile } from "@super-agent-tv/file";
import {
  getMuseDataDir,
  museEssentialCookie,
  museStore,
} from "./accountStore";
import type { ProviderProgress } from "@super-agent-tv/providers";
import {
  detectDesktopVisibility,
  injectCdpCookies,
  openControlledBrowser,
  type ControlledBrowserSession,
} from "./browserSession";
import { MuseCdpClient } from "./cdpClient";
import {
  applyLoginPromptStep,
  inspectLoginPrompt,
  pickActiveLoginPage,
  type LoginPromptStepPayload,
} from "./loginPrompt";
import { fetchWithProxy, MuseProxyRelay, normalizeProxy } from "./proxyRelay";
import type {
  MuseAccountRecord,
  MuseGeneratedAsset,
  MuseGenerateImageParams,
  MuseGenerateVideoParams,
  MuseInteractiveLoginState,
  MuseMediaInput,
  MuseProxyConfig,
  MuseQuotaInfo,
} from "./types";

const museOrigin = "https://muse.ai";
const museLoginUrl = "https://muse.ai/";
const museNewThreadUrl = "https://muse.ai/thread/new";
const defaultUserAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

const maxRefFiles = 10;
const maxSingleRefBytes = 40 * 1024 * 1024;
const maxTotalRefBytes = 100 * 1024 * 1024;

export class MuseAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MuseAuthError";
  }
}

export class MuseQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MuseQuotaError";
  }
}

export class MuseServiceBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MuseServiceBusyError";
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("操作已取消"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("操作已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

export async function detectChromiumExecutable(): Promise<{ path: string; source: "configured" | "auto" | "missing" }> {
  const config = await museStore.getConfig();
  if (config.chromiumPath && existsSync(config.chromiumPath)) {
    return { path: config.chromiumPath, source: "configured" };
  }

  const localAppData = process.env.LOCALAPPDATA ?? "";
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          ...(localAppData ? [join(localAppData, "Google\\Chrome\\Application\\chrome.exe")] : []),
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          ...(localAppData ? [join(localAppData, "Microsoft\\Edge\\Application\\msedge.exe")] : []),
          "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/microsoft-edge",
          ];

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return { path: candidate, source: "auto" };
    }
  }
  return { path: "", source: "missing" };
}

function buildCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .filter(([k, v]) => Boolean(k && v))
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function parseSetCookieHeaders(headers: Headers): { cookies: Record<string, string>; cookiesExp: Record<string, number> } {
  const cookies: Record<string, string> = {};
  const cookiesExp: Record<string, number> = {};
  const rawList = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  const now = Date.now() / 1000;

  for (const raw of rawList) {
    const parts = raw.split(";").map(item => item.trim()).filter(Boolean);
    const first = parts[0];
    if (!first) continue;
    const eqIndex = first.indexOf("=");
    if (eqIndex <= 0) continue;
    const name = first.slice(0, eqIndex).trim();
    const value = first.slice(eqIndex + 1).trim();
    if (!name || !value) continue;
    cookies[name] = value;

    for (const attr of parts.slice(1)) {
      const attrEq = attr.indexOf("=");
      if (attrEq <= 0) continue;
      const attrName = attr.slice(0, attrEq).trim().toLowerCase();
      const attrVal = attr.slice(attrEq + 1).trim();
      if (attrName === "max-age") {
        const secs = Number(attrVal);
        if (Number.isFinite(secs) && secs > 0) cookiesExp[name] = now + secs;
      } else if (attrName === "expires") {
        const ts = Date.parse(attrVal);
        if (Number.isFinite(ts) && ts > 0) cookiesExp[name] = ts / 1000;
      }
    }
  }
  return { cookies, cookiesExp };
}

export async function renewSessionHttp(
  account: MuseAccountRecord,
  options: { wakeVm?: boolean; persist?: boolean; signal?: AbortSignal } = {},
): Promise<{
  ok: boolean;
  statusCode: number;
  vmId: string;
  vmState: string;
  rotated: boolean;
  cookies: Record<string, string>;
  cookiesExp: Record<string, number>;
  message: string;
}> {
  const wakeVm = options.wakeVm !== false;
  const persist = options.persist !== false;
  const mergedCookies: Record<string, string> = { ...account.cookies };
  const mergedExp: Record<string, number> = { ...account.cookiesExp };
  let rotated = false;

  const callSession = async () => {
    const signal = options.signal
      ? AbortSignal.any([AbortSignal.timeout(20000), options.signal])
      : AbortSignal.timeout(20000);
    const response = await fetchWithProxy(
      `${museOrigin}/api/session`,
      {
        method: "GET",
        headers: {
          Cookie: buildCookieHeader(mergedCookies),
          Origin: museOrigin,
          Referer: museNewThreadUrl,
          Accept: "application/json",
          "User-Agent": defaultUserAgent,
        },
        redirect: "manual",
        signal,
      },
      account.proxy,
    );
    const setCookies = parseSetCookieHeaders(response.headers);
    if (Object.keys(setCookies.cookies).length > 0) {
      rotated = true;
      Object.assign(mergedCookies, setCookies.cookies);
    }
    if (Object.keys(setCookies.cookiesExp).length > 0) {
      Object.assign(mergedExp, setCookies.cookiesExp);
    }
    return response;
  };

  let response = await callSession();
  if (rotated && persist && account.id) {
    await museStore.mergeCookies(account.id, mergedCookies, mergedExp);
  }

  if (response.status === 401 || response.status === 302 || response.status === 307) {
    if (persist && account.id) {
      await museStore.markError(account.id, `会话已失效 (HTTP ${response.status})，请重新登录或更新 Cookie`, {
        permanentAuth: true,
      });
    }
    throw new MuseAuthError(`Muse 登录已失效 (HTTP ${response.status})，请在设置中重新登录`);
  }

  if (response.status === 403) {
    return {
      ok: false,
      statusCode: 403,
      vmId: "",
      vmState: "",
      rotated,
      cookies: mergedCookies,
      cookiesExp: mergedExp,
      message: "Muse 接口返回 403（可能为地区访问限制或风控拦截），请检查代理配置",
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      statusCode: response.status,
      vmId: "",
      vmState: "",
      rotated,
      cookies: mergedCookies,
      cookiesExp: mergedExp,
      message: `查询 Muse 会话失败 (HTTP ${response.status})`,
    };
  }

  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  let vmId = String(data.vm_id ?? "");
  let vmState = String(data.vm_state ?? "");
  const statusText = String(data.status ?? "");

  if (wakeVm && vmId && vmState.toUpperCase() !== "DISABLED") {
    try {
      const wakeSignal = options.signal
        ? AbortSignal.any([AbortSignal.timeout(20000), options.signal])
        : AbortSignal.timeout(20000);
      const wakeResp = await fetchWithProxy(
        `${museOrigin}/api/hatch/vm/wake`,
        {
          method: "POST",
          headers: {
            Cookie: buildCookieHeader(mergedCookies),
            Origin: museOrigin,
            Referer: museNewThreadUrl,
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": defaultUserAgent,
          },
          body: JSON.stringify({
            vm_id: vmId,
            retry_count: 0,
            connect_attempt_id: randomUUID(),
          }),
          redirect: "manual",
          signal: wakeSignal,
        },
        account.proxy,
      );
      const wakeCookies = parseSetCookieHeaders(wakeResp.headers);
      if (Object.keys(wakeCookies.cookies).length > 0) {
        rotated = true;
        Object.assign(mergedCookies, wakeCookies.cookies);
      }
      if (Object.keys(wakeCookies.cookiesExp).length > 0) {
        Object.assign(mergedExp, wakeCookies.cookiesExp);
      }
      if (vmState.toUpperCase() !== "RUNNING") {
        for (let attempt = 0; attempt < 3; attempt++) {
          await sleep(1500, options.signal);
          response = await callSession();
          if (response.ok) {
            const updated = (await response.json().catch(() => ({}))) as Record<string, unknown>;
            vmId = String(updated.vm_id ?? vmId);
            vmState = String(updated.vm_state ?? vmState);
            if (vmState.toUpperCase() === "RUNNING") break;
          }
        }
      }
      if (rotated && persist && account.id) {
        await museStore.mergeCookies(account.id, mergedCookies, mergedExp);
      }
    } catch {
      // 唤醒失败不覆盖已通过的 session 检查
    }
  }

  const isHealthy = statusText === "assigned";
  if (isHealthy && persist && account.id) {
    await museStore.markOk(account.id);
  }

  return {
    ok: isHealthy,
    statusCode: response.status,
    vmId,
    vmState: vmState || statusText || "OK",
    rotated,
    cookies: mergedCookies,
    cookiesExp: mergedExp,
    message: isHealthy
      ? `会话有效${vmState ? ` (VM: ${vmState})` : ""}`
      : `工作区暂未分配 (status=${statusText || response.status})，已保留最新 Cookie`,
  };
}

// ========================= Headless Worker Browser =========================

type HeadlessBrowserHandle = {
  proc: ReturnType<typeof Bun.spawn>;
  port: number;
  profileDir: string;
  browserWsUrl: string;
};

let workerBrowser: HeadlessBrowserHandle | null = null;
let workerLaunchPromise: Promise<HeadlessBrowserHandle> | null = null;

async function fetchCdpJson<T>(port: number, path: string, timeoutMs = 5000): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`CDP HTTP ${response.status} on ${path}`);
  return (await response.json()) as T;
}

async function waitForBrowserWsUrl(
  port: number,
  proc: ReturnType<typeof Bun.spawn>,
  timeoutMs = 20000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`浏览器进程提前退出 (code=${proc.exitCode})`);
    }
    try {
      const version = await fetchCdpJson<{ webSocketDebuggerUrl?: string }>(port, "/json/version", 2000);
      if (version.webSocketDebuggerUrl) return version.webSocketDebuggerUrl;
    } catch {
      // 等待浏览器 CDP 端口就绪
    }
    await sleep(250);
  }
  throw new Error("等待 Chromium CDP 调试端口就绪超时");
}

export function isHeadlessBrowserRunning(): boolean {
  return Boolean(workerBrowser && workerBrowser.proc.exitCode === null);
}

async function ensureHeadlessBrowser(): Promise<HeadlessBrowserHandle> {
  if (workerBrowser && workerBrowser.proc.exitCode === null) {
    try {
      const version = await fetchCdpJson<{ webSocketDebuggerUrl?: string }>(workerBrowser.port, "/json/version", 2500);
      if (version.webSocketDebuggerUrl) {
        workerBrowser.browserWsUrl = version.webSocketDebuggerUrl;
        return workerBrowser;
      }
    } catch {
      await closeHeadlessBrowser();
    }
  }

  if (workerLaunchPromise) return workerLaunchPromise;

  workerLaunchPromise = (async () => {
    const detected = await detectChromiumExecutable();
    if (!detected.path) {
      throw new Error("未检测到 Chrome / Edge 浏览器，请在「设置 → Muse 账号 → 运行配置」中填写浏览器可执行文件路径");
    }

    const port = await findFreePort();
    const profileDir = join(getMuseDataDir(), "profiles", "worker");
    await mkdir(profileDir, { recursive: true });

    const args = [
      detected.path,
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-sync",
      "--no-first-run",
      "--no-default-browser-check",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--window-size=1440,2400",
      `--remote-debugging-port=${port}`,
      "--remote-allow-origins=*",
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ];

    const proc = Bun.spawn(args, {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
    });

    try {
      const browserWsUrl = await waitForBrowserWsUrl(port, proc, 20000);
      const handle: HeadlessBrowserHandle = { proc, port, profileDir, browserWsUrl };
      workerBrowser = handle;
      void proc.exited.then(() => {
        if (workerBrowser === handle) workerBrowser = null;
      });
      return handle;
    } catch (error) {
      try { proc.kill(); } catch { /* ignore */ }
      throw error;
    }
  })();

  try {
    return await workerLaunchPromise;
  } finally {
    workerLaunchPromise = null;
  }
}

export async function closeHeadlessBrowser(): Promise<void> {
  const handle = workerBrowser;
  workerBrowser = null;
  if (!handle) return;
  try { handle.proc.kill(); } catch { /* ignore */ }
  await Promise.race([handle.proc.exited, sleep(3000)]).catch(() => {});
}

async function withAccountPage<T>(
  account: MuseAccountRecord,
  fn: (ctx: { page: MuseCdpClient; downloadDir: string }) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withTaskTab("muse:" + account.id, hold => openAccountWindow(account, hold), async ctx => {
    return fn(ctx);
  }, signal);
}

async function openAccountWindow<T>(
  account: MuseAccountRecord,
  fn: (ctx: { port: number; browserWsUrl: string; browserContextId?: string; downloadDir: string }) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const browser = await ensureHeadlessBrowser();
  const browserCdp = await new MuseCdpClient().connect(browser.browserWsUrl);
  let proxyRelay: MuseProxyRelay | null = null;
  let browserContextId = "";
  let targetId = "";
  let pageCdp: MuseCdpClient | null = null;
  const downloadDir = join(getMuseDataDir(), "downloads", `job_${randomBytes(6).toString("hex")}`);
  await mkdir(downloadDir, { recursive: true });

  try {
    const contextParams: Record<string, unknown> = { disposeOnDetach: true };
    if (account.proxy?.server) {
      proxyRelay = new MuseProxyRelay(account.proxy);
      const localProxy = await proxyRelay.start();
      contextParams.proxyServer = localProxy;
      contextParams.proxyBypassList = "<-loopback>";
    }

    const createdContext = await browserCdp.send("Target.createBrowserContext", contextParams);
    browserContextId = String(createdContext.browserContextId ?? "");
    if (!browserContextId) throw new Error("创建浏览器隔离上下文失败");

    const createdTarget = await browserCdp.send("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    });
    targetId = String(createdTarget.targetId ?? "");
    if (!targetId) throw new Error("创建浏览器页面目标失败");

    const pageWsUrl = `ws://127.0.0.1:${browser.port}/devtools/page/${targetId}`;
    pageCdp = await new MuseCdpClient().connect(pageWsUrl);
    await pageCdp.send("Network.enable");
    await pageCdp.send("Page.enable");
    await pageCdp.send("Runtime.enable");
    await pageCdp.send("DOM.enable");
    await pageCdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 2400,
      deviceScaleFactor: 2,
      mobile: false,
    }).catch(() => {});
    await browserCdp.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      browserContextId,
      downloadPath: downloadDir,
    }).catch(() => {});
    await pageCdp.send("Page.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: downloadDir,
    }).catch(() => {});

    // 注入账号 Cookie（兼容 __Host-* host-only 前缀规范）
    await injectCdpCookies(pageCdp, {
      cookies: account.cookies,
      cookiesExp: account.cookiesExp,
      origin: museOrigin,
      domain: ".muse.ai",
      httpOnlyNames: [museEssentialCookie, "hatch_vml"],
    });

    const result = await fn({ port: browser.port, browserWsUrl: browser.browserWsUrl, browserContextId, downloadDir });

    // 回收页面最新 Cookie（含真实过期时间）
    try {
      const harvested = await pageCdp.send("Network.getCookies", { urls: [`${museOrigin}/`] }, 8000);
      const list = Array.isArray(harvested.cookies) ? (harvested.cookies as Array<Record<string, unknown>>) : [];
      const nextCookies: Record<string, string> = {};
      const nextExp: Record<string, number> = {};
      for (const item of list) {
        const name = String(item.name ?? "");
        const value = String(item.value ?? "");
        if (!name || !value) continue;
        nextCookies[name] = value;
        const expires = Number(item.expires ?? 0);
        if (Number.isFinite(expires) && expires > 0) nextExp[name] = expires;
      }
      if (nextCookies[museEssentialCookie] && account.id) {
        await museStore.mergeCookies(account.id, nextCookies, nextExp);
      }
    } catch {
      // Cookie 回收失败不影响任务结果
    }

    return result;
  } finally {
    pageCdp?.close();
    if (targetId) {
      await browserCdp.send("Target.closeTarget", { targetId }, 5000).catch(() => {});
    }
    if (browserContextId) {
      await browserCdp.send("Target.disposeBrowserContext", { browserContextId }, 5000).catch(() => {});
    }
    browserCdp.close();
    if (proxyRelay) await proxyRelay.stop().catch(() => {});
    await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
  }
}

// 页面同时可能有侧栏搜索框和隐藏的自动测高 textarea。就绪、附件和草稿使用同一个可见输入区。
const museComposer = String.raw`(() => {
  const visible = el => el.getClientRects().length && !el.closest('[hidden],[inert],[aria-hidden=true],nav,aside,dialog,[role=dialog]') && getComputedStyle(el).visibility !== 'hidden';
  const editors = [...document.querySelectorAll('textarea')].filter(el => visible(el) && !el.readOnly);
  const editor = editors.find(el => el.closest('[data-testid=hatch-composer],[data-testid=hatch-composer-container],[class*=composer-wrapper]')) || (editors.length === 1 ? editors[0] : null);
  const scope = editor?.closest('form,[data-testid=hatch-composer],[data-testid=hatch-composer-container],[class*=composer-wrapper]') || document;
  const send = [...document.querySelectorAll('[data-testid=hatch-composer-send-button]')].find(visible)
    || [...scope.querySelectorAll('button')].find(el => visible(el) && /^(?:send|发送|發送|傳送|送出)/i.test(el.getAttribute('aria-label') || ''))
    || [...(editor?.closest('form')?.querySelectorAll('button[type=submit]') || [])].find(visible);
  return { editor, scope, send };
})()`;

async function waitForMuseReady(page: MuseCdpClient, timeoutMs = 90000, signal?: AbortSignal): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let loginHits = 0;
  let hydratedSince = 0;
  let retriedNav = false;
  let lastStage = "";
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const state = await page.js<{
      url: string;
      readyState: string;
      hasTextarea: boolean;
      textareaDisabled: boolean;
      hydration: string;
      connecting: boolean;
      connected: boolean;
      isLoginPage: boolean;
      title: string;
    }>(`(() => {
      const url = location.href;
      const { editor: ta } = ${museComposer};
      const shell = document.querySelector('[data-hatch-shell-hydration-state]');
      const hydration = shell ? shell.getAttribute('data-hatch-shell-hydration-state') || '' : 'hydrated';
      const bodyText = (document.body?.innerText || '').slice(0, 1200);
      const connecting = /connecting\\.\\.\\.|正在连接|連線中/i.test(bodyText);
      const connected = /已连接|已連線|\\bconnected\\b/i.test(bodyText)
        || Boolean(document.querySelector('[data-testid="hatch-composer-send-button"], button[aria-label*="语音"], button[aria-label*="voice" i]'));
      const isLoginPage =
        /\\/(login|signin|sign-in|auth|oauth)/i.test(location.pathname) ||
        (/登录或创建账户|continue with google|sign in|log in/i.test(bodyText) && !ta);
      return {
        url,
        readyState: document.readyState,
        hasTextarea: !!ta,
        textareaDisabled: ta ? !!ta.disabled : true,
        hydration,
        connecting,
        connected,
        isLoginPage,
        title: document.title || ''
      };
    })()`).catch(() => null);

    if (state) {
      const stage = state.url.startsWith("chrome-error:") ? "networkError" : state.isLoginPage ? "login" : !state.hasTextarea ? "editorMissing"
        : state.textareaDisabled ? "editorDisabled" : state.connecting ? "connecting" : state.hydration !== "hydrated" ? "loading" : "ready";
      if (stage !== lastStage) { console.info("[Muse 页面]", stage); lastStage = stage; }
      if (state.isLoginPage) {
        loginHits++;
        if (loginHits >= 3) {
          throw new MuseAuthError("页面已跳转至登录页，Cookie 已失效，请在设置中重新登录");
        }
      } else {
        loginHits = 0;
      }

      const isHydrated = !state.hydration || state.hydration === "hydrated";
      if (state.hasTextarea && !state.textareaDisabled && isHydrated && !state.connecting) {
        if (!hydratedSince) hydratedSince = Date.now();
        // Next.js 流式 SSR 与海外第三方脚本常使 readyState 长期停留在 interactive；
        // 优先等待 WebSocket 建立（已连接），或 readyState 完成且 hydrated 稳定 >= 2s，或 hydrated 兜底 >= 12s
        if (
          state.connected
          || (state.readyState === "complete" && Date.now() - hydratedSince >= 2000)
          || Date.now() - hydratedSince >= 12000
        ) {
          return;
        }
      } else {
        hydratedSince = 0;
      }

      // 若首次导航 35 秒后仍未完成 hydration 或停在错误/空白页，自动重新导航一次
      const elapsed = Date.now() - startedAt;
      if (
        !retriedNav
        && (state.url.startsWith("chrome-error://")
          || (elapsed > 35000 && (!isHydrated || !state.hasTextarea || state.url === "about:blank")))
      ) {
        retriedNav = true;
        await navigateMuseWorkspace(page, signal);
        await sleep(1500, signal);
        continue;
      }
    }

    await sleep(600, signal);
  }

  throw Object.assign(new Error("Muse 工作台未就绪，本次未提交。"), { code: "MEDIA_TASK_FAILED" });
}

async function navigateMuseWorkspace(page: MuseCdpClient, signal?: AbortSignal) {
  // 新标签默认置后，工作台首次初始化需要可见；仅导航阶段短暂占用前台。
  const result = await withForeground(page, () => page.send("Page.navigate", { url: museNewThreadUrl }, 25000), signal);
  if (result.errorText) console.warn("[Muse 页面]", String(result.errorText).match(/ERR_[A-Z_]+/)?.[0] ?? "navigationFailed");
}

async function openNewThread(page: MuseCdpClient, signal?: AbortSignal): Promise<void> {
  await navigateMuseWorkspace(page, signal);
  await waitForMuseReady(page, 90000, signal);
  // 稍作等待确保新会话 DOM 稳定
  await sleep(700, signal);
}

// ========================= Interactive Browser Login =========================

type ActiveLoginRuntime = {
  state: MuseInteractiveLoginState;
  browser: ControlledBrowserSession;
  profileDir: string;
  proxyRelay: MuseProxyRelay | null;
  proxyConfig: MuseProxyConfig | null;
  baselineSess: string;
  pollTimer: ReturnType<typeof setInterval> | null;
  capturing: boolean;
  stopped: boolean;
  lastSyncedAt: number;
  loginIdentity: string;
};

let activeLogin: ActiveLoginRuntime | null = null;
let lastLoginState: MuseInteractiveLoginState = {
  active: false,
  sessionId: "",
  status: "idle",
  mode: "add",
  targetAccountId: null,
  label: "",
  message: "",
  accountId: null,
  startedAt: 0,
  updatedAt: 0,
  loginUrl: museLoginUrl,
  currentUrl: "",
  prompt: null,
};

function updateLoginState(patch: Partial<MuseInteractiveLoginState>) {
  lastLoginState = {
    ...lastLoginState,
    ...patch,
    updatedAt: Date.now(),
  };
  if (activeLogin) {
    activeLogin.state = lastLoginState;
  }
}

async function cleanupLoginRuntime(runtime: ActiveLoginRuntime): Promise<void> {
  if (runtime.stopped) return;
  runtime.stopped = true;
  if (runtime.pollTimer) {
    clearInterval(runtime.pollTimer);
    runtime.pollTimer = null;
  }
  if (activeLogin === runtime) {
    activeLogin = null;
  }
  await runtime.browser.close().catch(() => {});
  if (runtime.proxyRelay) {
    await runtime.proxyRelay.stop().catch(() => {});
  }
  await rm(runtime.profileDir, { recursive: true, force: true }).catch(() => {});
}

async function refreshMuseLoginPrompt(runtime: ActiveLoginRuntime): Promise<void> {
  if (runtime.stopped) return;
  try {
    const pages = await runtime.browser.listPages();
    const activePage = pickActiveLoginPage(pages, "muse.ai");
    if (!activePage?.wsUrl) return;
    if (activePage.url && activePage.url !== lastLoginState.currentUrl) {
      updateLoginState({ currentUrl: activePage.url });
    }
    const pageCdp = await new MuseCdpClient().connect(activePage.wsUrl, 3000).catch(() => null);
    if (!pageCdp) return;
    try {
      const snapshot = await inspectLoginPrompt(pageCdp, "muse");
      if (snapshot.pageUrl || snapshot.ready) {
        // 登录表单里用户输入的邮箱/手机号是账号标识来源；只保存脱敏结果，不保存密码或验证码。
        const detected = snapshot.inputs.find(item => (item.kind === "email" || item.kind === "tel") && item.value.trim());
        if (detected) {
          const masked = maskedLogin(detected.value);
          if (masked) runtime.loginIdentity = masked;
        }
        updateLoginState({ prompt: snapshot });
      }
    } finally {
      pageCdp.close();
    }
  } catch {
    // 忽略页面跳转中的瞬时读取异常
  }
}

async function finalizeLoginCapture(runtime: ActiveLoginRuntime, force: boolean): Promise<boolean> {
  if (runtime.stopped || runtime.capturing) return false;
  runtime.capturing = true;
  try {
    const read = await runtime.browser.readDomainCookies(["muse.ai"], [`${museOrigin}/`]);
    const musePage = read.pages.find(page => page.url.startsWith(museOrigin));
    const currentPage = pickActiveLoginPage(read.pages, "muse.ai") ?? musePage ?? read.pages[0];
    const activeUrl = currentPage?.url ?? "";
    if (activeUrl && activeUrl !== lastLoginState.currentUrl) {
      updateLoginState({ currentUrl: activeUrl });
    }

    const cookies = read.cookies;
    const cookiesExp = read.cookiesExp;
    const currentSess = cookies[museEssentialCookie] ?? "";
    const isSessionMode = runtime.state.mode === "session";

    if (isSessionMode) {
      if (!currentSess) {
        await refreshMuseLoginPrompt(runtime);
        if (force) {
          updateLoginState({ message: "暂未检测到有效的 muse.ai 登录态（缺少 hatch_sess），请先在窗口内完成登录。" });
        }
        return false;
      }
      if (!force) {
        // 打开账号会话模式：保持窗口打开供用户查看与维护，每 8 秒静默同步一次最新 Cookie
        if (runtime.state.targetAccountId && Date.now() - runtime.lastSyncedAt >= 8000) {
          if (!runtime.lastSyncedAt) {
            const identity = await loginFromProfile(read.pages, "muse.ai");
            if (runtime.stopped) return false;
            if (identity) await museStore.updateAccount(runtime.state.targetAccountId, { loginAccount: identity });
          }
          await museStore.mergeCookies(runtime.state.targetAccountId, cookies, cookiesExp, {
            replaceAll: false,
            markOk: true,
          }).catch(() => {});
          runtime.lastSyncedAt = Date.now();
          updateLoginState({
            message: "已打开 Muse 账号会话（最新 Cookie 已同步），操作完成后点击「已完成，同步并关闭」或直接关闭窗口。",
          });
        }
        return false;
      }
    } else if (!currentSess || (!force && runtime.baselineSess && currentSess === runtime.baselineSess)) {
      await refreshMuseLoginPrompt(runtime);
      const isThirdPartyAuth = /auth\.meta\.com|facebook\.com|instagram\.com|accounts\.google\.com/i.test(activeUrl);
      if (force) {
        updateLoginState({ message: "暂未检测到新的 muse.ai 登录态（缺少 hatch_sess），请完成登录步骤。" });
      } else if (isThirdPartyAuth) {
        updateLoginState({ message: "正在第三方授权验证中，请按提示完成下一步，成功后将自动读取 Cookie…" });
      }
      return false;
    }

    // 等待回到 muse.ai 主站（工作台首页 https://muse.ai/ 或 /thread/...），排除 OAuth / 登录中转路径
    const museUrl = musePage?.url ?? "";
    let musePathname = "";
    try {
      musePathname = museUrl ? new URL(museUrl).pathname : "";
    } catch {
      musePathname = "";
    }
    const isAuthPath = /\/(login|signin|sign-in|auth|oauth|callback|oidc)/i.test(musePathname);
    if (!force && (!museUrl || isAuthPath)) {
      await refreshMuseLoginPrompt(runtime);
      updateLoginState({ message: "已检测到登录凭证，正在等待 Muse 工作台加载完成…" });
      return false;
    }

    // 若页面仍停留在未登录落地页（含邮箱/手机号输入框且无工作台输入框），则继续等待跳转
    if (!force && musePage?.wsUrl) {
      const pageCdp = await new MuseCdpClient().connect(musePage.wsUrl, 3000).catch(() => null);
      if (pageCdp) {
        try {
          const domState = await pageCdp
            .js<{ stillLoginLanding: boolean }>(
              `(() => {
                const vis = el => {
                  try {
                    const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                    return Boolean(r && r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden');
                  } catch { return false; }
                };
                const hasWorkspaceComposer = [...document.querySelectorAll('textarea,[contenteditable=true]')].some(vis);
                if (hasWorkspaceComposer) return { stillLoginLanding: false };
                const hasLoginInput = [...document.querySelectorAll('input')].filter(vis).some(el => {
                  const hint = ((el.placeholder || '') + ' ' + (el.name || '') + ' ' + (el.type || '')).toLowerCase();
                  return /phone|email|手机|邮箱|account/.test(hint);
                });
                const bodyText = (document.body?.innerText || '').slice(0, 800);
                return { stillLoginLanding: hasLoginInput && /登录或创建账户|sign in|log in/i.test(bodyText) };
              })()`,
              { timeoutMs: 3000 },
            )
            .catch(() => ({ stillLoginLanding: false }));
          if (domState.stillLoginLanding) {
            const snapshot = await inspectLoginPrompt(pageCdp, "muse");
            if (snapshot.pageUrl || snapshot.ready) updateLoginState({ prompt: snapshot });
            return false;
          }
        } finally {
          pageCdp.close();
        }
      }
    }

    updateLoginState({ status: "capturing", message: "检测到登录成功，正在自动读取完整 Cookie 并验证会话…" });
    if (!force) await sleep(1000);

    const latest = await runtime.browser.readDomainCookies(["muse.ai"], [`${museOrigin}/`]).catch(() => read);
    const finalCookies = Object.keys(latest.cookies).length >= Object.keys(cookies).length ? latest.cookies : cookies;
    const finalExp = { ...cookiesExp, ...latest.cookiesExp };

    let verifiedOk = false;
    try {
      const tempRecord: MuseAccountRecord = {
        id: "",
        label: runtime.state.label,
        cookies: finalCookies,
        cookiesExp: finalExp,
        expiryAnchor: Date.now() / 1000,
        enabled: true,
        status: "unknown",
        lastError: "",
        lastUsedAt: 0,
        lastCheckedAt: 0,
        createdAt: Date.now() / 1000,
        failCount: 0,
        totalCalls: 0,
        notes: "",
        proxy: runtime.proxyConfig,
        quota: null,
      };
      const session = await renewSessionHttp(tempRecord, { wakeVm: true, persist: false });
      Object.assign(finalCookies, session.cookies);
      Object.assign(finalExp, session.cookiesExp);
      verifiedOk = session.ok;
    } catch (error) {
      if (error instanceof MuseAuthError && !force) {
        updateLoginState({
          status: "waiting",
          message: "等待 Muse 账号完成登录验证中…",
        });
        return false;
      }
      verifiedOk = false;
    }

    let savedId = "";
    if ((runtime.state.mode === "relogin" || runtime.state.mode === "session") && runtime.state.targetAccountId) {
      const updated = await museStore.mergeCookies(runtime.state.targetAccountId, finalCookies, finalExp, {
        replaceAll: runtime.state.mode === "relogin",
        resetAnchor: true,
        markOk: verifiedOk,
      });
      savedId = updated?.id ?? runtime.state.targetAccountId;
    } else {
      const created = await museStore.addAccount({
        label: runtime.state.label || undefined,
        cookies: finalCookies,
        cookiesExp: finalExp,
        proxy: runtime.proxyConfig,
        status: verifiedOk ? "ok" : "unknown",
      });
      savedId = created.id;
    }

    const identity = (await loginFromProfile(await runtime.browser.listPages().catch(() => latest.pages), "muse.ai")) || runtime.loginIdentity;
    if (identity && savedId) await museStore.updateAccount(savedId, { loginAccount: identity });
    updateLoginState({
      active: false,
      status: "success",
      accountId: savedId,
      prompt: null,
      message:
        runtime.state.mode === "session"
          ? "已同步最新 Muse 账号会话并关闭窗口！"
          : runtime.state.mode === "relogin"
            ? "重新登录成功，账号 Cookie 已更新！"
            : "登录成功，Muse 账号已自动导入！",
    });
    await cleanupLoginRuntime(runtime);
    return true;
  } catch (error) {
    if (force) {
      updateLoginState({ message: `读取登录态失败：${error instanceof Error ? error.message : String(error)}` });
    }
    return false;
  } finally {
    runtime.capturing = false;
  }
}

export function getInteractiveLoginStatus(): MuseInteractiveLoginState {
  return { ...lastLoginState };
}

export async function focusInteractiveLoginWindow(): Promise<{ ok: boolean }> {
  if (!activeLogin || activeLogin.stopped) {
    throw Object.assign(new Error("当前没有活跃的 Muse 浏览器登录窗口"), { status: 400 });
  }
  const ok = await activeLogin.browser.focusWindow();
  return { ok };
}

export async function startInteractiveLogin(params: {
  label?: string;
  accountId?: string;
  mode?: "add" | "relogin" | "session";
  proxy?: unknown;
} = {}): Promise<MuseInteractiveLoginState> {
  if (activeLogin) {
    await cleanupLoginRuntime(activeLogin);
  }

  const desktop = await detectDesktopVisibility();
  const detected = await detectChromiumExecutable();
  if (!detected.path) {
    throw Object.assign(
      new Error("未找到本机 Chrome 或 Edge 浏览器，请在「运行配置」中手动填写浏览器路径，或点击「导入 Cookie」手动导入。"),
      { status: 400 },
    );
  }

  let mode: "add" | "relogin" | "session" = "add";
  let targetAccountId: string | null = null;
  let existingAccount: MuseAccountRecord | null = null;
  let label = params.label?.trim() ?? "";
  let proxyConfig = normalizeProxy(params.proxy);

  if (params.accountId) {
    existingAccount = await museStore.getAccount(params.accountId);
    if (!existingAccount) throw Object.assign(new Error("未找到指定的 Muse 账号"), { status: 404 });
    mode = params.mode === "session" ? "session" : "relogin";
    targetAccountId = existingAccount.id;
    label = label || existingAccount.label;
    if (!proxyConfig && existingAccount.proxy) proxyConfig = existingAccount.proxy;
  }

  const port = await findFreePort();
  const sessionId = `signin_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const profileDir = join(getMuseDataDir(), "profiles", sessionId);
  await mkdir(profileDir, { recursive: true });

  let proxyRelay: MuseProxyRelay | null = null;
  let localProxy = "";
  if (proxyConfig?.server) {
    proxyRelay = new MuseProxyRelay(proxyConfig);
    localProxy = await proxyRelay.start();
  }

  const targetUrl = mode === "session" ? museNewThreadUrl : museLoginUrl;
  // 重新登录需要看到登录表单，不能预先注入已登录 Cookie，否则会直接跳回工作台。
  const shouldPreloadCookies = Boolean(
    existingAccount
    && Object.keys(existingAccount.cookies).length > 0
    && mode === "session",
  );
  let browser: ControlledBrowserSession;
  try {
    browser = await openControlledBrowser({
      executablePath: detected.path,
      profileDir,
      port,
      startUrl: shouldPreloadCookies ? "about:blank" : targetUrl,
      proxyServer: localProxy || undefined,
      windowSize: "1220,840",
      headless: !desktop.visible,
    });
  } catch (error) {
    if (proxyRelay) await proxyRelay.stop().catch(() => {});
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  if (shouldPreloadCookies && existingAccount) {
    try {
      const pages = await browser.listPages();
      const first = pages[0];
      if (first?.wsUrl) {
        const pageCdp = await new MuseCdpClient().connect(first.wsUrl, 6000);
        try {
          await pageCdp.send("Network.enable");
          await injectCdpCookies(pageCdp, {
            cookies: existingAccount.cookies,
            cookiesExp: existingAccount.cookiesExp,
            origin: museOrigin,
            domain: ".muse.ai",
            httpOnlyNames: [museEssentialCookie, "hatch_vml"],
          });
          await pageCdp.send("Page.navigate", { url: targetUrl }, 15000).catch(() => {});
        } finally {
          pageCdp.close();
        }
      }
    } catch {
      // 预注入失败不影响用户打开会话或重新登录
    }
  }

  if (desktop.visible) {
    void browser.focusWindow();
  }

  const now = Date.now();
  const initialState: MuseInteractiveLoginState = {
    active: true,
    sessionId,
    status: "waiting",
    mode,
    targetAccountId,
    label,
    message:
      mode === "session"
        ? "已加载该账号 Cookie 并打开 Muse 会话页面，完成后点击「已完成，同步并关闭」（或直接关闭窗口）。"
        : desktop.visible
          ? "正在加载 muse.ai 登录页，您可在下方直接完成登录（或切换至弹出的 Chrome 窗口），成功后将自动读取 Cookie 并保存。"
          : "正在加载 muse.ai 登录表单，请直接在下方输入账号与验证码完成登录，成功后将自动读取 Cookie 并保存。",
    accountId: null,
    startedAt: now,
    updatedAt: now,
    loginUrl: targetUrl,
    currentUrl: targetUrl,
    prompt: null,
  };
  lastLoginState = initialState;

  const baselineSess = shouldPreloadCookies && existingAccount
    ? existingAccount.cookies[museEssentialCookie] ?? ""
    : "";

  const runtime: ActiveLoginRuntime = {
    state: initialState,
    browser,
    profileDir,
    proxyRelay,
    proxyConfig,
    baselineSess,
    pollTimer: null,
    capturing: false,
    stopped: false,
    lastSyncedAt: 0,
    loginIdentity: "",
  };
  activeLogin = runtime;

  browser.onExit(() => {
    if (runtime.stopped) return;
    if (lastLoginState.status === "waiting" || lastLoginState.status === "capturing") {
      if (runtime.state.mode === "session" && runtime.lastSyncedAt > 0) {
        updateLoginState({
          active: false,
          status: "success",
          accountId: runtime.state.targetAccountId,
          prompt: null,
          message: "Muse 账号会话窗口已关闭，最新登录态已自动同步。",
        });
      } else {
        updateLoginState({
          active: false,
          status: "cancelled",
          prompt: null,
          message: runtime.state.mode === "session" ? "Muse 账号会话窗口已关闭。" : "登录浏览器窗口已关闭，未检测到完成的 Muse 登录态。",
        });
      }
    }
    void cleanupLoginRuntime(runtime);
  });

  const maxDurationMs = 10 * 60 * 1000;
  runtime.pollTimer = setInterval(() => {
    if (runtime.stopped) return;
    if (Date.now() - runtime.state.startedAt > maxDurationMs) {
      updateLoginState({
        active: false,
        status: "error",
        message: "等待登录超时（10 分钟），已自动关闭登录窗口。",
        prompt: null,
      });
      void cleanupLoginRuntime(runtime);
      return;
    }
    void finalizeLoginCapture(runtime, false);
  }, 1000);

  // 立即探测一次初始表单
  void refreshMuseLoginPrompt(runtime);

  return { ...lastLoginState };
}

export async function submitInteractiveLoginStep(
  step: LoginPromptStepPayload,
): Promise<MuseInteractiveLoginState> {
  if (!activeLogin || activeLogin.stopped) {
    throw Object.assign(new Error("当前没有进行中的 Muse 登录会话，请重新点击登录"), { status: 400 });
  }
  const runtime = activeLogin;
  const promptInputs = lastLoginState.prompt?.inputs ?? [];
  for (const input of promptInputs) {
    if (input.kind !== "email" && input.kind !== "tel") continue;
    const value = step.values?.[input.id];
    if (!value) continue;
    const masked = maskedLogin(value);
    if (masked) runtime.loginIdentity = masked;
  }
  const pages = await runtime.browser.listPages();
  const activePage = pickActiveLoginPage(pages, "muse.ai");
  if (!activePage?.wsUrl) {
    throw Object.assign(new Error("登录页面仍在加载中，请稍候再试"), { status: 409 });
  }

  const pageCdp = await new MuseCdpClient().connect(activePage.wsUrl, 5000);
  try {
    await applyLoginPromptStep(pageCdp, "muse", step);
  } finally {
    pageCdp.close();
  }

  await sleep(1200);
  if (!runtime.stopped) {
    const captured = await finalizeLoginCapture(runtime, false);
    if (!captured && !runtime.stopped) {
      await refreshMuseLoginPrompt(runtime);
    }
  }
  return { ...lastLoginState };
}

export async function captureInteractiveLoginNow(): Promise<MuseInteractiveLoginState> {
  if (!activeLogin || activeLogin.stopped) {
    throw Object.assign(new Error("当前没有进行中的浏览器登录会话"), { status: 400 });
  }
  await finalizeLoginCapture(activeLogin, true);
  return { ...lastLoginState };
}

export async function cancelInteractiveLogin(): Promise<MuseInteractiveLoginState> {
  if (activeLogin) {
    updateLoginState({
      active: false,
      status: "cancelled",
      message: "已取消浏览器登录。",
      prompt: null,
    });
    await cleanupLoginRuntime(activeLogin);
  } else if (lastLoginState.active) {
    updateLoginState({ active: false, status: "cancelled", message: "已取消浏览器登录。", prompt: null });
  }
  return { ...lastLoginState };
}

// ========================= Quota Query =========================

// 只读取明确标为词元的数值，不把周使用率、额外积分、重置日期当作词元余额。
function tokenAmount(value?: string, unit?: string) {
  if (!value || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value)) return undefined;
  const count = Number(value.replaceAll(",", ""));
  if (!Number.isFinite(count)) return undefined;
  const multiplier = /^[亿億]$/.test(unit ?? "") ? 1e8 : /^[万萬]$/.test(unit ?? "") ? 1e4 : unit === "千" ? 1e3 : 1;
  const total = Math.round(count * multiplier);
  return total >= 0 && total <= Number.MAX_SAFE_INTEGER ? total : undefined;
}

function readTokenQuota(text: string) {
  const unit = "(亿|億|万|萬|千)?";
  const remaining = text.match(new RegExp(`(?:剩余词元|剩餘詞元|tokens? remaining|remaining tokens?)\\s*[:：]?\\s*([\\d,.]+)\\s*${unit}(?![\\d,.]|\\s*[%kmb])`, "i"))
    ?? text.match(new RegExp(`(?:^|\\s)([\\d,.]+)\\s*${unit}\\s*(?:tokens? (?:remaining|left)|剩余词元)`, "i"))
    ?? text.match(new RegExp(`(?:剩余|剩餘|remaining)\\s*[:：]?\\s*([\\d,.]+)\\s*${unit}\\s*(?:个)?\\s*(?:词元|詞元|tokens?)`, "i"));
  const total = text.match(new RegExp(`(?:总词元|詞元总额|total tokens?|token limit)\\s*[:：]?\\s*([\\d,.]+)\\s*${unit}(?![\\d,.]|\\s*[%kmb])`, "i"));
  const pair = text.match(new RegExp(`(?:已用词元|tokens? used|剩余词元|remaining tokens?)\\s*[:：]?\\s*([\\d,.]+)\\s*${unit}\\s*\\/\\s*([\\d,.]+)\\s*${unit}(?![\\d,.]|\\s*[%kmb])`, "i"));
  const current = tokenAmount(pair?.[1], pair?.[2]);
  const tokenTotal = tokenAmount(pair?.[3], pair?.[4]) ?? tokenAmount(total?.[1], total?.[2]);
  const left = pair && current != null && tokenTotal != null
    ? (/已用|used/i.test(pair[0]) ? tokenTotal - current : current) : tokenAmount(remaining?.[1], remaining?.[2]);
  const tokenRemaining = left != null && left >= 0 && (tokenTotal == null || left <= tokenTotal) ? left : undefined;
  return { tokenRemaining, tokenTotal };
}

function parseQuotaText(rawText: string): MuseQuotaInfo {
  const text = rawText.replace(/\r/g, "");
  let plan = "";
  const planMatch = text.match(/(?:Current plan|Plan|当前套餐|目前方案|套餐)\s*[:：]?\s*([A-Za-z0-9 +_-]{2,32})/i)
    ?? text.match(/\b(Free|Pro|Plus|Max|Team|Enterprise|Basic|Starter)\b/i)
    ?? text.match(/(免费版|免費版|专业版|專業版|团队版|團隊版|企业版|企業版|高级版|高級版|基础版|基礎版)/);
  if (planMatch?.[1]) plan = planMatch[1].trim();

  let weeklyUsedPct: number | null = null;
  let extraUsedPct: number | null = null;
  const pctMatches = [...text.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)].map(m => Number(m[1]));
  const weeklyBlock = text.match(/(?:Weekly|每[週周]|周限额|週限額|周额度|週額度)[\s\S]{0,120}?(\d{1,3}(?:\.\d+)?)\s*%/i);
  if (weeklyBlock?.[1]) weeklyUsedPct = Number(weeklyBlock[1]);
  else if (pctMatches.length > 0 && Number.isFinite(pctMatches[0])) weeklyUsedPct = pctMatches[0]!;

  const extraBlock = text.match(/(?:Extra|Bonus|额外|額外|加购|加購)[\s\S]{0,120}?(\d{1,3}(?:\.\d+)?)\s*%/i);
  if (extraBlock?.[1]) extraUsedPct = Number(extraBlock[1]);
  else if (pctMatches.length > 1 && Number.isFinite(pctMatches[1])) extraUsedPct = pctMatches[1]!;

  let weeklyReset = "";
  const resetMatch = text.match(/(?:Resets?\s+(?:in\s+)?|重置(?:时间|時間)?\s*[:：]?\s*)([^\n]{2,48})/i);
  if (resetMatch?.[1]) weeklyReset = resetMatch[1].trim();

  let extraLeft: number | null = null;
  const extraText = text.match(/(?:Extra|Bonus|额外|額外)[\s\S]{0,160}/i)?.[0] ?? "";
  const extraRemaining = extraText.match(/(?:剩余|剩餘|remaining|left)\s*[:：]?\s*([\d,.]+)\s*(亿|億|万|萬|千)?/i);
  const extraLeftValue = tokenAmount(extraRemaining?.[1], extraRemaining?.[2]);
  if (extraLeftValue != null) extraLeft = extraLeftValue;
  else {
    const leftMatch = extraText.match(/(\d+(?:\.\d+)?)\s*(?:credits?|left|剩余|剩餘)/i);
    if (leftMatch?.[1]) extraLeft = Number(leftMatch[1]);
  }

  let extraExpires = "";
  const expMatch = text.match(/(?:Expires?\s+(?:on\s+)?|到期(?:时间|時間)?\s*[:：]?\s*)([^\n]{2,48})/i);
  if (expMatch?.[1]) extraExpires = expMatch[1].trim();

  return {
    ...readTokenQuota(text),
    plan,
    weeklyReset,
    weeklyUsedPct,
    extraUsedPct,
    extraLeft,
    extraExpires,
    checkedAt: Date.now() / 1000,
  };
}

export async function queryAccountQuota(accountId: string, signal?: AbortSignal): Promise<MuseQuotaInfo> {
  const account = await museStore.getAccount(accountId);
  if (!account) throw Object.assign(new Error("未找到指定 Muse 账号"), { status: 404 });

  try {
    return await withAccountPage(
    account,
    async ({ page }) => {
      await openNewThread(page, signal);
      const { identity, usage } = await withForeground(page, () => readAccountPanel(page, "muse.ai", true, true), signal);
      if (identity && identity !== account.loginAccount) await museStore.updateAccount(account.id, { loginAccount: identity });
      const quota = parseQuotaText(usage);
      if (quota.tokenRemaining == null && quota.tokenTotal == null && quota.weeklyUsedPct == null && quota.extraUsedPct == null) {
        throw Object.assign(new Error("未能从 Muse 设置读取使用情况，请稍后重试"), { status: 502 });
      }
      await museStore.saveQuota(account.id, quota);
      await museStore.markOk(account.id);
      return quota;
    },
    signal,
  );
  } catch (error) {
    console.warn("[Muse 额度]", error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160));
    throw error;
  }
}

// ========================= Prompt Builders & Media Helpers =========================

const aspectRatioDescriptions: Record<string, string> = {
  "16:9": "横屏宽画幅 16:9（宽大于高）",
  "9:16": "竖屏长画幅 9:16（高大于宽）",
  "1:1": "正方形画幅 1:1",
  "4:3": "横向画幅 4:3（宽略大于高）",
  "3:4": "竖向画幅 3:4（高略大于宽）",
};

function buildImagePrompt(prompt: string, aspectRatio: string | undefined, refCount: number): string {
  const lines: string[] = [];
  if (refCount > 0) {
    const refs = Array.from({ length: refCount }, (_, i) => `[图${i + 1}]`).join("、");
    lines.push(`已上传 ${refCount} 张参考图（按上传顺序对应 ${refs}）。`);
    lines.push("请保持主体人物/画风一致，去除参考图中可能存在的任何水印、角标或文字。");
  }
  const ratio = aspectRatio?.trim();
  if (ratio) {
    const desc = aspectRatioDescriptions[ratio] ?? `${ratio} 画面比例`;
    lines.push(`请生成一张图片，严格按照 ${desc} 构图输出。`);
  } else {
    lines.push("请直接生成一张高质量图片。");
  }
  lines.push(`画面要求：${prompt.trim()}`);
  return lines.join("\n");
}

function buildVideoPrompt(params: {
  prompt: string;
  duration?: number;
  aspectRatio?: string;
  resolution?: string;
  extra?: string;
  imageCount: number;
  videoCount: number;
  audioCount: number;
}): string {
  const lines: string[] = [];
  const legendParts: string[] = [];
  if (params.imageCount > 0) {
    legendParts.push(`图片：${Array.from({ length: params.imageCount }, (_, i) => `[图${i + 1}]`).join("、")}`);
  }
  if (params.videoCount > 0) {
    legendParts.push(`视频：${Array.from({ length: params.videoCount }, (_, i) => `[视频${i + 1}]`).join("、")}`);
  }
  if (params.audioCount > 0) {
    legendParts.push(`音频：${Array.from({ length: params.audioCount }, (_, i) => `[音频${i + 1}]`).join("、")}`);
  }
  if (legendParts.length > 0) {
    lines.push(`已按顺序上传参考素材（${legendParts.join("；")}）。`);
  }
  const specs: string[] = [];
  if (params.duration && Number.isFinite(params.duration)) specs.push(`时长约 ${Math.round(params.duration)} 秒`);
  if (params.aspectRatio?.trim()) {
    const r = params.aspectRatio.trim();
    specs.push(`严格保持 ${aspectRatioDescriptions[r] ?? `${r} 比例`}`);
  }
  if (params.resolution?.trim()) specs.push(`分辨率 ${params.resolution.trim()}`);
  lines.push(`请直接生成一段视频${specs.length ? `（${specs.join("，")}）` : ""}。`);
  if (params.extra?.trim()) lines.push(params.extra.trim());
  lines.push(`视频内容：${params.prompt.trim()}`);
  return lines.join("\n");
}

function extensionFromMime(mimeType: string, fallback: string): string {
  const map: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
    "audio/ogg": "ogg",
    "audio/mp4": "m4a",
  };
  return map[mimeType.toLowerCase().split(";")[0]!.trim()] ?? fallback;
}

async function resolveMediaToBuffer(input: MuseMediaInput, signal?: AbortSignal): Promise<{ data: Uint8Array; mimeType: string; name?: string }> {
  if (input.type === "binary") {
    return { data: new Uint8Array(input.data), mimeType: input.mimeType || "application/octet-stream", name: input.name };
  }
  if (input.type === "base64") {
    const trimmed = input.data.trim();
    const match = trimmed.match(/^data:([^;]+);base64,(.+)$/i);
    if (match) {
      return {
        data: new Uint8Array(Buffer.from(match[2]!, "base64")),
        mimeType: match[1] || input.mimeType || "application/octet-stream",
        name: input.name,
      };
    }
    return {
      data: new Uint8Array(Buffer.from(trimmed, "base64")),
      mimeType: input.mimeType || "application/octet-stream",
      name: input.name,
    };
  }
  const response = await fetch(input.url, { signal });
  if (!response.ok) throw new Error(`下载参考素材失败 (HTTP ${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const mimeType = input.mimeType || response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
  return { data: bytes, mimeType, name: input.name };
}

// ACT: 用 64 位差分哈希识别缩放、重编码的参考图。额外比较平均颜色，避免把不同纯色图当成同一张。
type ReferenceHashes = { hashes: string[]; imageHashes: string[] };

async function uploadReferenceFiles(
  page: MuseCdpClient,
  downloadDir: string,
  items: Array<{ input: MuseMediaInput; kind: "image" | "video" | "audio" }>,
  signal?: AbortSignal,
): Promise<ReferenceHashes> {
  const uploadedHashes: ReferenceHashes = { hashes: [], imageHashes: [] };
  if (items.length === 0) return uploadedHashes;
  if (items.length > maxRefFiles) {
    throw new Error(`Muse 最多支持上传 ${maxRefFiles} 个参考素材（当前 ${items.length} 个）`);
  }

  const filePaths: string[] = [];
  let totalBytes = 0;

  for (let i = 0; i < items.length; i++) {
    signal?.throwIfAborted();
    const entry = items[i]!;
    let resolved = await resolveMediaToBuffer(entry.input, signal);
    if (resolved.data.byteLength > maxSingleRefBytes) {
      throw new Error(`第 ${i + 1} 个参考素材超过单文件 40 MB 上限`);
    }
    totalBytes += resolved.data.byteLength;
    if (totalBytes > maxTotalRefBytes) {
      throw new Error("所有参考素材总大小超过 100 MB 上限");
    }
    // 大 PNG 在 Muse 新会话里能显示缩略图却可能无法送达。仅压缩上传副本，保留尺寸、透明通道和原文件。
    if (entry.kind === "image" && resolved.mimeType === "image/png" && resolved.data.byteLength > 2 * 1024 * 1024) {
      const data = await new Bun.Image(resolved.data, { maxPixels: 48_000_000 }).webp({ quality: 94 }).bytes();
      if (data.byteLength < resolved.data.byteLength) resolved = { data, mimeType: "image/webp" };
    }
    const sha256 = createHash("sha256").update(resolved.data).digest("hex");
    uploadedHashes.hashes.push(sha256);
    if (entry.kind === "image") {
      const hash = await imageFingerprint(resolved.data).catch(() => null);
      if (hash) uploadedHashes.imageHashes.push(hash);
    }

    const fallbackExt = entry.kind === "video" ? "mp4" : entry.kind === "audio" ? "mp3" : "png";
    const ext = extensionFromMime(resolved.mimeType, fallbackExt);
    const filePath = join(downloadDir, `ref_${i + 1}_${randomBytes(3).toString("hex")}.${ext}`);
    await writeFile(filePath, resolved.data);
    filePaths.push(filePath);
  }

  // 查找 composer 内的 <input type="file">
  const fileInputResult = await page.send("Runtime.evaluate", {
    expression: `(() => {
      const { editor, scope } = ${museComposer};
      if (!editor) return null;
      const inputs = document.querySelectorAll('input[type="file"]');
      return scope.querySelector('input[type="file"]') || (inputs.length === 1 ? inputs[0] : null);
    })()`,
    returnByValue: false,
  });
  const objectId = (fileInputResult.result as { objectId?: string } | undefined)?.objectId;
  if (!objectId) {
    throw new Error("未在 Muse 输入框中找到文件上传控件，无法上传参考素材");
  }

  const inspectAttachments = () => page.js<{ count: number; busy: boolean; failed: boolean; removes: number; previews: number; formFound: boolean }>(`(() => {
    const { editor } = ${museComposer};
    if (!editor) return { count: 0, busy: false, failed: false, removes: 0, previews: 0, formFound: false };
    const visible = el => el.getClientRects().length && !el.closest('[hidden],[aria-hidden=true]') && getComputedStyle(el).visibility !== 'hidden';
    // Muse 的 composer 没有固定 form/testid 容器；以可见编辑区为锚，排除聊天消息、侧栏和弹窗。
    const outside = el => Boolean(el.closest('article,[data-message-author-role],[data-message-role],.hatch-chat-groupable-bubble,[data-testid*=message-list],dialog,aside,nav'));
    const removes = [...document.querySelectorAll('button[aria-label]')].filter(btn => visible(btn) && !outside(btn) && /移除附件|删除附件|取消附件|remove attachment|clear attachment|^移除$|^删除$/i.test((btn.getAttribute('aria-label') || '').trim()));
    const previews = [...document.querySelectorAll('img,video')].filter(el => {
      const r = el.getBoundingClientRect();
      if (!visible(el) || outside(el) || r.width < 24 || r.height < 24) return false;
      if (el.tagName === 'VIDEO') return true;
      const src = el.currentSrc || el.src || '';
      return el.complete && el.naturalWidth > 0 && !src.toLowerCase().startsWith('data:image/svg');
    });
    const scope = editor.parentElement?.parentElement?.parentElement?.parentElement || document.body;
    const busy = [...scope.querySelectorAll('[aria-busy=true],[data-uploading=true],[class*="uploading"],[class*="upload-progress"],[data-testid*="upload-progress"],[role=progressbar]')].filter(el => visible(el) && !outside(el) && (/upload|上传|attach|附件/i.test([el.getAttribute('aria-label'), el.getAttribute('data-testid'), String(el.className || '')].join(' ')) || el.getAttribute('aria-busy') === 'true' || el.getAttribute('data-uploading') === 'true'));
    const failed = [...scope.querySelectorAll('[role=alert],[data-testid*=error],[data-testid*=retry]')].filter(el => visible(el) && !outside(el)).some(el => /上传|附件|图片|upload|attachment|image|失败|failed|retry/i.test((el.innerText || '') + ' ' + (el.getAttribute('data-testid') || '')));
    return { count: Math.max(removes.length, previews.length), busy: busy.length > 0, failed, removes: removes.length, previews: previews.length, formFound: true };
  })()`);
  const before = await inspectAttachments();
  const rejectUpload = (last: unknown) => {
    console.warn("[Muse 上传]", JSON.stringify({ before, last, expected: filePaths.length }));
    return Object.assign(new Error("Muse 参考图上传未确认，本次未提交"), { code: "MEDIA_TASK_FAILED" });
  };
  if (before.failed) throw rejectUpload(before);
  await page.send("DOM.setFileInputFiles", { objectId, files: filePaths });
  const deadline = Date.now() + 30000;
  let stable = 0;
  let last: unknown = before;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const state = await inspectAttachments();
    last = state;
    if (state.failed) break;
    if (!state.busy && state.count === before.count + filePaths.length) {
      if (++stable >= 3) return uploadedHashes;
    } else stable = 0;
    await sleep(450, signal);
  }
  throw rejectUpload(last);
}

async function sendPromptOnPage(page: MuseCdpClient, prompt: string, signal?: AbortSignal) {
  const draft = prompt.replace(/\r\n?/g, "\n").trim();
  const promptJson = JSON.stringify(draft);
  // 缩略图出现不代表附件已上传。等待受控输入与发送按钮一起稳定，不重复点击。
  const deadline = Date.now() + 30000;
  let writes = 0;
  let ready = false;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const turn = ready ? await captureTurn(page, draft) : undefined;
    signal?.throwIfAborted();
    const state: "wait" | "write" | "ready" | "sent" | "conflict" = await page.js(`(() => {
      const { editor, send, scope } = ${museComposer};
      if (!editor || editor.disabled || location.origin !== ${JSON.stringify(museOrigin)}) return 'wait';
      if (!editor.value.trim()) {
        editor.focus();
        editor.select();
        return document.activeElement === editor ? 'write' : 'wait';
      }
      if (editor.value.trim() !== ${promptJson}) return 'conflict';
      if (!send || send.disabled || send.getAttribute('aria-disabled') === 'true' || send.closest('[inert]')) return 'wait';
      const uploading = scope.querySelectorAll('[data-uploading=true],[data-testid*=upload-progress],[class*=upload-progress]');
      if ([...uploading].some(el => el.getClientRects().length && el.getAttribute('aria-valuenow') !== '100')) return 'wait';
      if (!${ready}) return 'ready';
      send.click();
      return 'sent';
    })()`);
    if (state === "sent" && turn) return turn;
    if (state === "conflict") break;
    if (state === "write" && writes < 2) {
      writes++;
      await page.send("Input.insertText", { text: draft });
    }
    ready = state === "ready";
    await sleep(350, signal);
  }
  throw Object.assign(new Error("Muse 草稿或发送按钮未就绪，本次未提交"), { code: "MEDIA_TASK_FAILED" });
}

// 只读取本轮界面实际提供的文件地址，保留浏览器的同源和跨域限制。
async function fetchMediaBytesInPage(page: MuseCdpClient, url: string, timeoutMs: number) {
  const base64 = await page.js<string | null>(`(async () => {
    const response = await fetch(${JSON.stringify(url)}, { cache: 'no-store', signal: AbortSignal.timeout(${timeoutMs}) });
    if (response.status !== 200 || response.headers.has('content-range')) return null;
    const blob = await response.blob();
    if (!blob.size) return null;
    return new Promise(resolve => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result.split(',')[1] : null);
      reader.readAsDataURL(blob);
    });
  })()`, { awaitPromise: true, timeoutMs }).catch(() => null);
  return base64 ? Buffer.from(base64, "base64") : null;
}

export function readMuseImageDimensions(bytes: Uint8Array): { width: number; height: number } {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (buf.length > 24 && buf.toString("ascii", 1, 4) === "PNG") {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf.length > 10 && buf.toString("ascii", 0, 3) === "GIF") {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (buf.length > 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
      const chunk = buf.toString("ascii", 12, 16);
      if (chunk === "VP8X") {
        const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
        const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
        return { width: w, height: h };
      }
      if (chunk === "VP8 " && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === "VP8L" && buf.length >= 25) {
        const bits = buf.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buf[offset + 1]!;
        const length = buf.readUInt16BE(offset + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
        }
        if (length < 2) break;
        offset += 2 + length;
      }
    }
  } catch {
    // ignore malformed headers
  }
  return { width: 0, height: 0 };
}

type Reply = NonNullable<Awaited<ReturnType<typeof inspectReply>>>;

async function downloadAttachment(page: MuseCdpClient, directory: string, reply: Reply, index: number, signal?: AbortSignal) {
  return withNativeDownload(page, directory, async () => {
    signal?.throwIfAborted();
    const before = new Set(await readdir(directory));
    if (!await withForeground(page, () => reply.download(index), signal)) return null;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      await sleep(450, signal);
      const names = (await readdir(directory)).filter(name => !before.has(name) && !/\.(crdownload|tmp|part)$/i.test(name));
      if (names.length > 1) return null;
      if (!names.length) continue;
      const path = join(directory, names[0]);
      const info = await stat(path);
      if (!info.isFile() || !info.size) continue;
      if (info.size > 100 * 1024 * 1024) return null;
      await sleep(300, signal);
      if ((await stat(path)).size !== info.size) continue;
      const bytes = await readFile(path, { signal });
      if (bytes.byteLength === info.size) return bytes;
    }
    return null;
  });
}

async function decodeOriginalImage(data: Uint8Array, ratio?: string) {
  const image = new Bun.Image(data, { maxPixels: 48_000_000 });
  const { format } = await image.metadata();
  // 读取解码后按 EXIF 方向生成的 PNG 尺寸。只返回原始文件，防止截断文件凭头部信息通过。
  const { width, height } = readMuseImageDimensions(await image.png({ compressionLevel: 1 }).bytes());
  // ACT: Muse 图片只提供自动尺寸。以长边 1024、短边 512 为成品下限，允许生成器对齐像素块。
  if (Math.max(width, height) < 1024 || Math.min(width, height) < 512) return null;
  const match = ratio?.trim().match(/^(\d+)\s*:\s*(\d+)$/);
  if (match && Math.abs((width * Number(match[2])) / (height * Number(match[1])) - 1) > 0.05) return null;
  return `image/${format}`;
}

const receiptSchema = z.strictObject({
  browserResult: z.literal("muse"),
  accepted: z.boolean().optional(),
  replyId: z.string().regex(/^[\w:-]{1,160}$/).optional(),
  accountId: z.string().regex(/^muse_[a-f0-9]{10}$/),
  path: z.string().regex(threadPath),
  kind: z.enum(["image", "video"]),
  promptHash: z.string().regex(/^[a-f0-9]{64}$/),
  userCount: z.int().min(0).max(10000),
  hashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(maxRefFiles),
  imageHashes: z.array(z.string().regex(imageFingerprintPattern)).max(maxRefFiles),
  aspectRatio: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4"]).nullable(),
  duration: z.literal([5, 6, 8, 10]).nullable(),
  resolution: z.enum(["720p", "1080p"]).nullable(),
}).refine(value => value.imageHashes.length <= value.hashes.length &&
  (value.kind === "video" || (value.duration === null && value.resolution === null)));

function parseReceipt(data: unknown) {
  const result = receiptSchema.safeParse(data);
  if (!result.success) throw new Error("Muse 任务回执无效，无法定位原会话");
  return result.data;
}

async function waitForGeneratedMedia(
  page: MuseCdpClient,
  turn: Awaited<ReturnType<typeof captureTurn>>,
  kind: "image" | "video",
  uploadedHashes: ReferenceHashes,
  downloadDir: string,
  params: Omit<MuseGenerateVideoParams, "prompt">,
  accountId: string,
): Promise<MuseGeneratedAsset> {
  const { onProgress, aspectRatio, duration, resolution } = params;
  const signal = params.signal;
  const resuming = !!turn.path;
  let recorded = resuming;
  let acknowledged = "accepted" in uploadedHashes && uploadedHashes.accepted === true;
  let savedKey = "";
  let previousReason = "";
  const sentAt = Date.now();
  let nextAttempt = 0;

  const validate = async (data: Uint8Array | null): Promise<MuseGeneratedAsset | null> => {
    signal?.throwIfAborted();
    if (!data?.byteLength) return null;
    if (uploadedHashes.hashes.includes(createHash("sha256").update(data).digest("hex"))) return null;
    try {
      let mimeType: string | null;
      if (kind === "video") {
        await validateVideo(data, { duration, ratio: aspectRatio, resolution, signal });
        const header = Buffer.from(data.buffer, data.byteOffset, Math.min(12, data.byteLength));
        mimeType = header.toString("hex", 0, 4) === "1a45dfa3" ? "video/webm"
          : header.toString("ascii", 8, 12) === "qt  " ? "video/quicktime" : "video/mp4";
      } else {
        mimeType = await decodeOriginalImage(data, aspectRatio);
        if (mimeType && uploadedHashes.imageHashes.length) {
          const hash = await imageFingerprint(data);
          if (uploadedHashes.imageHashes.some(reference => nearlySameImage(hash, reference))) { console.warn("[Muse 校验]", "与参考图几乎相同"); return null; }
        }
      }
      signal?.throwIfAborted();
      if (!mimeType) console.warn("[Muse 校验]", kind, "尺寸或比例不符合", data.byteLength);
      return mimeType ? { mediaType: kind, type: "binary", data, mimeType } : null;
    } catch (error) {
      signal?.throwIfAborted();
      console.warn("[Muse 校验]", kind, error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120));
      onProgress?.({ stage: "downloading", step: "validationRejected", message: "候选媒体校验未通过，正在核对本轮其他附件…" });
      return null;
    }
  };

  const retrieve = async (reply: Reply) => {
    const seen = new Set<string>();
    const trySources = async (sources: { urls: string[]; downloads: number }) => {
      for (let i = 0; i < sources.downloads; i++) {
        signal?.throwIfAborted();
        const bytes = await downloadAttachment(page, downloadDir, reply, i, signal).catch(() => null);
        console.info("[Muse 取回]", "download", i, bytes?.byteLength ?? 0);
        const asset = await validate(bytes);
        if (asset) return asset;
      }
      for (const url of sources.urls) {
        signal?.throwIfAborted();
        if (seen.has(url)) continue;
        seen.add(url);
        const bytes = await fetchMediaBytesInPage(page, url, 45000);
        console.info("[Muse 取回]", "url", url.slice(0, 24), bytes?.byteLength ?? 0);
        const asset = await validate(bytes);
        if (asset) return asset;
      }
      return null;
    };
    const direct = await trySources(reply.snapshot);
    if (direct) return direct;
    for (let i = 0; i < reply.snapshot.cards; i++) {
      signal?.throwIfAborted();
      try {
        const sources = await withForeground(page, () => reply.open(i), signal);
        console.info("[Muse 取回]", "open", i, sources ? `urls=${sources.urls.length} downloads=${sources.downloads}` : "null");
        if (!sources) continue;
        const asset = await trySources(sources);
        if (asset) return asset;
      } finally {
        await withForeground(page, () => reply.closeModal(), signal);
      }
    }
    return null;
  };

  // 生成等待不设时长上限，直到取得成品、平台明确失败或主动取消。
  while (true) {
    signal?.throwIfAborted();
    if (!page.isOpen) throw new Error("Muse 页面连接已断开，未取得完整生成结果");
    const reply = await inspectReply(page, turn, kind).catch(() => null);
    if (!reply && !recorded && Date.now() - sentAt >= 90000) throw new Error("Muse 未确认本轮消息，未重复提交");
    const reason = reply?.snapshot.reason || "replyUnavailable";
    if (reason !== previousReason) {
      onProgress?.({ stage: acknowledged ? "generating" : "submitting", step: reason, message: "正在核对 Muse 本轮消息与附件…" });
      previousReason = reason;
    }
    if (reply) {
      try {
        const { status, percent, urls, downloads, cards, path, matched } = reply.snapshot;
        if (!recorded && status !== "login" && !(matched && path) && Date.now() - sentAt >= 90000) {
          throw new Error("Muse 未确认本轮消息，未重复提交");
        }
        if (status === "login") throw new MuseAuthError("Muse 登录已失效");
        const confirmed = matched && !!path && (status === "queued" || status === "generating" || (status === "ready" && !!(urls.length || downloads || cards)));
        const accepted = acknowledged || confirmed;
        const key = [path, turn.replyId, accepted].join("|");
        if (matched && path && savedKey !== key && status !== "quota" && status !== "busy" && status !== "failed") {
          await params.saveReceipt?.(parseReceipt({
            browserResult: "muse", accountId, path, kind, accepted, ...(turn.replyId ? { replyId: turn.replyId } : {}), userCount: turn.userCount, promptHash: turn.promptHash,
            hashes: uploadedHashes.hashes, imageHashes: uploadedHashes.imageHashes,
            aspectRatio: aspectRatio?.trim() || null, duration: duration ?? null, resolution: resolution?.trim() || null,
          }));
          savedKey = key;
          recorded = true;
        }
        if (status === "quota") throw new MuseQuotaError("Muse 账号额度不足");
        if (status === "busy") throw new MuseServiceBusyError("Muse 服务繁忙");
        if (status === "failed") throw Object.assign(new Error("Muse 拒绝生成该内容"), { code: "MEDIA_TASK_FAILED" });
        if (!acknowledged && recorded && confirmed) {
          acknowledged = true;
          onProgress?.({ stage: "queued", percent: 26, step: "sent", message: "Muse 已收到本轮指令" });
        }
        if (status === "ready" && (urls.length || downloads || cards) && Date.now() >= nextAttempt) {
          onProgress?.({ stage: "downloading", percent: 94, exact: true, message: "正在获取 Muse 本轮成品…" });
          const asset = await retrieve(reply);
          if (asset) return asset;
          // 允许同一地址从占位文件变成成品，也允许原回复补充新的下载入口。绝不重新发送。
          nextAttempt = Date.now() + 8000;
        } else if (!recorded || status === "waiting" || status === "sending") {
          onProgress?.(acknowledged ? { stage: "generating", message: "正在核对 Muse 本轮生成结果…" }
            : { stage: "submitting", percent: 22, message: resuming ? "正在核对 Muse 原会话…" : "正在等待 Muse 确认接收…" });
        } else if (status === "generating") {
          onProgress?.({ stage: "generating", percent: percent == null ? undefined : Math.min(96, percent), exact: percent != null, message: "Muse 生成中" });
        } else if (status === "ready") {
          onProgress?.({ stage: "downloading", message: "正在等待 Muse 本轮成品…" });
        } else {
          onProgress?.({ stage: "queued", message: "Muse 正在排队中…" });
        }
      } finally {
        await reply.release();
      }
    }
    await sleep(2000, signal);
  }
}

async function runWithFailover(
  kind: "image" | "video",
  execute: (account: MuseAccountRecord) => Promise<MuseGeneratedAsset>,
  signal?: AbortSignal,
  onProgress?: (progress: ProviderProgress) => void,
): Promise<MuseGeneratedAsset> {
  const excluded = new Set<string>();
  const maxAttempts = 1;
  let lastError: unknown = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal?.throwIfAborted();
    onProgress?.({
      stage: "queued",
      percent: 8,
      message: attempt > 0 ? "正在切换可用 Muse 账号重试…" : "正在排队分配 Muse 账号…",
    });
    const { account, release } = await museStore.acquireForTask(excluded, signal);
    excluded.add(account.id);
    onProgress?.({ stage: "preparing", step: `slot:${account.id.slice(-6)}`, message: "已分配 Muse 任务窗口" });

    try {
      const asset = await execute(account);
      await museStore.markOk(account.id, { incrementCalls: true });
      return asset;
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      console.warn("[Muse 任务]", message.slice(0, 140));
      if (error instanceof MuseAuthError) {
        await museStore.markError(account.id, message, { permanentAuth: true });
        continue;
      }
      if (error instanceof MuseQuotaError) {
        await museStore.markError(account.id, message, { permanentAuth: true });
        continue;
      }
      if (error instanceof MuseServiceBusyError) {
        await museStore.markError(account.id, message, { permanentAuth: false });
        continue;
      }
      // 上传、下载和媒体校验错误仅影响本次任务。
      throw error;
    } finally {
      release();
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`Muse ${kind === "video" ? "生视频" : "生图"}失败`);
}

export async function generateMuseImage(params: MuseGenerateImageParams): Promise<MuseGeneratedAsset[]> {
  const images = params.images ?? [];
  const fullPrompt = buildImagePrompt(params.prompt, params.aspectRatio, images.length);

  const asset = await runWithFailover(
    "image",
    account =>
      withAccountPage(
        account,
        async ({ page, downloadDir }) => {
          params.onProgress?.({ stage: "submitting", percent: 12, message: "正在连接 Muse 工作台…" });
          await openNewThread(page, params.signal);
          const { turn, uploadedHashes } = await withForeground(page, async () => {
            if (!maskedLogin(account.loginAccount ?? "")) {
              const identity = await visibleLogin(page, "muse.ai");
              if (identity) await museStore.updateAccount(account.id, { loginAccount: identity });
            }
            const refItems = images.map(input => ({ input, kind: "image" as const }));
            if (refItems.length) params.onProgress?.({ stage: "preparing", percent: 18, message: `正在上传 ${refItems.length} 张参考图…` });
            const uploadedHashes = await uploadReferenceFiles(page, downloadDir, refItems, params.signal);
            params.onProgress?.({ stage: "submitting", percent: 22, message: "正在提交生图指令…" });
            const turn = await sendPromptOnPage(page, fullPrompt, params.signal);
            return { turn, uploadedHashes };
          }, params.signal);
          params.onProgress?.({ stage: "submitting", percent: 24, step: "awaitingReceipt", message: "正在确认 Muse 本轮回执…" });
          return waitForGeneratedMedia(page, turn, "image", uploadedHashes, downloadDir, params, account.id);
        },
        params.signal,
      ),
    params.signal,
    params.onProgress,
  );
  return [asset];
}

export async function generateMuseVideo(params: MuseGenerateVideoParams): Promise<MuseGeneratedAsset[]> {
  const images = params.images ?? [];
  const videos = params.videos ?? [];
  const audios = params.audios ?? [];
  const fullPrompt = buildVideoPrompt({
    prompt: params.prompt,
    duration: params.duration,
    aspectRatio: params.aspectRatio,
    resolution: params.resolution,
    extra: params.extra,
    imageCount: images.length,
    videoCount: videos.length,
    audioCount: audios.length,
  });

  const asset = await runWithFailover(
    "video",
    account =>
      withAccountPage(
        account,
        async ({ page, downloadDir }) => {
          params.onProgress?.({ stage: "submitting", percent: 12, message: "正在连接 Muse 工作台…" });
          await openNewThread(page, params.signal);
          const { turn, uploadedHashes } = await withForeground(page, async () => {
            if (!maskedLogin(account.loginAccount ?? "")) {
              const identity = await visibleLogin(page, "muse.ai");
              if (identity) await museStore.updateAccount(account.id, { loginAccount: identity });
            }
            const refItems = [
              ...images.map(input => ({ input, kind: "image" as const })),
              ...videos.map(input => ({ input, kind: "video" as const })),
              ...audios.map(input => ({ input, kind: "audio" as const })),
            ];
            if (refItems.length) params.onProgress?.({ stage: "preparing", percent: 18, message: `正在上传 ${refItems.length} 个参考素材…` });
            const uploadedHashes = await uploadReferenceFiles(page, downloadDir, refItems, params.signal);
            params.onProgress?.({ stage: "submitting", percent: 22, message: "正在提交视频生成指令…" });
            const turn = await sendPromptOnPage(page, fullPrompt, params.signal);
            return { turn, uploadedHashes };
          }, params.signal);
          params.onProgress?.({ stage: "submitting", percent: 24, step: "awaitingReceipt", message: "正在确认 Muse 本轮回执…" });
          return waitForGeneratedMedia(page, turn, "video", uploadedHashes, downloadDir, params, account.id);
        },
        params.signal,
      ),
    params.signal,
    params.onProgress,
  );
  return [asset];
}

export async function resumeMuseResult(data: import("@super-agent-tv/providers").ProviderTaskData, signal?: AbortSignal, onProgress?: (progress: ProviderProgress) => void, saveReceipt?: MuseGenerateVideoParams["saveReceipt"]): Promise<MuseGeneratedAsset[]> {
  const saved = parseReceipt(data);
  const { account, release } = await museStore.acquireForTask(new Set(), signal, saved.accountId);
  try {
    return await withAccountPage(account, async ({ page, downloadDir }) => {
      signal?.throwIfAborted();
      await withForeground(page, () => page.send("Page.navigate", { url: museOrigin + saved.path }, 25000), signal);
      onProgress?.({ stage: "downloading", step: "recheck", message: "正在取回原 Muse 会话的成品…" });
      const turn = { path: saved.path, replyId: saved.replyId, promptHash: saved.promptHash, userCount: saved.userCount };
      return [await waitForGeneratedMedia(page, turn, saved.kind, saved, downloadDir, {
        signal, onProgress, saveReceipt, aspectRatio: saved.aspectRatio ?? undefined, duration: saved.duration ?? undefined,
        resolution: saved.resolution ?? undefined,
      }, saved.accountId)];
    }, signal);
  } finally { release(); }
}
