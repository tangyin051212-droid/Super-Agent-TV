import { createHash, randomBytes, randomUUID } from "node:crypto";
import net, { type AddressInfo } from "node:net";
import { join } from "node:path";
import { existsSync, mkdir, rm, writeFile } from "@toonflow/file";
import {
  getMuseDataDir,
  museEssentialCookie,
  museStore,
} from "./accountStore";
import type { ProviderProgress } from "@toonflow/providers";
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
      deviceScaleFactor: 1,
      mobile: false,
    }).catch(() => {});
    await browserCdp.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      browserContextId,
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

    const result = await fn({ page: pageCdp, downloadDir });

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

async function waitForMuseReady(page: MuseCdpClient, timeoutMs = 90000, signal?: AbortSignal): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let loginHits = 0;
  let hydratedSince = 0;
  let retriedNav = false;
  let lastState: {
    url: string;
    readyState: string;
    hasTextarea: boolean;
    textareaDisabled: boolean;
    hydration: string;
    connecting: boolean;
    connected: boolean;
    isLoginPage: boolean;
    title: string;
  } | null = null;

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
      const ta = document.querySelector('textarea');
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
      lastState = state;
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
          console.log(
            `[Muse] 工作台就绪 (${Math.round((Date.now() - startedAt) / 1000)}s, readyState=${state.readyState}, connected=${state.connected})`,
          );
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
        console.log(
          `[Muse] 首次加载偏慢 (${Math.round(elapsed / 1000)}s, hydration=${state.hydration}, readyState=${state.readyState})，重新导航一次…`,
        );
        await page.send("Page.navigate", { url: museNewThreadUrl }, 20000).catch(() => {});
        await sleep(1500, signal);
        continue;
      }
    }

    await sleep(600, signal);
  }

  const diag = lastState
    ? `url=${lastState.url}, readyState=${lastState.readyState}, hydration=${lastState.hydration}, hasTextarea=${lastState.hasTextarea}, connecting=${lastState.connecting}`
    : "无页面响应";
  console.warn(`[Muse] 工作台加载超时: ${diag}`);
  throw new Error(`等待 Muse 工作台加载就绪超时，请检查网络或代理设置（${diag}）`);
}

