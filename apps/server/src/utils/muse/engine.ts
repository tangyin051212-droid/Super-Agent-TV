import { imageFingerprint, imageFingerprintPattern, nearlySameImage } from "@/utils/media/imageFingerprint";
import { validateVideo } from "@/utils/media/validateVideo";
import { captureTurn, inspectReply, threadPath } from "./reply";
import { MuseQuotaError } from "./quota";
import { maxMuseAudioBytes, maxMuseVideoSeconds, maxRefFiles, maxVideoImages, MuseReferenceError, readReferenceSeconds, validateMuseCounts } from "./references";
import { z } from "zod";
import { withTaskTab, withNativeDownload, withForeground } from "@/utils/media/taskTabs";
import { applyConsistentHeadlessUserAgent } from "@/utils/media/browserHeadless";
import { ensureEnglishPrompt } from "@/utils/media/promptEnglish";
import { visibleLogin, loginFromProfile, readAccountPanel, cacheAvatar, cleanSubscriptionLabel, hasMojibakeText, repairMojibakeText } from "@/utils/media/loginIdentity";
import {
  accountErrorNotice,
  accountReadNotice,
  classifyAccountError,
  type AccountReadStatus,
} from "@/utils/media/errorNotice";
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
import { resolveLiveProxy } from "@/utils/chatgpt/apiClient";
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

// 本机直连 muse.ai 常被网络阻断（ECONNRESET），当账号未显式配置代理时自动使用系统/本地可用代理，
// 保证后台无头生成、会话归档与 5 小时额度复查均能正常连通，不弹任何窗口。
let cachedSystemProxy: { value: MuseProxyConfig | null; expiresAt: number } | null = null;
async function resolveEffectiveMuseProxy(accountProxy?: MuseProxyConfig | null): Promise<MuseProxyConfig | null> {
  if (accountProxy?.server) return accountProxy;
  if (cachedSystemProxy && cachedSystemProxy.expiresAt > Date.now()) return cachedSystemProxy.value;
  const live = await resolveLiveProxy().catch(() => "");
  const value: MuseProxyConfig | null = live ? { server: live, username: "", password: "" } : null;
  cachedSystemProxy = { value, expiresAt: Date.now() + 2 * 60 * 1000 };
  return value;
}
const defaultUserAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

const maxImageRefs = 10;
const videoRatios = z.enum(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]);
const videoDuration = z.int().min(4).max(30);
const maxSingleImageBytes = 40 * 1024 * 1024;
const maxTotalImageBytes = 100 * 1024 * 1024;

export class MuseAuthError extends Error {
  readonly status = 401;
  readonly code = "AUTH_EXPIRED";
  constructor(message: string) {
    super(message);
    this.name = "MuseAuthError";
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

  const applySetCookies = (headers: Headers) => {
    const { cookies, cookiesExp } = parseSetCookieHeaders(headers);
    for (const [name, value] of Object.entries(cookies)) {
      rotated = true;
      mergedCookies[name] = value;
      if (cookiesExp[name]) mergedExp[name] = cookiesExp[name];
      else delete mergedExp[name];
    }
  };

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
      await resolveEffectiveMuseProxy(account.proxy),
    );
    applySetCookies(response.headers);
    return response;
  };

  let response = await callSession();
  if (rotated && persist && account.id) {
    await museStore.mergeCookies(account.id, mergedCookies, mergedExp);
  }

  const location = response.headers.get("location");
  const redirect = location && URL.canParse(location, museOrigin) ? new URL(location, museOrigin) : null;
  const loginRedirect = response.status >= 300 && response.status < 400 && redirect?.origin === museOrigin
    && /^\/(?:login|signin|sign-in|auth|oauth)(?:\/|$)/i.test(redirect.pathname);
  if (response.status === 401 || loginRedirect) {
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
        await resolveEffectiveMuseProxy(account.proxy),
      );
      applySetCookies(wakeResp.headers);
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
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-sync",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-blink-features=AutomationControlled",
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
      windowsHide: true,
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
  // 1. 确保宿主浏览器以可用的出口代理启动（账号级代理在 BrowserContext 层覆盖）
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
    const effectiveProxy = await resolveEffectiveMuseProxy(account.proxy);
    if (effectiveProxy?.server) {
      proxyRelay = new MuseProxyRelay(effectiveProxy);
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
    await applyConsistentHeadlessUserAgent((method, params, timeout) => pageCdp!.send(method, params, timeout));
    await pageCdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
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
      const loginControl = [...document.querySelectorAll('button, [role="button"], input[type="email"], input[type="tel"]')].some(el =>
        el.getClientRects().length && !el.closest('aside,nav,article,[hidden],[aria-hidden=true],.hatch-chat-groupable-bubble') &&
        (el.matches('input') || /^(?:登录|登入|continue with google|sign in|log in)$/i.test(el.innerText?.trim())));
      const isLoginPage = !ta && (/^\\/(login|signin|sign-in|auth|oauth)(?:\\/|$)/i.test(location.pathname) ||
        (loginControl && /登录或创建账户|continue with google|sign in|log in/i.test(bodyText)));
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

  if (lastStage === "networkError") {
    throw Object.assign(new Error("Muse 网络问题，工作台无法打开，请检查网络连接或代理。"), { code: "NETWORK_ERROR", status: 503 });
  }
  throw Object.assign(new Error("Muse 工作台未就绪，本次未提交。"), { code: "MEDIA_TASK_FAILED" });
}