async function openNewThread(page: MuseCdpClient, signal?: AbortSignal): Promise<void> {
  await page.send("Page.navigate", { url: museNewThreadUrl }, 25000);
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
    if (!currentSess || (!force && runtime.baselineSess && currentSess === runtime.baselineSess)) {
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
    if (runtime.state.mode === "relogin" && runtime.state.targetAccountId) {
      const updated = await museStore.mergeCookies(runtime.state.targetAccountId, finalCookies, finalExp, {
        replaceAll: true,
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

    updateLoginState({
      active: false,
      status: "success",
      accountId: savedId,
      prompt: null,
      message: runtime.state.mode === "relogin" ? "重新登录成功，账号 Cookie 已更新！" : "登录成功，Muse 账号已自动导入！",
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

  let mode: "add" | "relogin" = "add";
  let targetAccountId: string | null = null;
  let existingAccount: MuseAccountRecord | null = null;
  let label = params.label?.trim() ?? "";
  let proxyConfig = normalizeProxy(params.proxy);

  if (params.accountId) {
    existingAccount = await museStore.getAccount(params.accountId);
    if (!existingAccount) throw Object.assign(new Error("未找到要重新登录的 Muse 账号"), { status: 404 });
    mode = "relogin";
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

  const shouldPreloadCookies = Boolean(
    mode === "relogin"
    && existingAccount
    && existingAccount.status === "ok"
    && Object.keys(existingAccount.cookies).length > 0,
  );
  let browser: ControlledBrowserSession;
  try {
    browser = await openControlledBrowser({
      executablePath: detected.path,
      profileDir,
      port,
      startUrl: shouldPreloadCookies ? "about:blank" : museLoginUrl,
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
          await pageCdp.send("Page.navigate", { url: museLoginUrl }, 15000).catch(() => {});
        } finally {
          pageCdp.close();
        }
      }
    } catch {
      // 预注入失败不影响用户重新登录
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
    message: desktop.visible
      ? "正在加载 muse.ai 登录页，您可在下方直接完成登录（或切换至弹出的 Chrome 窗口），成功后将自动读取 Cookie 并保存。"
      : "正在加载 muse.ai 登录表单，请直接在下方输入账号与验证码完成登录，成功后将自动读取 Cookie 并保存。",
    accountId: null,
    startedAt: now,
    updatedAt: now,
    loginUrl: museLoginUrl,
    currentUrl: museLoginUrl,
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
  };
  activeLogin = runtime;

  browser.onExit(() => {
    if (runtime.stopped) return;
    if (lastLoginState.status === "waiting" || lastLoginState.status === "capturing") {
      updateLoginState({
        active: false,
        status: "cancelled",
        message: "登录浏览器窗口已关闭，未检测到完成的 Muse 登录态。",
      });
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

// ========================= Quota Query & Account Test =========================

function parseQuotaText(rawText: string): MuseQuotaInfo {
  const text = rawText.replace(/\r/g, "");
  let plan = "";
  const planMatch = text.match(/(?:Current plan|Plan|当前套餐|目前方案|套餐)\s*[:：]?\s*([A-Za-z0-9 +_-]{2,32})/i)
    ?? text.match(/\b(Free|Pro|Plus|Max|Team|Enterprise|Basic|Starter)\b/i);
  if (planMatch?.[1]) plan = planMatch[1].trim();

  let weeklyUsedPct: number | null = null;
  let extraUsedPct: number | null = null;
  const pctMatches = [...text.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)].map(m => Number(m[1]));
  const weeklyBlock = text.match(/(?:Weekly|每[週周]|周额度|週額度)[\s\S]{0,120}?(\d{1,3}(?:\.\d+)?)\s*%/i);
  if (weeklyBlock?.[1]) weeklyUsedPct = Number(weeklyBlock[1]);
  else if (pctMatches.length > 0 && Number.isFinite(pctMatches[0])) weeklyUsedPct = pctMatches[0]!;

  const extraBlock = text.match(/(?:Extra|Bonus|额外|額外|加购|加購)[\s\S]{0,120}?(\d{1,3}(?:\.\d+)?)\s*%/i);
  if (extraBlock?.[1]) extraUsedPct = Number(extraBlock[1]);
  else if (pctMatches.length > 1 && Number.isFinite(pctMatches[1])) extraUsedPct = pctMatches[1]!;

  let weeklyReset = "";
  const resetMatch = text.match(/(?:Resets?\s+(?:in\s+)?|重置(?:时间|時間)?\s*[:：]?\s*)([^\n]{2,48})/i);
  if (resetMatch?.[1]) weeklyReset = resetMatch[1].trim();

  let extraLeft: number | null = null;
  const leftMatch = text.match(/(?:Extra|Bonus|额外|額外)[\s\S]{0,80}?(\d+(?:\.\d+)?)\s*(?:credits?|left|剩余|剩餘)/i);
  if (leftMatch?.[1]) extraLeft = Number(leftMatch[1]);

  let extraExpires = "";
  const expMatch = text.match(/(?:Expires?\s+(?:on\s+)?|到期(?:时间|時間)?\s*[:：]?\s*)([^\n]{2,48})/i);
  if (expMatch?.[1]) extraExpires = expMatch[1].trim();

  return {
    plan,
    weeklyReset,
    weeklyUsedPct,
    extraUsedPct,
    extraLeft,
    extraExpires,
    rawText: text.slice(0, 1500),
    checkedAt: Date.now() / 1000,
  };
}

async function readQuotaOnOpenPage(page: MuseCdpClient, signal?: AbortSignal): Promise<MuseQuotaInfo | null> {
  // 点击左下角 More / Settings 菜单
  const clickedDock = await page.js<boolean>(`(() => {
    const more = document.querySelector('[data-testid="hatch-dock-more"]')
      || [...document.querySelectorAll('button')].find(btn => /settings|more|设置|設定|更多/i.test((btn.getAttribute('aria-label') || btn.textContent || '').trim()));
    if (more) { more.click(); return true; }
    return false;
  })()`);
  if (!clickedDock) return null;
  await sleep(600, signal);

  // 点击 Settings 菜单项（如果直接弹出了 dialog 则跳过）
  const hasDialogAlready = await page.js<boolean>(`Boolean(document.querySelector('[role="dialog"], [aria-modal="true"]'))`);
  if (!hasDialogAlready) {
    await page.js<boolean>(`(() => {
      const items = [...document.querySelectorAll('[role="menuitem"], button, a')];
      const target = items.find(el => /^(settings|usage|billing|设置|設定|用量)$/i.test((el.textContent || '').trim()));
      if (target) { target.click(); return true; }
      const fuzzy = items.find(el => /settings|usage|设置|設定|用量/i.test((el.textContent || '').trim()));
      if (fuzzy) { fuzzy.click(); return true; }
      return false;
    })()`);
    await sleep(900, signal);
  }

  // 如果设置窗口有 Usage / Billing 标签页则切换
  await page.js<void>(`(() => {
    const dialog = document.querySelector('[role="dialog"], [aria-modal="true"]');
    if (!dialog) return;
    const tab = [...dialog.querySelectorAll('button, [role="tab"]')].find(el => /usage|billing|plan|用量|额度|額度|套餐/i.test((el.textContent || '').trim()));
    if (tab) tab.click();
  })()`);
  await sleep(700, signal);

  const rawText = await page.js<string>(`(() => {
    const dialog = document.querySelector('[role="dialog"], [aria-modal="true"]');
    return dialog ? (dialog.innerText || dialog.textContent || '').trim() : '';
  })()`);

  // 关闭弹窗
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" }).catch(() => {});
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" }).catch(() => {});

  if (!rawText) return null;
  return parseQuotaText(rawText);
}

export async function queryAccountQuota(accountId: string, signal?: AbortSignal): Promise<MuseQuotaInfo> {
  const account = await museStore.getAccount(accountId);
  if (!account) throw Object.assign(new Error("未找到指定 Muse 账号"), { status: 404 });

  return withAccountPage(
    account,
    async ({ page }) => {
      await openNewThread(page, signal);
      const quota = await readQuotaOnOpenPage(page, signal);
      if (!quota) throw new Error("未能从 Muse 设置弹窗中读取到额度信息");
      await museStore.saveQuota(account.id, quota);
      await museStore.markOk(account.id);
      return quota;
    },
    signal,
  );
}

export async function testAccount(accountId: string, signal?: AbortSignal): Promise<{
  ok: boolean;
  vmState: string;
  quota: MuseQuotaInfo | null;
  message: string;
}> {
  const account = await museStore.getAccount(accountId);
  if (!account) throw Object.assign(new Error("未找到指定 Muse 账号"), { status: 404 });

  let vmState = "";
  try {
    const session = await renewSessionHttp(account, { wakeVm: true, persist: true, signal });
    vmState = session.vmState;
    if (!session.ok && session.statusCode === 403) {
      throw new Error(session.message);
    }
  } catch (error) {
    if (error instanceof MuseAuthError) throw error;
  }

  const latest = (await museStore.getAccount(accountId)) ?? account;
  return withAccountPage(
    latest,
    async ({ page }) => {
      await openNewThread(page, signal);
      const quota = await readQuotaOnOpenPage(page, signal).catch(() => null);
      if (quota) await museStore.saveQuota(latest.id, quota);
      await museStore.markOk(latest.id);
      return {
        ok: true,
        vmState: vmState || "RUNNING",
        quota,
        message: "浏览器实测通过，Muse 工作台可正常访问",
      };
    },
    signal,
  );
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

async function uploadReferenceFiles(
  page: MuseCdpClient,
  downloadDir: string,
  items: Array<{ input: MuseMediaInput; kind: "image" | "video" | "audio" }>,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const uploadedHashes = new Set<string>();
  if (items.length === 0) return uploadedHashes;
  if (items.length > maxRefFiles) {
    throw new Error(`Muse 最多支持上传 ${maxRefFiles} 个参考素材（当前 ${items.length} 个）`);
  }

  const filePaths: string[] = [];
  let totalBytes = 0;

  for (let i = 0; i < items.length; i++) {
    signal?.throwIfAborted();
    const entry = items[i]!;
    const resolved = await resolveMediaToBuffer(entry.input, signal);
    if (resolved.data.byteLength > maxSingleRefBytes) {
      throw new Error(`第 ${i + 1} 个参考素材超过单文件 40 MB 上限`);
    }
    totalBytes += resolved.data.byteLength;
    if (totalBytes > maxTotalRefBytes) {
      throw new Error("所有参考素材总大小超过 100 MB 上限");
    }
    const sha256 = createHash("sha256").update(resolved.data).digest("hex");
    uploadedHashes.add(sha256);

    const fallbackExt = entry.kind === "video" ? "mp4" : entry.kind === "audio" ? "mp3" : "png";
    const ext = extensionFromMime(resolved.mimeType, fallbackExt);
    const filePath = join(downloadDir, `ref_${i + 1}_${randomBytes(3).toString("hex")}.${ext}`);
    await writeFile(filePath, resolved.data);
    filePaths.push(filePath);
  }

  // 查找 composer 内的 <input type="file">
  const fileInputResult = await page.send("Runtime.evaluate", {
    expression: `(() => {
      const form = document.querySelector('textarea')?.closest('form') || document;
      const input = form.querySelector('input[type="file"]') || document.querySelector('input[type="file"]');
      return input || null;
    })()`,
    returnByValue: false,
  });
  const objectId = (fileInputResult.result as { objectId?: string } | undefined)?.objectId;
  if (!objectId) {
    throw new Error("未在 Muse 输入框中找到文件上传控件，无法上传参考素材");
  }

  await page.send("DOM.setFileInputFiles", {
    objectId,
    files: filePaths,
  });

  // 等待附件预览完成挂载（兼容中英文 aria-label 及预览缩略图）
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const count = await page.js<number>(`(() => {
      const form = document.querySelector('textarea')?.closest('form') || document;
      const removeBtns = [...form.querySelectorAll('button[aria-label]')].filter(btn =>
        /remove|移除|删除|刪除|取消附件|clear/i.test(btn.getAttribute('aria-label') || ''),
      ).length;
      const thumbs = [...form.querySelectorAll('img,video')].filter(el => {
        const r = el.getBoundingClientRect();
        return r.width >= 24 && r.height >= 24;
      }).length;
      return Math.max(removeBtns, thumbs);
    })()`).catch(() => 0);
    if (count >= filePaths.length) {
      console.log(`[Muse] 参考素材已挂载 (${count}/${filePaths.length})`);
      await sleep(800, signal);
      return uploadedHashes;
    }
    await sleep(500, signal);
  }

  console.log(`[Muse] 参考素材上传等待结束，尝试继续提交 (${filePaths.length} 个文件)`);
  await sleep(1000, signal);
  return uploadedHashes;
}

async function sendPromptOnPage(page: MuseCdpClient, prompt: string, signal?: AbortSignal): Promise<void> {
  const promptJson = JSON.stringify(prompt);
  const injected = await page.js<boolean>(`(() => {
    const ta = document.querySelector('textarea');
    if (!ta) return false;
    ta.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) setter.call(ta, ${promptJson});
    else ta.value = ${promptJson};
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!injected) throw new Error("未找到 Muse 提示词输入框");
  await sleep(500, signal);

  // 若 React 受控输入尚未同步解锁发送按钮，补充走真实 CDP Input.insertText
  const hasEnabledSend = await page.js<boolean>(`(() => {
    const btn = document.querySelector('[data-testid="hatch-composer-send-button"]')
      || [...document.querySelectorAll('button')].find(el => !el.disabled && /send|发送|發送|傳送|送出/i.test(el.getAttribute('aria-label') || ''));
    return Boolean(btn && !btn.disabled);
  })()`).catch(() => false);

  if (!hasEnabledSend) {
    await page.js<void>(`(() => {
      const ta = document.querySelector('textarea');
      if (ta) { ta.focus(); ta.select(); }
    })()`).catch(() => {});
    await page.send("Input.insertText", { text: prompt }).catch(() => {});
    await sleep(400, signal);
  }

  const clicked = await page.js<boolean>(`(() => {
    const btn = document.querySelector('[data-testid="hatch-composer-send-button"]')
      || [...document.querySelectorAll('button')].find(el => !el.disabled && /send|发送|發送|傳送|送出/i.test(el.getAttribute('aria-label') || ''))
      || document.querySelector('textarea')?.closest('form')?.querySelector('button[type="submit"]:not([disabled])');
    if (btn && !btn.disabled) { btn.click(); return true; }
    return false;
  })()`);

  if (!clicked) {
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  }
  console.log(`[Muse] 已提交提示词 (clickedSend=${clicked}, len=${prompt.length})`);
}

async function fetchMediaBytesInPage(
  page: MuseCdpClient,
  url: string,
  account?: MuseAccountRecord,
): Promise<{ data: Uint8Array; mimeType: string } | null> {
  if (!url) return null;
  const result = await page.js<{ ok: boolean; base64?: string; mimeType?: string }>(`(async () => {
    const tryFetch = async (creds) => {
      try {
        const resp = await fetch(${JSON.stringify(url)}, { credentials: creds });
        if (!resp.ok) return null;
        const blob = await resp.blob();
        const buf = await blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        return { ok: true, base64: btoa(binary), mimeType: blob.type || resp.headers.get('content-type') || '' };
      } catch {
        return null;
      }
    };
    return (await tryFetch('include')) || (await tryFetch('omit')) || { ok: false };
  })()`, { awaitPromise: true, timeoutMs: 90000 }).catch(() => null);

  if (result?.ok && result.base64) {
    return {
      data: new Uint8Array(Buffer.from(result.base64, "base64")),
      mimeType: result.mimeType?.split(";")[0]?.trim() || "",
    };
  }

  // 跨域 CDN 若拦截浏览器内 fetch，回退服务端直连/代理拉取（不受 CORS 限制）
  if (url.startsWith("http://") || url.startsWith("https://")) {
    try {
      const headers: Record<string, string> = {
        Referer: `${museOrigin}/`,
        "User-Agent": defaultUserAgent,
      };
      if (account && new URL(url).hostname.endsWith("muse.ai")) {
        headers.Cookie = buildCookieHeader(account.cookies);
      }
      const resp = await fetchWithProxy(url, { headers, signal: AbortSignal.timeout(90000) }, account?.proxy ?? null);
      if (resp.ok) {
        const data = new Uint8Array(await resp.arrayBuffer());
        const mimeType = resp.headers.get("content-type")?.split(";")[0]?.trim() || "";
        return { data, mimeType };
      }
    } catch {
      // ignore fallback failure
    }
  }
  return null;
}

async function waitForGeneratedMedia(
  page: MuseCdpClient,
  account: MuseAccountRecord,
  kind: "image" | "video",
  uploadedHashes: Set<string>,
  timeoutSec: number,
  signal?: AbortSignal,
  onProgress?: (progress: ProviderProgress) => void,
): Promise<MuseGeneratedAsset> {
  const deadline = Date.now() + timeoutSec * 1000;
  let stillSendingSince = 0;
  let idleReplySince = 0;
  let lastLogAt = 0;
  let triedOpenVideoAtt = false;

  while (Date.now() < deadline) {
    signal?.throwIfAborted();

    const snapshot = await page.js<{
      url: string;
      stillSending: boolean;
      busyError: string;
      quotaError: string;
      agentText: string;
      generating: boolean;
      domPercent: number | null;
      queuedHint: boolean;
      inProgressHint: boolean;
      attachmentCount: number;
      videos: Array<{ src: string; width: number; height: number; inAgent: boolean }>;
      images: Array<{ src: string; width: number; height: number; inAttachment: boolean; attachmentIndex: number }>;
    }>(`(() => {
      // 滚到底部触发懒加载
      const scrollers = [...document.querySelectorAll('div')].filter(el => el.scrollHeight > el.clientHeight + 80);
      for (const el of scrollers.slice(0, 6)) {
        try { el.scrollTop = el.scrollHeight; } catch {}
      }

      const bodyText = (document.body?.innerText || '').slice(-4000);
      const stillSending = /still sending|delivery not confirmed|发送中/i.test(bodyText);
      const busyMatch = bodyText.match(/(?:service unavailable|temporarily overloaded|503|too many requests|try again later|服务器繁忙|系统繁忙|服务暂时不可用)/i);
      const quotaMatch = bodyText.match(/(?:额度不足|积分不足|額度不足|積分不足|out of credits|usage limit|reached your limit|weekly limit|token limit|达到上限)/i);

      const isUserNode = (el) => Boolean(el.closest('form, [class*="chat-user-bubble"], [data-testid*="user"]'));
      const isUiChromeMedia = (el) => {
        if (!el) return true;
        if (el.closest(
          '.hatch-muse-charm-media, .hatch-muse-charm-view, [class*="muse-charm"], [class*="status-avatar"], '
          + '[data-hatch-avatar-media-loading], [data-testid="hatch-status-panel-sliding-surface"], '
          + '[data-testid="hatch-dock-rail"], [data-testid="hatch-side-chats-panel-shell"], '
          + 'nav, aside, header'
        )) return true;
        // 虚拟形象或背景装饰循环小视频（静音循环且无控制条、不在聊天附件/助手气泡中）
        if (el.tagName === 'VIDEO') {
          const inChatContent = Boolean(el.closest('[data-testid^="hatch-chat-attachment-presentation-"], div[class*="hatch-agent-bubble"], [data-testid*="attachment"], [data-testid*="artifact"], [role="dialog"]'));
          if (!inChatContent && el.loop && el.muted && !el.controls) return true;
        }
        return false;
      };

      const agentNodes = [...document.querySelectorAll('div[class*="hatch-agent-bubble"], [data-testid^="hatch-chat-attachment-presentation-"]')];
      let agentText = agentNodes.map(n => (n.innerText || '').trim()).filter(Boolean).join('\\n').slice(-2000);
      if (!agentText) {
        // 兜底提取对话流文本（排除输入区、侧栏、状态面板）
        const chatMain = document.querySelector('main') || document.body;
        const clone = chatMain ? chatMain.cloneNode(true) : null;
        if (clone && clone.querySelectorAll) {
          for (const junk of clone.querySelectorAll('form, nav, aside, header, [data-testid="hatch-status-panel-sliding-surface"], [data-testid="hatch-dock-rail"], [data-testid="hatch-side-chats-panel-shell"]')) {
            junk.remove();
          }
          agentText = (clone.innerText || '').replace(/\\s+/g, ' ').trim().slice(-1200);
        }
      }

      const generating = Boolean(document.querySelector('[data-testid="hatch-composer-stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"]'));
      let domPercent = null;
      const bar = document.querySelector('[role="progressbar"][aria-valuenow]');
      if (bar) {
        const val = Number(bar.getAttribute('aria-valuenow'));
        if (Number.isFinite(val) && val >= 0 && val <= 100) domPercent = Math.round(val);
      }
      if (domPercent === null) {
        const pctMatches = [...agentText.matchAll(/(\\d{1,3})\\s*%/g)].map(m => Number(m[1])).filter(n => n >= 0 && n <= 100);
        if (pctMatches.length) domPercent = pctMatches[pctMatches.length - 1];
      }
      const queuedHint = /\\bqueued\\b|\\bin queue\\b|waiting in queue|排队中|正在排队/i.test(agentText);
      const inProgressHint = /正在生成|开始生成|生成中|制作中|渲染中|处理中|已开始|进行中|请稍候|working|generating|creating|rendering|processing|in progress/i.test(agentText);

      const videos = [];
      for (const v of document.querySelectorAll('video')) {
        if (isUserNode(v) || isUiChromeMedia(v)) continue;
        const src = v.currentSrc || v.getAttribute('src') || v.querySelector('source')?.getAttribute('src') || '';
        if (src && !src.startsWith('data:image')) {
          const inAgent = Boolean(v.closest('[data-testid^="hatch-chat-attachment-presentation-"], div[class*="hatch-agent-bubble"], [data-testid*="attachment"], [data-testid*="artifact"], [role="dialog"]'));
          videos.push({ src, width: v.videoWidth || v.clientWidth || 0, height: v.videoHeight || v.clientHeight || 0, inAgent });
        }
      }
      for (const a of document.querySelectorAll('a[href]')) {
        if (isUserNode(a) || isUiChromeMedia(a)) continue;
        const href = a.getAttribute('href') || '';
        if (/\\.(mp4|webm|mov)(\\?|$)/i.test(href)) {
          videos.push({ src: new URL(href, location.href).href, width: 0, height: 0, inAgent: true });
        }
      }

      const attachments = [...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')].filter(att => !isUserNode(att));
      const images = [];
      for (const img of document.querySelectorAll('img')) {
        if (isUserNode(img) || isUiChromeMedia(img)) continue;
        const src = img.currentSrc || img.getAttribute('src') || '';
        if (!src || src.startsWith('data:image/svg')) continue;
        const w = img.naturalWidth || img.clientWidth || 0;
        const h = img.naturalHeight || img.clientHeight || 0;
        if (Math.max(w, h) < 120) continue;
        const att = img.closest('[data-testid^="hatch-chat-attachment-presentation-"]');
        const inAgent = Boolean(att || img.closest('div[class*="hatch-agent-bubble"]'));
        if (!inAgent) continue;
        images.push({
          src,
          width: w,
          height: h,
          inAttachment: Boolean(att),
          attachmentIndex: att ? attachments.indexOf(att) : -1,
        });
      }

      return {
        url: location.href,
        stillSending,
        busyError: busyMatch ? busyMatch[0] : '',
        quotaError: quotaMatch ? quotaMatch[0] : '',
        agentText,
        generating,
        domPercent,
        queuedHint,
        inProgressHint,
        attachmentCount: attachments.length,
        videos,
        images,
      };
    })()`).catch(() => null);

    if (snapshot) {
      if (Date.now() - lastLogAt >= 15000) {
        lastLogAt = Date.now();
        console.log(
          `[Muse] 等待${kind === "video" ? "视频" : "图片"}: url=${snapshot.url} gen=${snapshot.generating} pct=${snapshot.domPercent} videos=${snapshot.videos.length} imgs=${snapshot.images.length} atts=${snapshot.attachmentCount} agent=${JSON.stringify(snapshot.agentText.slice(-160))}`,
        );
      }
      if (/\/(login|signin|sign-in|auth)/i.test(snapshot.url)) {
        throw new MuseAuthError("生成过程中会话已退出登录，请在设置中重新登录");
      }
      if (snapshot.quotaError) {
        throw new MuseQuotaError(`Muse 账号额度不足：${snapshot.quotaError}`);
      }
      if (snapshot.busyError && !snapshot.generating && snapshot.videos.length === 0 && snapshot.images.length === 0) {
        throw new MuseServiceBusyError(`Muse 服务繁忙：${snapshot.busyError}`);
      }

      if (snapshot.stillSending) {
        onProgress?.({ stage: "submitting", percent: 22, message: "正在发送生成指令到 Muse…" });
        if (!stillSendingSince) stillSendingSince = Date.now();
        else if (Date.now() - stillSendingSince > 45000) {
          throw new MuseServiceBusyError("Muse 消息长时间停留在发送中（Still sending），将切换账号重试");
        }
      } else {
        stillSendingSince = 0;
        if (snapshot.queuedHint) {
          onProgress?.({ stage: "queued", message: "Muse 正在排队中…" });
        } else if (snapshot.domPercent !== null) {
          onProgress?.({ stage: "generating", percent: Math.min(96, snapshot.domPercent), exact: true, message: "Muse 生成中" });
        } else if (snapshot.generating || snapshot.inProgressHint) {
          onProgress?.({ stage: "generating", message: kind === "video" ? "Muse 视频生成中" : "Muse 图片生成中" });
        } else {
          onProgress?.({ stage: "queued", message: "Muse 正在排队处理…" });
        }
      }

      // 若视频生成完后仅以附件卡片呈现（未直接内联 <video>），自动点开最后一张附件卡片以挂载视频预览
      if (kind === "video" && snapshot.videos.length === 0 && snapshot.attachmentCount > 0 && !snapshot.generating && !triedOpenVideoAtt) {
        triedOpenVideoAtt = true;
        await page.js<void>(`(() => {
          const isUserNode = (el) => Boolean(el.closest('form, [class*="chat-user-bubble"], [data-testid*="user"]'));
          const atts = [...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')].filter(el => !isUserNode(el));
          const last = atts[atts.length - 1];
          const trigger = last?.querySelector('button,a,video,img') || last;
          if (trigger && typeof trigger.click === 'function') trigger.click();
        })()`).catch(() => {});
        await sleep(1500, signal);
        continue;
      }

      if (kind === "video" && snapshot.videos.length > 0) {
        onProgress?.({ stage: "downloading", percent: 94, exact: true, message: "正在下载生成的视频…" });
        for (const candidate of [...snapshot.videos].reverse()) {
          const downloaded = await fetchMediaBytesInPage(page, candidate.src, account);
          if (!downloaded || downloaded.data.byteLength < 8192) continue;
          const hash = createHash("sha256").update(downloaded.data).digest("hex");
          if (uploadedHashes.has(hash)) continue;
          const mimeType = downloaded.mimeType.startsWith("video/") ? downloaded.mimeType : "video/mp4";
          console.log(
            `[Muse] 视频下载完成 (${(downloaded.data.byteLength / 1024 / 1024).toFixed(2)} MB, ${candidate.width}x${candidate.height}, inAgent=${candidate.inAgent}, ${mimeType}, src=${candidate.src.slice(0, 80)})`,
          );
          return { mediaType: "video", type: "binary", data: downloaded.data, mimeType };
        }
      }

      if (kind === "image" && snapshot.images.length > 0 && !snapshot.generating) {
        onProgress?.({ stage: "downloading", percent: 94, exact: true, message: "正在下载高清图片…" });
        for (const candidate of [...snapshot.images].reverse()) {
          let finalUrl = candidate.src;

          // 修复 #62：聊天列表里显示的是小缩略图时，点击打开原图预览抓取大图
          if (Math.max(candidate.width, candidate.height) < 1000 && candidate.attachmentIndex >= 0) {
            const opened = await page.js<boolean>(`(() => {
              const isUserNode = (el) => Boolean(el.closest('form, [class*="chat-user-bubble"], [data-testid*="user"]'));
              const attachments = [...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')].filter(el => !isUserNode(el));
              const att = attachments[${candidate.attachmentIndex}];
              const trigger = att?.querySelector('button') || att?.querySelector('img');
              if (trigger) { trigger.click(); return true; }
              return false;
            })()`).catch(() => false);

            if (opened) {
              await sleep(1200, signal);
              const fullSrc = await page.js<string>(`(() => {
                const imgs = [...document.querySelectorAll('img')]
                  .filter(img => !img.closest('[data-testid^="hatch-chat-attachment-presentation-"], .hatch-muse-charm-media, .hatch-muse-charm-view, [class*="status-avatar"]'))
                  .filter(img => Math.max(img.naturalWidth || 0, img.naturalHeight || 0) >= 600);
                imgs.sort((a, b) => (b.naturalWidth * b.naturalHeight) - (a.naturalWidth * a.naturalHeight));
                return imgs[0]?.currentSrc || imgs[0]?.getAttribute('src') || '';
              })()`).catch(() => "");
              if (fullSrc) finalUrl = fullSrc;
            }
          }

          const downloaded = await fetchMediaBytesInPage(page, finalUrl, account);
          await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" }).catch(() => {});
          await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" }).catch(() => {});

          if (!downloaded || downloaded.data.byteLength < 2048) continue;
          const hash = createHash("sha256").update(downloaded.data).digest("hex");
          if (uploadedHashes.has(hash)) continue;
          const mimeType = downloaded.mimeType.startsWith("image/") ? downloaded.mimeType : "image/png";
          console.log(`[Muse] 图片下载完成 (${(downloaded.data.byteLength / 1024).toFixed(1)} KB, ${mimeType})`);
          return { mediaType: "image", type: "binary", data: downloaded.data, mimeType };
        }
      }

      // 检测模型直接拒绝（已停止生成、无进行中提示且长时间只有文字无媒体）
      if (!snapshot.generating && !snapshot.inProgressHint && snapshot.agentText.length > 20 && snapshot.videos.length === 0 && snapshot.images.length === 0) {
        if (!idleReplySince) idleReplySince = Date.now();
        else if (Date.now() - idleReplySince > 60000) {
          throw new Error(`Muse 未输出${kind === "video" ? "视频" : "图片"}，返回内容：${snapshot.agentText.slice(0, 260)}`);
        }
      } else {
        idleReplySince = 0;
      }
    }

    await sleep(2000, signal);
  }

  throw new Error(`等待 Muse 生成${kind === "video" ? "视频" : "图片"}超时（${timeoutSec} 秒）`);
}

async function runWithFailover(
  kind: "image" | "video",
  execute: (account: MuseAccountRecord) => Promise<MuseGeneratedAsset>,
  signal?: AbortSignal,
  onProgress?: (progress: ProviderProgress) => void,
): Promise<MuseGeneratedAsset> {
  const excluded = new Set<string>();
  const maxAttempts = 3;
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

    try {
      const asset = await execute(account);
      await museStore.markOk(account.id, { incrementCalls: true });
      return asset;
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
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
      // 其余业务错误（如提示词被拒）也记录一次错误并直接抛出，避免重复提交无效提示词
      await museStore.markError(account.id, message, { permanentAuth: false });
      throw error;
    } finally {
      release();
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`Muse ${kind === "video" ? "生视频" : "生图"}失败`);
}

export async function generateMuseImage(params: MuseGenerateImageParams): Promise<MuseGeneratedAsset[]> {
  const config = await museStore.getConfig();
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
          const refItems = images.map(input => ({ input, kind: "image" as const }));
          if (refItems.length) params.onProgress?.({ stage: "preparing", percent: 18, message: `正在上传 ${refItems.length} 张参考图…` });
          const uploadedHashes = await uploadReferenceFiles(page, downloadDir, refItems, params.signal);
          params.onProgress?.({ stage: "submitting", percent: 22, message: "正在提交生图指令…" });
          await sendPromptOnPage(page, fullPrompt, params.signal);
          params.onProgress?.({ stage: "queued", percent: 26, message: "已提交到 Muse，正在排队…" });
          return waitForGeneratedMedia(page, account, "image", uploadedHashes, config.imageTimeoutSec, params.signal, params.onProgress);
        },
        params.signal,
      ),
    params.signal,
    params.onProgress,
  );
  return [asset];
}

export async function generateMuseVideo(params: MuseGenerateVideoParams): Promise<MuseGeneratedAsset[]> {
  const config = await museStore.getConfig();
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
          const refItems = [
            ...images.map(input => ({ input, kind: "image" as const })),
            ...videos.map(input => ({ input, kind: "video" as const })),
            ...audios.map(input => ({ input, kind: "audio" as const })),
          ];
          if (refItems.length) params.onProgress?.({ stage: "preparing", percent: 18, message: `正在上传 ${refItems.length} 个参考素材…` });
          const uploadedHashes = await uploadReferenceFiles(page, downloadDir, refItems, params.signal);
          params.onProgress?.({ stage: "submitting", percent: 22, message: "正在提交视频生成指令…" });
          await sendPromptOnPage(page, fullPrompt, params.signal);
          params.onProgress?.({ stage: "queued", percent: 26, message: "已提交到 Muse，正在排队…" });
          return waitForGeneratedMedia(page, account, "video", uploadedHashes, config.videoTimeoutSec, params.signal, params.onProgress);
        },
        params.signal,
      ),
    params.signal,
    params.onProgress,
  );
  return [asset];
}