async function navigateMuseWorkspace(page: MuseCdpClient, signal?: AbortSignal) {
  // 新标签默认置后，工作台首次初始化需要可见；仅导航阶段短暂占用前台。
  // 慢代理下 25s CDP 超时会导致整次任务直接失败（CDP 调用超时: Page.navigate），改为 60s 超时并自动重试 3 次。
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    try {
      const result = await withForeground(page, () => page.send("Page.navigate", { url: museNewThreadUrl }, 60000), signal);
      if (result.errorText) console.warn("[Muse 页面]", String(result.errorText).match(/ERR_[A-Z_]+/)?.[0] ?? "navigationFailed");
      if (result.errorText && !/ERR_ABORTED/i.test(String(result.errorText))) {
        throw new Error(`Muse 页面导航失败：${String(result.errorText)}`);
      }
      return;
    } catch (error) {
      signal?.throwIfAborted();
      lastErr = error;
      const href = await page.js<string>("location.href || ''", { timeoutMs: 5000 }).catch(() => "");
      if (href.startsWith(museOrigin) && !href.startsWith("chrome-error:")) return;
      await sleep(2000 * (attempt + 1), signal);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || "Muse 页面导航失败"));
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
  savedAccountId: string | null;
  lastCapturedCookies: Record<string, string> | null;
  lastCapturedExp: Record<string, number> | null;
  finalizing: boolean;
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
    if (currentSess) {
      runtime.lastCapturedCookies = { ...cookies };
      runtime.lastCapturedExp = { ...cookiesExp };
    }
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
          // 窗口会先读到预注入的 Cookie，不能据此清除平台确认的登录失效。
          await museStore.mergeCookies(runtime.state.targetAccountId, cookies, cookiesExp).catch(() => {});
          runtime.lastSyncedAt = Date.now();
          updateLoginState({
            message: "已打开 Muse 官方页面，可在窗口内完成登录或安全码验证；完成后关闭窗口或点击「已完成，同步并关闭」自动识别账号。",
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
    const snapshot = latest.cookies[museEssentialCookie] ? latest : read;
    const finalCookies = snapshot.cookies;
    let finalExp = snapshot.cookiesExp;

    let verifiedOk = false;
    try {
      const tempRecord: MuseAccountRecord = {
        id: "",
        label: runtime.state.label,
        cookies: finalCookies,
        cookiesExp: finalExp,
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
      finalExp = session.cookiesExp;
      verifiedOk = session.ok;
    } catch (error) {
      if (error instanceof MuseAuthError) {
        updateLoginState({
          status: "waiting",
          message: "等待 Muse 账号完成登录验证中…",
        });
        return false;
      }
      verifiedOk = false;
    }

    let savedId = runtime.state.targetAccountId ?? runtime.savedAccountId ?? null;
    if (!savedId && runtime.state.mode === "add") {
      // 顶栏登录若登录的是已存在的 Muse 账号，按核心会话 Cookie 去重合并到原卡片，不制造重复卡片。
      const sessValue = finalCookies[museEssentialCookie];
      const all = await museStore.listAccounts().catch(() => []);
      const duplicate = sessValue ? all.find(item => item.cookies?.[museEssentialCookie] === sessValue) : undefined;
      if (duplicate) savedId = duplicate.id;
    }
    if (savedId) {
      const updated = await museStore.mergeCookies(savedId, finalCookies, finalExp, {
        replaceAll: runtime.state.mode === "relogin",
        markOk: verifiedOk,
      });
      if (!updated) savedId = null;
    }
    if (!savedId) {
      const created = await museStore.addAccount({
        label: runtime.state.label || undefined,
        cookies: finalCookies,
        cookiesExp: finalExp,
        proxy: runtime.proxyConfig,
        status: verifiedOk ? "ok" : "unknown",
      });
      savedId = created.id;
    }
    runtime.savedAccountId = savedId;

    const identity = (await loginFromProfile(await runtime.browser.listPages().catch(() => latest.pages), "muse.ai")) || runtime.loginIdentity;
    if (identity && savedId) await museStore.updateAccount(savedId, { loginAccount: identity });
    runtime.finalizing = true;
    updateLoginState({
      active: true,
      status: "capturing",
      accountId: savedId,
      prompt: null,
      message: "登录成功，正在自动识别头像、昵称、邮箱或手机号、套餐与词元额度…",
    });
    // 先关闭交互登录窗口释放 profile，再以待命 Cookie 在独立无头浏览器里做与「重新识别」完全一致的整套识别。
    await runtime.browser.close().catch(() => {});
    if (savedId) {
      await queryAccountQuota(savedId).catch(error => {
        console.warn("[Muse 登录后整套识别]", error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160));
        return null;
      });
    }
    updateLoginState({
      active: false,
      status: "success",
      accountId: savedId,
      prompt: null,
      message:
        runtime.state.mode === "session"
          ? "已同步最新 Muse 账号会话并完成资料识别！"
          : "登录成功，已自动识别账号资料与词元额度！",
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
  if (!proxyConfig?.server) {
    proxyConfig = (await resolveEffectiveMuseProxy(null)) ?? proxyConfig;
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
    savedAccountId: params.accountId ?? null,
    lastCapturedCookies: null,
    lastCapturedExp: null,
    finalizing: false,
  };
  activeLogin = runtime;

  browser.onExit(() => {
    if (runtime.stopped || runtime.finalizing) return;
    if (lastLoginState.status === "waiting" || lastLoginState.status === "capturing") {
      if (runtime.state.mode === "session" && runtime.state.targetAccountId) {
        const accId = runtime.state.targetAccountId;
        updateLoginState({
          active: false,
          status: "capturing",
          accountId: accId,
          prompt: null,
          message: "窗口已关闭，正在核对最新登录态并识别账号资料…",
        });
        void queryAccountQuota(accId)
          .then(() => {
            if (!runtime.stopped) {
              updateLoginState({
                status: "success",
                accountId: accId,
                message: "Muse 账号已同步最新登录态并完成整套资料识别。",
              });
            }
          })
          .catch(() => {
            if (!runtime.stopped) {
              updateLoginState({
                status: "cancelled",
                message: "窗口已关闭，账号尚未完成登录验证，卡片保持原有资料并标记登录已过期。",
              });
            }
          })
          .finally(() => {
            void cleanupLoginRuntime(runtime);
          });
        return;
      } else if (runtime.lastCapturedCookies?.[museEssentialCookie]) {
        // 用户在登录成功后直接手动关闭了窗口：已捕获登录 Cookie，立即落盘并执行整套识别，绝不丢弃登录成果。
        runtime.finalizing = true;
        const capturedCookies = { ...runtime.lastCapturedCookies };
        const capturedExp = { ...(runtime.lastCapturedExp ?? {}) };
        void (async () => {
          try {
            const sessValue = capturedCookies[museEssentialCookie]!;
            const all = await museStore.listAccounts().catch(() => []);
            const duplicate = all.find(item => item.cookies?.[museEssentialCookie] === sessValue);
            const existingTargetId = runtime.state.targetAccountId ?? runtime.savedAccountId ?? duplicate?.id ?? null;
            let accId = existingTargetId;
            if (accId) {
              await museStore.mergeCookies(accId, capturedCookies, capturedExp, { markOk: true });
            } else {
              const created = await museStore.addAccount({
                label: runtime.state.label || undefined,
                cookies: capturedCookies,
                cookiesExp: capturedExp,
                proxy: runtime.proxyConfig,
                status: "ok",
              });
              accId = created.id;
            }
            runtime.savedAccountId = accId;
            updateLoginState({ active: false, status: "capturing", accountId: accId, prompt: null, message: "窗口已关闭，正在后台自动识别账号资料与词元…" });
            await queryAccountQuota(accId).catch(() => null);
            if (!runtime.stopped) {
              updateLoginState({ active: false, status: "success", accountId: accId, prompt: null, message: "Muse 账号已登录并自动完成资料识别。" });
            }
          } catch {
            if (!runtime.stopped) updateLoginState({ active: false, status: "cancelled", message: "窗口已关闭，已保留已捕获的账号登录态。" });
          } finally {
            await cleanupLoginRuntime(runtime);
          }
        })();
        return;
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

  runtime.pollTimer = setInterval(() => {
    if (runtime.stopped || runtime.finalizing) return;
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

  // Muse has used several layouts for the same value. In recent settings
  // pages the label and the value are rendered on separate lines, and some
  // locales put the unit after a `remaining / total` pair. Keep the explicit
  // labelled matches above as the preferred source, then accept these stable
  // token-only forms as a fallback.
  if (tokenRemaining == null && tokenTotal == null) {
    const labeled = text.match(new RegExp(`(?:词元|詞元|tokens?)\\s*(?:余额|餘額|余量|剩余|剩餘|balance|remaining|left)?\\s*[:：]?\\s*([\\d,.]+)\\s*(?:${unit}\\s*(?:\\/|of|／|之)\\s*([\\d,.]+)\\s*${unit})?\\s*(?:个)?\\s*(?:词元|詞元|tokens?)?`, "i"));
    const pair = text.match(new RegExp(`([\\d,.]+)\\s*\\/\\s*([\\d,.]+)\\s*(?:个)?\\s*(?:词元|詞元|tokens?)`, "i"));
    const match = labeled ?? pair;
    if (match) {
      const pairForm = match === pair;
      const first = tokenAmount(match[1], pairForm ? undefined : match[2]);
      const second = tokenAmount(pairForm ? match[2] : match[3], pairForm ? undefined : match[4]);
      if (first != null && second != null) {
        return { tokenRemaining: first <= second ? first : second - first, tokenTotal: second };
      }
      if (first != null) return { tokenRemaining: first, tokenTotal: undefined };
    }
  }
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
  // 周使用率参与选号，不能从额外词元、优惠或任意第一个百分比推断。
  const weeklyBlock = text.match(/(?:Weekly|this week|[每本][週周]|周限额|週限額|周额度|週額度)((?:(?!Extra|Bonus|额外|額外|加购|加購)[^%％]){0,100}?)(\d+(?:\.\d+)?)\s*[%％]/i);
  if (weeklyBlock && Number(weeklyBlock[2]) <= 100) {
    const pct = Number(weeklyBlock[2]);
    weeklyUsedPct = /剩余|剩餘|remaining|left/i.test(weeklyBlock[1]) ? 100 - pct : pct;
  }
  const extraBlock = text.match(/(?:Extra|Bonus|额外|額外|加购|加購)(?:(?!Weekly|[每本][週周])[^%]){0,100}?(\d+(?:\.\d+)?)\s*[%％]/i);
  if (extraBlock && Number(extraBlock[1]) <= 100) extraUsedPct = Number(extraBlock[1]);

  let weeklyReset = "";
  const resetMatch = text.match(/(?:Resets?\b|重置(?:时间|時間)?)\s*[:：]?\s*(?:in\s+|on\s+|于|於)?([^\n]{2,48})/i);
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

/** 解析 Muse 官方「使用情况」Server Action 响应（RSC 行格式 1:{"success":true,"subscription":{...}} 或纯 JSON）。 */
function parseMuseSubscriptionActionBody(input: string): MuseQuotaInfo | null {
  if (!input || !input.includes('subscription')) return null;
  // CDP 响应体可能按 Windows-1252 误解码 UTF-8 字节，统一反向还原。
  const raw = repairMojibakeText(input);
  const candidates: unknown[] = [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try { candidates.push(JSON.parse(trimmed)); } catch { /* fallthrough */ }
  }
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf('{');
    if (idx < 0) continue;
    try { candidates.push(JSON.parse(line.slice(idx))); } catch { /* skip */ }
  }
  for (const c of candidates) {
    const sub = (c as { subscription?: Record<string, unknown> })?.subscription;
    if (!sub || typeof sub !== 'object') continue;
    const tier = sub.tier as { name?: string } | undefined;
    const usage = sub.usage as { percentUsed?: number } | undefined;
    const rawPlan = String(sub.usageRowLabel || tier?.name || '').replace(/^Muse\s+/i, '').trim();
    const statusSubtitle = String(sub.statusSubtitle || '');
    const topupLabel = String(sub.topupRowValueLabel || '');
    const usageLine = [rawPlan, statusSubtitle, String(sub.usageRowValueLabel || ''), String(sub.topupRowLabel || ''), topupLabel].filter(Boolean).join('\n');
    const parsedText = parseQuotaText(usageLine);
    const pct = typeof usage?.percentUsed === 'number' && Number.isFinite(usage.percentUsed) ? usage.percentUsed : parsedText.weeklyUsedPct;
    return {
      plan: (rawPlan && !hasMojibakeText(rawPlan) ? rawPlan : '') || parsedText.plan || '免费版',
      weeklyReset: parsedText.weeklyReset,
      weeklyUsedPct: pct ?? null,
      extraUsedPct: parsedText.extraUsedPct,
      extraLeft: parsedText.extraLeft,
      extraExpires: parsedText.extraExpires || '',
      tokenRemaining: parsedText.tokenRemaining,
      tokenTotal: parsedText.tokenTotal,
      checkedAt: Date.now() / 1000,
    };
  }
  return null;
}

/**
 * 整套识别（手动「重新识别」、导入 Cookie 后自动识别、每五小时自动复查、生图/生视频完成后复查共用）：
 * 一次性读取并更新：头像、名称、邮箱或手机号、订阅套餐、词元额度、登录状态。
 *
 * 严格约束：
 * 1. 纯只读检查，绝不自动点击落地页「登录」按钮（实测点击后 Meta 会向用户邮箱发送安全码邮件，后台自动发信不可接受）；
 * 2. /api/session 200 视为已登录：读取「更多 → 设置 → 使用情况」词元与套餐并合并旧值保存，回收新 Cookie 回库；
 * 3. /api/session 401 / 跳转登录页 / 出现账号登录卡片视为 reauth（登录已过期），保留已有昵称/邮箱/头像/词元不清空；
 * 4. chrome-error / Failed to fetch / 超时 / HTTP 403 视为网络问题 unavailable（网络连接异常），不改降级账号会话状态。
 */
export async function queryAccountQuota(accountId: string, signal?: AbortSignal): Promise<MuseQuotaInfo> {
  const account = await museStore.getAccount(accountId);
  if (!account) throw Object.assign(new Error("未找到指定 Muse 账号"), { status: 404 });

  const networkFailure = (detail?: string) =>
    Object.assign(
      new Error(detail || "Muse 网络连接异常，页面暂时无法打开，请检查网络或代理后重试。"),
      { code: "NETWORK_ERROR", status: 503 },
    );

  const preferLoginPatch = (next?: string): { loginAccount?: string } => {
    const value = next?.trim();
    if (!value) return {};
    const cur = account.loginAccount?.trim() || "";
    if (!cur) return { loginAccount: value };
    const maskCount = (s: string) => (s.match(/[*•…·＊×#＃]/g) || []).length;
    return maskCount(value) < maskCount(cur) ? { loginAccount: value } : {};
  };

  let browser: ControlledBrowserSession | null = null;
  let pageCdp: MuseCdpClient | null = null;
  let proxyRelay: MuseProxyRelay | null = null;
  const profileDir = join(getMuseDataDir(), "profiles", `probe_${account.id.slice(-6)}_${randomBytes(5).toString("hex")}`);
  let profileCleaned = false;
  const cleanup = async () => {
    pageCdp?.close();
    pageCdp = null;
    if (browser) await browser.close().catch(() => {});
    browser = null;
    if (proxyRelay) await proxyRelay.stop().catch(() => {});
    proxyRelay = null;
    if (!profileCleaned) {
      profileCleaned = true;
      await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  try {
    signal?.throwIfAborted();
    const detected = await detectChromiumExecutable();
    if (!detected.path) throw networkFailure("Muse 浏览器不可用：未找到本机 Chrome / Edge 可执行文件。");
    await mkdir(profileDir, { recursive: true });

    let localProxy: string | undefined;
    const effectiveProxy = await resolveEffectiveMuseProxy(account.proxy);
    if (effectiveProxy?.server) {
      proxyRelay = new MuseProxyRelay(effectiveProxy);
      localProxy = await proxyRelay.start();
    }

    browser = await openControlledBrowser({
      executablePath: detected.path,
      profileDir,
      port: await findFreePort(),
      startUrl: "about:blank",
      proxyServer: localProxy,
      windowSize: "1440,960",
      headless: true,
    });

    const pages = await browser.listPages();
    const firstPage = pages[0];
    if (!firstPage?.wsUrl) throw networkFailure("Muse 浏览器启动失败：未找到可用页面。");
    const cdp = await new MuseCdpClient().connect(firstPage.wsUrl, 10000);
    pageCdp = cdp;
    for (const domain of ["Page", "Runtime", "DOM", "Network"]) await cdp.send(`${domain}.enable`, {}, 8000).catch(() => ({}));

    const actionQuotaCandidates: MuseQuotaInfo[] = [];
    const trackedRequests = new Map<string, string>();
    const trackedPosts = new Set<string>();
    cdp.onNetworkEvent((method, params) => {
      if (method === 'Network.requestWillBeSent') {
        const rid = String(params.requestId || '');
        const url = String((params.request as { url?: string } | undefined)?.url || '');
        trackedRequests.set(rid, url);
        const reqMethod = (params.request as { method?: string } | undefined)?.method || '';
        if (reqMethod === 'POST' && url.startsWith(museOrigin + '/')) trackedPosts.add(rid);
      } else if (method === 'Network.loadingFinished') {
        const rid = String(params.requestId || '');
        const url = trackedRequests.get(rid) || '';
        const isMainDoc = url === museOrigin + '/' || url.startsWith(museOrigin + '/?');
        if (!trackedPosts.has(rid) && !isMainDoc) return;
        cdp.send('Network.getResponseBody', { requestId: rid }, 4000).then(res => {
          const raw = res.base64Encoded === true
            ? Buffer.from(String(res.body || ''), 'base64').toString('utf8')
            : repairMojibakeText(String(res.body || ''));
          if (!raw.includes('usageRowLabel') && !raw.includes('topupRowValueLabel') && !raw.includes('subscription')) return;
          const parsed = parseMuseSubscriptionActionBody(raw);
          if (parsed) actionQuotaCandidates.push(parsed);
        }).catch(() => {});
      }
    });
    await applyConsistentHeadlessUserAgent((method, params, timeout) => cdp.send(method, params, timeout));
    await injectCdpCookies(cdp, {
      cookies: account.cookies,
      cookiesExp: account.cookiesExp,
      origin: museOrigin,
      domain: ".muse.ai",
      httpOnlyNames: [museEssentialCookie, "hatch_vml"],
    });

    const readSessionState = async (): Promise<{ status: number; netError: boolean }> =>
      cdp.js<{ status: number; netError: boolean }>(
        "fetch('/api/session', { credentials: 'include', headers: { Accept: 'application/json' } }).then(r => ({ status: r.status, netError: false })).catch(() => ({ status: 0, netError: true }))",
        { awaitPromise: true, timeoutMs: 12000 },
      ).catch(() => ({ status: 0, netError: true }));

    const readShell = () =>
      cdp.js<{ href: string; isNetErr: boolean; hasDock: boolean; hasCard: boolean; hydrated: boolean; bodyLen: number }>(
        "(() => {\n  const href = location.href || '';\n  const vis = el => !!el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;\n  const contentState = document.querySelector('[data-hatch-shell-content-state]')?.getAttribute('data-hatch-shell-content-state');\n  return {\n    href,\n    isNetErr: href.startsWith('chrome-error:'),\n    hasDock: vis(document.querySelector('[data-testid=\"hatch-dock-more\"]')),\n    hasCard: vis(document.querySelector('[data-testid=\"native-auth-account-list\"]')),\n    hydrated: contentState !== 'pending',\n    bodyLen: (document.body?.innerText || '').trim().length,\n  };\n})()",
        { timeoutMs: 8000 },
      ).catch(() => null);

    await cdp.send("Page.navigate", { url: museLoginUrl }, 25000).catch(() => null);
    const shellDeadline = Date.now() + 22000;
    let shell = await readShell();
    while (Date.now() < shellDeadline) {
      signal?.throwIfAborted();
      if (shell?.isNetErr) throw networkFailure("Muse 网络连接异常：页面返回网络错误，请检查网络或代理后重试。");
      if (shell?.hydrated && (shell.hasDock || shell.hasCard) && shell.bodyLen > 10) break;
      await sleep(1000, signal);
      shell = await readShell();
    }
    if (shell?.isNetErr) throw networkFailure("Muse 网络连接异常：页面返回网络错误，请检查网络或代理后重试。");

    let session = await readSessionState();
    if (session.netError) {
      await sleep(1200, signal);
      session = await readSessionState();
      if (session.netError) throw networkFailure("Muse 网络连接异常：请求会话接口失败，请检查网络或代理后重试。");
    }
    if (session.status === 403) {
      throw networkFailure("Muse 网络连接异常：平台返回 HTTP 403（地区或网络限制），请检查网络或代理后重试。");
    }

    // 未登录（Cookie 失效 / 会话过期 / 需要安全码验证）：只补读落地卡片可见资料，绝不点登录发安全码。
    if (session.status !== 200) {
      const cardPanel = await readAccountPanel(cdp, "muse.ai", false).catch(() => null);
      if (cardPanel) {
        const cardAvatar = await cacheAvatar(cardPanel.avatar, account);
        await museStore.updateAccount(account.id, {
          ...preferLoginPatch(cardPanel.identity),
          ...(cardPanel.nickname ? { nickname: cardPanel.nickname } : {}),
          ...(cardAvatar.avatar ? { avatar: cardAvatar.avatar } : {}),
          ...(cardAvatar.avatarSource ? { avatarSource: cardAvatar.avatarSource } : {}),
        });
      }
      throw new MuseAuthError("登录已过期，请重新登录后再识别。");
    }

    // 会话有效：稳定等待 9 秒后单次读取设置「使用情况」（与 probe11 验证流程一致），同时合并官方 Server Action 结构化数据。
    await sleep(9000, signal);
    const panel = await readAccountPanel(cdp, "muse.ai", true, true);
    await sleep(1500, signal);
    const identity = panel.identity;
    const nickname = panel.nickname;
    const avatar = panel.avatar;
    const subscriptionLabel = panel.subscriptionLabel;
    const textQuota = parseQuotaText(panel.usage);
    const actionQuota = actionQuotaCandidates[actionQuotaCandidates.length - 1];
    const parsedQuota: MuseQuotaInfo = actionQuota
      ? {
          plan: textQuota.plan || actionQuota.plan,
          weeklyReset: textQuota.weeklyReset || actionQuota.weeklyReset,
          weeklyUsedPct: textQuota.weeklyUsedPct ?? actionQuota.weeklyUsedPct,
          extraUsedPct: textQuota.extraUsedPct ?? actionQuota.extraUsedPct,
          extraLeft: textQuota.extraLeft ?? actionQuota.extraLeft,
          extraExpires: textQuota.extraExpires || actionQuota.extraExpires,
          tokenRemaining: textQuota.tokenRemaining ?? actionQuota.tokenRemaining,
          tokenTotal: textQuota.tokenTotal ?? actionQuota.tokenTotal,
          checkedAt: Date.now() / 1000,
        }
      : textQuota;
    const stored = await cacheAvatar(avatar, account);

    // 回收浏览器最新 Cookie（含页面续期）回库
    const dom = await browser.readDomainCookies(["muse.ai"], [`${museOrigin}/`]).catch(() => null);
    if (dom?.cookies && dom.cookies[museEssentialCookie]) {
      await museStore.mergeCookies(account.id, dom.cookies, dom.cookiesExp, { markOk: true }).catch(() => null);
    }

    const cleanSub = cleanSubscriptionLabel(subscriptionLabel)
      || cleanSubscriptionLabel(parsedQuota.plan)
      || cleanSubscriptionLabel(account.subscriptionLabel)
      || cleanSubscriptionLabel(account.quota?.plan)
      || "免费版";
    await museStore.updateAccount(account.id, {
      ...preferLoginPatch(identity),
      ...(nickname ? { nickname } : {}),
      ...(stored.avatar ? { avatar: stored.avatar } : {}),
      ...(stored.avatarSource ? { avatarSource: stored.avatarSource } : {}),
      ...(cleanSub ? { subscriptionLabel: cleanSub } : {}),
      profileStatus: "ok",
      profileNotice: "",
    });

    const prevQ = account.quota;
    const mergedQuota: MuseQuotaInfo = {
      plan: cleanSub,
      weeklyReset: parsedQuota.weeklyReset || prevQ?.weeklyReset || "",
      weeklyUsedPct: parsedQuota.weeklyUsedPct ?? prevQ?.weeklyUsedPct ?? null,
      extraUsedPct: parsedQuota.extraUsedPct ?? prevQ?.extraUsedPct ?? null,
      extraLeft: parsedQuota.extraLeft ?? prevQ?.extraLeft ?? null,
      extraExpires: parsedQuota.extraExpires || prevQ?.extraExpires || "",
      tokenRemaining: parsedQuota.tokenRemaining ?? prevQ?.tokenRemaining,
      tokenTotal: parsedQuota.tokenTotal ?? prevQ?.tokenTotal,
      checkedAt: Date.now() / 1000,
    };
    await museStore.saveQuota(account.id, mergedQuota);
    await museStore.markOk(account.id);
    await cleanup();
    return mergedQuota;
  } catch (error) {
    await cleanup();
    const readStatus: AccountReadStatus = error instanceof MuseAuthError ? "reauth" : classifyAccountError(error);
    const noticeText = readStatus === "reauth"
      ? "登录已过期，请重新登录后再识别。"
      : "网络连接异常，页面暂时读不到，已保留上次识别资料。";

    await museStore.recordProfileCheck(account.id, readStatus, noticeText).catch(() => undefined);
    if (readStatus === "reauth") {
      await museStore.markError(account.id, "Muse：登录已过期，请重新登录。", { permanentAuth: true }).catch(() => undefined);
    }
    console.warn("[Muse 识别]", readStatus, error instanceof Error ? error.message.slice(0, 140) : String(error).slice(0, 140));
    throw Object.assign(new Error(`Muse：${noticeText}`), { status: readStatus === "reauth" ? 401 : 503 });
  }
}

// ========================= Prompt Builders & Media Helpers =========================

const aspectRatioDescriptions: Record<string, string> = {
  "21:9": "ultrawide 21:9 (wider than tall)",
  "16:9": "landscape widescreen 16:9 (wider than tall)",
  "9:16": "portrait vertical 9:16 (taller than wide)",
  "1:1": "square 1:1",
  "4:3": "landscape 4:3 (slightly wider than tall)",
  "3:4": "portrait 3:4 (slightly taller than wide)",
};

const numberWordSeconds: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30,
};

/** 清理提示词正文中与本次实际上传素材数、时长、画幅冲突的引用标记与参数词，避免平台因“缺少 Image N / 参数冲突”只回文字不生视频。 */
export function sanitizeMusePromptSpecs(text: string, options: { imageCount: number; videoCount?: number; audioCount?: number; duration?: number; aspectRatio?: string }): string {
  let out = text || "";
  const imgCount = Math.max(0, options.imageCount | 0);
  const vidCount = Math.max(0, options.videoCount ?? 0);
  const audCount = Math.max(0, options.audioCount ?? 0);

  // {{ref N}} 未映射时按第 N 个参考（优先图片）处理
  out = out.replace(/\{\{\s*ref\s*(\d+)\s*\}\}/gi, (_m, raw) => {
    const n = Number(raw);
    if (n >= 1 && n <= imgCount) return `[Image ${n}]`;
    if (n > imgCount && n - imgCount >= 1 && n - imgCount <= vidCount) return `[Video ${n - imgCount}]`;
    return imgCount > 0 ? "the reference image" : "the described subject";
  });
  out = out.replace(/\[?\bImage\s+(\d+)\b\]?/gi, (m, raw) => {
    const n = Number(raw);
    if (n >= 1 && n <= imgCount) return m.startsWith("[") ? `[Image ${n}]` : `Image ${n}`;
    return imgCount > 0 ? "the reference image" : "the main subject";
  });
  out = out.replace(/\breference(?:\s+image)?\s+(\d+)\b/gi, (m, raw) => {
    const n = Number(raw);
    if (n >= 1 && n <= imgCount) return `reference image ${n}`;
    return imgCount > 0 ? "the reference image" : "the main subject";
  });
  out = out.replace(/参考图\s*(\d+)/g, (_m, raw) => {
    const n = Number(raw);
    return n >= 1 && n <= imgCount ? `参考图${n}` : imgCount > 0 ? "参考图" : "画面主体";
  });
  out = out.replace(/(?<![Mm]use\s)(\[)?\bVideo\s+(\d+)\b(\])?/gi, (m, _l, raw) => {
    const n = Number(raw);
    return vidCount > 0 && n >= 1 && n <= vidCount ? m : "the motion reference";
  });
  out = out.replace(/\bAudio\s+(\d+)\b/gi, (_m, raw) => {
    const n = Number(raw);
    return audCount > 0 && n >= 1 && n <= audCount ? `Audio ${n}` : "the audio reference";
  });

  if (options.aspectRatio) {
    out = out.replace(/(?<![\d:])(?:16:9|9:16|4:3|3:4|1:1|21:9|9:21)(?![\d:])/g, options.aspectRatio);
  }
  if (options.duration && Number.isFinite(options.duration)) {
    const dur = options.duration;
    out = out.replace(/\b(?:a\s+|an\s+|about\s+)?([a-z]+|\d+)\s*[- ]\s*second(?:s)?\b/gi, (m, w) => {
      const key = String(w).toLowerCase();
      if (!(key in numberWordSeconds) && !/^\d+$/.test(key)) return m;
      return `${dur}-second`;
    });
    out = out.replace(/\b(?:duration\s+of|lasting|length\s+of)\s+\d+(?:\.\d+)?\s+seconds\b/gi, `duration of ${dur} seconds`);
  }
  return out.replace(/[ \t]{2,}/g, " ").trim();
}

function buildImagePrompt(prompt: string, aspectRatio: string | undefined, refCount: number): string {
  const lines: string[] = [];
  const cleanPrompt = sanitizeMusePromptSpecs(prompt, { imageCount: refCount, aspectRatio });
  if (refCount > 0) {
    const refs = Array.from({ length: refCount }, (_, i) => `[Image ${i + 1}]`).join(", ");
    lines.push(`Uploaded ${refCount} reference image(s) in order (${refs}).`);
    lines.push("Keep the main subject and art style consistent, and remove any watermarks, corner badges, or text from the reference images.");
  }
  const ratio = aspectRatio?.trim();
  if (ratio) {
    const desc = aspectRatioDescriptions[ratio] ?? `${ratio} aspect ratio`;
    lines.push(`Generate a high-quality image strictly in ${desc} aspect ratio and composition.`);
  } else {
    lines.push("Generate a single high-quality image directly.");
  }
  lines.push(`Image requirements: ${cleanPrompt}`);
  return lines.join("\n");
}

function buildVideoPrompt(params: {
  prompt: string;
  duration: number;
  aspectRatio: string;
  extra?: string;
  imageCount: number;
  videoCount: number;
  audioCount: number;
}): string {
  const lines: string[] = [];
  const legendParts: string[] = [];
  if (params.imageCount > 0) {
    legendParts.push(`Images: ${Array.from({ length: params.imageCount }, (_, i) => `[Image ${i + 1}]`).join(", ")}`);
  }
  if (params.videoCount > 0) {
    legendParts.push(`Videos: ${Array.from({ length: params.videoCount }, (_, i) => `[Video ${i + 1}]`).join(", ")}`);
  }
  if (params.audioCount > 0) {
    legendParts.push(`Audio: ${Array.from({ length: params.audioCount }, (_, i) => `[Audio ${i + 1}]`).join(", ")}`);
  }
  if (legendParts.length > 0) {
    lines.push(`Reference materials uploaded in order (${legendParts.join("; ")}).`);
  }
  const ratio = aspectRatioDescriptions[params.aspectRatio] ?? `${params.aspectRatio} aspect ratio`;
  lines.push(`Use Muse Video 2 to directly generate a video with audio (duration ${params.duration} seconds, strictly ${ratio}, 720p, 24 fps, MP4 H.264 + AAC).`);
  const specOpts = { imageCount: params.imageCount, videoCount: params.videoCount, audioCount: params.audioCount, duration: params.duration, aspectRatio: params.aspectRatio };
  if (params.extra?.trim()) lines.push(sanitizeMusePromptSpecs(params.extra.trim(), specOpts));
  lines.push(`Video content: ${sanitizeMusePromptSpecs(params.prompt.trim(), specOpts)}`);
  lines.push("Start Muse Video 2 generation directly now: do not reply with only a script, text plan, or clarification question, and do not ask for confirmation.");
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
    "audio/aac": "aac",
    "audio/flac": "flac",
    "audio/opus": "opus",
    "audio/webm": "webm",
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
  videoRatio?: string,
): Promise<ReferenceHashes> {
  const uploadedHashes: ReferenceHashes = { hashes: [], imageHashes: [] };
  if (items.length === 0) return uploadedHashes;
  if (items.length > maxRefFiles) {
    throw new Error(`Muse 最多支持上传 ${maxRefFiles} 个参考素材（当前 ${items.length} 个）`);
  }

  const filePaths: string[] = [];
  let imageBytes = 0;
  let audioBytes = 0;
  let videoSeconds = 0;

  for (let i = 0; i < items.length; i++) {
    signal?.throwIfAborted();
    const entry = items[i]!;
    let resolved = await resolveMediaToBuffer(entry.input, signal);
    if (entry.kind === "audio") {
      audioBytes += resolved.data.byteLength;
      if (audioBytes > maxMuseAudioBytes) throw new MuseReferenceError("Muse 参考音频合计不能超过 128 MiB。");
    } else if (entry.kind === "video") {
      if (!/^(video\/mp4|video\/quicktime)(;|$)/i.test(resolved.mimeType)) {
        throw new MuseReferenceError("Muse 参考视频须为 MP4 或 MOV、24 fps，且不含旋转元数据。");
      }
    } else {
      if (resolved.data.byteLength > maxSingleImageBytes) throw new Error(`第 ${i + 1} 张参考图超过单文件 40 MB 上限`);
      imageBytes += resolved.data.byteLength;
      if (imageBytes > maxTotalImageBytes) throw new Error("参考图总大小超过 100 MB 上限");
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
    if (entry.kind === "video") {
      videoSeconds += await readReferenceSeconds(filePath, videoRatio ?? "16:9", signal);
      if (videoSeconds > maxMuseVideoSeconds) throw new MuseReferenceError("Muse 参考视频每段至少 4 秒，合计不能超过 30 秒。");
    }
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

  const inspectAttachments = () => page.js<{ busy: boolean; failed: boolean; removes: number; previews: number; formFound: boolean }>(`(() => {
    const { editor } = ${museComposer};
    if (!editor) return { busy: false, failed: false, removes: 0, previews: 0, formFound: false };
    const visible = el => el.getClientRects().length && !el.closest('[hidden],[aria-hidden=true]') && getComputedStyle(el).visibility !== 'hidden';
    // Muse 的 composer 没有固定 form/testid 容器；以可见编辑区为锚，排除聊天消息、侧栏和弹窗。
    const outside = el => Boolean(el.closest('article,[data-message-author-role],[data-message-role],.hatch-chat-groupable-bubble,[data-testid*=message-list],dialog,aside,nav'));
    const removes = [...document.querySelectorAll('button[aria-label]')].filter(btn => visible(btn) && !outside(btn) && /(?:移除|删除|取消)(?:附件|图片|音频|视频|文件)|(?:remove|clear) (?:attachment|file|image|video|audio)|^移除$|^删除$/i.test((btn.getAttribute('aria-label') || '').trim()));
    const previews = [...document.querySelectorAll('img,video,audio')].filter(el => {
      const r = el.getBoundingClientRect();
      if (!visible(el) || outside(el) || r.width < 24 || r.height < 24) return false;
      if (el.tagName === 'VIDEO' || el.tagName === 'AUDIO') return true;
      const src = el.currentSrc || el.src || '';
      return el.complete && el.naturalWidth > 0 && !src.toLowerCase().startsWith('data:image/svg');
    });
    const scope = editor.parentElement?.parentElement?.parentElement?.parentElement || document.body;
    const busy = [...scope.querySelectorAll('[aria-busy=true],[data-uploading=true],[class*="uploading"],[class*="upload-progress"],[data-testid*="upload-progress"],[role=progressbar]')].filter(el => visible(el) && !outside(el) && (/upload|上传|attach|附件/i.test([el.getAttribute('aria-label'), el.getAttribute('data-testid'), String(el.className || '')].join(' ')) || el.getAttribute('aria-busy') === 'true' || el.getAttribute('data-uploading') === 'true'));
    const failed = [...scope.querySelectorAll('[role=alert],[data-testid*=error],[data-testid*=retry]')].filter(el => visible(el) && !outside(el)).some(el => /上传|附件|图片|视频|音频|upload|attachment|image|video|audio|失败|failed|retry/i.test((el.innerText || '') + ' ' + (el.getAttribute('data-testid') || '')));
    return { busy: busy.length > 0, failed, removes: removes.length, previews: previews.length, formFound: true };
  })()`);
  const before = await inspectAttachments();
  const rejectUpload = (last: unknown) => {
    console.warn("[Muse 上传]", JSON.stringify({ before, last, expected: filePaths.length }));
    return Object.assign(new Error("Muse 参考素材上传未确认，本次未提交"), { code: "MEDIA_TASK_FAILED" });
  };
  if (!before.formFound || before.failed) throw rejectUpload(before);
  await page.send("DOM.setFileInputFiles", { objectId, files: filePaths });
  const deadline = Date.now() + (items.some(item => item.kind !== "image") ? 180000 : 30000);
  let stable = 0;
  let last: unknown = before;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const state = await inspectAttachments();
    last = state;
    if (state.failed) break;
    // 音频可能只展示文件卡片。分别计算新增的移除按钮和预览，避免把原有图标算入附件。
    const added = Math.max(state.removes - before.removes, state.previews - before.previews);
    if (state.formFound && !state.busy && added === filePaths.length) {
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
  imageHashes: z.array(z.string().regex(imageFingerprintPattern)).max(maxVideoImages),
  aspectRatio: videoRatios.nullable(),
  duration: videoDuration.nullable(),
  // 旧任务可继续按原来的 1080p 要求取回，新提交只支持 720p。
  resolution: z.enum(["720p", "1080p"]).nullable(),
}).refine(value => value.imageHashes.length <= value.hashes.length &&
  (value.kind === "video" || (value.hashes.length <= maxImageRefs && value.duration === null && value.resolution === null)));

function parseReceipt(data: unknown) {
  const result = receiptSchema.safeParse(data);
  if (!result.success) throw new Error("Muse 任务回执无效，无法定位原会话");
  return result.data;
}

async function cdpMouseClickAt(page: MuseCdpClient, point: { x: number; y: number } | null): Promise<boolean> {
  if (!point) return false;
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, 3000).catch(() => {});
  await sleep(160);
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, 3000);
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, 3000);
  return true;
}

function threadUuidFromPath(threadPathStr: string): string {
  const m = (threadPathStr || "").match(/\/thread\/([0-9a-f-]{36})\/?$/i);
  return m?.[1] ?? "";
}

function findMuseSidebarRowScript(threadUuid: string): string {
  return `(() => {
    const targetUuid = ${JSON.stringify(threadUuid)};
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const extractUuid = (el) => {
      const fk = Object.keys(el).find(k => k.startsWith('__reactFiber'));
      let f = fk ? el[fk] : null;
      for (let i = 0; i < 16 && f; i++) {
        const p = f.memoizedProps || {};
        const seen = new Set();
        let found = '';
        const scan = (o, d) => {
          if (found || !o || typeof o !== 'object' || d > 7 || seen.has(o)) return;
          seen.add(o);
          for (const [k, v] of Object.entries(o)) {
            if (found || k === '_owner' || k === 'ref' || typeof v === 'function') continue;
            if (k === 'thread_id' && typeof v === 'string' && uuidRe.test(v)) { found = v; return; }
            if (v && typeof v === 'object') scan(v, d + 1);
          }
        };
        try { scan(p, 0); } catch {}
        if (found) return found;
        f = f.return;
      }
      return '';
    };
    const row = [...document.querySelectorAll('[data-testid="hatch-thread-row"]')]
      .filter(e => e.getClientRects().length)
      .find(r => { const t = (r.innerText || '').trim(); return !(t === '主聊天' || t.startsWith('主聊天\\n')) && extractUuid(r) === targetUuid; });
    if (!row) return null;
    row.scrollIntoView({ block: 'center' });
    const r = row.getBoundingClientRect();
    return { x: Math.round(r.x + 40), y: Math.round(r.y + r.height / 2), by: Math.round(r.y) };
  })()`;
}

/**
 * 后台归档 Muse 本次生成会话（仅归档、绝不删除线上数据）：
 * 在侧边栏常规列表中找到本轮 thread_id 对应行，真实 CDP 鼠标点击「更多对话操作 → 归档」。
 * 已实测验证：归档后立即从常规会话列表消失，并完整保存在官方「已归档的聊天」列表中。
 */
async function archiveMuseThreadByUuid(page: MuseCdpClient, threadUuid: string): Promise<boolean> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadUuid)) return false;
  return withForeground(page, async () => {
    try {
      await page.send("Emulation.setFocusEmulationEnabled", { enabled: true }, 3000).catch(() => {});
      // 先收起可能残留的浮层菜单，保持常规侧边栏可见（绝不触碰「主聊天」）。
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, 2000).catch(() => {});
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, 2000).catch(() => {});
      await sleep(300);

      const findRow = () => page.js<{ x: number; y: number; by: number } | null>(findMuseSidebarRowScript(threadUuid)).catch(() => null);
      let rowPos = await findRow();
      if (!rowPos) {
        await sleep(2500);
        rowPos = await findRow();
      }
      if (!rowPos) return false;

      // 鼠标移到行上触发 hover 显示「更多对话操作」
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rowPos.x, y: rowPos.y }, 3000).catch(() => {});
      await sleep(750);
      const morePos = await page.js<{ x: number; y: number } | null>(
        "(() => { const b = [...document.querySelectorAll('button[aria-label=\"更多对话操作\"]')].find(b => b.getClientRects().length && Math.abs(b.getBoundingClientRect().y - " + rowPos.by + ") < 35); if (!b) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2) }; })()",
      ).catch(() => null);
      if (!morePos) return false;

      await cdpMouseClickAt(page, morePos);
      await sleep(950);
      const archItemPos = await page.js<{ x: number; y: number } | null>(
        "(() => { const e = document.querySelector('[data-pel-click=\"chat_thread_archive_click\"]') || [...document.querySelectorAll('[role=\"menuitem\"]')].find(x => x.getClientRects().length && (x.innerText || '').trim() === '归档'); if (!e || !e.getClientRects().length) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2) }; })()",
      ).catch(() => null);
      if (!archItemPos) return false;

      await cdpMouseClickAt(page, archItemPos);
      await sleep(3200);
      return (await findRow()) === null;
    } catch {
      return false;
    }
  }).catch(() => false);
}

type MuseRawTarget = { path: string; size: number | null; mime: string | null };

// 页内公共纯 JS 片段：从附件卡片 React props 提取 workspace 路径与大小，并从 fiber hooks 中找到官方 fs 客户端（含 rawFetch）。
const rawFetchPageSharedJs = `
  const findPathAndMeta = (card) => {
    const pk = Object.keys(card).find(k => k.startsWith('__reactProps'));
    if (!pk) return null;
    const seen = new Set();
    const walk = (v, d) => {
      if (d > 9 || v == null || typeof v !== 'object' || seen.has(v)) return null;
      seen.add(v);
      if (Array.isArray(v) && v[0] && typeof v[0].path === 'string' && v[0].path.indexOf('workspace/') >= 0) {
        const it = v[0];
        return { path: it.path, size: typeof it.byteLen === 'number' ? it.byteLen : (typeof it.byte_len === 'number' ? it.byte_len : null), mime: it.mime || null };
      }
      for (const k of Object.keys(v)) {
        if (k === '_owner' || k === 'ref' || k === 'return' || k === '$typeof') continue;
        try {
          if (k === 'path' && typeof v[k] === 'string' && v[k].indexOf('workspace/') >= 0 && v[k].indexOf('http') !== 0) {
            return { path: v[k], size: typeof v.byteLen === 'number' ? v.byteLen : null, mime: v.mime || null };
          }
          const r = walk(v[k], d + 1);
          if (r) return r;
        } catch (e) {}
      }
      return null;
    };
    return walk(card[pk], 0);
  };
  const findFsHolder = (card) => {
    const fk = Object.keys(card).find(k => k.startsWith('__reactFiber'));
    if (!fk) return null;
    for (let f = card[fk], d = 0; f && d < 160; f = f.return, d++) {
      for (let h = f.memoizedState, hi = 0; h && hi < 45; h = h.next, hi++) {
        const ms = h.memoizedState;
        const cand = Array.isArray(ms) ? ms[0] : ms;
        if (cand && typeof cand.rawFetch === 'function') return cand;
        if (cand && typeof cand === 'object' && !Array.isArray(cand)) {
          const keys = Object.keys(cand);
          for (let ki = 0; ki < keys.length && ki < 25; ki++) {
            const sub = cand[keys[ki]];
            if (sub && typeof sub === 'object' && typeof sub.rawFetch === 'function') return sub;
          }
        }
      }
      const mp = f.memoizedProps;
      if (mp && mp.value && typeof mp.value === 'object' && typeof mp.value.rawFetch === 'function') return mp.value;
    }
    return null;
  };
`;

async function findMuseRawDownloadTargets(page: MuseCdpClient, kind: "image" | "video"): Promise<MuseRawTarget[]> {
  return page.js<MuseRawTarget[]>(`(() => {
    ${rawFetchPageSharedJs}
    const cards = [...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"], [data-testid="hatch-chat-attachment"], [data-testid^="hatch-chat-artifact-"]')]
      .filter(el => el.getClientRects().length > 0);
    const kind = ${JSON.stringify(kind)};
    const out = [];
    const seen = new Set();
    for (const card of cards) {
      const meta = findPathAndMeta(card);
      if (!meta || !meta.path) continue;
      const clean = meta.path.startsWith('sandbox://') ? meta.path.slice(10) : meta.path;
      if (!clean.startsWith('workspace/') || seen.has(clean)) continue;
      const isVideo = clean.toLowerCase().indexOf('.mp4') >= 0 || (meta.mime || '').indexOf('video/') === 0 || (card.getAttribute('data-testid') || '').indexOf('video') >= 0;
      if (kind === 'video' && !isVideo) continue;
      if (kind === 'image' && isVideo) continue;
      seen.add(clean);
      out.push({ path: clean, size: meta.size, mime: meta.mime });
    }
    return out;
  })()`, { timeoutMs: 15000 }).catch((err) => {
    console.warn("[Muse 原片目标解析失败]", err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200));
    return [] as MuseRawTarget[];
  });
}

// 通过页面自身已连接 Muse 官方 Noise 网关的 fs.rawFetch 分段读取原片字节。
// metaaivm.com 直连域名在本地网络下被关闭（ERR_CONNECTION_CLOSED），必须走官方 Noise 通道；
// 单次 2MB 分段避免 4MB+ 触发 60s 的 fs.raw 请求超时，并发 3 路并逐块重试直至完整取回。
async function downloadMuseViaRawFetch(
  page: MuseCdpClient,
  kind: "image" | "video",
  signal?: AbortSignal,
  onProgress?: (progress: ProviderProgress) => void,
): Promise<Uint8Array | null> {
  let targets = await findMuseRawDownloadTargets(page, kind);
  for (let attempt = 0; !targets.length && attempt < 6; attempt++) {
    signal?.throwIfAborted();
    await page.js(`(() => {
      window.scrollTo(0, document.body.scrollHeight);
      for (const el of document.querySelectorAll('div, main')) {
        if (el.scrollHeight > el.clientHeight + 200 && el.clientHeight > 200) el.scrollTop = el.scrollHeight;
      }
      return true;
    })()`, { timeoutMs: 5000 }).catch(() => {});
    await sleep(2500, signal);
    targets = await findMuseRawDownloadTargets(page, kind);
  }
  if (!targets.length) return null;

  for (const target of targets) {
    signal?.throwIfAborted();
    if (!page.isOpen) throw new Error("Muse 页面连接已断开");
    const cleanPath = target.path;

    let totalSize = target.size && target.size > 0 ? target.size : 0;
    if (!totalSize) {
      totalSize = await page.js<number>(`(async () => {
        ${rawFetchPageSharedJs}
        const card = [...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"], [data-testid="hatch-chat-attachment"], [data-testid^="hatch-chat-artifact-"]')]
          .find(c => c.getClientRects().length > 0) || document.querySelector('[data-testid^="hatch-chat-attachment"]');
        if (!card) return 0;
        const h = findFsHolder(card);
        if (!h || typeof h.stat !== 'function') return 0;
        const st = await h.stat(${JSON.stringify(cleanPath)});
        return st && st.ok && st.data && st.data.size ? Number(st.data.size) : 0;
      })()`, { awaitPromise: true, timeoutMs: 20000 }).catch(() => 0);
    }
    if (!Number.isFinite(totalSize) || totalSize <= 0 || totalSize > 100 * 1024 * 1024) continue;

    const chunkSize = 2 * 1024 * 1024; // 2 MB/段，单段实测 ~15-25s，远离 60s 网关超时
    const chunkCount = Math.ceil(totalSize / chunkSize);
    const fullBuffer = Buffer.alloc(totalSize);
    let nextIndex = 0;
    let completedBytes = 0;
    let lastReportedPct = -1;

    const worker = async (workerId: number) => {
      while (true) {
        signal?.throwIfAborted();
        if (!page.isOpen) throw new Error("Muse 页面连接已断开");
        const myIndex = nextIndex++;
        if (myIndex >= chunkCount) return;
        const start = myIndex * chunkSize;
        const end = Math.min(start + chunkSize, totalSize) - 1;
        const expectedLen = end - start + 1;
        let attempt = 0;
        while (true) {
          signal?.throwIfAborted();
          attempt++;
          try {
            const b64 = await page.js<string | null>(`(async () => {
              ${rawFetchPageSharedJs}
              const cards = [...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"], [data-testid="hatch-chat-attachment"], [data-testid^="hatch-chat-artifact-"]')].filter(c => c.getClientRects().length > 0);
              let h = null;
              for (const c of cards) { h = findFsHolder(c); if (h) break; }
              if (!h) return null;
              const r = await h.rawFetch(${JSON.stringify(cleanPath)}, { range: { start: ${start}, end: ${end} } });
              if (!r || !r.ok || !r.data) return null;
              const buf = new Uint8Array(await r.data.arrayBuffer());
              if (buf.length !== ${expectedLen}) return null;
              let bin = '';
              const step = 32768;
              for (let i = 0; i < buf.length; i += step) {
                bin += String.fromCharCode.apply(null, Array.from(buf.subarray(i, Math.min(buf.length, i + step))));
              }
              return btoa(bin);
            })()`, { awaitPromise: true, timeoutMs: 85_000 });
            if (b64) {
              const buf = Buffer.from(b64, "base64");
              if (buf.length === expectedLen) {
                buf.copy(fullBuffer, start);
                completedBytes += expectedLen;
                const ratio = Math.min(0.99, completedBytes / totalSize);
                const pct = Math.round(90 + ratio * 8);
                if (pct !== lastReportedPct) {
                  lastReportedPct = pct;
                  onProgress?.({
                    stage: "downloading",
                    percent: pct,
                    exact: true,
                    message: kind === "video" ? "正在通过官方通道取回 Muse 视频原片…" : "正在通过官方通道取回 Muse 原图…",
                  });
                }
                break; // chunk done
              }
            }
          } catch (err) {
            signal?.throwIfAborted();
            if (!page.isOpen) throw err;
            // 超时或网关瞬断后继续重试当前分块，不放弃整个任务
          }
          if (attempt >= 10) {
            throw new Error(`Muse 原片第 ${myIndex + 1}/${chunkCount} 段多次读取未成功，切换页面/账号重试`);
          }
          await sleep(Math.min(6000, 1500 * attempt), signal);
        }
      }
    };

    try {
      await Promise.all([worker(0), worker(1), worker(2)]);
      return new Uint8Array(fullBuffer);
    } catch (err) {
      signal?.throwIfAborted();
      console.warn(`[Muse 分段取回] 分块拉取异常，交由外层重试: ${err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140)}`);
      return null;
    }
  }
  return null;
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
  let textOnlySince = 0;
  let lastTextOnlyKey = "";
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
    // 官方 Noise 通道分段拉取原片（适配 metaaivm.com 直连不可达与页面 lightbox 加载慢的情况）
    if (reply.snapshot.cards > 0 || Date.now() - sentAt >= 20000) {
      onProgress?.({ stage: "downloading", percent: 90, message: kind === "video" ? "正在通过官方通道取回 Muse 视频原片…" : "正在通过官方通道取回 Muse 原图…" });
      const rawBytes = await downloadMuseViaRawFetch(page, kind, signal, onProgress);
      if (rawBytes) {
        const asset = await validate(rawBytes);
        if (asset) return asset;
      }
    }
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
      // 已受理也可能还在排队，只有明确的执行状态才能切入生成态。
      const stage = !acknowledged ? "submitting" : reply?.snapshot.status === "generating" ? "generating" : "queued";
      onProgress?.({ stage, step: reason, message: "正在核对 Muse 本轮消息与附件…" });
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
        if (matched && path && savedKey !== key && status !== "quota" && status !== "busy" && status !== "failed" && status !== "textOnly") {
          await params.saveReceipt?.(parseReceipt({
            browserResult: "muse", accountId, path, kind, accepted, ...(turn.replyId ? { replyId: turn.replyId } : {}), userCount: turn.userCount, promptHash: turn.promptHash,
            hashes: uploadedHashes.hashes, imageHashes: uploadedHashes.imageHashes,
            aspectRatio: aspectRatio?.trim() || null, duration: duration ?? null, resolution: resolution?.trim() || null,
          }));
          savedKey = key;
          recorded = true;
        }
        if (status === "quota") {
          const weeklyVideo = kind === "video" && reply.snapshot.weeklyVideo === true;
          // 复查仅报告原任务的结果，旧回复不能重新冻结当前周期的额度。
          if (!resuming) await museStore.markLimited(accountId, weeklyVideo ? "weeklyVideo" : kind);
          throw new MuseQuotaError(weeklyVideo);
        }
        if (status === "busy") throw new MuseServiceBusyError("Muse 服务繁忙");
        if (status === "failed") {
          throw Object.assign(
            new Error(`Muse 本轮未启动${kind === "video" ? "视频" : "图片"}生成任务（平台回复未能直接生成）：${(reply.snapshot.replyText || "").slice(0, 140)}`),
            { code: "MUSE_TEXT_ONLY_REPLY", status: 503 },
          );
        }
        if (!acknowledged && recorded && confirmed) {
          acknowledged = true;
          onProgress?.({ stage: "queued", percent: 26, step: "sent", message: "Muse 已收到本轮指令" });
        }
        const hasMediaCardOrUrl = Boolean(urls.length || downloads || cards);
        if ((status === "textOnly" || (status === "ready" && !hasMediaCardOrUrl)) && !acknowledged) {
          // 纯文字回复且本轮从未进入正式生成队列：宽限确认后按“未创建任务”抛给外层自动换号重试，绝不显示「正在取回」。
          const replyText = (reply.snapshot.replyText || "").replace(/\s+/g, " ").trim();
          const textKey = replyText || "empty";
          if (textKey !== lastTextOnlyKey) { lastTextOnlyKey = textKey; textOnlySince = Date.now(); }
          const hardRefusal = /(?:没法|无法|不能|未能|拒绝|不便)(?:直接)?(?:生成|创建|制作)|没有收到|规格.{0,10}冲突|didn't receive|cannot directly|can't directly/i.test(replyText);
          if (hardRefusal || Date.now() - textOnlySince >= 45_000) {
            throw Object.assign(
              new Error(`Muse 仅返回了文字说明而未启动${kind === "video" ? "视频" : "图片"}生成任务：${(replyText || "无成品附件").slice(0, 140)}`),
              { code: "MUSE_TEXT_ONLY_REPLY", status: 503 },
            );
          }
          onProgress?.({ stage: "generating", percent: 26, message: kind === "video" ? "Muse 正在确认视频生成指令…" : "Muse 正在确认图片生成指令…" });
        } else if (status === "ready" && hasMediaCardOrUrl && Date.now() >= nextAttempt) {
          onProgress?.({ stage: "downloading", percent: 94, exact: true, message: "正在取回 Muse 本轮成品…" });
          const asset = await retrieve(reply);
          if (asset) return asset;
          // 允许同一地址从占位文件变成成品，也允许原回复补充新的下载入口。绝不重新发送。
          nextAttempt = Date.now() + 8000;
        } else if (!recorded || status === "waiting" || status === "sending") {
          onProgress?.(acknowledged ? { stage: "queued", message: "正在核对 Muse 本轮生成结果…" }
            : { stage: "submitting", percent: 22, message: resuming ? "正在核对 Muse 原会话…" : "正在等待 Muse 确认接收…" });
        } else if (status === "generating" || (status === "textOnly" && acknowledged)) {
          // 已确认进入生成/受理态但只回了进度性文字时继续按生成中等待，永不切到“取回中”。
          onProgress?.({ stage: "generating", percent: percent == null ? undefined : Math.min(96, percent), exact: percent != null, message: "Muse 生成中" });
        } else if (status === "ready") {
          onProgress?.({ stage: "generating", message: "Muse 正在整理并输出成品…" });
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

function isMuseNonRetryableInputError(message: string): boolean {
  return /参数无效|最多支持\s*\d+\s*张|时长须为|仅支持\s*720p|不支持该画幅|参考音频合计不能超过|参考图总大小超过|单文件\s*40\s*MB|参考视频每段至少|提示词不能为空|请输入.*提示词/i.test(message || "");
}

async function runWithAccount(
  kind: "image" | "video",
  execute: (account: MuseAccountRecord) => Promise<MuseGeneratedAsset>,
  signal?: AbortSignal,
  onProgress?: (progress: ProviderProgress) => void,
): Promise<MuseGeneratedAsset> {
  signal?.throwIfAborted();
  onProgress?.({ stage: "queued", percent: 8, message: "正在排队分配 Muse 账号…" });
  const excludeIds = new Set<string>();
  let waitRound = 0;

  // 自动切换账号 + 自动重试：单账号失败（额度、登录过期、繁忙、网络、CDP 超时、纯文字未启动任务等）立即换下一家；
  // 全部试完一轮仍未成功时清空前缀排除集继续循环，直至成功取回或用户主动取消，永不因超时放弃。
  for (;;) {
    signal?.throwIfAborted();
    const lease = await museStore.acquireForTask(kind, signal, undefined, { excludeIds, nonBlocking: true });
    if (!lease) {
      waitRound++;
      const delayMs = Math.min(60_000, 8_000 + (waitRound % 6) * 4_000);
      onProgress?.({
        stage: "queued",
        percent: 12,
        message: "正在等待可用 Muse 账号并重试…",
      });
      await sleep(delayMs, signal);
      excludeIds.clear();
      continue;
    }
    const { account, release } = lease;
    try {
      onProgress?.({ stage: "preparing", step: `slot:${account.id.slice(-6)}`, message: "已分配 Muse 任务窗口" });
      const asset = await execute(account);
      await museStore.markOk(account.id, { incrementCalls: true });
      void queryAccountQuota(account.id).catch(error => {
        console.warn("[Muse 额度复查]", error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160));
      });
      return asset;
    } catch (error) {
      release();
      if (signal?.aborted) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      if (isMuseNonRetryableInputError(msg)) throw error;
      excludeIds.add(account.id);
      if (error instanceof MuseAuthError) {
        await museStore.markError(account.id, msg, { permanentAuth: true }).catch(() => {});
      } else if (error instanceof MuseQuotaError) {
        await museStore.markLimited(account.id, kind).catch(() => {});
      } else if (error instanceof MuseServiceBusyError) {
        await museStore.markError(account.id, msg, { permanentAuth: false }).catch(() => {});
      } else if ((error as { code?: string } | null)?.code === "MUSE_TEXT_ONLY_REPLY") {
        // 该账号本轮只回了文字未启动视频：不降权拉黑，只在本轮切换下一个账号重试。
        console.warn(`[Muse 文字回复未生成] account=${account.id.slice(-6)} ${msg.slice(0, 140)}`);
      }
      onProgress?.({ stage: "queued", percent: 12, message: "正在自动切换其它可用 Muse 账号重试…" });
      await sleep(3000, signal);
    } finally {
      release();
    }
  }
}

// 保持 Muse 账号资料与词元余额的定期快照。设置页打开与否不影响后台复查。
let museQuotaTimer: ReturnType<typeof setInterval> | undefined;
let museQuotaTickRunning = false;

export function startMuseQuotaTimer() {
  if (museQuotaTimer) return;
  const tick = async () => {
    if (museQuotaTickRunning) return;
    museQuotaTickRunning = true;
    try {
      const now = Date.now() / 1000;
      const rows = await museStore.listAccounts().catch(() => []);
      // 每五小时自动复查整套资料；已标 expired/error 的账号也到期复查（允许恢复后自动纠正）。
      // 串行逐个账号执行，避免同时拉起多个无头上下文导致网络瞬断。
      for (const row of rows) {
        if (!row.enabled) continue;
        if (row.lastCheckedAt > 0 && now - row.lastCheckedAt < 5 * 60 * 60) continue;
        await queryAccountQuota(row.id).catch(error => {
          console.warn("[Muse 定时复查]", error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160));
        });
      }
    } finally {
      museQuotaTickRunning = false;
    }
  };
  museQuotaTimer = setInterval(() => { void tick(); }, 60_000);
  (museQuotaTimer as unknown as { unref?: () => void }).unref?.();
  const initial = setTimeout(() => { void tick(); }, 5_000);
  (initial as unknown as { unref?: () => void }).unref?.();
}

export function stopMuseQuotaTimer() {
  if (museQuotaTimer) clearInterval(museQuotaTimer);
  museQuotaTimer = undefined;
}

export async function generateMuseImage(params: MuseGenerateImageParams): Promise<MuseGeneratedAsset[]> {
  const images = params.images ?? [];
  if (images.length > maxImageRefs) throw new Error("Muse 生图最多支持 10 张参考图");
  params.onProgress?.({ stage: "preparing", percent: 4, message: "正在准备英文生图提示词与参考素材…" });
  const enPrompt = await ensureEnglishPrompt(params.prompt, params.signal);
  const fullPrompt = buildImagePrompt(enPrompt, params.aspectRatio, images.length);

  const asset = await runWithAccount(
    "image",
    account =>
      withAccountPage(
        account,
        async ({ page, downloadDir }) => {
          params.onProgress?.({ stage: "submitting", percent: 12, message: "正在后台无头连接 Muse 工作台…" });
          await openNewThread(page, params.signal);
          const { turn, uploadedHashes } = await withForeground(page, async () => {
            if (!maskedLogin(account.loginAccount ?? "")) {
              const identity = await visibleLogin(page, "muse.ai");
              if (identity) await museStore.updateAccount(account.id, { loginAccount: identity });
            }
            const refItems = images.map(input => ({ input, kind: "image" as const }));
            if (refItems.length) params.onProgress?.({ stage: "preparing", percent: 18, message: `正在上传 ${refItems.length} 张参考图…` });
            const uploadedHashes = await uploadReferenceFiles(page, downloadDir, refItems, params.signal);
            params.onProgress?.({ stage: "submitting", percent: 22, message: "正在向 Muse 发送英文生图指令…" });
            const turn = await sendPromptOnPage(page, fullPrompt, params.signal);
            return { turn, uploadedHashes };
          }, params.signal);
          params.onProgress?.({ stage: "submitting", percent: 24, step: "awaitingReceipt", message: "正在确认 Muse 本轮回执…" });
          try {
            return await waitForGeneratedMedia(page, turn, "image", uploadedHashes, downloadDir, params, account.id);
          } finally {
            const uuid = threadUuidFromPath(turn.path);
            if (uuid) await archiveMuseThreadByUuid(page, uuid).catch(() => false);
          }
        },
        params.signal,
      ),
    params.signal,
    params.onProgress,
  );
  return [asset];
}

export async function generateMuseVideo(params: MuseGenerateVideoParams): Promise<MuseGeneratedAsset[]> {
  validateMuseCounts(params);
  const duration = params.duration ?? 10;
  const aspectRatio = params.aspectRatio?.trim() || "16:9";
  const resolution = params.resolution?.trim().toLowerCase() || "720p";
  if (!videoDuration.safeParse(duration).success || !videoRatios.safeParse(aspectRatio).success || resolution !== "720p") {
    throw new Error("Muse Video 2 参数无效，请选择 4–30 整秒、720p 和支持的画幅");
  }
  const images = params.images ?? [];
  const videos = params.videos ?? [];
  const audios = params.audios ?? [];
  params.onProgress?.({ stage: "preparing", percent: 4, message: "正在准备英文视频提示词与参考素材…" });
  const enPrompt = await ensureEnglishPrompt(params.prompt, params.signal);
  const enExtra = params.extra ? await ensureEnglishPrompt(params.extra, params.signal) : undefined;
  const fullPrompt = buildVideoPrompt({
    prompt: enPrompt,
    duration,
    aspectRatio,
    extra: enExtra,
    imageCount: images.length,
    videoCount: videos.length,
    audioCount: audios.length,
  });

  const asset = await runWithAccount(
    "video",
    account =>
      withAccountPage(
        account,
        async ({ page, downloadDir }) => {
          params.onProgress?.({ stage: "submitting", percent: 12, message: "正在后台无头连接 Muse 工作台…" });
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
            const uploadedHashes = await uploadReferenceFiles(page, downloadDir, refItems, params.signal, aspectRatio);
            params.onProgress?.({ stage: "submitting", percent: 22, message: "正在向 Muse 发送英文视频指令…" });
            const turn = await sendPromptOnPage(page, fullPrompt, params.signal);
            return { turn, uploadedHashes };
          }, params.signal);
          params.onProgress?.({ stage: "submitting", percent: 24, step: "awaitingReceipt", message: "正在确认 Muse 本轮回执…" });
          try {
            return await waitForGeneratedMedia(page, turn, "video", uploadedHashes, downloadDir, { ...params, duration, resolution, aspectRatio }, account.id);
          } finally {
            const uuid = threadUuidFromPath(turn.path);
            if (uuid) await archiveMuseThreadByUuid(page, uuid).catch(() => false);
          }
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
  const { account, release } = await museStore.acquireForTask(saved.kind, signal, saved.accountId);
  try {
    return await withAccountPage(account, async ({ page, downloadDir }) => {
      signal?.throwIfAborted();
      await withForeground(page, () => page.send("Page.navigate", { url: museOrigin + saved.path }, 25000), signal);
      onProgress?.({ stage: "queued", step: "recheck", message: "正在核对 Muse 原会话…" });
      const turn = { path: saved.path, replyId: saved.replyId, promptHash: saved.promptHash, userCount: saved.userCount };
      try {
        return [await waitForGeneratedMedia(page, turn, saved.kind, saved, downloadDir, {
          signal, onProgress, saveReceipt, aspectRatio: saved.aspectRatio ?? undefined, duration: saved.duration ?? undefined,
          resolution: saved.resolution ?? undefined,
        }, saved.accountId)];
      } finally {
        const uuid = threadUuidFromPath(saved.path);
        if (uuid) await archiveMuseThreadByUuid(page, uuid).catch(() => false);
      }
    }, signal);
  } finally { release(); }
}
