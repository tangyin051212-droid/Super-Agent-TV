import { createHash, randomBytes, randomUUID } from "node:crypto";
import net, { type AddressInfo } from "node:net";
import { join } from "node:path";
import { existsSync, mkdir, readdir, readFile, rm, stat, writeFile } from "@toonflow/file";
import type { ProviderProgress } from "@toonflow/providers";
import {
  detectDesktopVisibility,
  injectCdpCookies,
  openControlledBrowser,
  type ControlledBrowserSession,
} from "@/utils/muse/browserSession";
import { MuseCdpClient } from "@/utils/muse/cdpClient";
import { detectChromiumExecutable as detectMuseChromium } from "@/utils/muse/engine";
import {
  applyLoginPromptStep,
  inspectLoginPrompt,
  pickActiveLoginPage,
  type LoginPromptStepPayload,
} from "@/utils/muse/loginPrompt";
import { fetchWithProxy, MuseProxyRelay, normalizeProxy } from "@/utils/muse/proxyRelay";
import type { MuseProxyConfig } from "@/utils/muse/types";
import {
  classifyDoubaoFailure,
  doubaoStore,
  getDoubaoDataDir,
  hasEssentialDoubaoCookie,
  platformMeta,
} from "./accountStore";
import {
  calcImageQuotaPoints,
  calcVideoQuotaPoints,
  getSubscriptionTierLabel,
  isCreativeVipTier,
  isDoubaoVipModel,
  mapSkuToSubscriptionTier,
  resolveModelPlatformRequirement,
} from "./types";
import type {
  DoubaoAccountEntitlement,
  DoubaoAccountRecord,
  DoubaoFailureKind,
  DoubaoGeneratedAsset,
  DoubaoGenerateImageParams,
  DoubaoGenerateVideoParams,
  DoubaoInteractiveSessionState,
  DoubaoMediaInput,
  DoubaoPlatform,
  DoubaoPoolKind,
} from "./types";
import {
  captureLatestDoubaoVideoScript,
  downloadCleanHdVideo,
  type SharedDoubaoVideo,
} from "./videoShare";

const defaultUserAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

const doubaoPcVersion = "3.36.0";
const doubaoVersionCode = "20800";
const doubaoDefaultBotId = "7338286299411103781";
const doubaoCompletionPath = "/chat/completion";
const doubaoSamanthaPath = "/samantha/chat/completion";
const doubaoAsyncStreamPath = "/samantha/chat/async/stream";
const doubaoRiskErrorCodes = [710022002, 710022004];
const doubaoStorageKeys = ["__tea_cache_tokens_497858", "samantha_web_web_id"];

const confirmAskPattern =
  /确认后|是否确认|请确认|确认按|生成吗|建议先按|建议用|我就直接生成|按这个生成|需要我|是否开始|需要多长时间|分辨率是多少|请问.*(?:时长|比例|分辨率)/;
const futureOrProgressClausePattern =
  /(?:视频)?(?:生成完成|生成好了|生成好|制作完成|做好)后(?:会|将|立即|马上|自动)?[^。！？\n]*|正在(?:为你|为您)?(?:生成|制作|渲染)[^。！？\n]*/g;
// 严格区分「视频生成完成后会发给你」（未完成预告）与「你的视频生成好了。」（真实完成）
const strictVideoCompletionPattern =
  /你的视频生成好了|【视频生成完成】|视频(?:已经?|已为您|已为你)(?:生成好了|生成完成|制作完成|制作好了|生成完毕|完成|生成)(?![后将即会])|视频(?:生成好了|生成完成|制作完成|制作好了|生成完毕)(?![后将即会])|(?:已为你|已为您)生成(?:了)?视频|video is ready|video generated/i;

export function isVideoCompletedText(text: string): boolean {
  if (!text) return false;
  const cleaned = text.replace(futureOrProgressClausePattern, " ");
  return strictVideoCompletionPattern.test(cleaned);
}

/**
 * 从豆包回复里解析「预计等待 N 分钟 / N 小时」，返回毫秒；解析不到返回 0。
 * 只认分钟与小时单位，避免把「30 秒」时长或「1080P」误当成等待时间。
 */
export function parseDoubaoEtaMs(text: string): number {
  if (!text) return 0;
  const normalized = text.replace(/\s+/g, " ");
  let best = 0;
  const unitMs = (unit: string) => (/小时|hour|hr/i.test(unit) ? 3_600_000 : 60_000);
  const consider = (low: string, high: string | undefined, unit: string) => {
    const a = Number(low);
    const b = high ? Number(high) : a;
    if (!Number.isFinite(a) || a <= 0) return;
    const value = Math.max(a, Number.isFinite(b) ? b : a) * unitMs(unit);
    if (value > best) best = value;
  };
  // 「预计等待 20 分钟」「预计等待 5-10 分钟」「预计需要 1 小时」
  for (const match of normalized.matchAll(/(?:预计|大概|大约|约|需要|还需|等待)[^。！？\n]{0,16}?(\d{1,3})\s*(?:[-~～至到]\s*(\d{1,3})\s*)?(个?小时|分钟|分|hours?|hr|minutes?|mins?)/gi)) {
    consider(match[1]!, match[2], match[3] ?? "");
  }
  // 英文 "about 20 minutes" / "estimated 5-10 minutes"
  for (const match of normalized.matchAll(/(?:about|around|approximately|eta|estimated)\s*(\d{1,3})\s*(?:[-~]\s*(\d{1,3})\s*)?(hours?|hr|minutes?|mins?)/gi)) {
    consider(match[1]!, match[2], match[3] ?? "");
  }
  return best;
}

/**
 * 豆包并未返回失败提示、只是还在排队/渲染/暂未取回结果的状态。
 * 这类结果不是「生成失败」：不能标记账号异常、不能换号重提（会重复接单扣费），
 * 也不能套用「已提交但未取回结果」的失败措辞。
 */
export type DoubaoPendingCode = "DOUBAO_STILL_GENERATING" | "DOUBAO_COMPLETED_UNDOWNLOADABLE" | "DOUBAO_NO_RESPONSE";

export function doubaoPendingError(code: DoubaoPendingCode, message: string): Error {
  return Object.assign(new Error(message), { code, doubaoPending: true });
}

export function isDoubaoPendingFailure(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { doubaoPending?: unknown }).doubaoPending === true;
}
const quotaTextPattern =
  /6110601(?:1[6-9]|2\d|3[0-3])|免费次数已?用完|今日.{0,12}次数已?用完|免费体验套餐不可用于创作|不可用于创作使用|额度不足|额度用完|额度已用完?|创作额度|每日上限|配额已?用完|out of credits|usage limit|daily limit/i;
const rateLimitTextPattern = /访问频繁|稍后重试|请求过于频繁|rate\s*limit|too many requests|try again later/i;
const captchaTextPattern = /710022002|710022004|人机验证|安全验证|滑块验证|请完成验证|captcha|security verification/i;

const maxRefFiles = 12;
const maxSingleRefBytes = 35 * 1024 * 1024;
const maxTotalRefBytes = 120 * 1024 * 1024;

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

function buildCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .filter(([k, v]) => Boolean(k && v))
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function randomHex(length: number): string {
  return randomBytes(Math.ceil(length / 2)).toString("hex").slice(0, length);
}

export async function detectDoubaoChromium(): Promise<{ path: string; source: "configured" | "auto" | "missing" }> {
  const config = await doubaoStore.getConfig();
  if (config.chromiumPath && existsSync(config.chromiumPath)) {
    return { path: config.chromiumPath, source: "configured" };
  }
  return detectMuseChromium();
}

async function fetchCdpJson<T>(port: number, path: string, timeoutMs = 4000): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`CDP HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function waitForBrowserWsUrl(
  port: number,
  proc: ReturnType<typeof Bun.spawn> | { pid: number },
  timeoutMs = 20000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ("exitCode" in proc && proc.exitCode !== null) {
      // ACT: Windows 上 Edge/Chrome 启动器有时会派生子进程后自身以 exitCode=0 退出；
      // 先探测一次 CDP 端口，若子进程已接管端口则直接复用，避免误判失败。
      if (proc.exitCode === 0) {
        const handedOff = await fetchCdpJson<{ webSocketDebuggerUrl?: string }>(port, "/json/version", 1500).catch(() => null);
        if (handedOff?.webSocketDebuggerUrl) return handedOff.webSocketDebuggerUrl;
      }
      const detail = proc.exitCode === 0
        ? "浏览器检测到同目录实例或受 Edge 启动增强影响而主动退出。"
        : `退出码 ${proc.exitCode}。`;
      throw Object.assign(
        new Error(`Chromium 启动后意外退出 (exitCode=${proc.exitCode})：${detail}请重试或重启软件；如仍出现请在任务管理器结束残留的 msedge.exe / chrome.exe 后重试。`),
        { code: "DOUBAO_BROWSER_OCCUPIED", exitCode: proc.exitCode },
      );
    }
    if ("pid" in proc && typeof proc.pid === "number" && proc.pid > 0) {
      try {
        const alive = await fetchCdpJson<{ webSocketDebuggerUrl?: string }>(port, "/json/version", 1500);
        if (alive.webSocketDebuggerUrl) return alive.webSocketDebuggerUrl;
      } catch {
        // 等待 CDP 端口就绪
      }
    } else {
      try {
        const info = await fetchCdpJson<{ webSocketDebuggerUrl?: string }>(port, "/json/version", 1500);
        if (info.webSocketDebuggerUrl) return info.webSocketDebuggerUrl;
      } catch {
        // 等待 CDP 端口就绪
      }
    }
    await sleep(250);
  }
  throw new Error("等待 Chromium 调试端口就绪超时");
}

/**
 * 关键修复（已实测）：`Bun.spawn` 在 Windows 上启动 GUI 子进程时不会创建可见窗口
 * （实测同一 Chrome 命令行：Start-Process → HWND=16650310 有窗口；Bun.spawn → HWND=0 无窗口）。
 * 因此交互式登录窗口必须经 PowerShell `Start-Process` 拉起，Bun 侧仅保存 PID 用于关窗与探活。
 */


// ========================= Real Offscreen Chrome Worker Pool =========================
// 关键根因（对齐参考项目 dbgzz/main.ts BackgroundPageHost）：
// 1. 不能使用 --headless=new + 伪造 Chrome/136 UA + incognito context，
//    这会导致 UA 与 Client Hints/TLS 指纹冲突并被 ByteDance 风控（710022004）直接拦截，
//    同时无头渲染会阻滞新版豆包 composer 的动画与懒挂载。
// 2. 每个账号运行独立的真实非无头离屏 Chrome（--window-position=-10000,-10000，不覆写 UA），
//    并复用该账号的持久化 profile 目录（保留真实设备指纹、localStorage、IndexedDB 与缓存）。

type WorkerChromeHandle = {
  accountId: string;
  proc: ReturnType<typeof Bun.spawn>;
  port: number;
  profileDir: string;
  isPersistentProfile: boolean;
  browserWsUrl: string;
};

const activeWorkers = new Set<WorkerChromeHandle>();
const lockedProfileDirs = new Set<string>();

export function isDoubaoHeadlessRunning(): boolean {
  for (const w of activeWorkers) {
    if (w.proc.exitCode === null) return true;
  }
  return false;
}

async function gracefulCloseChrome(
  proc: ReturnType<typeof Bun.spawn>,
  browserWsUrl?: string,
  port?: number,
): Promise<void> {
  if (proc.exitCode !== null) return;
  try {
    let wsUrl = browserWsUrl;
    if (!wsUrl && port) {
      const info = await fetchCdpJson<{ webSocketDebuggerUrl?: string }>(port, "/json/version", 1500).catch(() => null);
      wsUrl = info?.webSocketDebuggerUrl;
    }
    if (wsUrl) {
      const cdp = await new MuseCdpClient().connect(wsUrl, 2500).catch(() => null);
      if (cdp) {
        await cdp.send("Browser.close", {}, 2500).catch(() => {});
        cdp.close();
      }
    }
  } catch {
    // ignore
  }
  const exited = await Promise.race([
    proc.exited.then(() => true),
    sleep(2500).then(() => false),
  ]).catch(() => false);
  if (!exited && proc.exitCode === null) {
    try {
      proc.kill();
    } catch {
      // ignore
    }
    await Promise.race([proc.exited, sleep(2000)]).catch(() => {});
  }
}

export async function closeDoubaoHeadlessBrowser(): Promise<void> {
  const list = [...activeWorkers];
  activeWorkers.clear();
  for (const handle of list) {
    await gracefulCloseChrome(handle.proc, handle.browserWsUrl, handle.port).catch(() => {});
    lockedProfileDirs.delete(handle.profileDir);
    if (!handle.isPersistentProfile) {
      await rm(handle.profileDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function navigateWithRetry(
  page: MuseCdpClient,
  url: string,
  signal?: AbortSignal,
  maxAttempts = 4,
): Promise<void> {
  let lastErr = "";
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal?.throwIfAborted();
    const res = (await page
      .send("Page.navigate", { url }, 25000)
      .catch(error => ({ errorText: error instanceof Error ? error.message : String(error) }))) as {
      errorText?: string;
    };
    if (!res?.errorText) {
      await sleep(300, signal);
      const currentHref = await page.js<string>("location.href || ''", { timeoutMs: 4000 }).catch(() => "");
      if (!currentHref.startsWith("chrome-error://")) return;
      lastErr = "页面加载落入网络错误页（chrome-error）";
    } else {
      lastErr = res.errorText;
    }
    await sleep(800 + attempt * 600, signal);
  }
  throw new Error(`导航到目标页面失败（${lastErr || "网络连接中断"}），请检查网络或代理设置`);
}

async function harvestPageSession(
  page: MuseCdpClient,
  platform: DoubaoPlatform,
): Promise<{
  cookies: Record<string, string>;
  cookiesExp: Record<string, number>;
  localStorage: Record<string, string>;
}> {
  const meta = platformMeta(platform);
  const cookies: Record<string, string> = {};
  const cookiesExp: Record<string, number> = {};
  const localStorage: Record<string, string> = {};

  try {
    const res = await page.send("Network.getCookies", { urls: [`${meta.origin}/`] }, 8000);
    const list = Array.isArray(res.cookies) ? (res.cookies as Array<Record<string, unknown>>) : [];
    for (const item of list) {
      const name = String(item.name ?? "");
      const value = String(item.value ?? "");
      if (!name || !value) continue;
      cookies[name] = value;
      const exp = Number(item.expires ?? 0);
      if (Number.isFinite(exp) && exp > 0) cookiesExp[name] = exp;
    }
  } catch {
    // ignore
  }

  try {
    const ls = await page.js<Record<string, string>>(
      `(() => {
        const out = {};
        for (const k of ${JSON.stringify(doubaoStorageKeys)}) {
          try {
            const v = localStorage.getItem(k);
            if (v) out[k] = v;
          } catch {}
        }
        return out;
      })()`,
      { timeoutMs: 5000 },
    );
    if (ls && typeof ls === "object") {
      for (const [k, v] of Object.entries(ls)) {
        if (k && typeof v === "string" && v) localStorage[k] = v;
      }
    }
  } catch {
    // ignore
  }

  return { cookies, cookiesExp, localStorage };
}

async function injectCookiesToPage(page: MuseCdpClient, account: DoubaoAccountRecord): Promise<void> {
  const meta = platformMeta(account.platform);
  await injectCdpCookies(page, {
    cookies: account.cookies,
    cookiesExp: account.cookiesExp,
    origin: meta.origin,
    domain: meta.cookieDomain,
  });
}

async function withDoubaoAccountPage<T>(
  account: DoubaoAccountRecord,
  fn: (ctx: { page: MuseCdpClient; downloadDir: string }) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const chromium = await detectDoubaoChromium();
  if (!chromium.path) {
    throw new Error("未检测到本机 Chrome / Edge 浏览器，请在「设置 → 豆包 / Dola 账号」中填写 Chromium 可执行文件路径");
  }

  const meta = platformMeta(account.platform);
  const port = await findFreePort();
  const downloadDir = join(getDoubaoDataDir(), "downloads", `job_${randomHex(10)}`);
  await mkdir(downloadDir, { recursive: true });

  // 关键根因（已实测验证）：同一账号 + 同一请求，在「全新临时 profile」里 0 验证码出图，
  // 而在「账号持久化 profile」里稳定触发 710022004。因为持久化 profile 里缓存的
  // device_id / msToken / 埋点状态会被 ByteDance 风控按设备拉黑，且越用越黑。
  // 因此后台生成任务统一使用「每任务一次性全新 profile」，用完即删，不保留设备指纹。
  // （登录态完全靠注入 Cookie 恢复，不依赖 profile 持久化。）
  const profileDir = join(getDoubaoDataDir(), "profiles", `worker_${process.pid}_${randomHex(6)}`);
  const isPersistentProfile = false;
  await mkdir(profileDir, { recursive: true });
  lockedProfileDirs.add(profileDir);

  let proxyRelay: MuseProxyRelay | null = null;
  let handle: WorkerChromeHandle | null = null;
  let pageCdp: MuseCdpClient | null = null;

  try {
    const args = [
      chromium.path,
      "--new-window",
      "--window-position=-10000,-10000",
      "--window-size=1280,900",
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
      "--no-service-autorun",
      "--disable-features=msEdgeStartupBoost",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      `--remote-debugging-port=${port}`,
      "--remote-allow-origins=*",
      `--user-data-dir=${profileDir}`,
    ];
    if (account.proxy?.server) {
      proxyRelay = new MuseProxyRelay(account.proxy);
      const localProxy = await proxyRelay.start();
      args.push(`--proxy-server=${localProxy}`, "--proxy-bypass-list=<-loopback>");
    }
    args.push("about:blank");

    const proc = Bun.spawn(args, {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
      windowsHide: true,
    });

    const browserWsUrl = await waitForBrowserWsUrl(port, proc, 20000);
    handle = {
      accountId: account.id,
      proc,
      port,
      profileDir,
      isPersistentProfile,
      browserWsUrl,
    };
    activeWorkers.add(handle);

    // 选取默认持久窗口页面目标（不建匿名 incognito context，保留真实浏览器完整持久化存储与设备指纹）
    const targets = await fetchCdpJson<Array<{ id?: string; type?: string; url?: string; webSocketDebuggerUrl?: string }>>(
      port,
      "/json",
      5000,
    ).catch(() => []);
    const pageTarget = targets.find(item => item.type === "page" && item.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("未找到可用的豆包浏览器页面目标");
    }

    pageCdp = await new MuseCdpClient().connect(pageTarget.webSocketDebuggerUrl);
    await pageCdp.send("Network.enable");
    await pageCdp.send("Page.enable");
    await pageCdp.send("Runtime.enable");
    await pageCdp.send("DOM.enable");
    await pageCdp.send("Page.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: downloadDir,
    }).catch(() => {});

    // 关键（已实测隔离验证）：绝不能用 addScriptToEvaluateOnNewDocument 去改写
    // navigator.webdriver —— ByteDance 风控 SDK 会检测该属性描述符被篡改，
    // 直接判定为主动对抗脚本并返回 710022004。同一账号同一请求实测：
    //   不注入 → 出图；只注入 webdriver 隐藏脚本 → 710022004；只注入 localStorage → 出图。
    // 这里只做一件无害的事：在页面脚本运行前预埋账号已保存的埋点 web_id（localStorage），
    // 帮助设备指纹在首个请求时就已就位，不触碰任何 navigator 属性。
    const savedStorageEntries = Object.entries(account.localStorage ?? {}).filter(([k, v]) => Boolean(k && v));
    if (savedStorageEntries.length) {
      await pageCdp
        .send("Page.addScriptToEvaluateOnNewDocument", {
          source: `try {
            if (location.origin === ${JSON.stringify(meta.origin)}) {
              for (const [k, v] of ${JSON.stringify(savedStorageEntries)}) {
                if (!localStorage.getItem(k)) localStorage.setItem(k, v);
              }
            }
          } catch {}`,
        })
        .catch(() => {});
    }

    await injectCookiesToPage(pageCdp, account);
    await navigateWithRetry(pageCdp, meta.chatUrl, signal);

    const result = await fn({ page: pageCdp, downloadDir });

    // 回收刷新后的 Cookie 与 localStorage
    const harvested = await harvestPageSession(pageCdp, account.platform);
    if (hasEssentialDoubaoCookie(account.platform, harvested.cookies) && account.id) {
      await doubaoStore.syncSessionData(account.id, {
        cookies: harvested.cookies,
        cookiesExp: harvested.cookiesExp,
        localStorage: harvested.localStorage,
      });
    }

    return result;
  } finally {
    pageCdp?.close();
    if (handle) {
      activeWorkers.delete(handle);
      await gracefulCloseChrome(handle.proc, handle.browserWsUrl, handle.port).catch(() => {});
    }
    lockedProfileDirs.delete(profileDir);
    if (!isPersistentProfile) {
      await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    }
    if (proxyRelay) await proxyRelay.stop().catch(() => {});
    await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ========================= Interactive Browser Login / Verify =========================

type ActiveSessionRuntime = {
  state: DoubaoInteractiveSessionState;
  browser: ControlledBrowserSession;
  profileDir: string;
  proxyRelay: MuseProxyRelay | null;
  proxyConfig: MuseProxyConfig | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  capturing: boolean;
  stopped: boolean;
  initialSawCaptcha: boolean;
  lastSyncedAt: number;
};

let activeSession: ActiveSessionRuntime | null = null;
let lastSessionState: DoubaoInteractiveSessionState = {
  active: false,
  sessionId: "",
  status: "idle",
  mode: "add",
  platform: "doubao",
  targetAccountId: null,
  label: "",
  message: "",
  accountId: null,
  startedAt: 0,
  updatedAt: 0,
  loginUrl: "",
  currentUrl: "",
  prompt: null,
};

function updateSessionState(patch: Partial<DoubaoInteractiveSessionState>) {
  lastSessionState = {
    ...lastSessionState,
    ...patch,
    updatedAt: Date.now(),
  };
  if (activeSession) {
    activeSession.state = lastSessionState;
  }
}

async function cleanupSessionRuntime(runtime: ActiveSessionRuntime): Promise<void> {
  if (runtime.stopped) return;
  runtime.stopped = true;
  if (runtime.pollTimer) {
    clearInterval(runtime.pollTimer);
    runtime.pollTimer = null;
  }
  if (activeSession === runtime) {
    activeSession = null;
  }
  await runtime.browser.close().catch(() => {});
  lockedProfileDirs.delete(runtime.profileDir);
  if (runtime.proxyRelay) {
    await runtime.proxyRelay.stop().catch(() => {});
  }
  await rm(runtime.profileDir, { recursive: true, force: true }).catch(() => {});
}

/**
 * 打开登录页后豆包并不会自动弹出登录框（有时还会先弹「下载电脑版」提示）。
 * 这里先关掉非登录遮罩弹窗，再主动点击「登录」按钮把扫码弹窗展开。
 */
async function openDoubaoLoginDialog(
  browser: ControlledBrowserSession,
  platform: DoubaoPlatform,
  signal?: AbortSignal,
): Promise<boolean> {
  const domainHint = platform === "dola" ? "dola.com" : "doubao.com";
  const deadline = Date.now() + 35000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    let pageCdp: MuseCdpClient | null = null;
    try {
      const pages = await browser.listPages();
      const target =
        pages.find(item => item.url.includes(domainHint))
        ?? pages.find(item => item.url && item.url !== "about:blank")
        ?? pages[0];
      if (!target?.wsUrl) {
        await sleep(600, signal);
        continue;
      }
      pageCdp = await new MuseCdpClient().connect(target.wsUrl, 6000);
      const result = await pageCdp
        .js<{ state: "already" | "clicked" | "dismissed" | "waiting" }>(
          `(() => {
            const vis = (n) => {
              try {
                const r = n && n.getBoundingClientRect ? n.getBoundingClientRect() : null;
                return Boolean(r && r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden');
              } catch { return false; }
            };
            const isLoginVisible = () => {
              const dialogs = [...document.querySelectorAll('[role=dialog],[aria-modal=true],[class*=login],[class*=auth],[class*=passport]')]
                .filter(vis);
              if (dialogs.some(n => /登录以解锁|使用豆包或飞书|飞书一键登录|抖音一键登录|打开.*扫码登录|扫码登录|手机号登录|密码登录|验证码登录|使用豆包|登录豆包|登录 Dola|Continue with|Sign in|Log in/i.test(n.innerText || ''))) {
                return true;
              }
              return [...document.querySelectorAll('canvas,svg,img')].some(n => {
                if (!vis(n)) return false;
                const r = n.getBoundingClientRect();
                if (n.tagName === 'IMG') return r.width >= 100 && r.height >= 100 && /qr|code|login/i.test(n.getAttribute('src') || n.getAttribute('alt') || '');
                return r.width >= 110 && r.height >= 110 && r.width <= 320 && Math.abs(r.width - r.height) <= 24;
              });
            };
            if (isLoginVisible()) return { state: 'already' };

            const promo = [...document.querySelectorAll('[role=dialog],[class*=modal],[class*=popup]')].filter(vis)
              .find(n => /下载电脑版|桌面端|客户端下载/.test(n.innerText || ''));
            if (promo) {
              const closeBtn = [...promo.querySelectorAll('button,[role=button],svg,span,div')].find(el => {
                if (!vis(el)) return false;
                const label = (el.getAttribute?.('aria-label') || el.innerText || '').trim();
                const r = el.getBoundingClientRect();
                return /关闭|close|×|✕/i.test(label) || (r.width <= 36 && r.height <= 36 && !/下载|立即/.test(label));
              });
              if (closeBtn && typeof closeBtn.click === 'function') {
                closeBtn.click();
                return { state: 'dismissed' };
              }
            }

            const candidates = [...document.querySelectorAll('button,[role=button],a,div,span')].filter(n => {
              if (!vis(n) || n.children.length > 2) return false;
              const txt = (n.innerText || n.getAttribute('aria-label') || '').trim();
              return txt === '登录' || txt === '立即登录' || txt === 'Sign in' || txt === 'Log in';
            });
            const btn = candidates.find(n => !/下载|立即下载/.test((n.innerText || '').trim()));
            if (btn && typeof btn.click === 'function') {
              btn.click();
              return { state: 'clicked' };
            }
            return { state: 'waiting' };
          })()`,
          { timeoutMs: 6000 },
        )
        .catch((): { state: "waiting" } => ({ state: "waiting" }));

      if (result.state === "already") return true;
      if (result.state === "clicked") {
        await sleep(1200, signal);
      } else if (result.state === "dismissed") {
        await sleep(500, signal);
        continue;
      }
    } catch {
      // 页面跳转或渲染中，继续重试
    } finally {
      pageCdp?.close();
    }
    await sleep(1000, signal);
  }
  return false;
}

async function inspectInteractiveBrowser(
  browser: ControlledBrowserSession,
  platform: DoubaoPlatform,
): Promise<{
  cookies: Record<string, string>;
  cookiesExp: Record<string, number>;
  localStorage: Record<string, string>;
  activeUrl: string;
  hasComposer: boolean;
  hasCaptcha: boolean;
  hasLoginDialog: boolean;
  regionRestricted: boolean;
}> {
  const meta = platformMeta(platform);
  const domainKeyword = platform === "dola" ? "dola.com" : "doubao.com";
  const browserRead = await browser.readDomainCookies([domainKeyword], [`${meta.origin}/`]);
  const pageTarget =
    browserRead.pages.find(item => item.url.startsWith(meta.origin))
    ?? browserRead.pages.find(item => item.url && item.url !== "about:blank")
    ?? browserRead.pages[0];

  if (!pageTarget?.wsUrl) {
    return {
      cookies: browserRead.cookies,
      cookiesExp: browserRead.cookiesExp,
      localStorage: {},
      activeUrl: pageTarget?.url ?? "",
      hasComposer: false,
      hasCaptcha: false,
      hasLoginDialog: false,
      regionRestricted: false,
    };
  }

  const pageCdp = await new MuseCdpClient().connect(pageTarget.wsUrl, 5000).catch(() => null);
  if (!pageCdp) {
    return {
      cookies: browserRead.cookies,
      cookiesExp: browserRead.cookiesExp,
      localStorage: {},
      activeUrl: pageTarget.url,
      hasComposer: false,
      hasCaptcha: false,
      hasLoginDialog: false,
      regionRestricted: false,
    };
  }

  try {
    const harvested = await harvestPageSession(pageCdp, platform);
    const mergedCookies = { ...harvested.cookies, ...browserRead.cookies };
    const mergedExp = { ...harvested.cookiesExp, ...browserRead.cookiesExp };
    const pageInfo = await pageCdp
      .js<{
        url: string;
        hasComposer: boolean;
        hasCaptcha: boolean;
        hasLoginDialog: boolean;
        regionRestricted: boolean;
      }>(
        `(() => {
          const visible = n => {
            try {
              const r = n && n.getBoundingClientRect ? n.getBoundingClientRect() : null;
              return Boolean(r && r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden');
            } catch { return false; }
          };
          const url = location.href || '';
          const hasComposer = [...document.querySelectorAll('[contenteditable=true],textarea,[role=textbox]')].some(n => visible(n) && !n.disabled);
          const hasCaptcha = Boolean(
            [...document.querySelectorAll('#captcha_container,.captcha_verify_container,.secsdk-captcha,iframe[src*="captcha"],iframe[src*="verify"]')].find(visible)
          );
          const dialogs = [...document.querySelectorAll('[role=dialog],[aria-modal=true],[class*="login-modal"],[class*="auth-modal"],[class*="passport"]')].filter(n => {
            if (!visible(n)) return false;
            try {
              const r = n.getBoundingClientRect();
              if (r.width < 220 || r.height < 160) return false;
              const pos = getComputedStyle(n).position;
              return pos === 'fixed' || pos === 'absolute';
            } catch { return false; }
          });
          const hasLoginDialog = dialogs.some(d => /登录以解锁|使用豆包或飞书|飞书一键登录|抖音一键登录|打开.*扫码登录|扫码登录|手机号登录|密码登录|验证码登录|登录豆包|登录 Dola|Sign in|Log in|Continue with Google/i.test(d.innerText || ''));
          const regionRestricted = /region-restricted/i.test(url);
          return { url, hasComposer, hasCaptcha, hasLoginDialog, regionRestricted };
        })()`,
        { timeoutMs: 4000 },
      )
      .catch(() => ({
        url: pageTarget.url ?? "",
        hasComposer: false,
        hasCaptcha: false,
        hasLoginDialog: false,
        regionRestricted: false,
      }));

    return {
      cookies: mergedCookies,
      cookiesExp: mergedExp,
      localStorage: harvested.localStorage,
      activeUrl: pageInfo.url,
      hasComposer: pageInfo.hasComposer,
      hasCaptcha: pageInfo.hasCaptcha,
      hasLoginDialog: pageInfo.hasLoginDialog,
      regionRestricted: pageInfo.regionRestricted,
    };
  } finally {
    pageCdp.close();
  }
}

async function refreshDoubaoLoginPrompt(runtime: ActiveSessionRuntime): Promise<void> {
  if (runtime.stopped) return;
  try {
    const domainKeyword = runtime.state.platform === "dola" ? "dola.com" : "doubao.com";
    const pages = await runtime.browser.listPages();
    const activePage = pickActiveLoginPage(pages, domainKeyword);
    if (!activePage?.wsUrl) return;
    if (activePage.url && activePage.url !== lastSessionState.currentUrl) {
      updateSessionState({ currentUrl: activePage.url });
    }
    const pageCdp = await new MuseCdpClient().connect(activePage.wsUrl, 4000).catch(() => null);
    if (!pageCdp) return;
    try {
      const snapshot = await inspectLoginPrompt(pageCdp, "doubao");
      if (snapshot.ready || snapshot.hasCaptcha || snapshot.pageUrl) {
        updateSessionState({ prompt: snapshot });
      }
    } finally {
      pageCdp.close();
    }
  } catch {
    // 忽略页面跳转期间的短暂探测失败
  }
}

async function finalizeInteractiveSession(runtime: ActiveSessionRuntime, force: boolean): Promise<boolean> {
  if (runtime.capturing || runtime.stopped) return false;
  runtime.capturing = true;
  try {
    const info = await inspectInteractiveBrowser(runtime.browser, runtime.state.platform);
    const meta = platformMeta(runtime.state.platform);
    if (info.activeUrl && info.activeUrl !== lastSessionState.currentUrl) {
      updateSessionState({ currentUrl: info.activeUrl });
    }

    if (info.regionRestricted) {
      updateSessionState({
        message: `${meta.label} 提示当前地区受限，请为该账号配置可用代理后重试`,
      });
      await refreshDoubaoLoginPrompt(runtime);
      return false;
    }

    const hasSession = hasEssentialDoubaoCookie(runtime.state.platform, info.cookies);
    if (!hasSession) {
      if (force) {
        throw Object.assign(
          new Error(`尚未在浏览器中检测到有效的 ${meta.label} 登录态，请先完成登录后再读取`),
          { status: 400 },
        );
      }
      await refreshDoubaoLoginPrompt(runtime);
      return false;
    }

    if (runtime.state.mode === "verify") {
      if (info.hasCaptcha) {
        runtime.initialSawCaptcha = true;
        if (force) {
          throw Object.assign(new Error("页面上的人机验证尚未完成，请先滑动完成验证后再点击确认"), { status: 400 });
        }
        await refreshDoubaoLoginPrompt(runtime);
        return false;
      }
      if (!force && runtime.state.targetAccountId && info.hasComposer && !info.hasLoginDialog && Date.now() - runtime.lastSyncedAt > 8000) {
        runtime.lastSyncedAt = Date.now();
        await doubaoStore.syncSessionData(runtime.state.targetAccountId, {
          cookies: info.cookies,
          cookiesExp: info.cookiesExp,
          localStorage: info.localStorage,
          replaceAll: true,
          markHealthy: true,
        }).catch(() => {});
      }
      if (!force && !(runtime.initialSawCaptcha && info.hasComposer && !info.hasLoginDialog)) {
        await refreshDoubaoLoginPrompt(runtime);
        return false;
      }
    } else if (!force) {
      if (info.hasLoginDialog || !info.activeUrl.startsWith(meta.origin)) {
        await refreshDoubaoLoginPrompt(runtime);
        return false;
      }
      if (!info.hasComposer) {
        await refreshDoubaoLoginPrompt(runtime);
        return false;
      }
    }

    updateSessionState({ status: "capturing", message: "正在读取登录态与设备凭证…" });

    let savedId = runtime.state.targetAccountId;
    if ((runtime.state.mode === "relogin" || runtime.state.mode === "verify") && runtime.state.targetAccountId) {
      await doubaoStore.syncSessionData(runtime.state.targetAccountId, {
        cookies: info.cookies,
        cookiesExp: info.cookiesExp,
        localStorage: info.localStorage,
        replaceAll: true,
        markHealthy: true,
      });
      if (runtime.proxyConfig !== null) {
        await doubaoStore.updateAccount(runtime.state.targetAccountId, { proxy: runtime.proxyConfig });
      }
      savedId = runtime.state.targetAccountId;
    } else {
      const created = await doubaoStore.addAccount({
        label: runtime.state.label || undefined,
        platform: runtime.state.platform,
        cookies: info.cookies,
        cookiesExp: info.cookiesExp,
        localStorage: info.localStorage,
        proxy: runtime.proxyConfig,
        health: "healthy",
      });
      savedId = created.id;
    }

    let detectedTierSuffix = "";
    if (savedId) {
      const entitlement = await refreshDoubaoAccountEntitlement(savedId).catch(() => null);
      if (entitlement) {
        const bal = entitlement.officialQuotaRemaining !== null ? `，剩余 ${entitlement.officialQuotaRemaining} 点` : "";
        detectedTierSuffix = `（已自动识别：${entitlement.subscriptionLabel}${bal}）`;
      }
    }

    const doneText =
      (runtime.state.mode === "verify"
        ? `${meta.label} 人机验证已同步，账号已恢复健康状态`
        : runtime.state.mode === "relogin"
          ? `${meta.label} 登录态已刷新并保存`
          : `${meta.label} 账号登录成功，已自动保存并关闭登录窗口`) + detectedTierSuffix;

    updateSessionState({
      active: false,
      status: "success",
      accountId: savedId,
      prompt: null,
      message: doneText,
    });
    await cleanupSessionRuntime(runtime);
    return true;
  } finally {
    runtime.capturing = false;
  }
}

export function getDoubaoInteractiveStatus(): DoubaoInteractiveSessionState {
  return { ...lastSessionState };
}

export async function focusDoubaoInteractiveWindow(): Promise<{ ok: boolean }> {
  if (!activeSession || activeSession.stopped) {
    throw Object.assign(new Error("当前没有活跃的豆包/Dola 浏览器窗口"), { status: 400 });
  }
  const ok = await activeSession.browser.focusWindow();
  return { ok };
}

export async function startDoubaoInteractiveSession(params: {
  platform?: DoubaoPlatform;
  mode?: "add" | "relogin" | "verify";
  accountId?: string;
  label?: string;
  proxy?: unknown;
}): Promise<DoubaoInteractiveSessionState> {
  if (activeSession && !activeSession.stopped) {
    await cleanupSessionRuntime(activeSession);
  }

  const desktop = await detectDesktopVisibility();
  const chromium = await detectDoubaoChromium();
  if (!chromium.path) {
    throw Object.assign(
      new Error("未检测到本机 Chrome / Edge 浏览器，请在「豆包 / Dola 账号 → 运行配置」中填写路径，或点击「导入 Cookie」手动导入"),
      { status: 400 },
    );
  }

  const mode = params.mode ?? (params.accountId ? "relogin" : "add");
  let existingAccount: DoubaoAccountRecord | null = null;
  if (mode === "relogin" || mode === "verify") {
    if (!params.accountId) throw Object.assign(new Error("缺少目标账号 ID"), { status: 400 });
    existingAccount = await doubaoStore.getAccount(params.accountId);
    if (!existingAccount) throw Object.assign(new Error("未找到目标豆包/Dola 账号"), { status: 404 });
  }

  const platform: DoubaoPlatform = existingAccount?.platform ?? (params.platform === "dola" ? "dola" : "doubao");
  const meta = platformMeta(platform);
  const proxyConfig = params.proxy !== undefined ? normalizeProxy(params.proxy) : existingAccount?.proxy ?? null;

  const port = await findFreePort();
  const sessionId = `signin_${Date.now().toString(36)}_${randomHex(6)}`;
  const profileDir = join(getDoubaoDataDir(), "profiles", sessionId);
  await mkdir(profileDir, { recursive: true });
  lockedProfileDirs.add(profileDir);

  let proxyRelay: MuseProxyRelay | null = null;
  try {
    let localProxy = "";
    if (proxyConfig?.server) {
      proxyRelay = new MuseProxyRelay(proxyConfig);
      localProxy = await proxyRelay.start();
    }

    const browser = await openControlledBrowser({
      executablePath: chromium.path,
      profileDir,
      port,
      startUrl: existingAccount ? "about:blank" : meta.chatUrl,
      proxyServer: localProxy || undefined,
      windowSize: "1220,840",
      headless: !desktop.visible,
    });

    if (existingAccount) {
      const pages = await browser.listPages();
      const firstPage = pages[0];
      if (firstPage?.wsUrl) {
        const pageCdp = await new MuseCdpClient().connect(firstPage.wsUrl, 8000).catch(() => null);
        if (pageCdp) {
          try {
            await pageCdp.send("Network.enable");
            await pageCdp.send("Page.enable");
            const savedLs = Object.entries(existingAccount.localStorage ?? {}).filter(([k, v]) => Boolean(k && v));
            if (savedLs.length > 0) {
              await pageCdp
                .send("Page.addScriptToEvaluateOnNewDocument", {
                  source: `try { if (location.origin === ${JSON.stringify(meta.origin)}) { for (const [k, v] of ${JSON.stringify(savedLs)}) { if (!localStorage.getItem(k)) localStorage.setItem(k, v); } } } catch {}`,
                })
                .catch(() => {});
            }
            if (mode === "verify") {
              await injectCookiesToPage(pageCdp, existingAccount);
            }
            await navigateWithRetry(pageCdp, meta.chatUrl).catch(() => pageCdp.send("Page.navigate", { url: meta.chatUrl }));
          } finally {
            pageCdp.close();
          }
        }
      }
    }

    if (desktop.visible) {
      void browser.focusWindow();
    }

    const now = Date.now();
    const initialMsg =
      mode === "verify"
        ? `正在加载 ${meta.label} 会话页面，完成后点击「已完成，同步并关闭」`
        : desktop.visible
          ? `正在加载 ${meta.label} 登录面板，您可在下方直接登录或扫码（也可切换至弹出的 Chrome 窗口），完成后将自动同步并保存`
          : `正在加载 ${meta.label} 登录选项，请直接在下方选择手机号或扫码完成登录，成功后将自动读取 Cookie 并保存`;

    const state: DoubaoInteractiveSessionState = {
      active: true,
      sessionId,
      status: "waiting",
      mode,
      platform,
      targetAccountId: existingAccount?.id ?? null,
      label: params.label?.trim() || existingAccount?.label || "",
      message: initialMsg,
      accountId: null,
      startedAt: now,
      updatedAt: now,
      loginUrl: meta.chatUrl,
      currentUrl: meta.chatUrl,
      prompt: null,
    };

    const runtime: ActiveSessionRuntime = {
      state,
      browser,
      profileDir,
      proxyRelay,
      proxyConfig,
      pollTimer: null,
      capturing: false,
      stopped: false,
      initialSawCaptcha: false,
      lastSyncedAt: 0,
    };
    activeSession = runtime;
    lastSessionState = state;

    if (mode !== "verify") {
      void openDoubaoLoginDialog(browser, platform)
        .then(() => refreshDoubaoLoginPrompt(runtime))
        .catch(() => {});
    } else {
      void refreshDoubaoLoginPrompt(runtime);
    }

    browser.onExit(() => {
      if (runtime.stopped) return;
      updateSessionState({
        active: false,
        status: runtime.lastSyncedAt > 0 ? "success" : "cancelled",
        accountId: runtime.lastSyncedAt > 0 ? runtime.state.targetAccountId : null,
        prompt: null,
        message: runtime.lastSyncedAt > 0 ? `${meta.label} 登录会话已关闭，最新登录态已自动同步` : "登录会话已关闭",
      });
      void cleanupSessionRuntime(runtime);
    });

    runtime.pollTimer = setInterval(() => {
      if (runtime.stopped) return;
      if (Date.now() - runtime.state.startedAt > 10 * 60 * 1000) {
        updateSessionState({ active: false, status: "error", prompt: null, message: "登录等待超时（10 分钟），已自动关闭" });
        void cleanupSessionRuntime(runtime);
        return;
      }
      void finalizeInteractiveSession(runtime, false).catch(() => {});
    }, 1000);

    return { ...state };
  } catch (error) {
    lockedProfileDirs.delete(profileDir);
    if (proxyRelay) await proxyRelay.stop().catch(() => {});
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function submitDoubaoLoginStep(
  step: LoginPromptStepPayload,
): Promise<DoubaoInteractiveSessionState> {
  const runtime = activeSession;
  if (!runtime || runtime.stopped) {
    throw Object.assign(new Error("当前没有进行中的豆包 / Dola 登录会话，请重新点击登录"), { status: 400 });
  }
  const domainKeyword = runtime.state.platform === "dola" ? "dola.com" : "doubao.com";
  const pages = await runtime.browser.listPages();
  const activePage = pickActiveLoginPage(pages, domainKeyword);
  if (!activePage?.wsUrl) {
    throw Object.assign(new Error("登录页面仍在加载中，请稍候再试"), { status: 409 });
  }

  const pageCdp = await new MuseCdpClient().connect(activePage.wsUrl, 5000);
  try {
    await applyLoginPromptStep(pageCdp, "doubao", step);
  } finally {
    pageCdp.close();
  }

  await sleep(1200);
  if (!runtime.stopped) {
    const captured = await finalizeInteractiveSession(runtime, false);
    if (!captured && !runtime.stopped) {
      await refreshDoubaoLoginPrompt(runtime);
    }
  }
  return getDoubaoInteractiveStatus();
}

export async function captureDoubaoSessionNow(): Promise<DoubaoInteractiveSessionState> {
  const runtime = activeSession;
  if (!runtime || runtime.stopped) {
    throw Object.assign(new Error("当前没有打开的豆包/Dola 浏览器窗口"), { status: 400 });
  }
  await finalizeInteractiveSession(runtime, true);
  return getDoubaoInteractiveStatus();
}

export async function cancelDoubaoInteractiveSession(): Promise<DoubaoInteractiveSessionState> {
  const runtime = activeSession;
  if (!runtime || runtime.stopped) {
    updateSessionState({ active: false, status: "idle", prompt: null, message: "" });
    return getDoubaoInteractiveStatus();
  }
  updateSessionState({ active: false, status: "cancelled", prompt: null, message: "已取消登录 / 验证窗口" });
  await cleanupSessionRuntime(runtime);
  return getDoubaoInteractiveStatus();
}

// ========================= Shared Page Helpers =========================

function readImageDimensions(bytes: Uint8Array): { width: number; height: number } {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    // PNG
    if (buf.length > 24 && buf.toString("ascii", 1, 4) === "PNG") {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    // GIF
    if (buf.length > 10 && buf.toString("ascii", 0, 3) === "GIF") {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    // WebP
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
    // JPEG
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
    // ignore
  }
  return { width: 1024, height: 1024 };
}

function extFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("gif")) return "gif";
  return "png";
}

type MaterializedRef = {
  filePath: string;
  name: string;
  mimeType: string;
  width: number;
  height: number;
  size: number;
  sha256: string;
};

async function materializeReferenceImages(
  inputs: DoubaoMediaInput[] | undefined,
  tempDir: string,
  proxy: MuseProxyConfig | null,
  signal?: AbortSignal,
): Promise<MaterializedRef[]> {
  if (!inputs?.length) return [];
  const slice = inputs.slice(0, maxRefFiles);
  const refs: MaterializedRef[] = [];
  let totalBytes = 0;

  for (let i = 0; i < slice.length; i++) {
    signal?.throwIfAborted();
    const item = slice[i]!;
    let bytes: Uint8Array;
    let mimeType = item.mimeType || "image/png";

    if (item.type === "binary") {
      bytes = item.data;
    } else if (item.type === "base64") {
      const cleaned = item.data.includes(",") ? item.data.split(",").pop()! : item.data;
      bytes = new Uint8Array(Buffer.from(cleaned, "base64"));
    } else {
      const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(45000), signal]) : AbortSignal.timeout(45000);
      const resp = await fetchWithProxy(item.url, { method: "GET", signal: reqSignal }, proxy);
      if (!resp.ok) throw new Error(`下载参考图失败 (HTTP ${resp.status})`);
      mimeType = resp.headers.get("content-type")?.split(";")[0]?.trim() || mimeType;
      bytes = new Uint8Array(await resp.arrayBuffer());
    }

    if (bytes.byteLength === 0) continue;
    if (bytes.byteLength > maxSingleRefBytes) throw new Error(`参考图 #${i + 1} 体积超过 35MB 限制`);
    totalBytes += bytes.byteLength;
    if (totalBytes > maxTotalRefBytes) throw new Error("参考图总体积超过 120MB 限制");

    const ext = extFromMime(mimeType);
    const name = item.name?.trim() || `ref_${i + 1}.${ext}`;
    const filePath = join(tempDir, `ref_${i + 1}_${randomHex(4)}.${ext}`);
    await writeFile(filePath, bytes);
    const dims = readImageDimensions(bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    refs.push({
      filePath,
      name,
      mimeType,
      width: dims.width,
      height: dims.height,
      size: bytes.byteLength,
      sha256,
    });
  }
  return refs;
}

async function clickCdpPoint(page: MuseCdpClient, point: { x: number; y: number } | null | undefined, signal?: AbortSignal) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
  const hasFocus = await page.js<boolean>("document.hasFocus()").catch(() => false);
  if (hasFocus) {
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
  } else {
    // 离屏隐藏窗口在 Windows 上 hasFocus=false，CDP 坐标点击常被丢弃；
    // 通过 elementFromPoint 派发 DOM 鼠标/点击事件稳定触发 React 按钮。
    await page
      .js<boolean>(
        `(() => {
          const el = document.elementFromPoint(${Math.round(point.x)}, ${Math.round(point.y)});
          if (!el) return false;
          const target = el.closest('button,[role=button],[role=menuitem],[role=option],a') || el;
          const opts = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', clientX: ${Math.round(point.x)}, clientY: ${Math.round(point.y)} };
          try {
            target.dispatchEvent(new PointerEvent('pointerdown', opts));
            target.dispatchEvent(new MouseEvent('mousedown', opts));
            target.dispatchEvent(new PointerEvent('pointerup', opts));
            target.dispatchEvent(new MouseEvent('mouseup', opts));
            target.click();
          } catch {}
          return true;
        })()`,
      )
      .catch(() => false);
  }
  await sleep(160, signal);
}

async function pressCdpKey(page: MuseCdpClient, key: "Escape" | "Home" | "End" | "ArrowLeft" | "ArrowRight" | "Enter") {
  const map: Record<string, { code: string; windowsVirtualKeyCode: number }> = {
    Escape: { code: "Escape", windowsVirtualKeyCode: 27 },
    Home: { code: "Home", windowsVirtualKeyCode: 36 },
    End: { code: "End", windowsVirtualKeyCode: 35 },
    ArrowLeft: { code: "ArrowLeft", windowsVirtualKeyCode: 37 },
    ArrowRight: { code: "ArrowRight", windowsVirtualKeyCode: 39 },
    Enter: { code: "Enter", windowsVirtualKeyCode: 13 },
  };
  const info = map[key]!;
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key,
    code: info.code,
    windowsVirtualKeyCode: info.windowsVirtualKeyCode,
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code: info.code,
    windowsVirtualKeyCode: info.windowsVirtualKeyCode,
  });
}

async function checkPageStatus(page: MuseCdpClient, platform: DoubaoPlatform): Promise<{
  url: string;
  readyState: string;
  hasBdms: boolean;
  hasComposer: boolean;
  hasCaptcha: boolean;
  hasLoginDialog: boolean;
  regionRestricted: boolean;
}> {
  return page.js(
    `(() => {
      const visible = n => {
        try {
          const r = n && n.getBoundingClientRect ? n.getBoundingClientRect() : null;
          return Boolean(r && r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden');
        } catch { return false; }
      };
      const url = location.href || '';
      const hasComposer = [...document.querySelectorAll('[contenteditable=true],textarea')].some(n => visible(n) && !n.disabled);
      const hasCaptcha = Boolean(
        [...document.querySelectorAll('#captcha_container,.captcha_verify_container,.secsdk-captcha,iframe[src*="captcha"],iframe[src*="verify"]')].find(visible)
      );
      const dialogs = [...document.querySelectorAll('[role=dialog],[class*="login-modal"],[class*="auth-modal"]')].filter(n => {
        if (!visible(n)) return false;
        // 只认真正的登录弹窗：必须是覆盖较大区域的模态层，
        // 否则侧栏里的「登录」按钮 / Cookie 提示会被误判成登录态失效。
        try {
          const r = n.getBoundingClientRect();
          if (r.width < 240 || r.height < 180) return false;
          const pos = getComputedStyle(n).position;
          return pos === 'fixed' || pos === 'absolute';
        } catch { return false; }
      });
      const hasLoginDialog = dialogs.some(d => /扫码登录|手机号登录|密码登录|验证码登录|登录豆包|登录 Dola|Sign in|Log in|Continue with Google/i.test(d.innerText || ''));
      const regionRestricted = /region-restricted/i.test(url);
      const hasBdms = typeof window.bdms?.frontierSign === 'function';
      return {
        url,
        readyState: document.readyState,
        hasBdms,
        hasComposer,
        hasCaptcha,
        hasLoginDialog,
        regionRestricted,
      };
    })()`,
    { timeoutMs: 8000 },
  );
}

async function waitForDoubaoSessionWarm(page: MuseCdpClient, signal?: AbortSignal, timeoutMs = 30000): Promise<void> {
  // 关键：风控（710022004）校验的 device_id 来自页面自身的埋点 SDK 写入的
  // samantha_web_web_id / __tea_cache_tokens_497858。新版 SPA 刚把 bdms 挂上时，
  // 这些键还没写入、composer 也还是未水合的占位 textarea，此时立刻发签名请求会被判为
  // 「无设备指纹的脚本请求」。必须等页面真正完成水合（编辑器可用、技能栏挂载、
  // device_id 已生成）再提交，与参考项目 dbgzz 的 waitForPageReady 行为一致。
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const state = await page
      .js<{ hydrated: boolean; hasDeviceId: boolean; hasBdms: boolean }>(
        `(() => {
          const read = (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
          const tea = (() => { try { return (JSON.parse(read('__tea_cache_tokens_497858') || '{}').web_id) || ''; } catch { return ''; } })();
          const samantha = (() => { try { return (JSON.parse(read('samantha_web_web_id') || '{}').web_id) || ''; } catch { return ''; } })();
          const hydrated = [...document.querySelectorAll('[contenteditable=true],textarea')].some((n) => {
            const r = n.getBoundingClientRect();
            return r.width > 0 && !n.disabled;
          });
          return { hydrated, hasDeviceId: Boolean(samantha || tea), hasBdms: typeof window.bdms?.frontierSign === 'function' };
        })()`,
        { timeoutMs: 5000 },
      )
      .catch(() => null);
    if (state?.hydrated && state.hasBdms && state.hasDeviceId) {
      // 已实测：即便 device_id 已写入，过早提交仍会被风控判为脚本请求。
      // 与参考项目 dbgzz / scratch 验证一致 —— 等页面稳定数秒（埋点 SDK 上报、
      // 编辑器完全水合、技能栏挂载）再提交，同一账号同一请求即可 0 验证码出图。
      await sleep(6000, signal);
      return;
    }
    await sleep(500, signal);
  }
  // 超时不致命：交给后续签名请求自行判定
}

async function waitForPlatformReady(
  page: MuseCdpClient,
  platform: DoubaoPlatform,
  requireBdms: boolean,
  timeoutMs = 45000,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const meta = platformMeta(platform);
  let loginHits = 0;

  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const state = await checkPageStatus(page, platform).catch(() => null);
    if (state) {
      if (state.regionRestricted) {
        throw new Error(`${meta.label} 提示当前地区受限，请为该账号配置可用代理`);
      }
      if (state.hasCaptcha) {
        throw new Error(`${meta.label} 触发人机验证（captcha），请在「设置 → 豆包 / Dola 账号」点击“过验证”完成后重试`);
      }
      if (state.hasLoginDialog) {
        loginHits++;
        if (loginHits >= 3) {
          throw new Error(`${meta.label} 弹出登录框，登录态已过期，请重新登录`);
        }
      } else {
        loginHits = 0;
      }

      // 就绪判定放宽：
      //  - 必须已在目标站点（允许带路径 / 查询串，Dola 会跳 /chat/<id>）；
      //  - 不再强制 readyState === 'complete' —— 新版页面是 SPA，路由切换后
      //    readyState 长期停在 'interactive'，旧判定会一直等到超时（表现为
      //    「正在连接 Dola 页面…」卡死）；
      //  - 编辑器出现即视为可用。
      const onOrigin = state.url.startsWith(meta.origin);
      const ready =
        onOrigin
        && (state.readyState === "complete" || state.readyState === "interactive")
        && (requireBdms ? state.hasBdms : state.hasComposer);
      if (ready) return;
    }
    await sleep(400, signal);
  }
  throw new Error(`等待 ${meta.label} 页面加载就绪超时，请检查网络或代理设置`);
}

async function downloadMediaBytes(
  page: MuseCdpClient,
  url: string,
  account: DoubaoAccountRecord,
  expectedKind: "image" | "video",
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; mimeType: string }> {
  const meta = platformMeta(account.platform);
  const fallbackMime = expectedKind === "video" ? "video/mp4" : "image/png";

  // 1. 优先用带代理与 Cookie 的服务端 fetch 直接下载（避免大视频 base64 经过 CDP）
  try {
    const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(90000), signal]) : AbortSignal.timeout(90000);
    const response = await fetchWithProxy(
      url,
      {
        method: "GET",
        headers: {
          "User-Agent": defaultUserAgent,
          Referer: `${meta.origin}/`,
          Cookie: buildCookieHeader(account.cookies),
        },
        signal: reqSignal,
      },
      account.proxy,
    );
    if (response.ok) {
      const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() || fallbackMime;
      const bytes = new Uint8Array(await response.arrayBuffer());
      const minSize = expectedKind === "video" ? 8192 : 1024;
      if (bytes.byteLength >= minSize && !mimeType.startsWith("text/html")) {
        return { data: bytes, mimeType };
      }
    }
  } catch {
    // 回退到页面内 fetch
  }

  // 2. 回退：页面内带浏览器上下文下载并转 base64
  const fetched = await page.js<{ ok: boolean; mimeType?: string; base64?: string; error?: string }>(
    `(async () => {
      try {
        const res = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
        if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return { ok: true, mimeType: res.headers.get('content-type') || '', base64: btoa(binary) };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }
    })()`,
    { awaitPromise: true, timeoutMs: 90000 },
  );
  if (!fetched?.ok || !fetched.base64) {
    throw new Error(`下载生成的${expectedKind === "video" ? "视频" : "图片"}失败：${fetched?.error || "未知原因"}`);
  }
  const bytes = new Uint8Array(Buffer.from(fetched.base64, "base64"));
  const mimeType = fetched.mimeType?.split(";")[0]?.trim() || fallbackMime;
  return { data: bytes, mimeType };
}

// ========================= Doubao In-Page Signed API Helpers =========================

function buildDoubaoStartScript(requestId: string, payload: unknown, path: string): string {
  return `(() => {
    const requestId = ${JSON.stringify(requestId)};
    const requestPath = ${JSON.stringify(path)};
    const payload = ${JSON.stringify(JSON.stringify(payload))};
    window.__DSBUF = window.__DSBUF || {};
    const buffer = { events: [], done: false, error: null };
    window.__DSBUF[requestId] = buffer;
    (async () => {
      try {
        const read = (key) => { try { return localStorage.getItem(key) || ''; } catch { return ''; } };
        const tea = (() => { try { return JSON.parse(read('__tea_cache_tokens_497858') || '{}').web_id || ''; } catch { return ''; } })();
        const samantha = (() => { try { return JSON.parse(read('samantha_web_web_id') || '{}').web_id || ''; } catch { return ''; } })();
        const cookie = (name) => { const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : ''; };
        const params = {
          aid: '497858', real_aid: '497858',
          device_id: samantha || tea, device_platform: 'web', doubao_device_platform: 'web',
          web_platform: 'browser', fp: cookie('s_v_web_id'), language: 'zh',
          pc_version: ${JSON.stringify(doubaoPcVersion)}, doubao_pc_version: ${JSON.stringify(doubaoPcVersion)},
          pkg_type: 'release_version', region: cookie('flow_user_country') || 'CN', sys_region: cookie('flow_user_country') || 'CN',
          samantha_web: '1', tea_uuid: tea, tz_name: 'Asia/Shanghai',
          'use-olympus-account': '1', version_code: ${JSON.stringify(doubaoVersionCode)}, web_id: tea,
          msToken: cookie('msToken'), web_tab_id: (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)),
        };
        const query = Object.keys(params).sort()
          .filter((k) => params[k] !== '' && params[k] != null)
          .map((k) => k + '=' + encodeURIComponent(params[k])).join('&');
        let bogus = '';
        try {
          const signed = await window.bdms.frontierSign(query);
          bogus = (signed && (signed['X-Bogus'] || signed.a_bogus)) || (typeof signed === 'string' ? signed : '');
        } catch (e) { buffer.error = '生成签名失败：' + (e && e.message || e); buffer.done = true; return; }
        if (!bogus) { buffer.error = '页面未返回可用签名，请重试'; buffer.done = true; return; }

        const headers = { 'Content-Type': 'application/json', 'agw-js-conv': 'str' };
        const csrf = cookie('passport_csrf_token');
        if (csrf) headers['x-tt-passport-csrf-token'] = csrf;

        const res = await fetch(requestPath + '?' + query + '&X-Bogus=' + encodeURIComponent(bogus), {
          method: 'POST', headers, body: payload, credentials: 'include',
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          buffer.error = 'HTTP ' + res.status + '：' + String(detail).slice(0, 300);
          buffer.done = true;
          return;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          const lines = pending.split('\\n');
          pending = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const body = trimmed.slice(5).trim();
            if (!body || body === '{}') continue;
            buffer.events.push(body);
          }
        }
        if (pending.trim().startsWith('data:')) {
          const tail = pending.trim().slice(5).trim();
          if (tail && tail !== '{}') buffer.events.push(tail);
        }
        buffer.done = true;
      } catch (e) {
        buffer.error = String(e && e.message || e);
        buffer.done = true;
      }
    })();
    return true;
  })()`;
}

async function runDoubaoSignedStream(
  page: MuseCdpClient,
  payload: unknown,
  path: string,
  timeoutMs: number,
  signal?: AbortSignal,
  onChunk?: (totalEvents: number) => void,
): Promise<string[]> {
  const requestId = `db_${Date.now().toString(36)}_${randomHex(6)}`;
  const events: string[] = [];
  const deadline = Date.now() + timeoutMs;

  try {
    await page.js(buildDoubaoStartScript(requestId, payload, path));
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      await sleep(180, signal);
      const pulled = await page
        .js<{ events: string[]; done: boolean; error: string | null } | null>(
          `(() => {
            const b = window.__DSBUF && window.__DSBUF[${JSON.stringify(requestId)}];
            if (!b) return null;
            const ev = b.events.splice(0, b.events.length);
            return { events: ev, done: Boolean(b.done), error: b.error || null };
          })()`,
        )
        .catch(() => null);
      if (!pulled) continue;
      if (pulled.events.length) {
        events.push(...pulled.events);
        onChunk?.(events.length);
      }
      if (pulled.error) throw new Error(pulled.error);
      if (pulled.done) return events;
    }
    throw new Error("豆包接口流式响应超时");
  } finally {
    await page
      .js(`(() => { try { delete window.__DSBUF?.[${JSON.stringify(requestId)}]; } catch {} return true; })()`)
      .catch(() => {});
  }
}

function unwrapDoubaoEvent(value: unknown): Record<string, unknown> | null {
  let current: unknown = value;
  for (let i = 0; i < 3 && typeof current === "string"; i++) {
    try {
      current = JSON.parse(current);
    } catch {
      return null;
    }
  }
  return current && typeof current === "object" ? (current as Record<string, unknown>) : null;
}

function extractDoubaoEventText(event: Record<string, unknown>): string {
  const data = unwrapDoubaoEvent(event.event_data ?? event);
  const msg = unwrapDoubaoEvent(data?.message ?? data);
  const content = msg?.content;
  if (typeof content === "string") {
    try {
      const parsed = JSON.parse(content) as { text?: string };
      if (typeof parsed?.text === "string") return parsed.text;
    } catch {
      return content;
    }
  } else if (content && typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    const blocks = obj.content_block;
    if (Array.isArray(blocks)) {
      let text = "";
      for (const b of blocks as Array<Record<string, unknown>>) {
        if (b?.block_type === 10000) {
          const tb = (b.content as Record<string, unknown> | undefined)?.text_block as { text?: string } | undefined;
          if (typeof tb?.text === "string") text += tb.text;
        }
      }
      if (text) return text;
    }
  }
  if (typeof event.text === "string") return event.text;
  const fin = (event.msg_finish_attr ?? event.msgFinishAttr ?? event.answer_finish_attr ?? event.answerFinishAttr) as
    | { brief?: string }
    | undefined;
  if (typeof fin?.brief === "string" && fin.brief) return fin.brief;
  return "";
}

function extractDoubaoImageUrlsFromEvent(event: Record<string, unknown>): string[] {
  const found = new Map<string, string>();
  const addUrl = (id: string, rawUrl: unknown) => {
    if (typeof rawUrl !== "string" || !/^https?:\/\//i.test(rawUrl)) return;
    const clean = rawUrl.replace(/\\u0026/g, "&").replace(/&amp;/g, "&");
    found.set(id || clean, clean);
  };

  // 1. /samantha/chat/completion content_type === 2010
  const data = unwrapDoubaoEvent(event.event_data ?? event);
  const msg = unwrapDoubaoEvent(data?.message ?? data);
  if (msg && msg.content_type === 2010) {
    const content = unwrapDoubaoEvent(msg.content);
    const items = Array.isArray(content?.data) ? (content.data as Array<Record<string, unknown>>) : [];
    for (const item of items) {
      const url =
        (item.image_ori as { url?: string } | undefined)?.url
        || (item.image_raw as { url?: string } | undefined)?.url
        || (item.image_thumb as { url?: string } | undefined)?.url
        || item.url;
      addUrl(String(item.key ?? item.id ?? ""), url);
    }
  }

  // 2. /chat/completion creation_block (block_type === 2074)
  const readBlocks = (blocks: unknown) => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks as Array<Record<string, unknown>>) {
      if (block?.block_type !== 2074) continue;
      const content = block.content as Record<string, unknown> | undefined;
      const contentObj = block.content_obj as Record<string, unknown> | undefined;
      const creations =
        ((content?.creation_block as Record<string, unknown> | undefined)?.creations
          ?? contentObj?.creations
          ?? content?.creations) as Array<Record<string, unknown>> | undefined;
      if (!Array.isArray(creations)) continue;
      for (const creation of creations) {
        if (creation?.type !== 1) continue;
        const image = creation.image as Record<string, unknown> | undefined;
        const url = [
          (image?.image_ori as { url?: string } | undefined)?.url,
          (image?.image_ori_raw as { url?: string } | undefined)?.url,
          (image?.image_raw as { url?: string } | undefined)?.url,
          (image?.image_preview as { url?: string } | undefined)?.url,
          (image?.image_thumb as { url?: string } | undefined)?.url,
        ].find(v => typeof v === "string" && /^https?:\/\//i.test(v));
        addUrl(String(image?.key ?? creation.id ?? ""), url);
      }
    }
  };

  const readContainer = (val: unknown) => {
    const container = unwrapDoubaoEvent(val);
    if (!container || container.user_type === 1 || container.role === "user") return;
    readBlocks(container.content_block);
    readBlocks(container.content_blocks);
    readBlocks(container.content_blocks_v2);
    readBlocks(unwrapDoubaoEvent(container.content)?.content_block);
    const packets = unwrapDoubaoEvent((container.ext as Record<string, unknown> | undefined)?.creation_full_content);
    if (Array.isArray(packets)) {
      readBlocks((packets as Array<{ BlockInfo?: { BlockContent?: unknown } }>).map(p => p?.BlockInfo?.BlockContent));
    }
  };

  readContainer(event);
  readContainer(event.message);
  if (Array.isArray(event.patch_op)) {
    for (const op of event.patch_op as Array<{ patch_object?: number; patch_value?: unknown }>) {
      if (op?.patch_object === 1 || op?.patch_object === 50) readContainer(op.patch_value);
    }
  }

  return [...found.values()];
}

type UploadedTosAttachment = {
  uri: string;
  name: string;
  width: number;
  height: number;
  format: string;
  size: number;
};

async function uploadDoubaoRefFilesToTos(
  page: MuseCdpClient,
  refs: MaterializedRef[],
  signal?: AbortSignal,
): Promise<UploadedTosAttachment[]> {
  if (!refs.length) return [];

  await installDoubaoUploadWatchdog(page);

  // 安装 TOS 上传拦截器
  await page.js(`(() => {
    window.__DS_UPLOADS__ = window.__DS_UPLOADS__ || [];
    window.__DS_UPLOAD_FAILED__ = '';
    if (window.__DS_UPLOAD_PATCHED__) return true;
    window.__DS_UPLOAD_PATCHED__ = true;
    const record = (u, ok) => {
      // Dola 与豆包使用不同的 TOS 上传域名：
      //   豆包 tos-lq-x.bytedancevod.com
      //   Dola  tos-*-x.bytedancevod.com / *.byteintlapi.com 等
      // 因此不能只匹配固定域名，改为匹配任意 /upload/v1/tos- 路径。
      if (typeof u === 'string' && u.indexOf('/upload/v1/tos-') >= 0) {
        const key = u.split('/upload/v1/')[1].split('?')[0];
        if (!key) return;
        if (ok === false) { window.__DS_UPLOAD_FAILED__ = key; return; }
        if (ok === true && window.__DS_UPLOADS__.indexOf(key) < 0) window.__DS_UPLOADS__.push(key);
      }
    };
    // 判定规则（关键）：
    // TOS 上传常以 no-cors / opaque 方式发出，响应 status 为 0、res.ok 恒为 false，
    // 但字节实际已经写入成功。旧实现把 opaque 响应当失败，导致「参考图上传到豆包失败」
    // 误报。这里改为：只有真正的网络异常（catch）才判失败；HTTP 2xx 与 opaque(0) 都算成功。
    const classify = res => {
      if (!res) return true;
      const status = Number(res.status || 0);
      if (status === 0) return true;          // opaque / no-cors：无法读取，视为成功
      return status >= 200 && status < 400;   // 3xx 由浏览器自动跟随，也算成功
    };
    const of = window.fetch;
    window.fetch = function() {
      const a = arguments;
      const u = typeof a[0] === 'string' ? a[0] : (a[0] && a[0].url) || '';
      return of.apply(this, a).then(function(res) { record(u, classify(res)); return res; })
        .catch(function(err) { record(u, false); throw err; });
    };
    const oo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(m, u) { this.__u = String(u); return oo.apply(this, arguments); };
    const os = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function() {
      const xhr = this;
      xhr.addEventListener('load', function() {
        const status = Number(xhr.status || 0);
        record(xhr.__u, status === 0 || (status >= 200 && status < 400));
      });
      xhr.addEventListener('error', function() { record(xhr.__u, false); });
      return os.apply(this, arguments);
    };
    return true;
  })()`);

  const uploaded: UploadedTosAttachment[] = [];
  for (const ref of refs) {
    signal?.throwIfAborted();
    const before = await page.js<number>("(window.__DS_UPLOADS__ || []).length").catch(() => 0);
    await page.js(`(() => { document.querySelectorAll('input[type=file]').forEach(i => { try { i.value = ''; } catch {} }); return true; })()`).catch(() => {});

    // 同样需要先激活 composer：新版页面首屏不渲染 file input
    const nodeIds = await waitForComposerFileInput(page, signal);
    if (!nodeIds.length) {
      throw new Error("未检测到豆包页面的图片上传入口，请确认账号页面输入框可用后重试");
    }

    await page.send("DOM.setFileInputFiles", { files: [ref.filePath], nodeId: nodeIds[0] });

    const deadline = Date.now() + 60000;
    let uri = "";
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      await sleep(450, signal);
      const list = await page.js<string[]>("window.__DS_UPLOADS__ || []").catch(() => []);
      const fresh = list.slice(before);
      if (fresh.length) {
        uri = fresh[fresh.length - 1]!;
        break;
      }
      const failed = await page.js<string>("window.__DS_UPLOAD_FAILED__ || ''").catch(() => "");
      if (failed) throw new Error(`参考图上传到豆包失败 (${failed})`);
    }
    if (!uri) throw new Error("参考图上传到豆包超时");    const format = (uri.split(".").pop() || extFromMime(ref.mimeType)).toLowerCase();
    uploaded.push({
      uri,
      name: ref.name,
      width: ref.width,
      height: ref.height,
      format,
      size: ref.size,
    });
  }
  return uploaded;
}

function buildDoubaoAttachmentMessage(attachments: UploadedTosAttachment[]) {
  return {
    local_message_id: randomUUID(),
    content_block: [
      {
        block_type: 10052,
        content: {
          attachment_block: {
            attachments: attachments.map(item => ({
              type: 1,
              identifier: randomUUID(),
              image: {
                name: item.name,
                uri: item.uri,
                image_ori: { url: "", width: item.width, height: item.height, format: item.format, url_formats: {} },
              },
              parse_state: 0,
              review_state: 1,
              upload_status: 1,
              progress: 100,
              src: "",
            })),
          },
          pc_event_block: "",
        },
        block_id: randomUUID(),
        parent_id: "",
        meta_info: [],
        extra_info: {},
        append_fields: [],
      },
    ],
    message_status: 0,
  };
}

function parseDoubaoStreamErrors(events: string[]): { error: Error | null; text: string; imageUrls: string[] } {
  const urls: string[] = [];
  const seen = new Set<string>();
  let text = "";

  for (const raw of events) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }

    const nested = unwrapDoubaoEvent(event.event_data);
    const nestedCode = Number(nested?.error_code ?? nested?.code ?? nested?.err_code ?? 0);
    if (nestedCode) {
      const msg = String(nested?.error_msg ?? nested?.message ?? nested?.msg ?? "未知错误");
      if (doubaoRiskErrorCodes.includes(nestedCode)) {
        return { error: new Error(`豆包触发人机验证（${nestedCode}），请在设置中点击过验证后重试`), text, imageUrls: urls };
      }
      return { error: new Error(`豆包返回错误 ${nestedCode}：${msg}`), text, imageUrls: urls };
    }

    const code = Number(event.error_code ?? event.code ?? event.err_code ?? 0);
    if (code) {
      const msg = String(event.error_msg ?? event.message ?? event.msg ?? "未知错误");
      if (doubaoRiskErrorCodes.includes(code)) {
        return { error: new Error(`豆包触发人机验证（${code}），请在设置中点击过验证后重试`), text, imageUrls: urls };
      }
      return { error: new Error(`豆包返回错误 ${code}：${msg}`), text, imageUrls: urls };
    }
    const streamErr = (event.STREAM_ERROR ?? event.stream_error) as Record<string, unknown> | undefined;
    if (streamErr) {
      const ec = Number(streamErr.error_code ?? streamErr.code ?? 0);
      const em = String(streamErr.error_msg ?? streamErr.message ?? "流式错误");
      if (doubaoRiskErrorCodes.includes(ec)) {
        return { error: new Error(`豆包触发人机验证（${ec}），请在设置中点击过验证后重试`), text, imageUrls: urls };
      }
      return { error: new Error(`豆包流式错误 ${ec}：${em}`), text, imageUrls: urls };
    }

    const delta = extractDoubaoEventText(event);
    if (delta) text += delta;

    for (const u of extractDoubaoImageUrlsFromEvent(event)) {
      if (!seen.has(u)) {
        seen.add(u);
        urls.push(u);
      }
    }
  }

  if (captchaTextPattern.test(text)) {
    return { error: new Error("豆包要求完成人机验证，请在设置中点击过验证后重试"), text, imageUrls: urls };
  }
  if (quotaTextPattern.test(text)) {
    return { error: new Error(`豆包账号今日创作额度不足：${text.slice(0, 80)}`), text, imageUrls: urls };
  }
  if (!urls.length && rateLimitTextPattern.test(text)) {
    return { error: new Error("豆包提示当前访问频繁，请稍后重试"), text, imageUrls: urls };
  }
  return { error: null, text, imageUrls: urls };
}

async function runDoubaoImageOnPage(
  page: MuseCdpClient,
  account: DoubaoAccountRecord,
  params: DoubaoGenerateImageParams,
  refs: MaterializedRef[],
  timeoutMs: number,
): Promise<DoubaoGeneratedAsset[]> {
  params.onProgress?.({ stage: "submitting", percent: 12, message: "正在连接豆包页面…" });
  await waitForPlatformReady(page, account.platform, account.platform === "doubao", 45000, params.signal);
  if (account.platform === "doubao") {
    // 等编辑器水合 + 埋点 device_id 写入后再发签名请求，否则会触发风控 710022004
    params.onProgress?.({ stage: "submitting", percent: 15, message: "正在等待豆包页面完成初始化…" });
    await waitForDoubaoSessionWarm(page, params.signal);
  }

  const model = params.model || "Seedream 4.5";
  const ratio = params.ratio || "1:1";
  const count = Math.max(1, Math.min(4, params.n ?? 1));
  if (refs.length) {
    params.onProgress?.({ stage: "submitting", percent: 18, message: `正在上传 ${refs.length} 张参考图…` });
  }
  const attachments = refs.length ? await uploadDoubaoRefFilesToTos(page, refs, params.signal) : [];
  params.onProgress?.({ stage: "submitting", percent: 26, message: "正在提交豆包生图请求…" });

  const buildChatRefPayload = () => {
    const nowMs = Date.now();
    const textPrompt = ratio
      ? `请参考上传的图片，使用 ${model} 模型生成 ${ratio} 比例的图片：${params.prompt}`
      : `请参考上传的图片，使用 ${model} 模型生成图片：${params.prompt}`;
    return {
      client_meta: {
        local_conversation_id: `local_${randomHex(16)}`,
        conversation_id: "",
        bot_id: doubaoDefaultBotId,
        last_section_id: "",
        last_message_index: null,
      },
      messages: [
        buildDoubaoAttachmentMessage(attachments),
        {
          local_message_id: randomUUID(),
          content_block: [
            {
              block_type: 10000,
              content: { text_block: { text: textPrompt, icon_url: "", icon_url_dark: "", summary: "" }, pc_event_block: "" },
              block_id: randomUUID(),
              parent_id: "",
              meta_info: [],
              append_fields: [],
            },
          ],
          message_status: 0,
        },
      ],
      option: {
        send_message_scene: "",
        create_time_ms: nowMs,
        collect_id: "",
        is_audio: false,
        answer_with_suggest: false,
        agent_mode: 2,
        tts_switch: false,
        need_deep_think: 0,
        click_clear_context: false,
        from_suggest: false,
        is_regen: false,
        is_replace: false,
        is_from_click_option: false,
        is_from_click_softlink: false,
        disable_sse_cache: false,
        select_text_action: "",
        is_select_text: false,
        resend_for_regen: false,
        scene_type: 0,
        unique_key: randomUUID(),
        start_seq: 0,
        need_create_conversation: true,
        conversation_init_option: { need_ack_conversation: true },
        conversation_init_ext: { model_item_key: "0", reasoning_effort: "0", mode_id: "1" },
        regen_query_id: [],
        edit_query_id: [],
        regen_instruction: "",
        no_replace_for_regen: false,
        message_from: 0,
        shared_app_name: "",
        shared_app_id: "",
        sse_recv_event_options: { support_chunk_delta: true },
        is_ai_playground: false,
        is_old_user: true,
        recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(nowMs / 1000), append_sse_event_scene: 0 },
        message_storage_type: 0,
        related_deleted_message_ids: {},
        connector_info_list: [],
        model_config: { model_item_key: "0", model_extra_params: {}, reasoning_effort: 0 },
        aggregate_params: {
          conversation_mode: "1",
          mode_id: "1",
          model_item_key: "0",
          agent_mode: "2",
          reasoning_effort: "0",
          provider_id: "",
        },
        conversation_mode: 1,
      },
      user_context: [],
      ext: {
        agent_mode: "2",
        use_deep_think: "0",
        sub_conv_firstmet_type: "1",
        collection_id: "",
        is_finish: "1",
        conversation_init_option: JSON.stringify({ need_ack_conversation: true }),
        commerce_credit_config_enable: "0",
      },
    };
  };

  const buildSamanthaPayload = () => ({
    messages: [
      {
        content: JSON.stringify({ text: params.prompt, model: mapImageSkillModel(model), ratio }),
        content_type: 2009,
        attachments: attachments.map(item => ({
          type: "image",
          key: item.uri,
          extra: { refer_types: "overall" },
        })),
        references: [],
        skill: {
          skill_type: 3,
          skill_type_no_default: 3,
          skill_id: "3",
          skill_id_no_default: "3",
        },
      },
    ],
    completion_option: {
      is_regen: false,
      with_suggest: true,
      need_create_conversation: true,
      launch_stage: 1,
      is_replace: false,
      is_delete: false,
      is_ai_playground: false,
      memory_type: 2,
      message_from: 0,
      use_deep_think: false,
      use_auto_cot: false,
      resend_for_regen: false,
      enable_commerce_credit: false,
      action_bar_skill_id: 3,
    },
    evaluate_option: { web_ab_params: "" },
    local_conversation_id: `local_${randomHex(16)}`,
    local_message_id: `msg_${randomHex(16)}`,
  });

  // 对齐参考项目 dbgzz/gateway.ts：
  // - 有参考图时优先走 /chat/completion + block_type 10052 附件消息，从 creation_block (2074) 拿高清原图；
  // - 无参考图时直接走 /samantha/chat/completion（skill_id=3, content_type=2009 → 2010）。
  let events: string[] = [];
  let parsed: { error: Error | null; text: string; imageUrls: string[] } = { error: null, text: "", imageUrls: [] };

  if (attachments.length > 0) {
    events = await runDoubaoSignedStream(page, buildChatRefPayload(), doubaoCompletionPath, timeoutMs, params.signal, n => {
      params.onProgress?.({ stage: "generating", percent: Math.min(86, 30 + n * 3), message: "豆包参考生图生成中" });
    });
    parsed = parseDoubaoStreamErrors(events);
    if (parsed.error) throw parsed.error;

    if (!parsed.imageUrls.length) {
      events = await runDoubaoSignedStream(page, buildSamanthaPayload(), doubaoSamanthaPath, timeoutMs, params.signal, n => {
        params.onProgress?.({ stage: "generating", percent: Math.min(86, 34 + n * 4), message: "豆包生图重试中" });
      });
      parsed = parseDoubaoStreamErrors(events);
      if (parsed.error) throw parsed.error;
    }
  } else {
    events = await runDoubaoSignedStream(page, buildSamanthaPayload(), doubaoSamanthaPath, timeoutMs, params.signal, n => {
      params.onProgress?.({ stage: "generating", percent: Math.min(86, 30 + n * 4), message: "豆包生图生成中" });
    });
    parsed = parseDoubaoStreamErrors(events);
    if (parsed.error) throw parsed.error;
  }

  if (!parsed.imageUrls.length) {
    throw new Error(`豆包未返回生成图片（收到 ${events.length} 个事件${parsed.text ? `，回复：${parsed.text.slice(0, 100)}` : ""}）`);
  }

  params.onProgress?.({ stage: "downloading", percent: 94, exact: true, message: "正在下载高清原图…" });
  const assets: DoubaoGeneratedAsset[] = [];
  for (const url of parsed.imageUrls.slice(0, count)) {
    const dl = await downloadMediaBytes(page, url, account, "image", params.signal);
    assets.push({
      mediaType: "image",
      type: "binary",
      data: dl.data,
      mimeType: dl.mimeType,
    });
  }
  return assets;
}

// ========================= Doubao DOM Video Composer Automation =========================

const composerPickExpr = `(() => {
  // 新版页面把真实编辑器包在 [data-testid=chat_input_input] 容器里（内部是 tiptap
  // 的 [contenteditable=true]，有时还有一层 textarea 影子）。旧实现只在全页找
  // contenteditable/textarea，容易命中侧栏搜索框，导致输入/技能栏判定全部错位。
  const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
  const container = document.querySelector('[data-testid=chat_input_input]');
  if (container) {
    const inner = [...container.querySelectorAll('[contenteditable=true],textarea')].filter(n => visible(n) && !n.disabled);
    const ce = inner.filter(n => n.getAttribute('contenteditable') === 'true');
    const picked = ce.length ? ce[ce.length - 1] : inner[inner.length - 1];
    if (picked) return picked;
  }
  const all = [...document.querySelectorAll('[contenteditable=true],textarea')]
    .filter(n => visible(n) && !n.disabled);
  if (!all.length) return null;
  const ce = all.filter(n => n.getAttribute('contenteditable') === 'true');
  return ce.length ? ce[ce.length - 1] : all[all.length - 1];
})()`;

async function readDoubaoComposerState(page: MuseCdpClient): Promise<{
  mode: string;
  model?: string;
  ratio?: string;
  resolution?: string;
  duration?: number;
}> {
  return page
    .js<{ mode: string; model?: string; ratio?: string; resolution?: string; duration?: number }>(
      `(() => {
        try {
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden'; } catch { return false; } };
          const norm = s => (s || '').replace(/\\s+/g, ' ').trim();
          const input = ${composerPickExpr};
          if (!input) return { mode: 'chat' };
          const chip = [...document.querySelectorAll('[data-testid=skill_input_exit_button]')].find(visible);
          const chipText = chip ? norm(chip.innerText || chip.textContent) : '';
          const modeBtn = [...document.querySelectorAll('#chat_input_action_mode,[data-testid=chat_input_action_mode]')].find(visible);
          const modeBtnText = modeBtn ? norm(modeBtn.innerText || modeBtn.textContent) : '';
          const placeholder = input.getAttribute('placeholder') || input.getAttribute('data-placeholder') || '';
          const comp = document.querySelector('[data-testid="chat_input"]') || input.closest('form') || document;
          const chipRect = chip ? chip.getBoundingClientRect() : null;
          const toolbarBtns = [...comp.querySelectorAll('button,[role=button]')].filter(visible);
          const near = chipRect
            ? [...document.querySelectorAll('button,[role=button]')].filter(n => visible(n) && Math.abs(n.getBoundingClientRect().bottom - chipRect.bottom) < 60)
            : [];
          const allBtns = [...new Set([...toolbarBtns, ...near])];
          const nearTexts = allBtns.map(n => norm(n.innerText || n.textContent)).filter(Boolean);
          const modelRaw = nearTexts.find(s => /^模型\\s*\\S/.test(s) || /Seedance/i.test(s)) || '';
          const model = modelRaw ? modelRaw.replace(/^模型\\s*/, '').trim() : undefined;
          let ratio;
          let resolution;
          let duration;
          for (const raw of nearTexts) {
            const compact = raw.replace(/\\s+/g, '').replace(/：/g, ':');
            if (!ratio) {
              const rm = compact.match(/(?:^|[·.,|/])(\\d+:\\d+)(?:$|[·.,|/])/);
              if (rm) ratio = rm[1];
            }
            if (!resolution) {
              const resM = raw.match(/(?:^|[\\s·.,|/])(480p|720p|1080p|2k|4k)(?:$|[\\s·.,|/])/i);
              if (resM) resolution = resM[1].toLowerCase();
            }
            if (duration === undefined) {
              const durM = raw.match(/(?:^|[\\s·.,|/])(\\d{1,2})\\s*(?:s|秒)(?:$|[\\s·.,|/])/i);
              if (durM) {
                const sec = Number(durM[1]);
                if (sec >= 3 && sec <= 60) duration = sec;
              }
            }
          }
          const video = /视频生成|生成视频|video/i.test(chipText)
            || /视频生成|生成视频/i.test(modeBtnText)
            || /描述你想要的视频/.test(placeholder);
          const image = !video && (/图像生成|图片生成|生成图片|画图|image/i.test(chipText)
            || /图像生成|图片生成/i.test(modeBtnText)
            || /描述你想要的图片|描述你想生成的图片/.test(placeholder));
          return { mode: video ? 'video' : image ? 'image' : 'chat', model, ratio, resolution, duration };
        } catch {
          return { mode: 'chat' };
        }
      })()`,
    )
    .catch(() => ({ mode: "chat" }));
}

async function enterDoubaoVideoMode(page: MuseCdpClient, signal?: AbortSignal): Promise<boolean> {
  // 新版页面的技能栏（视频生成 / 图片生成）只在编辑器与用户配置就绪后挂载
  await activateComposer(page, signal).catch(() => false);

  const waitVideoControlsMounted = async (ms = 6000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const ready = await page
        .js<{ mode: boolean; hasParams: boolean }>(
          `(() => {
            const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
            const chip = [...document.querySelectorAll('[data-testid=skill_input_exit_button]')].find(vis);
            const barText = (document.querySelector('[data-testid="chat_input"]')?.innerText || '').replace(/\\s+/g, ' ').trim();
            const mode = Boolean((chip && /视频生成|生成视频|video/i.test(chip.innerText || '')) || /视频生成/.test(barText) && /模型/.test(barText));
            const hasParams = /模型/.test(barText) && /\\d+s/.test(barText);
            return { mode, hasParams };
          })()`,
        )
        .catch(() => ({ mode: false, hasParams: false }));
      if (ready.mode && ready.hasParams) return true;
      await sleep(350, signal);
    }
    return (await readDoubaoComposerState(page)).mode === "video";
  };

  let state = await readDoubaoComposerState(page);
  if (state.mode === "video") {
    await waitVideoControlsMounted(4000);
    return true;
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    signal?.throwIfAborted();
    // 优先直接 DOM 点击精确的 skill_bar_button_17（派发完整 pointer/mouse 事件，兼容离屏无焦点窗口）
    const directClicked = await page
      .js<boolean>(
        `(() => {
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
          const norm = s => (s || '').replace(/\\s+/g, ' ').trim();
          const exact = [...document.querySelectorAll('[data-testid=skill_bar_button_17]')].find(visible);
          const fallback = [...document.querySelectorAll('[data-testid^=skill_bar_button_],button,[role=button],[role=menuitem]')].find(n =>
            visible(n) && /^(?:AI\\s*)?(?:视频生成|生成视频)$/i.test(norm(n.innerText || n.getAttribute('aria-label'))),
          );
          const target = exact || fallback;
          if (!target) return false;
          try { target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
          const r = target.getBoundingClientRect();
          const opts = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) };
          try {
            target.dispatchEvent(new PointerEvent('pointerdown', opts));
            target.dispatchEvent(new MouseEvent('mousedown', opts));
            target.dispatchEvent(new PointerEvent('pointerup', opts));
            target.dispatchEvent(new MouseEvent('mouseup', opts));
          } catch {}
          target.click();
          return true;
        })()`,
      )
      .catch(() => false);

    if (directClicked) {
      if (await waitVideoControlsMounted(6000)) return true;
    }

    // 若按钮被折叠在「更多技能」菜单中，先展开菜单再点
    const openedMore = await page
      .js<boolean>(
        `(() => {
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
          const norm = s => (s || '').replace(/\\s+/g, ' ').trim();
          const comp = document.querySelector('[data-testid="chat_input"]') || document;
          const btn = [...comp.querySelectorAll('button,[role=button]')].find(n =>
            visible(n) && (n.id === 'chat_input_action_mode' || n.getAttribute('data-testid') === 'chat_input_action_mode' || /^(?:更多|更多技能|More|Tools)$/i.test(norm(n.innerText || n.getAttribute('aria-label')))),
          );
          if (!btn) return false;
          btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
          btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
          btn.click();
          return true;
        })()`,
      )
      .catch(() => false);
    if (openedMore) {
      await sleep(600, signal);
      const clickedItem = await page
        .js<boolean>(
          `(() => {
            const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
            const item = [...document.querySelectorAll('[role=menuitem],[role=option],button,[role=button]')].find(n =>
              visible(n) && /^(?:AI\\s*)?(?:视频生成|生成视频)$/i.test((n.innerText || '').replace(/\\s+/g, ' ').trim()),
            );
            if (!item) return false;
            item.click();
            return true;
          })()`,
        )
        .catch(() => false);
      if (clickedItem && (await waitVideoControlsMounted(6000))) return true;
    }
    await sleep(600, signal);
  }
  return false;
}

async function trySelectDoubaoVideoModel(page: MuseCdpClient, model: string, account: DoubaoAccountRecord, signal?: AbortSignal): Promise<string> {
  const current = await readDoubaoComposerState(page);
  const normName = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  if (current.model && normName(current.model) === normName(model)) return current.model;

  // 等待「模型」按钮挂载完成
  const openModelMenu = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      signal?.throwIfAborted();
      const alreadyOpen = await page
        .js<boolean>(
          `(() => [...document.querySelectorAll('[role=menu],[role=listbox]')].some(m => {
            try { return m.getBoundingClientRect().width > 0 && /Seedance/i.test(m.innerText || ''); } catch { return false; }
          }))()`,
        )
        .catch(() => false);
      if (alreadyOpen) return true;

      await page
        .js<boolean>(
          `(() => {
            const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
            const comp = document.querySelector('[data-testid="chat_input"]') || document;
            const target = [...comp.querySelectorAll('button,[role=button]')].find(n =>
              visible(n) && /模型|Seedance|即梦/i.test((n.innerText || n.getAttribute('aria-label') || '').trim()),
            );
            if (!target) return false;
            target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
            target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            target.click();
            return true;
          })()`,
        )
        .catch(() => false);
      await sleep(650, signal);
    }
    return false;
  };

  if (!(await openModelMenu())) {
    return current.model || model;
  }

  const wanted = normName(model);
  const picked = await page
    .js<{ picked: string; fallback: boolean; available: string[] } | null>(
      `(() => {
        const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
        const menu = [...document.querySelectorAll('[role=menu],[role=listbox]')].find(m => vis(m) && /Seedance/i.test(m.innerText || ''));
        if (!menu) return null;
        const rawItems = [...menu.querySelectorAll('[role=menuitem],[role=option],[data-radix-collection-item]')].filter(vis);
        const parsed = rawItems.map(el => {
          const rawText = el.innerText || '';
          const firstLine = rawText.split(/\\r?\\n/).map(s => s.trim()).filter(Boolean)[0] || '';
          const locked = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true' || /升级|开通会员|VIP/.test(rawText));
          return { el, name: firstLine, norm: firstLine.replace(/\\s+/g, '').toLowerCase(), locked };
        }).filter(x => x.name);

        const wanted = ${JSON.stringify(wanted)};
        const unlocked = parsed.filter(x => !x.locked);
        // 1. 优先精准命中且未锁定（非 VIP 升级项）
        let chosen = unlocked.find(x => x.norm === wanted);
        let fallback = false;
        // 2. 普通免费模型被锁时才降级；订阅模型的账号池已按 VIP 分层，不能把 2.5 偷换成 Fast。
        if (!chosen && unlocked.length > 0 && !${isDoubaoVipModel(model)}) {
          fallback = true;
          chosen = unlocked.find(x => x.norm === 'seedance2.0fast')
            || unlocked.find(x => x.norm.includes('fast'))
            || unlocked[0];
        }
        if (!chosen) return { picked: '', fallback: false, available: unlocked.map(x => x.name) };
        chosen.el.click();
        return { picked: chosen.name, fallback, available: unlocked.map(x => x.name) };
      })()`,
    )
    .catch(() => null);

  await sleep(400, signal);
  if (!picked?.picked) {
    await pressCdpKey(page, "Escape");
    await sleep(200, signal);
  }
  const after = await readDoubaoComposerState(page);
  const actual = after.model || picked?.picked || current.model || model;
  const normalize = (name: string) => name.replace(/\s+/g, "").toLowerCase();
  if (isDoubaoVipModel(model, account.platform) && normalize(actual) !== normalize(model)) {
    throw new Error(`当前账号未解锁 ${model}（需要开通订阅/升级套餐，页面当前为 ${actual}），将自动切换其他订阅账号。`);
  }
  // 仅在「请求会员模型但出现升级标记」时确认免费；其余情况交给专门的订阅探测读取完整菜单，避免误判 VIP。
  if (picked?.fallback && isDoubaoVipModel(model, account.platform)) {
    await doubaoStore.markSubscription(account.id, "free", "auto").catch(() => {});
  }
  if (picked?.fallback) {
    console.log(`[Doubao] 账号未开通 ${model}（需升级 VIP），已自动切换至可用模型: ${actual}`);
  }
  return actual;
}

/** 探测当前账号的视频模型菜单：同时返回模型解锁状态与是否出现会员「升级」标记。 */
async function inspectDoubaoVideoModels(page: MuseCdpClient, signal?: AbortSignal): Promise<{ known: boolean; subscribed: boolean; models: { name: string; locked: boolean }[] } | null> {
  const result = await page.js<{ known: boolean; subscribed: boolean; models: { name: string; locked: boolean }[] } | null>(`(() => {
    const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
    const open = [...document.querySelectorAll('[role=menu],[role=listbox]')].some(m => vis(m) && /Seedance/i.test(m.innerText || ''));
    if (!open) {
      const comp = document.querySelector('[data-testid="chat_input"]') || document;
      const target = [...comp.querySelectorAll('button,[role=button]')].find(n => vis(n) && /模型|Seedance|即梦/i.test((n.innerText || n.getAttribute('aria-label') || '').trim()));
      if (!target) return null;
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
      target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      target.click();
    }
    return { pending: true };
  })()`, { timeoutMs: 8000 }).catch(() => null);
  if (!result) return null;
  await sleep(800, signal);
  const inspected = await page.js<{ known: boolean; subscribed: boolean; models: { name: string; locked: boolean }[] } | null>(`(() => {
    const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
    const menu = [...document.querySelectorAll('[role=menu],[role=listbox]')].find(m => vis(m) && /Seedance/i.test(m.innerText || ''));
    if (!menu) return null;
    const models = [...menu.querySelectorAll('[role=menuitem],[role=option],[data-radix-collection-item]')].filter(vis).map(el => {
      const text = el.innerText || '';
      return { name: text.split(/\\r?\\n/).map(s => s.trim()).filter(Boolean)[0] || '', locked: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true' || /升级|开通会员|VIP/.test(text)) };
    }).filter(item => /Seedance/i.test(item.name));
    return { known: true, subscribed: !models.some(item => item.locked), models };
  })()`, { timeoutMs: 8000 }).catch(() => null);
  await pressCdpKey(page, "Escape").catch(() => {});
  return inspected;
}

async function trySelectDoubaoVideoRatioAndDuration(
  page: MuseCdpClient,
  ratio: string | undefined,
  duration: number | undefined,
  resolution?: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const normRatio = ratio?.replace(/\s+/g, "").replace("：", ":") || undefined;
  const normResolution = resolution?.trim().toLowerCase() || undefined;
  const targetDuration = duration && duration > 0 ? Math.round(duration) : undefined;
  if (!normRatio && !targetDuration && !normResolution) return;

  type PanelSliderInfo = {
    minSec: number;
    maxSec: number;
    minIndex: number;
    maxIndex: number;
    currentSec: number;
    hasSlider: boolean;
    hasResolution: boolean;
    hasRatio: boolean;
    trackRect?: { left: number; top: number; width: number; height: number };
  };

  const readPanel = () =>
    page
      .js<PanelSliderInfo | null>(
        `(() => {
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden'; } catch { return false; } };
          // 关键：触发按钮自身也挂有 data-creation-params-panel-id，但没有 role=menu 且在 chat_input 内；
          // 必须严格排除 BUTTON 与 chat_input 内部，只认真正弹出的参数菜单层！
          const isPopupPanel = (m) => visible(m) && m.tagName !== 'BUTTON' && !m.closest('[data-testid="chat_input"]');
          const strictMenus = [...document.querySelectorAll('[data-creation-params-panel-id][role=menu],[role=menu][data-radix-menu-content],[role=menu]')].filter(isPopupPanel);
          const fallbackPopups = [...document.querySelectorAll('[data-radix-popper-content-wrapper],[role=dialog],[role=listbox]')].filter(isPopupPanel);
          const panel = strictMenus.find(m => /比例|时长|清晰度|分辨率|画质|16:9|720p|1080p/i.test(m.innerText || ''))
            || fallbackPopups.find(m => /比例|时长|清晰度|分辨率|画质|16:9|720p|1080p/i.test(m.innerText || ''));
          if (!panel) return null;
          const panelText = panel.innerText || '';
          const hasResolution = /清晰度|分辨率|画质|720p|1080p|超清|高清/i.test(panelText);
          const hasRatio = /比例|16:9|9:16|1:1/i.test(panelText);
          const slider = [...panel.querySelectorAll('[role=slider],input[type=range]')].find(visible);
          if (!slider) {
            return { minSec: 0, maxSec: 0, minIndex: 0, maxIndex: 0, currentSec: 0, hasSlider: false, hasResolution, hasRatio };
          }
          const section = slider.closest('section, [class*="duration"], [class*="slider"]') || slider.parentElement?.parentElement || panel;
          const sectionText = (section && section.innerText) || panelText;
          const secValues = [...sectionText.matchAll(/(\\d{1,2})\\s*(?:s|秒)(?![a-z0-9])/gi)]
            .map(m => Number(m[1]))
            .filter(n => Number.isFinite(n) && n >= 3 && n <= 60);
          const ariaMin = Number(slider.getAttribute('aria-valuemin') ?? slider.min ?? NaN);
          const ariaMax = Number(slider.getAttribute('aria-valuemax') ?? slider.max ?? NaN);
          const ariaNow = Number(slider.getAttribute('aria-valuenow') ?? slider.value ?? NaN);
          const ariaTextM = /(\\d{1,2})\\s*(?:s|秒)?/i.exec(slider.getAttribute('aria-valuetext') || '');

          let minSec = Number.isFinite(ariaMin) && ariaMin >= 3 && ariaMin <= 60 ? ariaMin : 4;
          let maxSec = Number.isFinite(ariaMax) && ariaMax >= 4 && ariaMax <= 60 && ariaMax > minSec ? ariaMax : 15;
          if (secValues.length >= 2) {
            const tailMin = secValues[secValues.length - 2];
            const tailMax = secValues[secValues.length - 1];
            if (tailMax > tailMin && tailMin >= 3 && tailMax <= 60) {
              minSec = tailMin;
              maxSec = tailMax;
            } else {
              const sorted = [...new Set(secValues)].sort((a, b) => a - b);
              if (sorted.length >= 2) {
                minSec = sorted[0];
                maxSec = sorted[sorted.length - 1];
              }
            }
          }
          const minIndex = Number.isFinite(ariaMin) ? ariaMin : 0;
          const maxIndex = Number.isFinite(ariaMax) ? ariaMax : Math.max(1, maxSec - minSec);
          // 注意：豆包 Radix 滑块的 aria-valuemin=0, aria-valuemax=26 对应 4s..30s（aria-valuenow=6 表示 4+6=10s）！
          // 因此必须优先用「线性 index 映射」或面板实时文本 secValues[0]，绝不能把 0-based index 直接当秒数！
          const isZeroBasedOffset = Number.isFinite(ariaMin) && ariaMin === 0 && maxIndex === (maxSec - minSec);
          let currentSec = 0;
          if (ariaTextM && Number(ariaTextM[1]) >= minSec && Number(ariaTextM[1]) <= maxSec) {
            currentSec = Number(ariaTextM[1]);
          } else if (isZeroBasedOffset && Number.isFinite(ariaNow) && ariaNow >= minIndex && ariaNow <= maxIndex) {
            currentSec = Math.round(minSec + (ariaNow - minIndex));
          } else if (secValues.length >= 3 && secValues[0] >= minSec && secValues[0] <= maxSec) {
            currentSec = secValues[0];
          } else if (Number.isFinite(ariaNow) && maxIndex > minIndex && ariaNow >= minIndex && ariaNow <= maxIndex) {
            currentSec = Math.round(minSec + ((ariaNow - minIndex) / (maxIndex - minIndex)) * (maxSec - minSec));
          } else if (Number.isFinite(ariaNow) && ariaNow >= minSec && ariaNow <= maxSec) {
            currentSec = Math.round(ariaNow);
          } else if (secValues.length > 0) {
            currentSec = secValues[0];
          }

          let trackEl = slider.closest('[class*="slider"],[class*="track"],[class*="rail"]') || slider.parentElement;
          let trackRect;
          for (let cur = slider; cur && cur !== panel; cur = cur.parentElement) {
            const r = cur.getBoundingClientRect();
            if (r.width >= 80 && r.height > 0 && r.height <= 48) {
              trackEl = cur;
              trackRect = { left: r.left, top: r.top, width: r.width, height: r.height };
              break;
            }
          }
          if (!trackRect && trackEl) {
            const r = trackEl.getBoundingClientRect();
            if (r.width >= 40) trackRect = { left: r.left, top: r.top, width: r.width, height: r.height };
          }
          return { minSec, maxSec, minIndex, maxIndex, currentSec, hasSlider: true, hasResolution, hasRatio, trackRect };
        })()`,
      )
      .catch(() => null);

  const clickDomTarget = (kind: "combined" | "ratio" | "resolution" | "duration") =>
    page
      .js<boolean>(
        `(() => {
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden'; } catch { return false; } };
          const norm = s => (s || '').replace(/\\s+/g, ' ').trim();
          const comp = document.querySelector('[data-testid="chat_input"]') || document;
          const btns = [...comp.querySelectorAll('button,[role=button]')].filter(n => {
            if (!visible(n)) return false;
            const t = norm(n.innerText || n.getAttribute('aria-label'));
            if (!t) return false;
            if (/^模型|Seedance|视频生成|发送|上传/i.test(t)) return false;
            if (n.getAttribute('data-testid') === 'skill_input_exit_button' || n.getAttribute('data-testid') === 'chat_input_send_button') return false;
            return true;
          });
          const matchers = {
            combined: (t) => (/(?:自动|auto|\\d+\\s*[:：]\\s*\\d+)/i.test(t) && /(?:\\d+\\s*(?:s|秒)|480p|720p|1080p)/i.test(t))
              || (/720p|1080p|480p/i.test(t) && /\\d+\\s*(?:s|秒)/i.test(t)),
            ratio: (t) => /(?:^|[\\s·.])(?:自动|auto|\\d+\\s*[:：]\\s*\\d+)(?:$|[\\s·.])|比例/i.test(t),
            resolution: (t) => /(?:^|[\\s·.])(?:480p|720p|1080p|2k|4k|标清|高清|超清)(?:$|[\\s·.])|清晰度|分辨率|画质/i.test(t),
            duration: (t) => /(?:^|[\\s·.])\\d{1,2}\\s*(?:s|秒)(?:$|[\\s·.])|时长/i.test(t),
          };
          const target = btns.find(n => matchers[${JSON.stringify(kind)}](norm(n.innerText || n.getAttribute('aria-label'))))
            || btns.find(n => matchers.combined(norm(n.innerText || n.getAttribute('aria-label'))));
          if (!target) return false;
          try { target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
          const r = target.getBoundingClientRect();
          const opts = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) };
          try {
            target.dispatchEvent(new PointerEvent('pointerdown', opts));
            target.dispatchEvent(new MouseEvent('mousedown', opts));
            target.dispatchEvent(new PointerEvent('pointerup', opts));
            target.dispatchEvent(new MouseEvent('mouseup', opts));
          } catch {}
          target.click();
          return true;
        })()`,
      )
      .catch(() => false);

  const openPanelFor = async (kind: "combined" | "ratio" | "resolution" | "duration") => {
    const existing = await readPanel();
    if (existing) {
      if (kind === "combined") return true;
      if (kind === "ratio" && existing.hasRatio) return true;
      if (kind === "resolution" && existing.hasResolution) return true;
      if (kind === "duration" && existing.hasSlider) return true;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      if (attempt > 0) {
        await pressCdpKey(page, "Escape").catch(() => {});
        await sleep(180, signal);
      }
      const clicked = await clickDomTarget(kind);
      if (!clicked && kind !== "combined") {
        await clickDomTarget("combined");
      }
      for (let i = 0; i < 8; i++) {
        await sleep(150, signal);
        if (await readPanel()) return true;
      }
    }
    return false;
  };

  const closePanel = async () => {
    await page
      .js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }))`)
      .catch(() => {});
    await pressCdpKey(page, "Escape").catch(() => {});
    await sleep(220, signal);
  };

  const selectInVisiblePanel = async (exprCheck: string, interactiveOnly = false): Promise<boolean> => {
    const res = await page
      .js<boolean>(
        `(() => {
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden'; } catch { return false; } };
          const isPopupPanel = (m) => visible(m) && m.tagName !== 'BUTTON' && !m.closest('[data-testid="chat_input"]');
          const panels = [...document.querySelectorAll('[data-creation-params-panel-id][role=menu],[role=menu],[role=dialog],[role=listbox],[data-radix-popper-content-wrapper]')]
            .filter(isPopupPanel);
          const panel = panels.find(m => /比例|时长|清晰度|分辨率|画质|16:9|720p|1080p/i.test(m.innerText || '')) || panels[panels.length - 1];
          if (!panel) return false;
          const matchFn = ${exprCheck};
          const selector = ${interactiveOnly ? `'button,[role=button],[role=menuitem],[role=option],[role=radio],[data-radix-collection-item]'` : `'button,[role=button],[role=menuitem],[role=option],[role=radio],[data-radix-collection-item],label,div,span'`};
          const nodes = [...panel.querySelectorAll(selector)]
            .filter(n => visible(n) && !n.disabled && n.getAttribute('aria-disabled') !== 'true')
            .filter(n => {
              const txt = (n.innerText || '').replace(/\\s+/g, ' ').trim();
              if (!txt || txt.length > 36) return false;
              if (/升级|开通会员|解锁/.test(txt)) return false;
              return matchFn(txt);
            });
          if (!nodes.length) return false;
          // 优先选最内层且面积最紧凑的可点击元素，避免误点整块容器
          nodes.sort((a, b) => {
            const aCtrl = a.matches('button,[role=button],[role=menuitem],[role=option],[role=radio]') ? 0 : 1;
            const bCtrl = b.matches('button,[role=button],[role=menuitem],[role=option],[role=radio]') ? 0 : 1;
            if (aCtrl !== bCtrl) return aCtrl - bCtrl;
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            return ra.width * ra.height - rb.width * rb.height;
          });
          const target = nodes[0];
          const r = target.getBoundingClientRect();
          const opts = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) };
          try {
            target.dispatchEvent(new PointerEvent('pointerdown', opts));
            target.dispatchEvent(new MouseEvent('mousedown', opts));
            target.dispatchEvent(new PointerEvent('pointerup', opts));
            target.dispatchEvent(new MouseEvent('mouseup', opts));
          } catch {}
          target.click();
          return true;
        })()`,
      )
      .catch(() => false);
    if (res) await sleep(260, signal);
    return res;
  };

  const applyAllOnce = async () => {
    try {
      // 1. 选择画面比例（如 16:9）
      if (normRatio) {
        if (await openPanelFor("ratio")) {
          await selectInVisiblePanel(
            `(txt) => txt.replace(/\\s+/g, '').replace(/：/g, ':') === ${JSON.stringify(normRatio)}`,
          );
        }
      }

      // 2. 选择视频分辨率 / 清晰度（如 1080p / 720p）
      if (normResolution) {
        if (await openPanelFor("resolution")) {
          const pickedRes = await selectInVisiblePanel(
            `(txt) => {
              const lower = txt.replace(/\\s+/g, '').toLowerCase();
              const want = ${JSON.stringify(normResolution)};
              if (lower === want) return true;
              if (want === '1080p' && /(?:^|\\b)1080p(?:\\b|$)|1080p高清|超清/i.test(lower)) return true;
              if (want === '720p' && /(?:^|\\b)720p(?:\\b|$)|高清720|标清720/i.test(lower)) return true;
              if (want === '480p' && /(?:^|\\b)480p(?:\\b|$)|流畅|标清/i.test(lower)) return true;
              return lower.includes(want);
            }`,
          );
          if (!pickedRes) {
            await closePanel();
            if (await openPanelFor("resolution")) {
              await selectInVisiblePanel(
                `(txt) => txt.replace(/\\s+/g, '').toLowerCase().includes(${JSON.stringify(normResolution)})`,
              );
            }
          }
        }
      }

      // 3. 选择视频时长（如 30s）
      if (targetDuration) {
        if (await openPanelFor("duration")) {
          const panelStateBefore = await readPanel();
          // 仅当面板没有滑块时才按离散时长按钮选择，绝不误点滑块两端的静态文字标签（如 <span>30s</span>）！
          const pickedDiscrete = !panelStateBefore?.hasSlider
            && await selectInVisiblePanel(
              `(txt) => {
                const compact = txt.replace(/\\s+/g, '').toLowerCase();
                return compact === ${JSON.stringify(`${targetDuration}s`)} || compact === ${JSON.stringify(`${targetDuration}秒`)};
              }`,
              true,
            );
          if (!pickedDiscrete) {
            const panelState = panelStateBefore?.hasSlider ? panelStateBefore : await readPanel();
            if (panelState?.hasSlider && panelState.maxSec > panelState.minSec) {
              const clamped = Math.min(panelState.maxSec, Math.max(panelState.minSec, targetDuration));
              const ratioPos = (clamped - panelState.minSec) / (panelState.maxSec - panelState.minSec);

              // 策略 B：若是原生 <input type=range>，直接写入数值并触发事件
              await page
                .js<boolean>(
                  `(() => {
                    const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
                    const range = [...document.querySelectorAll('input[type=range]')].find(visible);
                    if (!range) return false;
                    const min = Number(range.min || ${panelState.minSec});
                    const max = Number(range.max || ${panelState.maxSec});
                    const targetVal = max === ${panelState.maxSec} && min === ${panelState.minSec}
                      ? ${clamped}
                      : Math.round(min + ${ratioPos} * (max - min));
                    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
                    if (setter) setter.call(range, String(targetVal));
                    else range.value = String(targetVal);
                    range.dispatchEvent(new Event('input', { bubbles: true }));
                    range.dispatchEvent(new Event('change', { bubbles: true }));
                    return true;
                  })()`,
                )
                .catch(() => false);
              await sleep(120, signal);

              // 策略 C：优先用 End / Home 键一步跳到极值（实测 Radix slider 在 30s/4s 上一步直达）
              let cur = await readPanel();
              if (cur && cur.currentSec !== clamped && (clamped === cur.maxSec || clamped === cur.minSec)) {
                const jumpKey = clamped === cur.maxSec ? "End" : "Home";
                const jumpVk = jumpKey === "End" ? 35 : 36;
                await page
                  .js(
                    `(() => {
                      const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
                      const s = [...document.querySelectorAll('[data-creation-params-panel-id][role=menu] [role=slider],[role=menu] [role=slider],[role=slider]')].find(visible);
                      if (!s) return false;
                      s.focus();
                      s.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(jumpKey)}, code: ${JSON.stringify(jumpKey)}, keyCode: ${jumpVk}, which: ${jumpVk}, bubbles: true, cancelable: true }));
                      return true;
                    })()`,
                  )
                  .catch(() => {});
                await sleep(160, signal);
                cur = await readPanel();
                if (cur && cur.currentSec !== clamped) {
                  await pressCdpKey(page, jumpKey).catch(() => {});
                  await sleep(160, signal);
                  cur = await readPanel();
                }
              }

              // 策略 D：使用 DOM 键盘事件 + CDP 真实按键精确步进到目标秒数（支持 4s~30s 26+ 步）
              const maxSteps = Math.max(40, panelState.maxSec - panelState.minSec + 10);
              for (let step = 0; step < maxSteps; step++) {
                signal?.throwIfAborted();
                const state = await readPanel();
                if (!state || state.currentSec === clamped) break;
                const key = state.currentSec > clamped ? "ArrowLeft" : "ArrowRight";
                const vk = key === "ArrowLeft" ? 37 : 39;
                await page
                  .js<boolean>(
                    `(() => {
                      const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
                      const s = [...document.querySelectorAll('[data-creation-params-panel-id][role=menu] [role=slider],[role=menu] [role=slider],[role=slider]')].find(visible);
                      if (!s) return false;
                      s.focus();
                      s.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, code: ${JSON.stringify(key)}, keyCode: ${vk}, which: ${vk}, bubbles: true, cancelable: true }));
                      return true;
                    })()`,
                  )
                  .catch(() => false);
                await sleep(50, signal);
                const afterJs = await readPanel();
                if (afterJs && afterJs.currentSec !== state.currentSec) {
                  if (afterJs.currentSec === clamped) break;
                  continue;
                }
                await pressCdpKey(page, key).catch(() => {});
                await sleep(60, signal);
              }
            }
          }
        }
      }
    } finally {
      await closePanel();
    }
  };

  for (let round = 0; round < 2; round++) {
    await applyAllOnce();
    const ui = await readDoubaoComposerState(page);
    const ratioOk = !normRatio || !ui.ratio || ui.ratio === normRatio;
    const resOk = !normResolution || !ui.resolution || ui.resolution === normResolution;
    const durOk = !targetDuration || !ui.duration || ui.duration === targetDuration;
    if (ratioOk && resOk && durOk) return;
    await sleep(500, signal);
  }
}

/**
 * 豆包 / Dola 新版页面（pc_version 3.47+）的 composer 是**懒挂载**的：
 *  - 首屏只有一个 textarea 占位，`input[type=file]` 与技能栏（视频生成 / 图片生成）都不存在；
 *  - 必须真实点击一次编辑器，contenteditable + 附件入口 + `skill_bar_button_*` 才会渲染。
 * 旧实现直接查询 DOM 就断言「页面未找到参考图上传控件」，并且在没有技能栏时尝试点技能按钮，
 * 这是「视频生成失败 / 页面未找到参考图上传控件」的直接原因。
 */
/**
 * 激活 composer（新版页面技能栏懒挂载）。
 *
 * 三个必须同时具备的手段（缺一都会导致技能栏 / file input 永不出现）：
 *  1. `scrollIntoView` —— 编辑器 y 坐标可能落在视口外（实测可达 1900+），
 *     此时 CDP 鼠标事件会被丢弃；
 *  2. CDP `Input.insertText` —— 只 focus 不输入，页面不会切到 contenteditable 版本；
 *     插入一个空格再退格是最小副作用且必定触发的输入。
 *  3. DOM 级 pointer/mouse/click 派发兜底。
 */
async function activateComposer(page: MuseCdpClient, signal?: AbortSignal, timeoutMs = 20000): Promise<boolean> {
  const readState = () =>
    page
      .js<{ editors: number; skillBar: number; fileInputs: number; chip: string }>(
        `(() => {
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
          const norm = s => (s || '').replace(/\\s+/g, ' ').trim();
          const chip = [...document.querySelectorAll('[data-testid=skill_input_exit_button]')].find(visible);
          return {
            editors: [...document.querySelectorAll('[contenteditable=true],textarea')].filter(n => visible(n) && !n.disabled).length,
            skillBar: [...document.querySelectorAll('[data-testid^=skill_bar_button_]')].filter(visible).length,
            fileInputs: document.querySelectorAll('input[type=file]').length,
            chip: chip ? norm(chip.innerText) : '',
          };
        })()`,
      )
      .catch(() => ({ editors: 0, skillBar: 0, fileInputs: 0, chip: "" }));

  // 新版页面的技能栏在编辑器聚焦后渲染。与参考项目一致，只聚焦并发送真实
  // 鼠标点击，不向输入框写入临时字符，避免 ProseMirror 状态与草稿被污染。
  const focusEditor = () =>
    page
      .js<{ x: number; y: number } | null>(
        `(() => {
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
          const editors = [...document.querySelectorAll('[contenteditable=true],textarea')]
            .filter(n => visible(n) && !n.disabled);
          if (!editors.length) return null;
          const ed = editors[editors.length - 1];
          // 编辑器可能落在视口外（y 可达 1900+），必须先滚入视口再取坐标，否则 CDP 点击全部落空。
          try { ed.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch {}
          try { ed.focus(); } catch {}
          const r = ed.getBoundingClientRect();
          return { x: Math.round(r.left + Math.min(60, r.width / 2)), y: Math.round(r.top + r.height / 2) };
        })()`,
      )
      .catch(() => null);

  const deadline = Date.now() + timeoutMs;
  let attempts = 0;

  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const state = await readState();
    if (state.chip) return true;
    // 不能只看 fileInputs：Dola 首屏已有隐藏 input，但技能栏尚未渲染。
    if (state.skillBar > 0) return true;

    if (state.editors > 0 && attempts < 4) {
      attempts++;
      const point = await focusEditor();
      if (point) await clickCdpPoint(page, point, signal).catch(() => {});
    }

    await sleep(400, signal);
  }
  const finalState = await readState();
  return finalState.skillBar > 0 || Boolean(finalState.chip) || finalState.fileInputs > 0;
}

/**
 * 取 composer 的上传入口。
 *
 * 视频/图片技能模式下页面会渲染 `input[data-testid=upload-file-input]`（accept 含图片与视频），
 * 优先用它；否则退回任意 `input[type=file]`。返回前会先激活 composer。
 */
async function waitForComposerFileInput(
  page: MuseCdpClient,
  signal?: AbortSignal,
  timeoutMs = 20000,
): Promise<number[]> {
  const queryInputs = async (): Promise<number[]> => {
    const doc = (await page.send("DOM.getDocument")) as { root?: { nodeId?: number } };
    const rootId = doc.root?.nodeId;
    if (!rootId) return [];
    const preferred = (await page
      .send("DOM.querySelectorAll", {
        nodeId: rootId,
        selector: "input[type=file][data-testid=upload-file-input]",
      })
      .catch(() => ({}))) as { nodeIds?: number[] };
    if (preferred.nodeIds?.length) return preferred.nodeIds;
    const queried = (await page.send("DOM.querySelectorAll", {
      nodeId: rootId,
      selector: "input[type=file]",
    })) as { nodeIds?: number[] };
    return queried.nodeIds ?? [];
  };

  // 1) 已有上传入口直接用
  const immediate = await queryInputs();
  if (immediate.length) return immediate;

  // 2) 激活 composer（会让技能栏出现）
  await activateComposer(page, signal, Math.min(timeoutMs, 15000));
  const afterActivate = await queryInputs();
  if (afterActivate.length) return afterActivate;

  // 3) 仍没有：显式点一次「上传附件」按钮（新版页面的 upload_file_button），
  //    点击后才会挂载隐藏的 input[type=file]
  const deadline = Date.now() + timeoutMs;
  let clickedUpload = 0;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const nodeIds = await queryInputs();
    if (nodeIds.length) return nodeIds;

    if (clickedUpload < 3) {
      clickedUpload++;
      const pt = await page
        .js<{ x: number; y: number } | null>(
          `(() => {
            const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
            const btn = [...document.querySelectorAll('[data-testid=upload_file_button]')].find(visible);
            if (!btn) return null;
            try { btn.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch {}
            const r = btn.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
        )
        .catch(() => null);
      if (pt) {
        await clickCdpPoint(page, pt, signal).catch(() => {});
        // DOM 点击兜底（无头窗口坐标可能落在视口外）
        await page
          .js(
            `(() => {
              const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
              const btn = [...document.querySelectorAll('[data-testid=upload_file_button]')].find(visible);
              if (!btn) return false;
              btn.click();
              return true;
            })()`,
          )
          .catch(() => {});
      }
    }

    await sleep(400, signal);
  }

  return [];
}

/**
 * 在豆包页面安装 TOS 图片上传加速与看门狗：
 * 实测 ApplyImageUpload 常把部分图片分配到黑洞节点 tos-lq-x.bytedancevod.com（永远卡 0% 或超时变红感叹号），
 * 而同一次签名的 Auth JWT 在健康的 *.snssdk.com 节点上完全通用且 1 秒内即可返回 200 + CommitImageUpload 成功。
 * 1) 在 doubao.com 上监听 ApplyImageUpload 收集健康 snssdk.com 上传节点，并将 tos-*.bytedancevod.com/upload/v1/
 *    自动改写到健康的 snssdk.com 节点；
 * 2) 同时保留上传超时/卡死中断保护与 CommitImageUpload 成功计数。
 */
async function installDoubaoUploadWatchdog(page: MuseCdpClient): Promise<void> {
  await page
    .js(
      `(() => {
        if (window.__DB_UPLOAD_WD__) return true;
        window.__DB_UPLOAD_WD__ = { timeouts: 0, stalled: 0, rewritten: 0, commits: 0, healthyHosts: [], urls: [] };
        const wd = window.__DB_UPLOAD_WD__;
        const isDoubaoSite = /(?:^|\\.)doubao\\.com$/i.test(location.hostname || '');
        const isTosUpload = (u) => typeof u === 'string' && /\\/upload\\/v1\\/tos-|bytedancevod\\.com\\/upload\\/|snssdk\\.com\\/upload\\//i.test(u);
        const isDeadVodUpload = (u) => isDoubaoSite && typeof u === 'string' && /^https:\\/\\/tos-[^/]*\\.bytedancevod\\.com\\/upload\\/v1\\//i.test(u);
        const rewriteIfDeadVod = (rawUrl) => {
          if (!isDeadVodUpload(rawUrl)) return rawUrl;
          const targetHost = wd.healthyHosts[0] || 'tos-lf-x.snssdk.com';
          wd.rewritten += 1;
          return rawUrl.replace(/^https:\\/\\/tos-[^/]*\\.bytedancevod\\.com/i, 'https://' + targetHost);
        };

        const origOpen = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function(method, url) {
          const rewritten = rewriteIfDeadVod(String(url || ''));
          this.__dbUpUrl = rewritten;
          if (rewritten !== String(url || '')) {
            const args = [...arguments];
            args[1] = rewritten;
            return origOpen.apply(this, args);
          }
          return origOpen.apply(this, arguments);
        };
        const origSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.send = function() {
          const xhr = this;
          const u = xhr.__dbUpUrl || '';
          if (/ApplyImageUpload/i.test(u)) {
            xhr.addEventListener('load', () => {
              try {
                const j = JSON.parse(xhr.responseText || '{}');
                const hosts = [
                  ...(j?.Result?.UploadAddress?.UploadHosts || []),
                  ...(j?.Result?.FallbackUploadAddress?.UploadHosts || []),
                ].filter(h => typeof h === 'string' && /snssdk\\.com$/i.test(h));
                for (const h of hosts) {
                  if (!wd.healthyHosts.includes(h)) wd.healthyHosts.push(h);
                }
              } catch {}
            });
          } else if (/CommitImageUpload/i.test(u)) {
            xhr.addEventListener('load', () => {
              if (xhr.status >= 200 && xhr.status < 300) wd.commits += 1;
            });
          }
          if (isTosUpload(u)) {
            const isVod = /bytedancevod\\.com\\/upload\\//i.test(u);
            const limitMs = isVod ? 9500 : 45000;
            try {
              if (!xhr.timeout || xhr.timeout > limitMs) xhr.timeout = limitMs;
            } catch {}
            const startedAt = Date.now();
            let lastProgressAt = startedAt;
            let loadedBytes = 0;
            const onProg = (ev) => {
              if (ev && typeof ev.loaded === 'number' && ev.loaded > loadedBytes) {
                loadedBytes = ev.loaded;
                lastProgressAt = Date.now();
              }
            };
            try { xhr.upload && xhr.upload.addEventListener('progress', onProg); } catch {}
            const timer = setInterval(() => {
              if (xhr.readyState === 4) { clearInterval(timer); return; }
              const now = Date.now();
              const zeroStall = loadedBytes === 0 && (now - startedAt) >= (isVod ? 9000 : 12000);
              const midStall = loadedBytes > 0 && (now - lastProgressAt) >= 15000;
              if (zeroStall || midStall) {
                clearInterval(timer);
                wd.stalled += 1;
                if (wd.urls.length < 20) wd.urls.push(u.slice(0, 140));
                try { xhr.abort(); } catch {}
              }
            }, 1500);
            const cleanup = () => clearInterval(timer);
            xhr.addEventListener('loadend', cleanup);
            xhr.addEventListener('timeout', () => {
              wd.timeouts += 1;
              if (wd.urls.length < 20) wd.urls.push(u.slice(0, 140));
              cleanup();
            });
            xhr.addEventListener('error', cleanup);
            xhr.addEventListener('abort', cleanup);
          }
          return origSend.apply(this, arguments);
        };

        const origFetch = window.fetch;
        window.fetch = function(input, init) {
          const rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
          const u = rewriteIfDeadVod(rawUrl);
          if (!isTosUpload(u)) return origFetch.apply(this, arguments);
          const nextInput = (typeof input === 'string' && u !== rawUrl) ? u : input;
          const isVod = /bytedancevod\\.com\\/upload\\//i.test(u);
          const ctrl = new AbortController();
          const t = setTimeout(() => {
            wd.timeouts += 1;
            if (wd.urls.length < 20) wd.urls.push(u.slice(0, 140));
            ctrl.abort();
          }, isVod ? 9500 : 25000);
          const nextInit = Object.assign({}, init || {});
          if (nextInit.signal && typeof AbortSignal.any === 'function') {
            nextInit.signal = AbortSignal.any([nextInit.signal, ctrl.signal]);
          } else if (!nextInit.signal) {
            nextInit.signal = ctrl.signal;
          }
          return origFetch.call(this, nextInput, nextInit).finally(() => clearTimeout(t));
        };
        return true;
      })()`,
    )
    .catch(() => {});
}

async function attachFilesToComposer(page: MuseCdpClient, refs: MaterializedRef[], signal?: AbortSignal): Promise<void> {
  if (!refs.length) return;
  await installDoubaoUploadWatchdog(page);

  // 新版 composer 的上传入口是懒挂载的：必须先激活编辑器再取 input。
  // 首次失败时先整页刷新（尚未提交任何生成，重试安全），再重新定位上传入口，
  // 解决「登录态正常但页面停在占位输入框」导致的整条任务报废。
  const locate = (timeoutMs: number) => waitForComposerFileInput(page, signal, timeoutMs);
  let nodeIds = await locate(20000);
  if (!nodeIds.length) {
    // 页面可能卡在占位输入框：读取当前地址整页重载（尚未提交生成，重试安全）。
    const currentUrl = await page.js<string>("location.href || ''", { timeoutMs: 4000 }).catch(() => "");
    if (currentUrl && /^https?:\/\//i.test(currentUrl)) await navigateWithRetry(page, currentUrl, signal, 2).catch(() => {});
    await waitForPlatformReady(page, "doubao", false, 30000, signal).catch(() => {});
    await installDoubaoUploadWatchdog(page);
    nodeIds = await locate(20000);
  }
  if (!nodeIds.length) {
    // 失败前先区分登录态：整页跳登录/无编辑器时应标 logged_out，而不是当 transient 反复冷却重试。
    const status = await checkPageStatus(page, "doubao").catch(() => null);
    const currentUrl = status?.url ?? "";
    const offOrigin = currentUrl && !/^https?:\/\/(?:www\.)?(?:doubao|dola)\.com/i.test(currentUrl);
    if (status?.hasLoginDialog || offOrigin || /login|passport|sign[-_]?in/i.test(currentUrl)) {
      throw new Error("豆包 / Dola 登录态已失效（页面跳转到登录页），请重新登录后重试");
    }
    throw new Error(
      "未检测到豆包 / Dola 页面的附件上传入口（页面可能仍停留在占位输入框）。请先在「设置 → 豆包 / Dola 账号」点「打开账号会话」确认输入框可正常聚焦后重试。",
    );
  }

  const pushFilesToInput = async (filePaths: string[]) => {
    const ids = await locate(10000);
    if (!ids.length) throw new Error("重新定位附件上传输入框失败");
    await page
      .js(`(() => { document.querySelectorAll('input[type=file]').forEach(i => { try { i.value = ''; } catch {} }); return true; })()`)
      .catch(() => {});
    await page.send("DOM.setFileInputFiles", { files: filePaths, nodeId: ids[0]! });
  };

  // 维护当前 DOM 卡片顺序对应的 refs 列表，以便单个卡片卡死 0% 时精准删除并重传对应文件。
  const attachedRefs = [...refs];
  await pushFilesToInput(attachedRefs.map(r => r.filePath));
  await sleep(900, signal);

  type UploadProbe = {
    cards: number;
    decoded: number;
    uploading: boolean;
    uploadingCount: number;
    stuckIndices: number[];
    failedIndices: number[];
    failed: string;
    wdStats: { timeouts: number; stalled: number; rewritten: number; commits: number };
  };

  const probeUploadState = () =>
    page
      .js<UploadProbe>(
        `(() => {
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden' && getComputedStyle(n).opacity !== '0'; } catch { return false; } };
          const area = document.querySelector('[data-testid=attachment_area]');
          let cardEls = [...document.querySelectorAll('[data-testid=attachment-image-card]')];
          if (!cardEls.length && area) {
            cardEls = [...area.querySelectorAll('[data-kind=image],[class*="attachment-image"],[class*="image-preview"]')];
            if (!cardEls.length) {
              cardEls = [...area.querySelectorAll('img')].map(img => img.closest('[class*="card"],[class*="item"],[class*="thumb"]') || img.parentElement || img);
              cardEls = [...new Set(cardEls)];
            }
          }
          if (!cardEls.length) {
            cardEls = [...document.querySelectorAll('[class*="attachment-image"],[class*="image-preview"]')];
          }

          const stuckIndices = [];
          const failedIndices = [];
          let decoded = 0;
          cardEls.forEach((c, idx) => {
            const img = c.tagName === 'IMG' ? c : c.querySelector('img');
            const isDecoded = Boolean(img && img.complete && img.naturalWidth > 0);
            if (isDecoded) decoded += 1;
            const hasBusy = Boolean(
              [...c.querySelectorAll('[role=progressbar],[aria-busy=true],[class*="uploading"],[class*="loading-mask"],[class*="thumb-loading"]')].find(visible)
            );
            // 豆包上传成功后的卡片内只包含 <img> 与删除按钮 [data-testid=attachment-delete-btn]；
            // 任何其他可见遮罩子元素（包括 0% 进度遮罩或 (!) 感叹号失败遮罩）都说明未就绪或上传失败。
            const hasExtraOverlay = c.getAttribute('data-testid') === 'attachment-image-card'
              && [...c.children].some(ch => ch.tagName !== 'IMG' && ch.getAttribute('data-testid') !== 'attachment-delete-btn' && visible(ch));
            const txt = (c.innerText || '').trim();
            const hasErr = /失败|重试|error|failed/i.test(txt)
              || Boolean([...c.querySelectorAll('[class*="error"],[class*="fail"],[data-testid*="retry"]')].find(visible))
              || (hasExtraOverlay && !hasBusy);
            if (hasErr) failedIndices.push(idx);
            else if (hasBusy || !isDecoded) stuckIndices.push(idx);
          });

          const scope = area || document;
          const globalUploadingEls = [...scope.querySelectorAll('[role=progressbar],[aria-busy=true],[class*="uploading"],[class*="loading-mask"],[class*="thumb-loading"]')].filter(n => {
            if (!visible(n)) return false;
            // 若在全局扫描，只计入附件区/输入框附近的上传遮罩
            if (!area && !n.closest('[data-testid=chat_input],[data-testid=attachment_area],[data-testid=attachment-image-card],form')) return false;
            return true;
          });
          const uploadingCount = Math.max(stuckIndices.length, globalUploadingEls.length);
          const uploading = uploadingCount > 0;
          const bodyText = (document.body.innerText || '');
          const failedMatch = bodyText.match(/(上传失败|图片过大|不支持.*?(?:图片|格式)|最多.*?(?:张|个).*?(?:图片|文件))/);
          const failed = failedMatch ? failedMatch[0] : '';
          const wd = window.__DB_UPLOAD_WD__ || { timeouts: 0, stalled: 0 };
          return {
            cards: cardEls.length,
            decoded,
            uploading,
            uploadingCount,
            stuckIndices,
            failedIndices,
            failed,
            wdStats: { timeouts: Number(wd.timeouts || 0), stalled: Number(wd.stalled || 0), rewritten: Number(wd.rewritten || 0), commits: Number(wd.commits || 0) },
          };
        })()`,
      )
      .catch((): UploadProbe => ({
        cards: 0,
        decoded: 0,
        uploading: false,
        uploadingCount: 0,
        stuckIndices: [],
        failedIndices: [],
        failed: "",
        wdStats: { timeouts: 0, stalled: 0, rewritten: 0, commits: 0 },
      }));

  const removeCardAtIndex = async (idx: number): Promise<boolean> => {
    return page
      .js<boolean>(
        `(() => {
          const area = document.querySelector('[data-testid=attachment_area]');
          let cardEls = [...document.querySelectorAll('[data-testid=attachment-image-card]')];
          if (!cardEls.length && area) {
            cardEls = [...area.querySelectorAll('[data-kind=image],[class*="attachment-image"],[class*="image-preview"]')];
          }
          const card = cardEls[${idx}];
          if (!card) return false;
          try {
            card.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
          } catch {}
          const btn = card.querySelector('[data-testid=attachment-delete-btn],[data-testid*="delete"],[data-testid*="remove"],[data-testid*="close"],button[aria-label*="删"],button[aria-label*="移除"],button[aria-label*="关闭"],[class*="delete"],[class*="remove"],[class*="close"]');
          if (!btn) return false;
          try { btn.click(); return true; } catch { return false; }
        })()`,
      )
      .catch(() => false);
  };

  // 等待参考图卡片完成解码与上传，并对卡在 0% 或上传失败的单个卡片执行删除+单张重传恢复。
  const maxRetries = Math.max(4, refs.length);
  let retriesUsed = 0;
  let lastProgressAt = Date.now();
  let lastReadyCount = 0;
  let stablePolls = 0;
  const deadline = Date.now() + Math.max(60000, refs.length * 16000);
  let lastState: UploadProbe | null = null;

  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const state = await probeUploadState();
    lastState = state;
    const readyCount = Math.max(0, state.cards - state.stuckIndices.length - state.failedIndices.length);
    if (readyCount > lastReadyCount) {
      lastReadyCount = readyCount;
      lastProgressAt = Date.now();
    }

    if (state.cards >= refs.length && !state.uploading && state.failedIndices.length === 0 && state.decoded >= refs.length) {
      stablePolls++;
      if (stablePolls >= 3) {
        console.log(
          `[Doubao] 参考图上传完成: ${state.decoded}/${refs.length} (retries=${retriesUsed}, rewritten=${state.wdStats.rewritten}, commits=${state.wdStats.commits}, wdTimeouts=${state.wdStats.timeouts}, wdStalled=${state.wdStats.stalled})`,
        );
        await sleep(800, signal);
        return;
      }
    } else if (state.cards === 0 && state.decoded >= refs.length && !state.uploading && !state.failed) {
      // 某些精简页面不渲染 attachment-image-card，只渲染 img 且无上传遮罩
      stablePolls++;
      if (stablePolls >= 4) {
        await sleep(800, signal);
        return;
      }
    } else {
      stablePolls = 0;
    }

    // 针对明确失败的卡片，或卡死超过 15 秒的 0% 卡片，自动删掉该卡片并单独重传对应参考图
    const problematic = state.failedIndices.length > 0
      ? state.failedIndices
      : (Date.now() - lastProgressAt >= 15000 && state.stuckIndices.length > 0 ? state.stuckIndices : []);

    if (problematic.length > 0 && retriesUsed < maxRetries) {
      const targetIdx = problematic[0]!;
      const targetRef = attachedRefs[targetIdx];
      if (targetRef) {
        const beforeCards = state.cards;
        const removed = await removeCardAtIndex(targetIdx);
        if (removed) {
          retriesUsed += 1;
          attachedRefs.splice(targetIdx, 1);
          // 等待 DOM 卡片移除
          for (let w = 0; w < 10; w++) {
            await sleep(250, signal);
            const afterRm = await probeUploadState();
            if (afterRm.cards < beforeCards) break;
          }
          console.warn(
            `[Doubao] 检测到参考图 #${targetIdx + 1} (${targetRef.name}) 上传卡死或失败，自动删除并单张重传 (第 ${retriesUsed}/${maxRetries} 次)`,
          );
          await pushFilesToInput([targetRef.filePath]);
          attachedRefs.push(targetRef);
          lastProgressAt = Date.now();
          await sleep(1000, signal);
          continue;
        }
      }
    }

    if (state.failed && state.failedIndices.length === 0 && !state.uploading) {
      throw new Error(`参考图上传失败：${state.failed}`);
    }

    await sleep(600, signal);
  }

  // 硬门禁：若超时后仍有卡片处于上传中（0% 遮罩/进度环）或失败，绝不放行去点发送，
  // 避免豆包静默忽略发送点击并误报「已提交豆包生成但未取回结果」。
  const finalState = lastState ?? (await probeUploadState());
  if (finalState.uploading || finalState.failedIndices.length > 0 || finalState.failed) {
    throw new Error(
      `参考图上传未完成（就绪 ${finalState.decoded}/${refs.length}，卡住 ${finalState.uploadingCount} 张，失败 ${finalState.failedIndices.length} 张${finalState.failed ? `：${finalState.failed}` : ""}），已中止提交，未产生豆包任务，请重试`,
    );
  }
  if (finalState.cards > 0 && finalState.cards < refs.length) {
    throw new Error(`参考图仅上传成功 ${finalState.cards}/${refs.length} 张，已中止提交，请检查图片体积或网络后重试`);
  }
}

async function typeAndSendInComposer(page: MuseCdpClient, text: string, signal?: AbortSignal, attemptState?: { sent: boolean }): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) return;

  // 安装轻量的发送请求计数器，用于通过真实 /chat/completion 网络请求确认消息是否真正发出
  await page
    .js(
      `(() => {
        if (window.__DB_SEND_TRACKER__) return true;
        window.__DB_SEND_TRACKER__ = true;
        window.__DB_SEND_POSTS__ = Number(window.__DB_SEND_POSTS__ || 0);
        const isSendUrl = (u) => typeof u === 'string' && /\\/(?:samantha\\/)?chat\\/(?:completion|async\\/stream|async\\/chunk_stream)/i.test(u);
        const origFetch = window.fetch;
        window.fetch = function(input) {
          const u = typeof input === 'string' ? input : (input && input.url) || '';
          if (isSendUrl(u)) window.__DB_SEND_POSTS__ = Number(window.__DB_SEND_POSTS__ || 0) + 1;
          return origFetch.apply(this, arguments);
        };
        const origOpen = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function(m, u) { this.__dbSendUrl = String(u || ''); return origOpen.apply(this, arguments); };
        const origSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.send = function() {
          if (isSendUrl(this.__dbSendUrl || '')) window.__DB_SEND_POSTS__ = Number(window.__DB_SEND_POSTS__ || 0) + 1;
          return origSend.apply(this, arguments);
        };
        return true;
      })()`,
    )
    .catch(() => {});

  // 发送前再次确认没有任何附件卡在上传中（0% 遮罩会导致发送点击被豆包静默吞掉）
  {
    const uploadCheckDeadline = Date.now() + 8000;
    while (Date.now() < uploadCheckDeadline) {
      signal?.throwIfAborted();
      const stillUploading = await page
        .js<number>(
          `(() => {
            const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden' && getComputedStyle(n).opacity !== '0'; } catch { return false; } };
            const scope = document.querySelector('[data-testid=attachment_area]');
            if (!scope) return 0;
            const busyCount = [...scope.querySelectorAll('[role=progressbar],[aria-busy=true],[class*="uploading"],[class*="loading-mask"],[class*="thumb-loading"]')].filter(vis).length;
            const overlayCards = [...scope.querySelectorAll('[data-testid=attachment-image-card]')].filter(c =>
              [...c.children].some(ch => ch.tagName !== 'IMG' && ch.getAttribute('data-testid') !== 'attachment-delete-btn' && vis(ch))
            ).length;
            return Math.max(busyCount, overlayCards);
          })()`,
          { timeoutMs: 4000 },
        )
        .catch(() => 0);
      if (stillUploading === 0) break;
      await sleep(500, signal);
    }
    const finalUploading = await page
      .js<number>(
        `(() => {
          const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden' && getComputedStyle(n).opacity !== '0'; } catch { return false; } };
          const scope = document.querySelector('[data-testid=attachment_area]');
          if (!scope) return 0;
          return [...scope.querySelectorAll('[role=progressbar],[aria-busy=true],[class*="uploading"],[class*="loading-mask"],[class*="thumb-loading"]')].filter(vis).length;
        })()`,
        { timeoutMs: 4000 },
      )
      .catch(() => 0);
    if (finalUploading > 0) {
      throw new Error(`仍有 ${finalUploading} 张参考图处于上传中，无法提交到豆包，请重试`);
    }
  }

  const focused = await page.js<boolean>(
    `(() => {
      const n = ${composerPickExpr};
      if (!n) return false;
      n.focus();
      return true;
    })()`,
  );
  if (!focused) throw new Error("未找到页面输入框");

  // 与参考项目一致：使用浏览器原生输入，让 tiptap / ProseMirror 自己同步状态。
  // 注意：新版 tiptap 编辑器对 Input.insertText 不一定响应，这里用 execCommand('insertText')
  // 走浏览器原生编辑命令（会正确触发 ProseMirror 的 beforeinput / input 事件链）。
  await page.send("Input.insertText", { text: trimmed });
  await sleep(220, signal);

  const readDraft = () =>
    page
      .js<string>(
        `(() => {
          const n = ${composerPickExpr};
          if (!n) return '';
          const raw = n.value ?? n.innerText ?? n.textContent ?? '';
          return String(raw).replace(/\\u00a0/g, ' ').trim();
        })()`,
      )
      .catch(() => "");

  const normDraft = (s: string) => s.replace(/\s+/g, "");
  const draftMatches = async () => normDraft(await readDraft()) === normDraft(trimmed);

  if (!(await draftMatches())) {
    await page
      .js(
        `(() => {
          const n = ${composerPickExpr};
          if (!n) return false;
          n.focus();
          try {
            const sel = window.getSelection();
            if (sel) {
              const range = document.createRange();
              range.selectNodeContents(n);
              range.collapse(false);
              sel.removeAllRanges();
              sel.addRange(range);
            }
            if (document.execCommand('insertText', false, ${JSON.stringify(trimmed)})) return true;
          } catch {}
          if (n instanceof HTMLTextAreaElement || n instanceof HTMLInputElement) {
            const proto = n instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(proto, 'value')?.set.call(n, ${JSON.stringify(trimmed)});
          } else {
            n.textContent = ${JSON.stringify(trimmed)};
          }
          n.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: ${JSON.stringify(trimmed)} }));
          n.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`,
      )
      .catch(() => {});
    await sleep(350, signal);
  }

  // tiptap 的 innerText 在部分版本读不到草稿内容：此时不阻断，交给
  // 「真实发送网络请求 / 聊天区新用户消息 / URL 跳转」作为最终判据。
  const beforeDraftLen = normDraft(await readDraft()).length;
  if (beforeDraftLen > 0 && !(await draftMatches())) {
    throw new Error("文字未成功进入目标输入框，已停止同步，请检查目标页面");
  }

  // 发送前采集基线（必须在输入文字之后、点击发送之前），彻底杜绝「输入框草稿误判为已发送」
  const beforeSendBaseline = await page
    .js<{ url: string; sendPosts: number; userMsgCount: number }>(
      `(() => {
        const inComposer = (el) => Boolean(el.closest('[data-testid="chat_input"],[data-testid*="input_box"],form,[contenteditable="true"],textarea,nav,aside'));
        const userMsgs = [...document.querySelectorAll('[data-testid="send_message"],[data-message-role="user"],[data-role="user"],[data-testid*="user-message"],[class*="user-message"],[class*="message-user"]')]
          .filter(el => !inComposer(el));
        return {
          url: location.href || '',
          sendPosts: Number(window.__DB_SEND_POSTS__ || 0),
          userMsgCount: userMsgs.length,
        };
      })()`,
      { timeoutMs: 5000 },
    )
    .catch(() => ({ url: "", sendPosts: 0, userMsgCount: 0 }));

  // 发送按钮在「带附件」场景下会先短暂 aria-disabled（附件仍在后台处理），
  // 因此必须显式轮询等待它真正可用，且优先命中 chat_input_send_button，
  // 不能用「编辑器右侧最近按钮」兜底 —— 那很容易点到「更多/设置」导致发送落空。
  const waitSendButtonReady = async (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const state = await page
        .js<{ ready: boolean; point?: { x: number; y: number }; hasExplicit?: boolean }>(
          `(() => {
            const send = document.querySelector('[data-testid=chat_input_send_button]');
            const usable = (n) => Boolean(n) && !n.disabled && n.getAttribute('aria-disabled') !== 'true'
              && n.getBoundingClientRect().width > 0 && n.getBoundingClientRect().height > 0
              && getComputedStyle(n).pointerEvents !== 'none';
            if (usable(send)) {
              const r = send.getBoundingClientRect();
              return { ready: true, hasExplicit: true, point: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } };
            }
            if (send) return { ready: false, hasExplicit: true };
            // 没有显式 testid 的旧版页面：按文案找
            const nodes = [...document.querySelectorAll('button,[role=button],div[role=button],span[role=button]')].filter(n =>
              !n.disabled && n.getAttribute('aria-disabled') !== 'true'
              && n.getBoundingClientRect().width > 0 && n.getBoundingClientRect().height > 0
            );
            const named = nodes.find(n => /^(发送|Send|开始生成|立即生成|生成视频)$/i.test((n.innerText || n.getAttribute('aria-label') || '').trim())
              || /发送|send/i.test([n.getAttribute('aria-label'), n.getAttribute('title')].join(' ')));
            if (named) {
              const r = named.getBoundingClientRect();
              return { ready: true, point: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } };
            }
            return { ready: false };
          })()`,
          { timeoutMs: 8000 },
        )
        .catch((): { ready: boolean; point?: { x: number; y: number }; hasExplicit?: boolean } => ({ ready: false }));
      if (state?.ready && state.point) return state.point;
      await sleep(600, signal);
    }
    return null;
  };

  // 直接对发送按钮派发可靠点击（优先精确命中 [data-testid=chat_input_send_button]，避免离屏 elementFromPoint 点偏）
  const clickSendButtonDirectly = async (fallbackPoint?: { x: number; y: number } | null): Promise<boolean> => {
    const hasFocus = await page.js<boolean>("document.hasFocus()").catch(() => false);
    if (hasFocus && fallbackPoint) {
      await clickCdpPoint(page, fallbackPoint, signal);
      return true;
    }
    const domClicked = await page
      .js<boolean>(
        `(() => {
          const usable = (n) => Boolean(n) && !n.disabled && n.getAttribute('aria-disabled') !== 'true'
            && n.getBoundingClientRect().width > 0 && n.getBoundingClientRect().height > 0
            && getComputedStyle(n).pointerEvents !== 'none';
          let btn = document.querySelector('[data-testid=chat_input_send_button]');
          if (!usable(btn)) {
            const nodes = [...document.querySelectorAll('button,[role=button],div[role=button],span[role=button]')].filter(usable);
            btn = nodes.find(n => /^(发送|Send|开始生成|立即生成|生成视频)$/i.test((n.innerText || n.getAttribute('aria-label') || '').trim())
              || /发送|send/i.test([n.getAttribute('aria-label'), n.getAttribute('title')].join(' '))) || null;
          }
          if (!usable(btn)) return false;
          try { btn.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
          const r = btn.getBoundingClientRect();
          const opts = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) };
          try {
            btn.dispatchEvent(new PointerEvent('pointerdown', opts));
            btn.dispatchEvent(new MouseEvent('mousedown', opts));
            btn.dispatchEvent(new PointerEvent('pointerup', opts));
            btn.dispatchEvent(new MouseEvent('mouseup', opts));
          } catch {}
          btn.click();
          return true;
        })()`,
        { timeoutMs: 6000 },
      )
      .catch(() => false);
    if (!domClicked && fallbackPoint) {
      await clickCdpPoint(page, fallbackPoint, signal);
      return true;
    }
    await sleep(180, signal);
    return domClicked;
  };

  // 严格真实发送判定：绝不使用 document.body.innerText（输入框草稿就在 body 里）或 raw !== trimmed（空格差异会误报）。
  const checkSendConfirmed = async (): Promise<{ sent: boolean; reason: string }> => {
    const probe = await page
      .js<{
        networkPost: boolean;
        urlThread: boolean;
        userMsgAppeared: boolean;
        draftNowLen: number;
        genStarted: boolean;
      }>(
        `(() => {
          const norm = s => (s || '').replace(/\\s+/g, '');
          const target = norm(${JSON.stringify(trimmed)});
          const snippet = target.slice(0, Math.min(24, target.length));
          const inComposer = (el) => Boolean(el.closest('[data-testid="chat_input"],[data-testid*="input_box"],form,[contenteditable="true"],textarea,nav,aside'));

          const networkPost = Number(window.__DB_SEND_POSTS__ || 0) > ${beforeSendBaseline.sendPosts};

          const beforeUrl = ${JSON.stringify(beforeSendBaseline.url)};
          const nowUrl = location.href || '';
          const beforeHasId = /\\/chat\\/\\d+/.test(beforeUrl);
          const nowHasId = /\\/chat\\/\\d+/.test(nowUrl);
          const urlThread = !beforeHasId && nowHasId;

          const userNodes = [...document.querySelectorAll('[data-testid="send_message"],[data-message-role="user"],[data-role="user"],[data-testid*="user-message"],[class*="user-message"],[class*="message-user"]')]
            .filter(el => !inComposer(el));
          const userMsgByCount = userNodes.length > ${beforeSendBaseline.userMsgCount};
          const userMsgByText = snippet.length >= 6 && userNodes.slice(${beforeSendBaseline.userMsgCount}).some(n => norm(n.innerText || n.textContent || '').includes(snippet));
          const userMsgAppeared = userMsgByCount || userMsgByText;

          const input = ${composerPickExpr};
          const draftRaw = input ? (input.value ?? input.innerText ?? input.textContent ?? '') : '';
          const draftNowLen = norm(String(draftRaw).replace(/\\u00a0/g, ' ')).length;

          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
          const stop = [...document.querySelectorAll('[data-testid*="stop"],button,[role=button]')].some(n => visible(n) && /停止生成|stop generating/i.test((n.innerText || n.getAttribute('aria-label') || '').trim()));
          const progress = Boolean([...document.querySelectorAll('[class*="video-generating"],[class*="video_generating"],[data-testid*="video_card"],[data-testid*="video-card"]')].find(el => !inComposer(el) && visible(el)));
          return { networkPost, urlThread, userMsgAppeared, draftNowLen, genStarted: stop || progress };
        })()`,
        { timeoutMs: 6000 },
      )
      .catch(() => ({ networkPost: false, urlThread: false, userMsgAppeared: false, draftNowLen: beforeDraftLen, genStarted: false }));

    if (probe.networkPost) return { sent: true, reason: "network-post" };
    if (probe.urlThread) return { sent: true, reason: "url-thread" };
    if (probe.userMsgAppeared) return { sent: true, reason: "user-message" };
    if (probe.genStarted) return { sent: true, reason: "generation-started" };
    // 只有发送前确实读到了完整草稿，且现在草稿真正被清空（变为 0 字符或长度骤降 >85% 且 <4 字），才算草稿清空
    if (beforeDraftLen >= 6 && (probe.draftNowLen === 0 || (probe.draftNowLen < 4 && probe.draftNowLen <= Math.floor(beforeDraftLen * 0.15)))) {
      return { sent: true, reason: "draft-cleared" };
    }
    return { sent: false, reason: "" };
  };

  // 参考图/素材上传后，豆包会弹出「安全确认」素材授权弹窗（取消 / 确认），
  // 未点「确认」时发送按钮保持 aria-disabled=true 或点发送后被拦截。
  // 这里在提交前与提交后都主动检测并点击「确认」（纯同意素材授权声明，不涉及任何验证码）。
  const confirmSafetyDialogIfPresent = async (): Promise<boolean> => {
    const clicked = await page
      .js<boolean>(
        `(() => {
          const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
          const dialog = document.querySelector('[data-testid=safety_authorization_dialog]');
          if (dialog && vis(dialog)) {
            const btn = dialog.querySelector('[data-testid=safety_authorization_confirm_btn]')
              || [...dialog.querySelectorAll('button,[role=button]')].find(b => /^(确认|确定|同意)$/i.test((b.innerText || '').trim()));
            if (btn) { btn.click(); return true; }
          }
          const bodyText = document.body.innerText || '';
          if (!/安全确认|充分授权|无侵权违法风险/.test(bodyText)) return false;
          const fallback = [...document.querySelectorAll('[role=alertdialog],[role=dialog]')].find(vis);
          if (fallback) {
            const btn = [...fallback.querySelectorAll('button,[role=button],div[role=button],span[role=button]')]
              .find(b => /^(确认|确定|同意|继续)$/i.test((b.innerText || '').trim()));
            if (btn) { btn.click(); return true; }
          }
          return false;
        })()`,
        { timeoutMs: 6000 },
      )
      .catch(() => false);
    if (clicked) await sleep(1200, signal);
    return clicked;
  };

  const pollUntilSent = async (rounds: number): Promise<string | null> => {
    for (let i = 0; i < rounds; i++) {
      signal?.throwIfAborted();
      const confirmed = await checkSendConfirmed();
      if (confirmed.sent) {
        if (attemptState) attemptState.sent = true;
        return confirmed.reason;
      }
      // 豆包经常在点击发送之后才弹出「安全确认」素材授权弹窗；点掉后再等待确认
      const dismissedSafety = await confirmSafetyDialogIfPresent();
      if (dismissedSafety) {
        const afterDialog = await checkSendConfirmed();
        if (afterDialog.sent) {
          if (attemptState) attemptState.sent = true;
          return afterDialog.reason;
        }
        // 点完安全确认后若未自动发出，补点一次发送按钮
        const nextPt = await waitSendButtonReady(4000);
        await clickSendButtonDirectly(nextPt);
      }
      await sleep(500, signal);
    }
    return null;
  };

  // 显式预热：上传完素材后弹窗可能延迟出现，先轮询 8 秒专门等它并点掉。
  {
    const preDeadline = Date.now() + 8000;
    while (Date.now() < preDeadline) {
      signal?.throwIfAborted();
      const state = await page
        .js<{ hasDialog: boolean; sendOk: boolean }>(
          `(() => {
            const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
            const d = document.querySelector('[data-testid=safety_authorization_dialog]');
            const s = document.querySelector('[data-testid=chat_input_send_button]');
            return { hasDialog: Boolean(d && vis(d)), sendOk: Boolean(s) && !s.disabled && s.getAttribute('aria-disabled') !== 'true' };
          })()`,
          { timeoutMs: 5000 },
        )
        .catch(() => ({ hasDialog: false, sendOk: false }));
      if (state?.hasDialog) {
        await confirmSafetyDialogIfPresent();
        continue;
      }
      if (state?.sendOk) break;
      await sleep(400, signal);
    }
    await confirmSafetyDialogIfPresent();
  }

  // 等待发送按钮可用（若被安全确认弹窗阻塞，先点确认）
  let sendPoint: { x: number; y: number } | null = null;
  for (let round = 0; round < 10; round++) {
    signal?.throwIfAborted();
    sendPoint = await waitSendButtonReady(3500);
    if (sendPoint) break;
    const confirmed = await confirmSafetyDialogIfPresent();
    if (!confirmed) await sleep(600, signal);
  }
  if (!sendPoint) {
    await confirmSafetyDialogIfPresent();
    sendPoint = await waitSendButtonReady(6000);
  }
  if (sendPoint) {
    await clickSendButtonDirectly(sendPoint);
  }

  // 确认阶段 1：等待真实发送信号（网络 POST / URL 进入会话 / 用户消息气泡 / 草稿清空 / 生成中状态）
  const sentBy1 = await pollUntilSent(20);
  if (sentBy1) {
    console.log(`[Doubao] 消息发送已确认 (${sentBy1})`);
    return;
  }

  // 兜底 1：强制对发送按钮执行纯 DOM 事件序列（解决焦点态下 CDP 坐标偏移问题）
  await clickSendButtonDirectly(null);
  const sentBy2 = await pollUntilSent(14);
  if (sentBy2) {
    console.log(`[Doubao] 消息发送已确认 (dom-click -> ${sentBy2})`);
    return;
  }

  // 兜底 2：真实回车发送
  await page
    .js(`(() => { const n = ${composerPickExpr}; if (n) n.focus(); return true; })()`)
    .catch(() => {});
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    key: "Enter",
    code: "Enter",
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    key: "Enter",
    code: "Enter",
  });
  const sentBy3 = await pollUntilSent(16);
  if (sentBy3) {
    console.log(`[Doubao] 消息发送已确认 (enter -> ${sentBy3})`);
    return;
  }

  // 兜底 3：再次定位发送按钮并点击
  sendPoint = await waitSendButtonReady(8000);
  if (sendPoint) {
    await clickCdpPoint(page, sendPoint, signal);
    await clickSendButtonDirectly(null);
  }
  const sentBy4 = await pollUntilSent(12);
  if (sentBy4) {
    console.log(`[Doubao] 消息发送已确认 (retry-click -> ${sentBy4})`);
    return;
  }

  // 仍未确认发送：保持 attemptState.sent === false（绝不误报已提交），并收集现场诊断
  const diag = await page
    .js<string>(
      `(() => {
        const s = document.querySelector('[data-testid=chat_input_send_button]');
        const sendInfo = s ? ('disabled=' + Boolean(s.disabled) + ',aria=' + s.getAttribute('aria-disabled')) : 'no-send-btn';
        const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
        const area = document.querySelector('[data-testid=attachment_area]');
        const uploading = area ? [...area.querySelectorAll('[role=progressbar],[class*="loading-mask"],[class*="uploading"]')].filter(vis).length : 0;
        const toast = [...document.querySelectorAll('[role=alert],[role=dialog],[class*="toast"]')].filter(vis).map(n => (n.innerText || '').trim().slice(0, 80)).filter(Boolean).join(' | ');
        return sendInfo + ',uploading=' + uploading + (toast ? (',popup=' + toast) : '');
      })()`,
      { timeoutMs: 4000 },
    )
    .catch(() => "unknown");
  throw new Error(`目标账号未能提交消息，内容仍保留在输入框（${diag}），未产生生成任务`);
}

type PageReplyMessage = { id: string; role: "user" | "assistant" | "unknown"; text: string };
type PageReplySnapshot = { url: string; messages: PageReplyMessage[]; error?: string };
type PageReplyBaseline = {
  url: string;
  messages: PageReplyMessage[];
  prompt: string;
  anchorId: string;
  emitted: Record<string, string>;
};

function normalizePageReplyText(text: string): string {
  return text
    .replace(/\u00a0/g, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean)
    .join("\n");
}

function sameTurn(rendered: string, prompt: string): boolean {
  const left = normalizePageReplyText(rendered).replace(/\s+/g, "");
  const right = normalizePageReplyText(prompt)
    .replace(/\s+/g, "")
    .replace(/[。！？!?.,，]+$/, "");
  if (!left || !right) return false;
  if (left === right) return true;
  const shorter = Math.min(left.length, right.length);
  const longer = Math.max(left.length, right.length);
  return shorter >= 8 && shorter / longer >= 0.6 && (left.includes(right) || right.includes(left));
}

function createPageReplyBaseline(snapshot: PageReplySnapshot, prompt = ""): PageReplyBaseline {
  return {
    url: snapshot.url,
    messages: snapshot.messages.map(m => ({ ...m, text: normalizePageReplyText(m.text) })),
    prompt: normalizePageReplyText(prompt),
    anchorId: "",
    emitted: Object.create(null) as Record<string, string>,
  };
}

function collectPageReplies(
  baseline: PageReplyBaseline,
  snapshot: PageReplySnapshot,
): { baseline: PageReplyBaseline; replies: PageReplyMessage[]; latestText: string; allAssistantText: string } {
  const state = { ...baseline, emitted: { ...baseline.emitted } };
  const messages = snapshot.messages.map(m => ({ ...m, text: normalizePageReplyText(m.text) }));
  const oldIds = new Set(baseline.messages.map(m => m.id));
  let anchor = state.anchorId ? messages.findIndex(m => m.id === state.anchorId && m.role === "user") : -1;
  if (anchor < 0) {
    const fresh = messages
      .map((message, index) => ({ message, index }))
      .filter(entry => entry.message.role === "user" && !oldIds.has(entry.message.id));
    if (state.prompt) {
      const matched = fresh.filter(entry => sameTurn(entry.message.text, state.prompt));
      if (matched.length) anchor = matched[matched.length - 1]!.index;
      else if (fresh.length) anchor = fresh[fresh.length - 1]!.index;
    } else if (fresh.length) {
      anchor = fresh[fresh.length - 1]!.index;
    }
    if (anchor >= 0 && anchor < messages.length) state.anchorId = messages[anchor]!.id;
  }
  const replies: PageReplyMessage[] = [];
  const allAfter: string[] = [];
  if (anchor >= 0 && !snapshot.error) {
    for (const message of messages.slice(anchor + 1)) {
      if (message.role !== "assistant" || !message.text || oldIds.has(message.id)) continue;
      allAfter.push(message.text);
      if (state.emitted[message.id] === message.text) continue;
      state.emitted[message.id] = message.text;
      replies.push(message);
    }
  }
  const latestText = replies.length ? replies[replies.length - 1]!.text : allAfter.length ? allAfter[allAfter.length - 1]! : "";
  return { baseline: state, replies, latestText, allAssistantText: allAfter.join("\n") };
}

const pageReplySnapshotScript = `(() => {
  const result = { url: location.href, messages: [] };
  try {
    const rootSelector = '[data-message-id],[data-message-role],[data-testid*="message"],[data-testid="message-list"] > *,[data-testid="message_list"] > *,[class*="message-item"],[class*="message-assistant"],[class*="assistant-message"],[class*="user-message"],[class*="bot-message"]';
    const candidates = [...document.querySelectorAll(rootSelector)].filter(node => {
      const testid = node.getAttribute('data-testid') || '';
      return node !== document.body && node !== document.documentElement
        && !/message[-_]?list|message[-_]?input|message[-_]?action|message[-_]?toolbar/i.test(testid)
        && !node.closest('nav,aside,textarea,[contenteditable="true"],[role="textbox"]');
    });
    const identity = node => {
      const cache = window.__dshPageReplyNodes || (window.__dshPageReplyNodes = { nodes: new WeakMap(), next: 0 });
      let id = cache.nodes.get(node);
      if (!id) { id = 'dom:' + ++cache.next; cache.nodes.set(node, id); }
      return id;
    };
    const metadata = node => {
      let id = node.getAttribute('data-message-id') || '';
      let role = 'unknown';
      const label = [node.getAttribute('data-message-role'), node.getAttribute('data-role'), node.getAttribute('data-testid'), node.className].join(' ');
      if (/(^|[\\s_-])(?:user|human|send)(?:[\\s_-]|$)/i.test(label)) role = 'user';
      else if (/(^|[\\s_-])(?:assistant|bot|receive)(?:[\\s_-]|$)/i.test(label)) role = 'assistant';
      const inspect = (value, depth) => {
        if (!value || typeof value !== 'object' || depth > 3) return;
        if (value.message_id || value.local_message_id) {
          id = id || String(value.message_id || value.local_message_id);
          if (role === 'unknown') {
            if (value.user_type === 2 || value.role === 'assistant' || (value.sender && value.bot_id && value.sender === value.bot_id)) role = 'assistant';
            else if (value.user_type === 1 || value.role === 'user') role = 'user';
          }
        }
        for (const key of ['messageData', 'message', 'data', 'item']) inspect(value[key], depth + 1);
      };
      for (const key of Object.keys(node)) {
        if (key.startsWith('__reactProps$')) inspect(node[key], 0);
        if (key.startsWith('__reactFiber$')) {
          let fiber = node[key];
          for (let level = 0; fiber && level < 6; level++, fiber = fiber.return) {
            inspect(fiber.memoizedProps, 0);
            if (id && role !== 'unknown') break;
          }
        }
      }
      return { id: id || identity(node), role };
    };
    const roleEntries = candidates.map(node => ({ node, ...metadata(node) })).filter(entry => entry.role !== 'unknown');
    const entries = roleEntries.filter(entry => !roleEntries.some(other => other !== entry && entry.node.contains(other.node)
      && (other.role !== entry.role || (other.id !== entry.id && !other.id.startsWith('dom:') && !entry.id.startsWith('dom:')))));
    const seen = new Set();
    for (const entry of entries) {
      if (entries.some(other => other !== entry && other.node.contains(entry.node) && other.role === entry.role)) continue;
      if (seen.has(entry.id)) continue;
      const clone = entry.node.cloneNode(true);
      clone.querySelectorAll('button,[role="button"],svg,img,video,script,style,textarea,[contenteditable="true"],[aria-hidden="true"],[hidden],[data-testid*="action"],[data-testid*="toolbar"],[data-testid*="suggest"],[data-testid*="follow"],[class*="toolbar"],[class*="message-action"],[class*="suggest"],[class*="recommend"],[class*="follow-up"],[class*="followup"],[class*="guide-question"],[class*="related-question"]').forEach(n => n.remove());
      clone.querySelectorAll('br').forEach(n => n.replaceWith(document.createTextNode('\\n')));
      clone.querySelectorAll('p,li,pre,h1,h2,h3,tr').forEach(n => n.appendChild(document.createTextNode('\\n')));
      const text = (clone.textContent || '').replace(/\\u00a0/g, ' ').split(/\\r?\\n/).map(line => line.trim()).filter(line => line && !/^(复制|朗读|赞|踩|重新生成|分享|转发)$/.test(line)).join('\\n');
      seen.add(entry.id);
      result.messages.push({ id: entry.id, role: entry.role, text });
    }
  } catch { result.error = 'message-snapshot-unavailable'; }
  return result;
})()`;

function formatDoubaoVideoPrompt(
  prompt: string,
  ratio: string,
  duration: number,
  effectiveModel: string,
  hasRef: boolean,
  extra?: string,
  resolution?: string,
): string {
  const base = [prompt.trim(), extra?.trim()].filter(Boolean).join("。");
  const specs = [
    effectiveModel ? `使用 ${effectiveModel} 模型` : "",
    ratio && /^\d+:\d+$/.test(ratio) ? `按比例 ${ratio}` : "",
    resolution?.trim() ? `分辨率 ${resolution.trim().toUpperCase()}` : "",
    duration > 0 ? `时长 ${duration} 秒` : "",
  ]
    .filter(Boolean)
    .join("、");
  const specInstruction = specs ? `请${specs}生成，直接开始，无需确认。` : "直接开始生成，无需确认。";
  if (hasRef) {
    if (/参考图|垫图|图生视频|以图生视频/.test(base)) {
      return /[。！]$/.test(base) ? `${base}${specInstruction}` : `${base}。${specInstruction}`;
    }
    return `请根据参考图生成视频：${base}。${specInstruction}`;
  }
  if (/生成视频|视频生成/.test(base)) {
    return /[。！]$/.test(base) ? `${base}${specInstruction}` : `${base}。${specInstruction}`;
  }
  return `生成视频：${base}。${specInstruction}`;
}

/**
 * 在豆包视频页安装轻量网络拦截器，实时捕获：
 * 1. 视频异步任务信号（task_id / async_task / creation_block / video_model）；
 * 2. 服务端下发的 vid + fallback_api / video_list 及 MP4/VOD 直链，解决 MSE blob: 播放器无法在 DOM 里找到 mp4 地址的问题。
 */
async function installDoubaoVideoNetworkCapture(page: MuseCdpClient): Promise<void> {
  await page
    .js(
      `(() => {
        window.__DB_VID_CAP__ = window.__DB_VID_CAP__ || { hasTask: false, completionPostCount: 0, shared: [], urls: [], urlTimes: {}, taskAt: 0 };
        if (window.__DB_VID_CAP_PATCHED__) return true;
        window.__DB_VID_CAP_PATCHED__ = true;
        const cap = window.__DB_VID_CAP__;
        cap.urlTimes = cap.urlTimes || {};
        cap.taskAt = Number(cap.taskAt || 0);
        const isCompletionPost = (u) => typeof u === 'string' && /\\/(?:samantha\\/)?chat\\/(?:completion|async\\/stream|async\\/chunk_stream)/i.test(u);

        const cleanUrl = (u) => String(u || '').replace(/\\\\\\//g, '/').replace(/\\\\u0026/g, '&').replace(/&amp;/g, '&').trim();
        const pushUrl = (raw) => {
          const u = cleanUrl(raw);
          if (!/^https?:\\/\\//i.test(u)) return;
          if (/\\.(?:png|jpe?g|webp|gif|svg|ico|css|js)(?:\\?|$)/i.test(u)) return;
          if (/(?:\\.(?:mp4|webm|mov)(?:\\?|$)|douyinvod|bytevcloud|vlabvod|bytedancevod|toutiaovod|volcvideo|365yg|mime_type=video|\\/video\\/tos\\/)/i.test(u)) {
            if (!cap.urls.includes(u)) { cap.urls.push(u); cap.urlTimes[u] = Date.now(); }
          }
        };
        const pushShared = (entry) => {
          if (!entry || !entry.model) return;
          const key = entry.vid || entry.model.fallback_api || '';
          if (!key) return;
          const idx = cap.shared.findIndex(item => (item.vid || item.model?.fallback_api) === key);
          if (idx >= 0) { entry.__ts = cap.shared[idx].__ts || Date.now(); cap.shared[idx] = entry; }
          else { entry.__ts = Date.now(); cap.shared.push(entry); }
        };
        const scanText = (text) => {
          if (!text || typeof text !== 'string') return;
          if (/async_task|asyncTaskId|creation_block|video_model|fallback_api|seedance_v|video_generation/i.test(text)) {
            cap.hasTask = true;
            if (!cap.taskAt) cap.taskAt = Date.now();
          }
          for (const m of text.matchAll(/https?:\\\\?\\/\\\\?\\/[^\\s"'\\\\<>]+/g)) {
            pushUrl(m[0]);
          }
          // 捕获内嵌 JSON 里的 fallback_api / video_id
          for (const m of text.matchAll(/"fallback_api"\\s*:\\s*"([^"]+)"/g)) {
            const api = cleanUrl(m[1]);
            const slice = text.slice(Math.max(0, m.index - 400), m.index + 400);
            const vm = /"(?:video_id|vid)"\\s*:\\s*"([\\w-]{1,100})"/.exec(slice);
            if (api.startsWith('https://')) {
              cap.hasTask = true;
              if (!cap.taskAt) cap.taskAt = Date.now();
              pushShared({ vid: vm ? vm[1] : '', model: { video_id: vm ? vm[1] : undefined, fallback_api: api } });
            }
          }
          // 若是完整 JSON（如 get_play_info / video_info），递归提 video_list
          if (text.length < 2 * 1024 * 1024 && /^\\s*\\{/.test(text) && /video_list|video_model|fallback_api/.test(text)) {
            try {
              const obj = JSON.parse(text);
              const walk = (v, d) => {
                if (!v || typeof v !== 'object' || d > 8) return;
                if (typeof v.fallback_api === 'string' || (v.video_list && typeof v.video_list === 'object')) {
                  const vid = String(v.video_id || v.vid || '');
                  pushShared({
                    vid: /^[\\w-]{1,100}$/.test(vid) ? vid : '',
                    model: {
                      video_id: vid || undefined,
                      fallback_api: typeof v.fallback_api === 'string' ? cleanUrl(v.fallback_api) : undefined,
                      key_seed: typeof v.key_seed === 'string' ? v.key_seed : undefined,
                      video_list: v.video_list && typeof v.video_list === 'object' ? v.video_list : undefined,
                    },
                  });
                }
                for (const child of Object.values(v)) walk(child, d + 1);
              };
              walk(obj, 0);
            } catch {}
          }
        };

        const shouldInspect = (u) => typeof u === 'string' && /\\/chat\\/|\\/samantha\\/|\\/im\\/|play|video|creation|async/i.test(u);
        const origFetch = window.fetch;
        window.fetch = function() {
          const a = arguments;
          const u = typeof a[0] === 'string' ? a[0] : (a[0] && a[0].url) || '';
          if (isCompletionPost(u)) cap.completionPostCount = Number(cap.completionPostCount || 0) + 1;
          pushUrl(u);
          const p = origFetch.apply(this, a);
          if (!shouldInspect(u)) return p;
          return p.then(res => {
            try {
              const copy = res.clone();
              (async () => {
                try {
                  if (!copy.body) { scanText(await copy.text()); return; }
                  const reader = copy.body.getReader();
                  const decoder = new TextDecoder();
                  for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    scanText(decoder.decode(value, { stream: true }));
                  }
                } catch {}
              })();
            } catch {}
            return res;
          });
        };
        const origOpen = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function(m, u) { this.__dbu = String(u || ''); return origOpen.apply(this, arguments); };
        const origSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.send = function() {
          const xhr = this;
          if (isCompletionPost(xhr.__dbu)) cap.completionPostCount = Number(cap.completionPostCount || 0) + 1;
          pushUrl(xhr.__dbu);
          if (shouldInspect(xhr.__dbu)) {
            xhr.addEventListener('load', function() {
              try { scanText(xhr.responseText || ''); } catch {}
            });
          }
          return origSend.apply(this, arguments);
        };
        return true;
      })()`,
    )
    .catch(() => {});
}

async function readCapturedDoubaoNetwork(page: MuseCdpClient, since = 0): Promise<{
  hasTask: boolean;
  hasTaskFresh: boolean;
  completionPostCount: number;
  shared: SharedDoubaoVideo[];
  urls: string[];
}> {
  return page
    .js<{ hasTask: boolean; hasTaskFresh: boolean; completionPostCount: number; shared: SharedDoubaoVideo[]; urls: string[] }>(
      `(() => {
        const since = ${Number(since) || 0};
        const cap = window.__DB_VID_CAP__ || { hasTask: false, completionPostCount: 0, shared: [], urls: [], urlTimes: {}, taskAt: 0 };
        const times = cap.urlTimes || {};
        const perfUrls = [];
        try {
          for (const entry of performance.getEntriesByType('resource') || []) {
            const u = String(entry.name || '');
            if (!/^https?:\\/\\//i.test(u)) continue;
            if (/\\.(?:png|jpe?g|webp|gif|svg|ico|css|js)(?:\\?|$)/i.test(u)) continue;
            if (/(?:\\.(?:mp4|webm|mov)(?:\\?|$)|douyinvod|bytevcloud|vlabvod|bytedancevod|toutiaovod|volcvideo|365yg|mime_type=video|\\/video\\/tos\\/)/i.test(u)) {
              if (since > 0) {
                const startedAt = (Number(performance.timeOrigin) || 0) + (Number(entry.startTime) || 0);
                if (!startedAt || startedAt < since) continue;
              }
              if (!perfUrls.includes(u)) perfUrls.push(u);
            }
          }
        } catch {}
        const capUrls = Array.isArray(cap.urls) ? cap.urls : [];
        const urls = [...new Set([...capUrls, ...perfUrls])].filter(u => {
          if (!(since > 0)) return true;
          const seenAt = Number(times[u] || 0);
          // 只认本次提交之后捕获到的地址；时间未知的一律排除，杜绝历史会话视频误判
          return seenAt > 0 && seenAt >= since;
        });
        const shared = (Array.isArray(cap.shared) ? cap.shared : []).filter(item => {
          if (!(since > 0)) return true;
          const seenAt = Number(item && item.__ts || 0);
          return seenAt > 0 && seenAt >= since;
        });
        const taskAt = Number(cap.taskAt || 0);
        return {
          hasTask: Boolean(cap.hasTask),
          hasTaskFresh: since > 0 ? (taskAt > 0 && taskAt >= since) : Boolean(cap.hasTask),
          completionPostCount: Number(cap.completionPostCount || 0),
          shared: shared.slice(-10),
          urls,
        };
      })()`,
    )
    .catch(() => ({ hasTask: false, hasTaskFresh: false, completionPostCount: 0, shared: [], urls: [] }));
}

async function tryDownloadViaPageButton(
  page: MuseCdpClient,
  downloadDir: string | undefined,
  signal?: AbortSignal,
): Promise<DoubaoGeneratedAsset | null> {
  if (!downloadDir) return null;
  const beforeFiles = new Set(await readdir(downloadDir).catch(() => [] as string[]));
  const clicked = await page
    .js<boolean>(
      `(() => {
        const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden'; } catch { return false; } };
        const scope = [...document.querySelectorAll('[role=dialog],[aria-modal=true],[class*="video-modal"],[class*="player-modal"],[data-testid="receive_message"],[data-message-role="assistant"]')].filter(vis).at(-1) || document;
        const btns = [...scope.querySelectorAll('a[download],button,[role=button]')].filter(vis);
        const dlBtn = btns.find(b => {
          const text = [b.innerText, b.getAttribute('aria-label'), b.getAttribute('title'), b.getAttribute('data-testid')].filter(Boolean).join(' ').trim();
          return b.hasAttribute('download') || /(?:下载视频|下载原视频|保存视频|download)/i.test(text) || /^下载$/i.test((b.innerText || '').trim());
        });
        if (!dlBtn) return false;
        dlBtn.click();
        return true;
      })()`,
    )
    .catch(() => false);
  if (!clicked) return null;

  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    await sleep(600, signal);
    const files = await readdir(downloadDir).catch(() => [] as string[]);
    const fresh = files.filter(name => !beforeFiles.has(name) && !/\.(crdownload|tmp|part)$/i.test(name));
    for (const name of fresh) {
      const fullPath = join(downloadDir, name);
      const info = await stat(fullPath).catch(() => null);
      if (!info?.isFile() || info.size < 8192) continue;
      if (/\.(mp4|webm|mov)$/i.test(name)) {
        const bytes = new Uint8Array(await readFile(fullPath));
        const mimeType = /\.webm$/i.test(name) ? "video/webm" : /\.mov$/i.test(name) ? "video/quicktime" : "video/mp4";
        return { mediaType: "video", type: "binary", data: bytes, mimeType };
      }
    }
  }
  return null;
}

/**
 * 豆包视频生成完成时，页面默认渲染的是带播放按钮的封面预览卡片而非直接挂载 <video>。
 * 点击完成提示附近的卡片以唤醒播放器与 React fiber。
 */
async function clickCompletedVideoCard(page: MuseCdpClient, signal?: AbortSignal): Promise<boolean> {
  const clicked = await page
    .js<boolean>(
      `(() => {
        const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden'; } catch { return false; } };
        const clickEl = (el) => {
          try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
          const r = el.getBoundingClientRect();
          const opts = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) };
          try {
            el.dispatchEvent(new PointerEvent('pointerdown', opts));
            el.dispatchEvent(new MouseEvent('mousedown', opts));
            el.dispatchEvent(new PointerEvent('pointerup', opts));
            el.dispatchEvent(new MouseEvent('mouseup', opts));
          } catch {}
          el.click();
        };
        const complete = Array.from(document.querySelectorAll('*'))
          .filter(node => /你的视频生成好了|视频已生成|视频生成完成/.test((node.textContent || '').trim()) && node.children.length === 0)
          .at(-1);
        if (complete) {
          let scope = complete.parentElement;
          for (let level = 0; scope && level < 8; level += 1, scope = scope.parentElement) {
            const media = Array.from(scope.querySelectorAll('video,img,[role=button],button,a')).reverse().find(node => {
              if (!vis(node)) return false;
              const rect = node.getBoundingClientRect();
              return rect.width > 80 && rect.height > 40;
            });
            if (media) {
              const target = media.closest('button,a,[role=button]') || media;
              clickEl(target);
              return true;
            }
          }
        }
        // 兜底：点击助手消息里最后一个尺寸较大的视频/卡片元素
        const msgScopes = [...document.querySelectorAll('[data-testid="receive_message"],[data-message-role="assistant"],[class*="message-assistant"]')].filter(vis);
        const searchRoot = msgScopes.at(-1) || document;
        const fallback = Array.from(searchRoot.querySelectorAll('video,[class*="video-card"],[class*="video_card"],[class*="creation"] img,[data-testid*="video"] img,img')).reverse().find(node => {
          if (!vis(node) || node.closest('[data-testid=send_message],[data-message-role=user],[data-testid=attachment_area]')) return false;
          const rect = node.getBoundingClientRect();
          return rect.width > 120 && rect.height > 70;
        });
        if (fallback) {
          clickEl(fallback.closest('button,a,[role=button]') || fallback);
          return true;
        }
        return false;
      })()`,
    )
    .catch(() => false);
  if (clicked) await sleep(2200, signal);
  return clicked;
}

async function extractVideoFromCurrentPage(
  page: MuseCdpClient,
  account: DoubaoAccountRecord,
  baselineVideoSrcs: Set<string>,
  baselineVid: string,
  signal?: AbortSignal,
  downloadDir?: string,
): Promise<DoubaoGeneratedAsset | null> {
  const cookieHeader = buildCookieHeader(account.cookies);

  const tryDownloadSharedList = async (list: SharedDoubaoVideo[]): Promise<DoubaoGeneratedAsset | null> => {
    for (const shared of [...list].reverse()) {
      if (!shared) continue;
      if (shared.vid && baselineVid && shared.vid === baselineVid) continue;
      const hasPayload = Boolean(shared.model?.fallback_api || shared.model?.video_list || shared.directUrls?.length);
      if (!hasPayload) continue;
      try {
        const clean = await downloadCleanHdVideo(shared, account.proxy, signal, cookieHeader);
        return { mediaType: "video", type: "binary", data: clean.data, mimeType: clean.mimeType };
      } catch (error) {
        console.warn(`[Doubao:${account.label}] 解析共享视频流失败 (vid=${shared.vid || "none"}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return null;
  };

  const tryHd = async (): Promise<DoubaoGeneratedAsset | null> => {
    const netCap = await readCapturedDoubaoNetwork(page);
    const fromNet = await tryDownloadSharedList(netCap.shared);
    if (fromNet) return fromNet;

    const shared = await page.js<SharedDoubaoVideo | null>(captureLatestDoubaoVideoScript).catch(() => null);
    if (shared) {
      const fromFiber = await tryDownloadSharedList([shared]);
      if (fromFiber) return fromFiber;
    }
    return null;
  };

  // 1. 优先尝试从网络捕获与 React fiber 提取无水印原画 HD MP4（videoShare.ts）
  const hdDirect = await tryHd();
  if (hdDirect) return hdDirect;

  // 2. 点击完成提示附近的视频预览卡片唤醒播放器后再提取无水印原画
  const opened = await clickCompletedVideoCard(page, signal);
  if (opened) {
    const hdAfterClick = await tryHd();
    if (hdAfterClick) return hdAfterClick;
  }

  // 3. 扫描页面新出现的 <video> / 链接 / HTML / 网络捕获 URL
  const netAfterClick = await readCapturedDoubaoNetwork(page);
  const domUrls = await page
    .js<string[]>(
      `(() => {
        const urls = [];
        const push = (u) => {
          if (!u || !/^https?:\\/\\//i.test(u)) return;
          if (/\\.(?:png|jpe?g|webp|gif|svg|ico|css|js)(?:\\?|$)/i.test(u)) return;
          if (!urls.includes(u)) urls.push(u);
        };
        for (const v of document.querySelectorAll('video')) {
          const src = v.currentSrc || v.getAttribute('src') || v.querySelector('source')?.getAttribute('src') || '';
          push(src);
        }
        for (const a of document.querySelectorAll('a[href]')) {
          const href = a.getAttribute('href') || '';
          if (/\\.(mp4|webm|mov)(\\?|$)/i.test(href)) push(href);
        }
        const html = document.documentElement.innerHTML || '';
        for (const m of html.matchAll(/https?:\\\\?\\/\\\\?\\/[^\\s"'\\\\<>]+?(?:\\.(?:mp4|webm|mov)|\\/video\\/tos\\/[^\\s"'\\\\<>]+)(?:\\?[^\\s"'\\\\<>]*)?/gi)) {
          const u = m[0].replace(/\\\\\\//g, '/').replace(/\\\\u0026/g, '&').replace(/&amp;/g, '&');
          push(u);
        }
        return urls;
      })()`,
    )
    .catch(() => []);

  const allUrls = [...new Set([...domUrls, ...netAfterClick.urls])];
  const freshUrls = allUrls.filter(u => !baselineVideoSrcs.has(u));
  for (const targetUrl of [...freshUrls].reverse()) {
    try {
      const dl = await downloadMediaBytes(page, targetUrl, account, "video", signal);
      return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
    } catch (error) {
      console.warn(`[Doubao:${account.label}] 候选视频流下载失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 4. 终极兜底：点击视频卡片/播放器里的原生下载按钮，从 downloadDir 回收落盘视频
  const nativeDl = await tryDownloadViaPageButton(page, downloadDir, signal);
  if (nativeDl) return nativeDl;

  return null;
}

function mapAbilityModel(model: string): string {
  const v = model.trim().toLowerCase();
  if (/seedance_v/i.test(v)) return model.trim();
  // 豆包接口通道（ability_type 17）的模型枚举：2.5 Flash 与 2.5 分开，Mini 与 Fast 共用 fast 档。
  if (/2\.5\s*flash/i.test(v)) return "seedance_v2.5_flash";
  if (/2\.5/i.test(v)) return "seedance_v2.5";
  if (/fast|mini/i.test(v)) return "seedance_v2.0_fast";
  return "seedance_v2.0";
}

/** 生图模型在 /samantha 生图技能（content_type 2009）里使用的 model 字段。 */
function mapImageSkillModel(model: string): string {
  const v = model.trim().toLowerCase();
  if (/5\.5/.test(v)) return "seedream-5.5";
  if (/5\.0\s*pro/.test(v)) return "seedream-5.0-pro";
  if (/5\.0\s*flash/.test(v)) return "seedream-5.0-flash";
  if (/4\.5/.test(v)) return "seedream-4.5";
  if (/4\.0/.test(v)) return "seedream-4.0";
  if (/3\.0/.test(v)) return "seedream-3.0";
  return "seedream-4.5";
}

async function runDoubaoVideoApiFallback(
  page: MuseCdpClient,
  account: DoubaoAccountRecord,
  params: DoubaoGenerateVideoParams,
  timeoutMs: number,
  refs: MaterializedRef[] = [],
  platform: DoubaoPlatform = "doubao",
  downloadDir?: string,
): Promise<DoubaoGeneratedAsset> {
  await waitForPlatformReady(page, platform, platform === "doubao", 45000, params.signal);
  const duration = Math.min(30, Math.max(4, Math.round(params.duration ?? 5)));
  const ratio = params.ratio || "16:9";
  const resolution = params.resolution?.trim().toLowerCase() || undefined;
  const abilityParam = { model: mapAbilityModel(params.model), duration, ratio, ...(resolution ? { resolution } : {}) };

  // 参考图/首尾帧需要先上传到豆包并作为附件消息随请求一起发送
  let attachments: UploadedTosAttachment[] = [];
  if (refs.length) {
    params.onProgress?.({ stage: "submitting", percent: 15, message: `正在上传 ${refs.length} 张参考图…` });
    attachments = await uploadDoubaoRefFilesToTos(page, refs, params.signal);
  }

  const resDesc = resolution ? `、分辨率 ${resolution.toUpperCase()}` : "";
  const text = attachments.length
    ? `生成视频：参考上传的 ${attachments.length} 张图片，${params.prompt.trim()}${params.extra ? `。${params.extra}` : ""}。请直接按比例 ${ratio}${resDesc}、时长 ${duration} 秒生成，不要询问确认，立即开始。`
    : `生成视频：${params.prompt.trim()}${params.extra ? `。${params.extra}` : ""}。请直接按比例 ${ratio}${resDesc}、时长 ${duration} 秒生成，不要询问确认，立即开始。`;

  const makePayload = (msgText: string, conversationId: string, withAbility: boolean, withAttachments: boolean) => {
    const nowMs = Date.now();
    return {
      client_meta: {
        local_conversation_id: conversationId ? "" : `local_${randomHex(16)}`,
        conversation_id: conversationId,
        bot_id: doubaoDefaultBotId,
        last_section_id: "",
        last_message_index: conversationId ? 0 : null,
      },
      messages: [
        ...(withAttachments && attachments.length ? [buildDoubaoAttachmentMessage(attachments)] : []),
        {
          local_message_id: `${randomHex(16)}-${randomHex(16)}`,
          content_block: [
            {
              block_type: 10000,
              content: { text_block: { text: msgText, icon_url: "", icon_url_dark: "", summary: "" }, pc_event_block: "" },
              block_id: `${randomHex(16)}-${randomHex(16)}`,
              parent_id: "",
              meta_info: [],
              append_fields: [],
              is_finish: true,
              patch_type: 2,
            },
          ],
          message_status: 0,
        },
      ],
      option: {
        send_message_scene: "",
        create_time_ms: nowMs,
        collect_id: "",
        is_audio: false,
        answer_with_suggest: false,
        tts_switch: false,
        need_deep_think: 0,
        click_clear_context: false,
        from_suggest: false,
        is_regen: false,
        is_replace: false,
        is_from_click_option: false,
        disable_sse_cache: false,
        select_text_action: "",
        is_select_text: false,
        resend_for_regen: false,
        scene_type: 0,
        unique_key: `${randomHex(16)}-${randomHex(16)}`,
        start_seq: 0,
        need_create_conversation: !conversationId,
        conversation_init_option: { need_ack_conversation: true },
        regen_query_id: [],
        edit_query_id: [],
        regen_instruction: "",
        no_replace_for_regen: false,
        message_from: 0,
        shared_app_name: "",
        shared_app_id: "",
        sse_recv_event_options: { support_chunk_delta: true },
        is_ai_playground: false,
        is_old_user: true,
        recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(nowMs / 1000), append_sse_event_scene: 0 },
        message_storage_type: 0,
      },
      user_context: [],
      ext: {
        use_deep_think: "0",
        fp: "",
        sub_conv_firstmet_type: conversationId ? "0" : "1",
        collection_id: "",
        conversation_init_option: JSON.stringify({ need_ack_conversation: true }),
        commerce_credit_config_enable: "0",
        answer_with_suggest: "0",
      },
      ...(withAbility ? { chat_ability: { ability_type: 17, ability_param: JSON.stringify(abilityParam) } } : {}),
    };
  };

  const extractMeta = (rawEvents: string[]) => {
    let taskId = "";
    let conversationId = "";
    let fullText = "";
    const videoUrls: string[] = [];

    for (const raw of rawEvents) {
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      const nested = unwrapDoubaoEvent(ev.event_data);
      const nestedCode = Number(nested?.error_code ?? nested?.code ?? nested?.err_code ?? 0);
      if (nestedCode) {
        if (doubaoRiskErrorCodes.includes(nestedCode)) {
          throw new Error(`豆包触发人机验证（${nestedCode}），请在设置中点击过验证后重试`);
        }
        throw new Error(`豆包返回错误 ${nestedCode}：${String(nested?.error_msg ?? nested?.message ?? "未知错误")}`);
      }
      const msg = unwrapDoubaoEvent(unwrapDoubaoEvent(ev.event_data ?? ev)?.message ?? ev.event_data ?? ev);
      if (!conversationId) {
        const cid =
          msg?.conversation_id
          ?? (ev.ack_client_meta as Record<string, unknown> | undefined)?.conversation_id
          ?? (ev.msg_finish_attr as Record<string, unknown> | undefined)?.conversation_id;
        if (typeof cid === "string" && /^\d{6,}$/.test(cid)) conversationId = cid;
      }
      if (!taskId && msg) {
        const fin = (msg.fin_reason ?? msg.finReason) as Record<string, unknown> | undefined;
        const asyncTask = (fin?.async_task ?? fin?.asyncTask) as Record<string, unknown> | undefined;
        const candidate =
          asyncTask?.id ?? fin?.asyncTaskId ?? fin?.async_task_id ?? fin?.task_id ?? msg.task_id ?? msg.async_task_id;
        if (candidate && String(candidate) !== "0" && String(candidate).length >= 6) taskId = String(candidate);
      }
      fullText += extractDoubaoEventText(ev);
      for (const m of raw.match(/https?:\\?\/\\?\/[^\s"'\\]+/g) ?? []) {
        const clean = m.replace(/\\\//g, "/").replace(/\\u0026/g, "&").replace(/&amp;/g, "&");
        if (/(\.mp4|\.m3u8|\/video\/|bytevcloud|vlabvod|video_id=)/i.test(clean) && !/\.(png|jpe?g|webp|gif)(\?|$)/i.test(clean)) {
          if (!videoUrls.includes(clean)) videoUrls.push(clean);
        }
      }
    }
    return { taskId, conversationId, fullText, videoUrls };
  };

  params.onProgress?.({ stage: "submitting", percent: 18, message: "正在提交豆包视频任务…" });
  const submitEvents = await runDoubaoSignedStream(page, makePayload(text, "", true, true), doubaoCompletionPath, 120000, params.signal);
  let info = extractMeta(submitEvents);
  if (captchaTextPattern.test(info.fullText)) throw new Error("豆包要求人机验证，请在设置中过验证后重试");
  if (quotaTextPattern.test(info.fullText)) throw new Error(`豆包视频生成额度不足：${info.fullText.slice(0, 80)}`);
  if (rateLimitTextPattern.test(info.fullText)) throw new Error("豆包提示访问频繁，请稍后再试");

  if (info.conversationId && confirmAskPattern.test(info.fullText) && !info.videoUrls.length) {
    params.onProgress?.({ stage: "queued", percent: 28, message: "已自动确认参数，正在排队…" });
    const confirmEvents = await runDoubaoSignedStream(
      page,
      makePayload("确认", info.conversationId, false, false),
      doubaoCompletionPath,
      120000,
      params.signal,
    );
    const confirmed = extractMeta(confirmEvents);
    if (quotaTextPattern.test(confirmed.fullText)) throw new Error("豆包账号视频生成额度不足");
    info = {
      taskId: confirmed.taskId || info.taskId,
      conversationId: info.conversationId,
      fullText: confirmed.fullText || info.fullText,
      videoUrls: [...info.videoUrls, ...confirmed.videoUrls],
    };
  }

  if (info.videoUrls.length) {
    params.onProgress?.({ stage: "downloading", percent: 94, exact: true, message: "正在下载生成的视频…" });
    const dl = await downloadMediaBytes(page, info.videoUrls[0]!, account, "video", params.signal);
    return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
  }

  params.onProgress?.({ stage: "generating", message: "豆包视频生成中" });
  // 与页面通道一致：配置超时只作为下限，至少等 45 分钟（上限 90 分钟）；
  // 豆包没有明确返回失败提示之前不判定为失败
  const apiSubmittedAt = Date.now();
  const apiDeadline = apiSubmittedAt + Math.min(Math.max(timeoutMs, 45 * 60 * 1000), Math.max(timeoutMs, 90 * 60 * 1000));
  if (info.taskId) {
    while (Date.now() < apiDeadline) {
      params.signal?.throwIfAborted();
      await sleep(5000, params.signal);
      const pollBody: Record<string, unknown> = { task_id: info.taskId, event_id: 0 };
      if (info.conversationId) {
        pollBody.client_meta = {
          local_conversation_id: "",
          conversation_id: info.conversationId,
          bot_id: doubaoDefaultBotId,
          last_section_id: "",
          last_message_index: 0,
        };
      }
      const pollEvents = await runDoubaoSignedStream(page, pollBody, doubaoAsyncStreamPath, 60000, params.signal).catch(() => []);
      const polled = extractMeta(pollEvents);
      if (polled.videoUrls.length) {
        params.onProgress?.({ stage: "downloading", percent: 94, exact: true, message: "正在下载生成的视频…" });
        const dl = await downloadMediaBytes(page, polled.videoUrls[0]!, account, "video", params.signal);
        return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
      }
    }
  } else if (info.conversationId) {
    // 跳转到对应会话页等待视频出现并抽取无水印原画
    await navigateWithRetry(page, `https://www.doubao.com/chat/${info.conversationId}`, params.signal);
    await installDoubaoVideoNetworkCapture(page);
    const emptyBaseline = new Set<string>();
    while (Date.now() < apiDeadline) {
      params.signal?.throwIfAborted();
      await sleep(4000, params.signal);

      const status = await checkPageStatus(page, platform).catch(() => null);
      if (status?.hasCaptcha) throw new Error("豆包视频生成触发人机验证，请在「设置 → 豆包 / Dola 账号」点击过验证后重试");
      if (status?.hasLoginDialog) throw new Error("豆包账号会话已失效，请重新登录");

      const asset = await extractVideoFromCurrentPage(page, account, emptyBaseline, "", params.signal, downloadDir);
      if (asset) return asset;

      const pageCheck = await page
        .js<{ latestText: string }>(
          `(() => {
            const msgs = [...document.querySelectorAll('[data-testid="receive_message"],[data-message-role=assistant],[class*="message-assistant"]')];
            const latestText = msgs.map(m => (m.innerText || '').trim()).filter(Boolean).join('\\n');
            return { latestText };
          })()`,
        )
        .catch(() => ({ latestText: "" }));

      const combinedText = [info.fullText, pageCheck.latestText].filter(Boolean).join("\n");
      if (quotaTextPattern.test(combinedText) && !isVideoCompletedText(combinedText)) {
        throw new Error(`豆包视频生成额度不足：${(pageCheck.latestText || info.fullText).slice(0, 80)}`);
      }
      if (captchaTextPattern.test(combinedText)) {
        throw new Error("豆包要求完成人机验证，请在设置中过验证后重试");
      }
      if (/视频生成失败|生成失败|无法生成视频|不能生成视频/.test(combinedText) && !isVideoCompletedText(combinedText)) {
        throw new Error(`豆包视频生成失败：${(pageCheck.latestText || info.fullText).slice(0, 100)}`);
      }
    }
  }

  // 走到截止时间仍未取回视频，但豆包从未返回失败提示：这不是「生成失败」
  const apiWaitedMinutes = Math.max(1, Math.round((Date.now() - apiSubmittedAt) / 60000));
  throw doubaoPendingError(
    "DOUBAO_STILL_GENERATING",
    `豆包仍在生成中，未返回失败提示（已等待 ${apiWaitedMinutes} 分钟）。任务未失败，请稍后到豆包账号查看结果，请勿重复提交。`,
  );
}

async function runDoubaoVideoOnPage(
  page: MuseCdpClient,
  account: DoubaoAccountRecord,
  params: DoubaoGenerateVideoParams,
  refs: MaterializedRef[],
  timeoutMs: number,
  downloadDir?: string,
): Promise<DoubaoGeneratedAsset> {
  params.onProgress?.({ stage: "submitting", percent: 12, message: "正在连接豆包页面…" });
  // 必须等待页面完全水合（bdms 与技能栏配置就绪），否则过早点击「视频生成」不会挂载模型与画幅参数按钮
  await waitForPlatformReady(page, account.platform, true, 60000, params.signal);
  await waitForDoubaoSessionWarm(page, params.signal, 25000);

  // 清空任何残留的草稿与附件卡片
  await page
    .js(
      `(() => {
        try {
          document.querySelectorAll('[data-testid=attachment-delete-btn]').forEach(b => { try { b.click(); } catch {} });
          document.querySelectorAll('[contenteditable=true],textarea').forEach(el => {
            try {
              if (el.tagName === 'TEXTAREA') el.value = '';
              else { el.innerHTML = ''; el.textContent = ''; }
              el.dispatchEvent(new Event('input', { bubbles: true }));
            } catch {}
          });
        } catch {}
        return true;
      })()`,
    )
    .catch(() => {});

  const requestedDuration = Math.min(30, Math.max(4, Math.round(params.duration ?? 5)));
  const requestedModel = params.model || "Seedance 2.0";
  // Seedance 2.5 / 2.5 Flash 支持 10–30 秒，会员模型只派给 VIP 账号且不自动降级。
  const preferredModel = requestedModel;
  const ratio = params.ratio || "16:9";
  const resolution = params.resolution?.trim().toLowerCase() || undefined;

  params.onProgress?.({ stage: "submitting", percent: 16, message: "正在进入视频生成模式…" });
  let entered = await enterDoubaoVideoMode(page, params.signal);
  if (!entered) {
    // 重新打开干净新对话再试一次进入视频模式
    await navigateWithRetry(page, `https://www.doubao.com/chat/?_fresh=${Date.now()}`, params.signal).catch(() => {});
    await waitForPlatformReady(page, account.platform, true, 45000, params.signal);
    await waitForDoubaoSessionWarm(page, params.signal, 18000);
    entered = await enterDoubaoVideoMode(page, params.signal);
  }
  if (!entered) {
    console.log(`[Doubao:${account.label}] 未进入页面视频技能栏，改用接口通道提交 (model=${preferredModel})`);
    params.onProgress?.({ stage: "submitting", percent: 20, message: "页面技能栏不可用，改用豆包接口通道提交…" });
    return runDoubaoVideoApiFallback(page, account, { ...params, model: preferredModel }, timeoutMs, refs, "doubao", downloadDir);
  }
  await sleep(600, params.signal);

  // 先配置模型、比例、分辨率与时长，再上传参考图（避免弹层与 Escape 清空已上传附件）
  params.onProgress?.({ stage: "submitting", percent: 20, message: "正在配置视频模型、分辨率与时长参数…" });
  const actualModel = await trySelectDoubaoVideoModel(page, preferredModel, account, params.signal);
  // 切换模型（特别是切到 Seedance 2.5）后，页面会异步刷新时长范围与清晰度选项，稍候再配置参数
  await sleep(500, params.signal);
  await trySelectDoubaoVideoRatioAndDuration(page, ratio, requestedDuration, resolution, params.signal).catch(() => {});
  const composerAfterConfig = await readDoubaoComposerState(page);
  console.log(
    `[Doubao:${account.label}] 视频参数已配置: req=${requestedModel}/${ratio}/${resolution ?? "auto"}/${requestedDuration}s actual=${actualModel} ui=${JSON.stringify(composerAfterConfig)}`,
  );

  if (refs.length > 0) {
    params.onProgress?.({ stage: "submitting", percent: 24, message: `正在上传 ${refs.length} 张参考图…` });
    await attachFilesToComposer(page, refs, params.signal);
  }

  // 在发送前安装网络层拦截器，捕获后端下发的异步视频任务信号与无水印流地址
  await installDoubaoVideoNetworkCapture(page);

  const baselineVideos = new Set(
    await page
      .js<string[]>(
        `[...document.querySelectorAll('video')].map(v => v.currentSrc || v.getAttribute('src') || '').filter(Boolean)`,
      )
      .catch(() => []),
  );
  const baselineShared = await page.js<SharedDoubaoVideo | null>(captureLatestDoubaoVideoScript).catch(() => null);
  const baselineVid = baselineShared?.vid || "";

  const fullPrompt = formatDoubaoVideoPrompt(
    params.prompt,
    ratio,
    requestedDuration,
    actualModel,
    refs.length > 0,
    params.extra,
    resolution,
  );

  const beforeSnap = await page
    .js<PageReplySnapshot>(pageReplySnapshotScript)
    .catch((): PageReplySnapshot => ({ url: "", messages: [] }));
  let replyBaseline = createPageReplyBaseline(beforeSnap, fullPrompt);

  params.onProgress?.({ stage: "submitting", percent: 28, message: "正在提交视频生成提示词…" });
  await typeAndSendInComposer(page, fullPrompt, params.signal, params.attemptState);

  // 确认本次用户消息确实出现在聊天记录中
  for (let confirmIdx = 0; confirmIdx < 60; confirmIdx++) {
    params.signal?.throwIfAborted();
    const snap = await page
      .js<PageReplySnapshot>(pageReplySnapshotScript)
      .catch((): PageReplySnapshot => ({ url: "", messages: [] }));
    const next = collectPageReplies(replyBaseline, snap);
    if (next.baseline.anchorId) {
      replyBaseline = { ...replyBaseline, anchorId: next.baseline.anchorId };
      break;
    }
    await sleep(450, params.signal);
  }

  console.log(`[Doubao:${account.label}] 视频提示词已发送 (refs=${refs.length}, len=${fullPrompt.length})`);
  params.onProgress?.({ stage: "queued", percent: 30, message: "已提交到豆包，正在排队…" });

  const sentAt = Date.now();
  // 只要豆包没有明确返回失败提示就继续等待：视频生成本来就可能很慢（豆包自报 20 分钟以上），
  // 因此配置里的超时只作为下限——至少等 45 分钟，并可被豆包自己给出的「预计等待 N 分钟」继续延长
  const hardCapMs = Math.max(timeoutMs, 90 * 60 * 1000);
  const hardDeadline = sentAt + hardCapMs;
  let deadline = sentAt + Math.min(Math.max(timeoutMs, 45 * 60 * 1000), hardCapMs);
  let exceededConfiguredTimeout = false;
  let etaMs = 0;
  let autoConfirmCount = 0;
  let lastAutoConfirmText = "";
  let lastExtractAt = 0;
  let completedDetectedAt = 0;
  let sawAnySignal = false;
  let latestAssistantText = "";
  let lastLogAt = 0;
  const explicitRefusalPattern = /视频生成失败|生成失败|无法生成视频|不能生成视频|暂不支持生成|涉及违规|不符合.*(?:规范|要求)|违反.*(?:规定|政策)/;

  while (Date.now() < deadline) {
    params.signal?.throwIfAborted();
    await sleep(3000, params.signal);

    const status = await checkPageStatus(page, "doubao").catch(() => null);
    if (status?.hasCaptcha) {
      throw new Error("豆包视频生成触发人机验证，请在「设置 → 豆包 / Dola 账号」点击过验证后重试");
    }
    if (status?.hasLoginDialog) {
      throw new Error("豆包账号会话已失效，请重新登录");
    }

    const snap = await page
      .js<PageReplySnapshot>(pageReplySnapshotScript)
      .catch((): PageReplySnapshot => ({ url: "", messages: [] }));
    const collected = collectPageReplies(replyBaseline, snap);
    replyBaseline = collected.baseline;
    if (collected.latestText && collected.latestText !== latestAssistantText) {
      latestAssistantText = collected.latestText;
    }
    const allReplyText = collected.allAssistantText || latestAssistantText;
    if (allReplyText || latestAssistantText) sawAnySignal = true;
    if (!exceededConfiguredTimeout && Date.now() - sentAt > timeoutMs) {
      exceededConfiguredTimeout = true;
      console.log(`[Doubao:${account.label}] 已超过配置的视频超时（${Math.round(timeoutMs / 60000)} 分钟），豆包未返回失败提示，继续等待`);
    }

    // 豆包自己给出的「预计等待 N 分钟」具有权威性：延长等待时间，绝不在它承诺的时间之前判定失败
    const etaNow = parseDoubaoEtaMs(allReplyText);
    if (etaNow > etaMs) {
      etaMs = etaNow;
      const extended = sentAt + etaMs + 10 * 60 * 1000;
      if (extended > deadline) {
        deadline = Math.min(extended, hardDeadline);
        console.log(`[Doubao:${account.label}] 豆包预计等待 ${Math.round(etaMs / 60000)} 分钟，已延长等待截止时间`);
      }
    }

    const mediaState = await page
      .js<{ hasNewVideo: boolean; domPercent: number | null; queuedHint: boolean; hasStopBtn: boolean; hasProgressWidget: boolean }>(
        `(() => {
          // 只认「本次用户消息之后」的助手消息区域，杜绝历史会话的视频/进度条被当成本次结果
          const msgNodes = [...document.querySelectorAll('[data-testid="send_message"],[data-testid="receive_message"],[data-message-id],[data-message-role]')];
          let lastUserIndex = -1;
          msgNodes.forEach((node, index) => {
            const testid = node.getAttribute('data-testid') || '';
            const role = node.getAttribute('data-message-role') || '';
            if (testid === 'send_message' || role === 'user' || /user/i.test(String(node.className || ''))) lastUserIndex = index;
          });
          const scopedRoots = lastUserIndex >= 0 ? msgNodes.slice(lastUserIndex + 1) : [];
          const inScope = (node) => (lastUserIndex < 0 ? true : scopedRoots.some(root => root === node || root.contains(node)));

          let domPercent = null;
          // 排除用户消息与附件区里的上传圆环（如 .semi-progress-circle aria-valuenow="0"），避免误判为视频进度条
          const bars = [...document.querySelectorAll('[role="progressbar"][aria-valuenow]')].filter(b => {
            if (!inScope(b)) return false;
            if (b.closest('[data-testid=send_message],[data-message-role=user],[data-testid=attachment_area],[data-testid=attachment-image-card]')) return false;
            const val = Number(b.getAttribute('aria-valuenow'));
            if (!Number.isFinite(val) || val < 0 || val > 100) return false;
            if (val === 0 && /semi-progress-circle/i.test(String(b.className || ''))) return false;
            return true;
          });
          const bar = bars[bars.length - 1] || null;
          if (bar) {
            const val = Number(bar.getAttribute('aria-valuenow'));
            if (Number.isFinite(val) && val > 0 && val <= 100) domPercent = Math.round(val);
          }
          const bodyHint = ${JSON.stringify(latestAssistantText)};
          if (domPercent === null && bodyHint) {
            const pctMatches = [...bodyHint.matchAll(/(\\d{1,3})\\s*%/g)].map(m => Number(m[1])).filter(n => n > 0 && n <= 100);
            if (pctMatches.length) domPercent = pctMatches[pctMatches.length - 1];
          }
          const queuedHint = /排队中|正在排队|队列中|等待排队|预计等待|等待生成|in queue|queued/i.test(bodyHint);
          const baseline = ${JSON.stringify([...baselineVideos])};
          const isFreshVideo = (v) => {
            if (v.closest('[data-testid=attachment_area],[data-testid=attachment-image-card],[data-testid=chat_input],form')) return false;
            const src = v.currentSrc || v.getAttribute('src') || v.querySelector('source')?.getAttribute('src') || '';
            return Boolean(src && /^https?:\\/\\//i.test(src) && !baseline.includes(src));
          };
          const hasNewVideo = lastUserIndex >= 0
            ? scopedRoots.flatMap(root => [...root.querySelectorAll('video')]).some(isFreshVideo)
            : false;
          const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
          const hasStopBtn = Boolean([...document.querySelectorAll('[data-testid*="stop"],button,[role=button]')].find(n => vis(n) && /停止生成|stop generating/i.test((n.innerText || n.getAttribute('aria-label') || '').trim())));
          const progressSelector = '[class*="video-generating"],[class*="video_generating"],[data-testid*="video_card"],[data-testid*="video-card"],[class*="creation-card"],[class*="creation_card"],[data-testid*="creation"]';
          const hasProgressWidget = Boolean(
            (bar && domPercent !== null && domPercent > 0)
            || (lastUserIndex >= 0 ? scopedRoots.some(root => root.querySelector(progressSelector)) : false),
          );
          return { hasNewVideo, domPercent, queuedHint, hasStopBtn, hasProgressWidget };
        })()`,
      )
      .catch(() => ({ hasNewVideo: false, domPercent: null, queuedHint: false, hasStopBtn: false, hasProgressWidget: false }));

    // 主动探测网络捕获与 React fiber 中的视频对象（新版豆包完成卡片默认不挂载 <video>，但 fiber/SSE 已有 vid + fallback_api / video_list）
    // 只采信「本次提交之后」捕获到的地址与任务信号，避免历史会话视频被误判为本次结果
    const netCap = await readCapturedDoubaoNetwork(page, sentAt);
    if (netCap.hasTaskFresh) sawAnySignal = true;
    const latestShared = await page.js<SharedDoubaoVideo | null>(captureLatestDoubaoVideoScript).catch(() => null);
    const hasNetVideo = netCap.shared.some(item => (!baselineVid || item.vid !== baselineVid) && Boolean(item.model?.fallback_api || item.model?.video_list))
      || netCap.urls.some(u => !baselineVideos.has(u));
    // fiber 扫描是整页级的，只能作为辅助证据：必须同时存在本次提交之后的任务信号
    const hasFiberVideo = Boolean(
      latestShared
      && (!baselineVid || !latestShared.vid || latestShared.vid !== baselineVid)
      && (latestShared.model?.fallback_api || latestShared.model?.video_list || latestShared.directUrls?.length),
    ) && netCap.hasTaskFresh;
    const hasNewSharedVid = hasNetVideo || hasFiberVideo;
    const completedByText = Boolean(allReplyText && isVideoCompletedText(allReplyText));

    if (Date.now() - lastLogAt >= 20000) {
      lastLogAt = Date.now();
      console.log(
        `[Doubao:${account.label}] 等待视频: hasVideo=${mediaState.hasNewVideo} hasShared=${hasNewSharedVid} netTask=${netCap.hasTask} pct=${mediaState.domPercent} stop=${mediaState.hasStopBtn} reply=${JSON.stringify(latestAssistantText.slice(0, 120))}`,
      );
    }

    if (allReplyText && quotaTextPattern.test(allReplyText) && !completedByText && !hasNewSharedVid) {
      throw new Error(`豆包账号视频额度不足：${latestAssistantText.slice(0, 80)}`);
    }
    if (allReplyText && captchaTextPattern.test(allReplyText)) {
      throw new Error(`豆包要求完成人机验证：${latestAssistantText.slice(0, 80)}`);
    }
    if (allReplyText && rateLimitTextPattern.test(allReplyText) && !mediaState.hasNewVideo && !hasNewSharedVid && !completedByText) {
      throw new Error(`豆包提示访问频繁：${latestAssistantText.slice(0, 80)}`);
    }
    if (explicitRefusalPattern.test(latestAssistantText) && !completedByText && !hasNewSharedVid) {
      throw new Error(`豆包视频生成失败：${latestAssistantText.slice(0, 100)}`);
    }

    if (
      autoConfirmCount < 2
      && latestAssistantText
      && latestAssistantText !== lastAutoConfirmText
      && confirmAskPattern.test(latestAssistantText)
      && !mediaState.hasNewVideo
      && !hasNewSharedVid
      && !completedByText
    ) {
      autoConfirmCount += 1;
      lastAutoConfirmText = latestAssistantText;
      params.onProgress?.({ stage: "queued", percent: 34, message: "已自动确认参数，等待开始渲染…" });
      // 优先点击消息气泡内嵌的确认按钮，避免纯文本回复掉出视频技能
      const clickedInlineConfirm = await page
        .js<boolean>(
          `(() => {
            const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
            const msgs = [...document.querySelectorAll('[data-testid="receive_message"],[data-message-id]')];
            const lastMsg = msgs[msgs.length - 1];
            if (!lastMsg) return false;
            const btn = [...lastMsg.querySelectorAll('button,[role=button]')].find(b => vis(b) && /^(确认|确认生成|开始生成|立即生成)$/i.test((b.innerText || '').trim()));
            if (!btn) return false;
            btn.click();
            return true;
          })()`,
        )
        .catch(() => false);
      if (!clickedInlineConfirm) {
        const confirmReply = `确认，请按 ${ratio}${resolution ? `、${resolution.toUpperCase()}` : ""}、${requestedDuration}秒 直接开始生成视频。`;
        await typeAndSendInComposer(page, confirmReply, params.signal).catch(() => {});
      }
      console.log(`[Doubao:${account.label}] 已自动确认视频参数 (count=${autoConfirmCount}, inlineBtn=${clickedInlineConfirm})`);
      continue;
    }

    if (mediaState.hasNewVideo || hasNewSharedVid || completedByText) {
      const now = Date.now();
      if (completedByText && !completedDetectedAt) completedDetectedAt = now;
      // 关键：提取失败不再判定为「生成失败」。豆包没有返回失败提示时必须继续等待。
      if (now - lastExtractAt >= 12000) {
        lastExtractAt = now;
        params.onProgress?.({ stage: "downloading", percent: 95, exact: true, message: "正在解析无水印原画视频…" });
        const asset = await extractVideoFromCurrentPage(page, account, baselineVideos, baselineVid, params.signal, downloadDir);
        if (asset) {
          console.log(`[Doubao:${account.label}] 视频下载完成 (${(asset.data.byteLength / 1024 / 1024).toFixed(2)} MB, ${asset.mimeType})`);
          return asset;
        }
      }
      // 豆包已明确说完成、且长时间确实取不到流：属于「已完成但未能下载」，仍不是生成失败
      const stillRendering = mediaState.hasStopBtn || (mediaState.domPercent !== null && mediaState.domPercent > 0 && mediaState.domPercent < 100);
      if (completedByText && !stillRendering && completedDetectedAt && now - completedDetectedAt > 8 * 60 * 1000) {
        throw doubaoPendingError(
          "DOUBAO_COMPLETED_UNDOWNLOADABLE",
          "豆包已提示视频生成完成，但暂时未能解析到可下载的视频流（豆包未返回失败提示）。请稍后到豆包账号查看并下载，或稍后重试。",
        );
      }
      continue;
    }

    // 不再设置「提交后 N 秒无响应就报失败」的假死保护：
    // 发送已被真实网络请求确认，豆包没返回失败提示之前一律继续等待。

    // 关键修复：豆包在视频生成前常先回复一段确认/受理文字，再在后台异步渲染数分钟；
    // 绝不再因为先回复了文字就提前判定失败，而是持续等待直到视频产出或超时。
    const etaHint = etaMs ? `（豆包预计约 ${Math.round(etaMs / 60000)} 分钟）` : "";
    if (mediaState.queuedHint) {
      params.onProgress?.({ stage: "queued", message: `豆包视频正在排队/渲染中${etaHint}…` });
    } else if (mediaState.domPercent !== null && mediaState.domPercent > 0) {
      params.onProgress?.({ stage: "generating", percent: Math.min(95, mediaState.domPercent), exact: true, message: "豆包视频生成中" });
    } else if (latestAssistantText || autoConfirmCount > 0 || netCap.hasTask) {
      params.onProgress?.({ stage: "generating", message: `豆包视频生成中${etaHint}` });
    }
  }

  // 走到截止时间仍未取回视频，但豆包从未返回失败提示：这不是「生成失败」，不能标记账号异常或换号重提
  const waitedMinutes = Math.max(1, Math.round((Date.now() - sentAt) / 60000));
  if (!sawAnySignal) {
    throw doubaoPendingError(
      "DOUBAO_NO_RESPONSE",
      `豆包已接收任务，但页面长时间没有任何回应（已等待 ${waitedMinutes} 分钟），且未返回失败提示。请到豆包账号核对任务状态后决定是否重试。`,
    );
  }
  throw doubaoPendingError(
    "DOUBAO_STILL_GENERATING",
    `豆包仍在生成中，未返回失败提示（已等待 ${waitedMinutes} 分钟${etaMs ? `，豆包预计约 ${Math.round(etaMs / 60000)} 分钟` : ""}）。任务未失败，请稍后到豆包账号查看结果，请勿重复提交。`,
  );
}

// ========================= Dola (dola.com) Automation =========================

async function trySelectDolaSkill(page: MuseCdpClient, kind: "image" | "video", signal?: AbortSignal): Promise<boolean> {
  // 硬超时：技能栏迟迟不出现时不能无限等待，否则整条任务会一直挂在
  // 「正在进入视频生成模式…」，前端进度条也停住。
  const hardDeadline = Date.now() + 25000;

  // 新版页面的技能栏只在编辑器激活后渲染（内部会先把视口压到可容纳 composer）
  await activateComposer(page, signal, 12000).catch(() => false);

  const pattern =
    kind === "video"
      ? "video\\s*generation|create\\s*video|视频生成|生成视频"
      : "image\\s*generation|create\\s*image|图像生成|图片生成|生成图片";
  const wantedChip = kind === "video" ? /视频生成|video/i : /图片生成|图像生成|image/i;

  for (let attempt = 0; attempt < 4; attempt++) {
    signal?.throwIfAborted();
    if (Date.now() > hardDeadline) return false;
    // 直接以 chip 文本判断当前模式：比 readDoubaoComposerState 更可靠
    // （后者依赖 chip 附近按钮的「模型/比例」文本，Dola 页面可能取不到）
    const chipNow = await page
      .js<string>(
        `(() => {
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
          const chip = [...document.querySelectorAll('[data-testid=skill_input_exit_button]')].find(visible);
          return chip ? (chip.innerText || '').replace(/\\s+/g, ' ').trim() : '';
        })()`,
      )
      .catch(() => "");
    if (wantedChip.test(chipNow)) return true;

    const pt = await page
      .js<{ x: number; y: number } | null>(
        `(() => {
          const re = new RegExp(${JSON.stringify(pattern)}, 'i');
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
          const norm = s => (s || '').replace(/\\s+/g, ' ').trim();
          // 优先精确的技能栏按钮（skill_bar_button_3 = 图片生成 / _17 = 视频生成）
          const wantedId = ${kind === "video" ? "'skill_bar_button_17'" : "'skill_bar_button_3'"};
          const exact = [...document.querySelectorAll('[data-testid=' + wantedId + ']')].find(visible);
          const byText = [...document.querySelectorAll('[data-testid^=skill_bar_button_]')]
            .filter(visible).find(n => re.test(norm(n.innerText)));
          const btn = exact || byText;
          if (!btn) return null;
          // 技能栏贴在 fixed composer 底部，常落在视口外；先滚动到视口中央再取坐标，
          // 否则 CDP 鼠标事件会被丢弃，点不动技能按钮。
          try { btn.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
          const r = btn.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`,
      )
      .catch(() => null);
    if (!pt) {
      await activateComposer(page, signal).catch(() => false);
      await sleep(500, signal);
      continue;
    }

    // 先尝试真实点击；若 y 仍超出视口则只依赖下面的 DOM click 兜底
    await clickCdpPoint(page, pt, signal).catch(() => {});
    // 同时派发 DOM 点击，规避无头窗口坐标落在视口外。
    // 技能按钮是 React 组件，需要完整的 pointer/mouse 事件序列才会切换模式。
    await page
      .js(
        `(() => {
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
          const re = new RegExp(${JSON.stringify(pattern)}, 'i');
          const norm = s => (s || '').replace(/\\s+/g, ' ').trim();
          const wantedId = ${kind === "video" ? "'skill_bar_button_17'" : "'skill_bar_button_3'"};
          const btn = [...document.querySelectorAll('[data-testid=' + wantedId + ']')].find(visible)
            || [...document.querySelectorAll('[data-testid^=skill_bar_button_]')].filter(visible).find(n => re.test(norm(n.innerText)));
          if (!btn) return false;
          try { btn.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
          const r = btn.getBoundingClientRect();
          const opts = { bubbles: true, cancelable: true, clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) };
          try {
            btn.dispatchEvent(new PointerEvent('pointerdown', opts));
            btn.dispatchEvent(new MouseEvent('mousedown', opts));
            btn.dispatchEvent(new PointerEvent('pointerup', opts));
            btn.dispatchEvent(new MouseEvent('mouseup', opts));
            btn.dispatchEvent(new MouseEvent('click', opts));
            btn.click();
          } catch {}
          return true;
        })()`,
      )
      .catch(() => {});

    for (let wait = 0; wait < 14; wait++) {
      if (Date.now() > hardDeadline) return false;
      await sleep(400, signal);
      const state = await page
        .js<{ chip: string }>(
          `(() => {
            const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
            const chip = [...document.querySelectorAll('[data-testid=skill_input_exit_button]')].find(visible);
            return { chip: chip ? (chip.innerText || '').replace(/\\s+/g, ' ').trim() : '' };
          })()`,
        )
        .catch(() => ({ chip: "" }));
      if (wantedChip.test(state.chip)) return true;
    }
  }
  return false;
}

async function runDolaImageOnPage(
  page: MuseCdpClient,
  account: DoubaoAccountRecord,
  params: DoubaoGenerateImageParams,
  refs: MaterializedRef[],
  timeoutMs: number,
): Promise<DoubaoGeneratedAsset[]> {
  params.onProgress?.({ stage: "submitting", percent: 12, message: "正在连接 Dola 页面…" });
  await waitForPlatformReady(page, "dola", false, 45000, params.signal);

  // 实测结论：dola.com 页面上的 /samantha 接口返回 HTTP 504（网关超时），
  // 说明该接口在 Dola 域名下不可用。Dola 只能走页面 UI 自动化。
  params.onProgress?.({ stage: "submitting", percent: 16, message: "正在通过 Dola 页面提交生图…" });
  return runDolaImageViaUi(page, account, params, refs, timeoutMs);
}

/**
 * 安装 Dola 生图结果的**网络层捕获器**。
 *
 * Dola 生成结果不渲染 `<img>`（实测 DOM 里既没有 img，也没有 background-image），
 * 但页面自身会向 `/chat/completion` 发 SSE 请求，响应体里一定包含成品图片地址。
 * 直接 clone 响应流并扫描文本，比任何 DOM 抓取都可靠。
 */
async function installDolaImageCapture(page: MuseCdpClient): Promise<void> {
  await page
    .js(
      `(() => {
        window.__DOLA_IMAGES__ = window.__DOLA_IMAGES__ || [];
        window.__DOLA_VIDEOS__ = window.__DOLA_VIDEOS__ || [];
        if (window.__DOLA_IMG_PATCHED__) return true;
        window.__DOLA_IMG_PATCHED__ = true;

        const push = u => {
          if (typeof u !== 'string') return;
          const clean = u.replace(/\\\\u0026/g, '&').replace(/&amp;/g, '&').replace(/\\\\\\//g, '/');
          if (!/^https?:\\/\\//i.test(clean)) return;
          if (/avatar|icon|logo|emoji|\\\\.svg/i.test(clean)) return;
          if (/(?:\\.(?:mp4|webm|mov)(?:\\?|$)|douyinvod|bytevcloud|vlabvod|365yg)/i.test(clean)) {
            if (window.__DOLA_VIDEOS__.indexOf(clean) < 0) window.__DOLA_VIDEOS__.push(clean);
            return;
          }
          if (!/(~tplv|imagex|byteimg|flow-image|tos-cn-i|\\\\.(?:png|jpe?g|webp))/i.test(clean)) return;
          if (window.__DOLA_IMAGES__.indexOf(clean) < 0) window.__DOLA_IMAGES__.push(clean);
        };

        const scan = text => {
          if (!text || typeof text !== 'string') return;
          // 1) 直接从 JSON 文本里抓 URL
          const re = /https?:\\\\?\\/\\\\?\\/[^\\s"'\\\\<>]+/g;
          let m;
          while ((m = re.exec(text))) push(m[0]);
          // 2) 常见的 image_ori / url 字段
          const fieldRe = /"url"\\s*:\\s*"([^"]+)"/g;
          while ((m = fieldRe.exec(text))) push(m[1]);
        };

        const isCompletion = u => typeof u === 'string' && /\\/chat\\/(completion|async\\/chunk_stream|async\\/stream)/.test(u);

        const of = window.fetch;
        window.fetch = function() {
          const a = arguments;
          const u = typeof a[0] === 'string' ? a[0] : (a[0] && a[0].url) || '';
          const p = of.apply(this, a);
          if (!isCompletion(u)) return p;
          return p.then(res => {
            try {
              const copy = res.clone();
              (async () => {
                try {
                  const reader = copy.body.getReader();
                  const decoder = new TextDecoder();
                  for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    scan(decoder.decode(value, { stream: true }));
                  }
                } catch {}
              })();
            } catch {}
            return res;
          });
        };

        const oo = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function(m, u) { this.__u = String(u); return oo.apply(this, arguments); };
        const os = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.send = function() {
          const xhr = this;
          if (isCompletion(xhr.__u)) {
            xhr.addEventListener('load', function() {
              try { scan(xhr.responseText || ''); } catch {}
            });
          }
          return os.apply(this, arguments);
        };
        return true;
      })()`,
    )
    .catch(() => {});
}

/** Dola 页面 UI 出图（无 bdms 签名时的回退路径）。 */
async function runDolaImageViaUi(
  page: MuseCdpClient,
  account: DoubaoAccountRecord,
  params: DoubaoGenerateImageParams,
  refs: MaterializedRef[],
  timeoutMs: number,
): Promise<DoubaoGeneratedAsset[]> {
  await trySelectDolaSkill(page, "image", params.signal).catch(() => false);

  if (refs.length > 0) {
    params.onProgress?.({ stage: "submitting", percent: 20, message: `正在上传 ${refs.length} 张参考图…` });
    await attachFilesToComposer(page, refs, params.signal);
  }

  const baselineImgs = new Set(
    await page
      .js<string[]>(`[...document.querySelectorAll('img')].map(i => i.currentSrc || i.src || '').filter(Boolean)`)
      .catch(() => []),
  );
  // 安装网络层捕获器：Dola 的成品图只出现在 SSE 响应里，DOM 里找不到
  await installDolaImageCapture(page);

  const refHashes = new Set(refs.map(r => r.sha256));
  const count = Math.max(1, Math.min(4, params.n ?? 1));
  const ratio = params.ratio || "1:1";
  const model = params.model || "Seedream 4.5";
  const prompt = [
    `请使用 ${model} 模型生成 ${count} 张 ${ratio} 比例的图片，直接开始生成，不要询问确认。`,
    params.prompt.trim(),
  ].join("\n");

  params.onProgress?.({ stage: "submitting", percent: 26, message: "正在提交 Dola 生图请求…" });
  await typeAndSendInComposer(page, prompt, params.signal);
  params.onProgress?.({ stage: "generating", message: "Dola 图片生成中" });

  const deadline = Date.now() + timeoutMs;
  const collected: DoubaoGeneratedAsset[] = [];
  const seenUrls = new Set<string>();
  let autoConfirmed = false;
  let lastDiag = "";

  while (Date.now() < deadline) {
    params.signal?.throwIfAborted();
    await sleep(2500, params.signal);

    const status = await checkPageStatus(page, "dola").catch(() => null);
    if (status?.regionRestricted) throw new Error("Dola 提示地区受限，请配置可用代理");
    if (status?.hasCaptcha) throw new Error("Dola 触发人机验证，请在设置中点击过验证后重试");
    if (status?.hasLoginDialog) throw new Error("Dola 登录态已失效，请重新登录");

    const latestText = await page
      .js<string>(
        `(() => {
          const msgs = [...document.querySelectorAll('[data-testid*="receive_message"],[class*="message-content"]')];
          return msgs.length ? (msgs[msgs.length - 1].innerText || '').trim() : '';
        })()`,
      )
      .catch(() => "");
    if (latestText) {
      lastDiag = latestText.slice(0, 160);
      if (captchaTextPattern.test(latestText)) {
        throw new Error("Dola 触发人机验证，请稍后或在设置中过验证后重试");
      }
      if (quotaTextPattern.test(latestText)) {
        throw new Error(`Dola 账号图片额度不足：${latestText.slice(0, 80)}`);
      }
      if (rateLimitTextPattern.test(latestText)) {
        throw new Error("Dola 提示访问频繁，请稍后再试");
      }
      if (!autoConfirmed && confirmAskPattern.test(latestText)) {
        autoConfirmed = true;
        params.onProgress?.({ stage: "queued", percent: 30, message: "已自动确认参数，开始生成…" });
        await typeAndSendInComposer(page, "确认", params.signal).catch(() => {});
        continue;
      }
    }

    // 优先使用网络层捕获到的成品图（Dola 结果不渲染 <img>）
    const captured = await page.js<string[]>("window.__DOLA_IMAGES__ || []").catch(() => []);
    const candidates = captured.length
      ? captured
      : await page
          .js<string[]>(
            `(() => {
              const baseline = ${JSON.stringify([...baselineImgs])};
              const urls = [];
              const push = u => { if (u && !baseline.includes(u) && !urls.includes(u)) urls.push(u); };
              for (const img of document.querySelectorAll('img')) {
                const src = img.currentSrc || img.src || '';
                if (!src || !/^https?:\\/\\//i.test(src) || baseline.includes(src)) continue;
                if (img.closest('[data-testid=attachment-image-card],[data-testid=attachment_area],header,nav,aside')) continue;
                if ((img.naturalWidth >= 256 || img.naturalHeight >= 256) && !/avatar|icon|logo|emoji/i.test(src)) push(src);
              }
              for (const el of document.querySelectorAll('div,span,a,button')) {
                const bg = getComputedStyle(el).backgroundImage || '';
                const m = /url\\(["']?(https?:[^"')]+)["']?\\)/.exec(bg);
                if (m) push(m[1].replace(/&amp;/g, '&'));
              }
              const html = document.documentElement.innerHTML || '';
              for (const m of html.matchAll(/https?:\\\\?\\/\\\\?\\/[^\\s"'\\\\<>]+?(?:~tplv[^\\s"'\\\\<>]*|\\.(?:png|jpe?g|webp))(?:\\?[^\\s"'\\\\<>]*)?/gi)) {
                const u = m[0].replace(/\\\\\\//g, '/').replace(/\\\\u0026/g, '&').replace(/&amp;/g, '&');
                if (/imagex|byteimg|flow-image|tos-cn-i/i.test(u)) push(u);
              }
              return urls;
            })()`,
          )
          .catch(() => []);

    for (const url of candidates) {
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      try {
        const dl = await downloadMediaBytes(page, url, account, "image", params.signal);
        const hash = createHash("sha256").update(dl.data).digest("hex");
        if (refHashes.has(hash)) continue;
        collected.push({ mediaType: "image", type: "binary", data: dl.data, mimeType: dl.mimeType });
        if (collected.length >= count) return collected;
      } catch {
        // 继续等待完整图加载
      }
    }
    if (collected.length > 0 && Date.now() > deadline - 15000) return collected;
  }

  if (collected.length > 0) return collected;
  throw new Error(
    `等待 Dola 生成图片超时${lastDiag ? `（页面最近回复：${lastDiag}）` : ""}。请检查账号状态或代理连接`,
  );
}

async function runDolaVideoOnPage(
  page: MuseCdpClient,
  account: DoubaoAccountRecord,
  params: DoubaoGenerateVideoParams,
  refs: MaterializedRef[],
  timeoutMs: number,
  downloadDir?: string,
): Promise<DoubaoGeneratedAsset> {
  params.onProgress?.({ stage: "submitting", percent: 12, message: "正在连接 Dola 页面…" });
  await waitForPlatformReady(page, "dola", false, 45000, params.signal);

  params.onProgress?.({ stage: "submitting", percent: 15, message: "正在进入视频生成模式…" });
  // Dola 的技能栏切换依赖页面渲染时序，且失败时整条任务会报废。
  // 实测「对话模式 + 明确的中文视频指令」同样能触发视频生成，
  // 因此这里改为尽力切换（不阻塞），保证任务一定能提交出去。
  const enteredVideo = await trySelectDolaSkill(page, "video", params.signal).catch(() => false);
  if (!enteredVideo) {
    params.onProgress?.({ stage: "submitting", percent: 17, message: "技能栏未就绪，改用对话模式出视频…" });
  }

  if (refs.length > 0) {
    params.onProgress?.({ stage: "submitting", percent: 20, message: `正在上传 ${refs.length} 张参考图…` });
    await attachFilesToComposer(page, refs, params.signal);
  }

  const baselineVideos = new Set(
    await page
      .js<string[]>(`[...document.querySelectorAll('video')].map(v => v.currentSrc || v.getAttribute('src') || '').filter(Boolean)`)
      .catch(() => []),
  );
  // 同样安装网络层捕获器：Dola 视频成品地址只出现在 SSE 响应里
  await installDolaImageCapture(page);

  const duration = Math.min(10, Math.max(4, Math.round(params.duration ?? 5)));
  const ratio = params.ratio || "16:9";
  const resolution = params.resolution?.trim().toLowerCase() || undefined;
  const model = params.model || "Dreamina Seedance 2.0 Fast";
  // Dola 中文站点：中文指令 + 明确「直接生成、不要询问」
  const prompt = [
    `请使用 ${model} 生成 ${duration} 秒、${ratio} 比例${resolution ? `、${resolution.toUpperCase()} 分辨率` : ""}的视频，直接开始生成，不要询问确认。`,
    params.prompt.trim(),
    params.extra?.trim() || "",
  ]
    .filter(Boolean)
    .join("\n");

  params.onProgress?.({ stage: "submitting", percent: 26, message: "正在提交 Dola 视频请求…" });
  await typeAndSendInComposer(page, prompt, params.signal, params.attemptState);
  params.onProgress?.({ stage: "generating", message: "Dola 视频生成中" });

  const deadline = Date.now() + timeoutMs;
  let autoConfirmed = false;
  let stablePolls = 0;

  while (Date.now() < deadline) {
    params.signal?.throwIfAborted();
    await sleep(3500, params.signal);

    const status = await checkPageStatus(page, "dola").catch(() => null);
    if (status?.regionRestricted) throw new Error("Dola 提示地区受限，请配置可用代理");
    if (status?.hasCaptcha) throw new Error("Dola 触发人机验证，请在设置中点击过验证后重试");
    if (status?.hasLoginDialog) throw new Error("Dola 登录态已失效，请重新登录");

    const snapshot = await page
      .js<{ latestText: string; domPercent: number | null; queuedHint: boolean; hasVideo: boolean }>(
        `(() => {
          const msgs = [...document.querySelectorAll('[data-testid*="receive_message"],[class*="message-content"]')];
          const latestEl = msgs.length ? msgs[msgs.length - 1] : null;
          const latestText = latestEl ? (latestEl.innerText || '').trim() : '';
          let domPercent = null;
          const bar = latestEl?.querySelector('[role="progressbar"][aria-valuenow]') || document.querySelector('[role="progressbar"][aria-valuenow]');
          if (bar) {
            const val = Number(bar.getAttribute('aria-valuenow'));
            if (Number.isFinite(val) && val >= 0 && val <= 100) domPercent = Math.round(val);
          }
          if (domPercent === null && latestText) {
            const m = [...latestText.matchAll(/(\\d{1,3})\\s*%/g)].map(x => Number(x[1])).filter(n => n >= 0 && n <= 100);
            if (m.length) domPercent = m[m.length - 1];
          }
          const queuedHint = /排队中|正在排队|队列中|等待生成|in queue|queued/i.test(latestText);
          const baseline = ${JSON.stringify([...baselineVideos])};
          const hasVideo = [...document.querySelectorAll('video')].some(v => {
            const src = v.currentSrc || v.getAttribute('src') || v.querySelector('source')?.getAttribute('src') || '';
            return Boolean(src && /^https?:\\/\\//i.test(src) && !baseline.includes(src));
          });
          return { latestText, domPercent, queuedHint, hasVideo };
        })()`,
      )
      .catch(() => ({ latestText: "", domPercent: null, queuedHint: false, hasVideo: false }));

    if (snapshot.latestText && captchaTextPattern.test(snapshot.latestText)) {
      throw new Error("Dola 触发人机验证，请稍后或在设置中过验证后重试");
    }
    if (snapshot.latestText && quotaTextPattern.test(snapshot.latestText)) {
      throw new Error(`Dola 账号额度不足：${snapshot.latestText.slice(0, 80)}`);
    }
    if (snapshot.latestText && rateLimitTextPattern.test(snapshot.latestText) && !snapshot.hasVideo) {
      throw new Error("Dola 提示访问频繁，请稍后再试");
    }
    if (!autoConfirmed && snapshot.latestText && confirmAskPattern.test(snapshot.latestText) && !snapshot.hasVideo) {
      autoConfirmed = true;
      params.onProgress?.({ stage: "queued", percent: 32, message: "已自动确认参数，等待开始渲染…" });
      await typeAndSendInComposer(page, "确认", params.signal).catch(() => {});
      continue;
    }

    const latestShared = await page.js<SharedDoubaoVideo | null>(captureLatestDoubaoVideoScript).catch(() => null);
    const hasSharedVid = Boolean(latestShared && (latestShared.model?.fallback_api || latestShared.model?.video_list || latestShared.directUrls?.length));
    const capturedVideos = await page.js<string[]>("window.__DOLA_VIDEOS__ || []").catch(() => []);

    if (snapshot.hasVideo || hasSharedVid || capturedVideos.length > 0 || isVideoCompletedText(snapshot.latestText || "")) {
      params.onProgress?.({ stage: "downloading", percent: 95, exact: true, message: "正在解析无水印原画视频…" });
      stablePolls++;
      if (stablePolls >= 1) {
        const asset = await extractVideoFromCurrentPage(page, account, baselineVideos, "", params.signal, downloadDir);
        if (asset) return asset;
        for (const vidUrl of [...capturedVideos].reverse()) {
          try {
            const dl = await downloadMediaBytes(page, vidUrl, account, "video", params.signal);
            return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
          } catch {
            // 尝试下一个候选流
          }
        }
      }
    } else if (snapshot.queuedHint) {
      params.onProgress?.({ stage: "queued", message: "Dola 正在排队中…" });
    } else if (snapshot.domPercent !== null) {
      params.onProgress?.({ stage: "generating", percent: Math.min(95, snapshot.domPercent), exact: true, message: "Dola 视频生成中" });
    } else {
      params.onProgress?.({ stage: "generating", message: "Dola 视频生成中" });
    }
  }

  throw new Error("等待 Dola 视频生成完成超时，请稍后重试");
}

// ========================= Entitlement Auto-Detection =========================

const doubaoQuotaSummaryUrl =
  "https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/?version_code=20800&language=zh&device_platform=web&doubao_device_platform=web&aid=497858&os=windows&real_aid=497858";

/**
 * 直连官方接口快速识别账号订阅档位与实时剩余额度（无需启动浏览器）：
 * - Dola：固定返回 dola_free（无付费档）
 * - 豆包：POST /alice/commerce/sale/subscription/quota/summary/ 精确识别 sku_key 与 quota_remaining_amount
 * 接口失败时返回 null，不覆盖现有档位。
 */
export async function fetchDoubaoAccountEntitlement(
  account: Pick<DoubaoAccountRecord, "platform" | "cookies" | "proxy">,
): Promise<DoubaoAccountEntitlement | null> {
  if (account.platform === "dola") {
    return {
      subscriptionTier: "dola_free",
      subscriptionSku: "dola_free",
      subscriptionLabel: getSubscriptionTierLabel("dola_free"),
      officialQuotaRemaining: null,
      officialQuotaTotal: null,
      detectedAt: Date.now() / 1000,
    };
  }

  if (!hasEssentialDoubaoCookie("doubao", account.cookies)) return null;
  const cookieHeader = buildCookieHeader(account.cookies);
  if (!cookieHeader) return null;

  try {
    const resp = await fetchWithProxy(
      doubaoQuotaSummaryUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/plain, */*",
          Referer: "https://www.doubao.com/chat/",
          Origin: "https://www.doubao.com",
          "User-Agent": defaultUserAgent,
          Cookie: cookieHeader,
        },
        body: "{}",
        signal: AbortSignal.timeout(12000),
      },
      account.proxy,
    );
    if (!resp.ok) return null;
    const json = (await resp.json().catch(() => null)) as {
      code?: number;
      data?: {
        current_subscription?: { sku_key?: string; name?: string };
        sku_key?: string;
        quota_remaining_amount?: number | string | null;
        quota_total_amount?: number | string | null;
        remaining_amount?: number | string | null;
        total_amount?: number | string | null;
        quota_blance_usage?: Array<{ total_amount?: number | string | null }>;
      };
    } | null;
    if (!json || typeof json !== "object") return null;
    if (typeof json.code === "number" && json.code !== 0) return null;
    if (!json.data || typeof json.data !== "object") return null;
    const data = json.data;
    const skuKey = String(data.current_subscription?.sku_key ?? data.sku_key ?? "").trim();
    const mapped = mapSkuToSubscriptionTier(skuKey, "doubao");

    const parseQuotaNum = (val: unknown): number | null => {
      if (val === undefined || val === null || val === "") return null;
      const cleaned = String(val).replace(/,/g, "").trim();
      if (!cleaned) return null;
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : null;
    };

    const parsedRem = parseQuotaNum(data.quota_remaining_amount ?? data.remaining_amount);
    const officialQuotaRemaining = mapped.tier === "free" && parsedRem === 0 ? null : parsedRem;

    let officialQuotaTotal = parseQuotaNum(data.quota_total_amount ?? data.total_amount);
    if (officialQuotaTotal === null && Array.isArray(data.quota_blance_usage) && data.quota_blance_usage.length > 0) {
      let sum = 0;
      let anyValid = false;
      for (const entry of data.quota_blance_usage) {
        const amt = parseQuotaNum(entry?.total_amount);
        if (amt !== null) {
          sum += amt;
          anyValid = true;
        }
      }
      if (anyValid) officialQuotaTotal = sum;
    }

    return {
      subscriptionTier: mapped.tier,
      subscriptionSku: skuKey || "doubao_free",
      subscriptionLabel: mapped.label,
      officialQuotaRemaining,
      officialQuotaTotal,
      detectedAt: Date.now() / 1000,
    };
  } catch {
    return null;
  }
}

/** 刷新单个账号的订阅档位与官方剩余额度并写回 store；永不抛错。 */
export async function refreshDoubaoAccountEntitlement(id: string): Promise<DoubaoAccountEntitlement | null> {
  try {
    const account = await doubaoStore.getAccount(id);
    if (!account || !hasEssentialDoubaoCookie(account.platform, account.cookies)) return null;
    const info = await fetchDoubaoAccountEntitlement(account);
    if (!info) return null;
    await doubaoStore.updateEntitlement(id, info);
    return info;
  } catch {
    return null;
  }
}

let startupEntitlementRefreshStarted = false;

/** 服务启动时对尚未识别过档位（subscriptionDetectedAt === 0）的账号进行后台非阻塞识别。 */
export function scheduleStartupEntitlementRefresh(): void {
  if (startupEntitlementRefreshStarted) return;
  startupEntitlementRefreshStarted = true;
  void (async () => {
    try {
      const ids = await doubaoStore.listAccountIdsNeedingEntitlementRefresh();
      for (const id of ids) {
        await refreshDoubaoAccountEntitlement(id).catch(() => null);
      }
    } catch {
      // 忽略启动阶段后台刷新异常
    }
  })();
}

// ========================= Public Probe & Generation APIs =========================

export async function probeDoubaoAccount(id: string) {
  const account = await doubaoStore.getAccount(id);
  if (!account) throw Object.assign(new Error("未找到指定豆包/Dola 账号"), { status: 404 });

  if (!hasEssentialDoubaoCookie(account.platform, account.cookies)) {
    await doubaoStore.markFailure(id, "logged_out", "缺少核心登录 Cookie，请重新登录");
    const updated = await doubaoStore.getAccount(id);
    return {
      ok: false,
      message: "缺少核心登录 Cookie，请重新登录或导入有效 Cookie",
      account: updated ? doubaoStore.toPublic(updated) : null,
    };
  }

  const meta = platformMeta(account.platform);
  try {
    // 1. 先直连官方接口快速获取精确订阅档位与实时剩余额度
    let entitlement = await fetchDoubaoAccountEntitlement(account);
    let unlockedModels: string[] | undefined;
    let modelSummary = "";

    const result = await withDoubaoAccountPage(account, async ({ page }) => {
      await waitForPlatformReady(page, account.platform, account.platform === "doubao", 35000);
      const harvested = await harvestPageSession(page, account.platform);
      if (!hasEssentialDoubaoCookie(account.platform, harvested.cookies)) {
        throw new Error(`${meta.label} 登录态已失效，请重新登录`);
      }

      // 若页面刷新了 Cookie，重新补一次官方档位查询（若前面未取到）
      if (!entitlement && account.platform === "doubao") {
        entitlement = await fetchDoubaoAccountEntitlement({
          platform: account.platform,
          cookies: harvested.cookies,
          proxy: account.proxy,
        });
      }

      if (account.platform === "doubao") {
        await waitForDoubaoSessionWarm(page, undefined, 20000).catch(() => {});
        const entered = await enterDoubaoVideoMode(page).catch(() => false);
        const inspected = entered ? await inspectDoubaoVideoModels(page).catch(() => null) : null;
        if (inspected?.known) {
          unlockedModels = inspected.models.filter(item => !item.locked).map(item => item.name);
          modelSummary = `（${inspected.models.map(item => `${item.name}${item.locked ? "·需升级" : "·可用"}`).join("、")}）`;
          if (!entitlement) {
            const fallbackTier = inspected.subscribed ? "std" : "free";
            entitlement = {
              subscriptionTier: fallbackTier,
              subscriptionSku: "",
              subscriptionLabel: getSubscriptionTierLabel(fallbackTier),
              officialQuotaRemaining: null,
              officialQuotaTotal: null,
              unlockedModels,
              detectedAt: Date.now() / 1000,
            };
          } else {
            entitlement = { ...entitlement, unlockedModels };
          }
        }
      }
      return { cookieCount: Object.keys(harvested.cookies).length };
    });

    if (entitlement) {
      await doubaoStore.updateEntitlement(id, entitlement);
    }

    // 关键约束：「重新校验」只更新会话健康状态与订阅档位，绝不洗白已处于 B/C 级的图片/视频池！
    await doubaoStore.markSessionHealthy(id);
    const updated = await doubaoStore.getAccount(id);
    const pub = updated ? doubaoStore.toPublic(updated) : null;
    const tierPart = pub ? `，档位：${pub.subscriptionLabel}` : "";
    const balPart = pub && pub.officialQuotaRemaining !== null ? `（官方剩余 ${pub.officialQuotaRemaining} 点）` : "";
    const poolPart = pub ? `，图片池 ${pub.imagePool.tier}级 / 视频池 ${pub.videoPool.tier}级` : "";
    return {
      ok: true,
      message: `${meta.label} 校验通过（${result.cookieCount} 项 Cookie）${tierPart}${balPart}${poolPart}${modelSummary}`,
      account: pub,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const kind = classifyDoubaoFailure(msg);
    await doubaoStore.markFailure(id, kind, msg);
    const updated = await doubaoStore.getAccount(id);
    return {
      ok: false,
      message: msg,
      account: updated ? doubaoStore.toPublic(updated) : null,
    };
  }
}

type ImageAttemptRunner = (
  account: DoubaoAccountRecord,
  params: DoubaoGenerateImageParams,
  timeoutMs: number,
  attemptState: { sent: boolean },
) => Promise<DoubaoGeneratedAsset[]>;

type VideoAttemptRunner = (
  account: DoubaoAccountRecord,
  params: DoubaoGenerateVideoParams,
  timeoutMs: number,
  attemptState: { sent: boolean },
) => Promise<DoubaoGeneratedAsset>;

const defaultImageAttemptRunner: ImageAttemptRunner = async (account, params, timeoutMs) =>
  withDoubaoAccountPage(
    account,
    async ({ page, downloadDir }) => {
      const refs = await materializeReferenceImages(params.images, downloadDir, account.proxy, params.signal);
      return account.platform === "dola"
        ? runDolaImageOnPage(page, account, params, refs, timeoutMs)
        : runDoubaoImageOnPage(page, account, params, refs, timeoutMs);
    },
    params.signal,
  );

const defaultVideoAttemptRunner: VideoAttemptRunner = async (account, params, timeoutMs, attemptState) =>
  withDoubaoAccountPage(
    account,
    async ({ page, downloadDir }) => {
      const refs = await materializeReferenceImages(params.images, downloadDir, account.proxy, params.signal);
      return account.platform === "dola"
        ? runDolaVideoOnPage(page, account, { ...params, attemptState }, refs, timeoutMs, downloadDir)
        : runDoubaoVideoOnPage(page, account, { ...params, attemptState }, refs, timeoutMs, downloadDir);
    },
    params.signal,
  );

let activeImageAttemptRunner: ImageAttemptRunner = defaultImageAttemptRunner;
let activeVideoAttemptRunner: VideoAttemptRunner = defaultVideoAttemptRunner;

/** 仅用于自动化测试：注入模拟单账号生成执行器，无需启动真实浏览器即可验证完整故障转移与分级链路。 */
export function setDoubaoAttemptRunnersForTest(
  runners: { image?: ImageAttemptRunner; video?: VideoAttemptRunner } | null,
): void {
  activeImageAttemptRunner = runners?.image ?? defaultImageAttemptRunner;
  activeVideoAttemptRunner = runners?.video ?? defaultVideoAttemptRunner;
}

function summarizeFailureReason(rawMessage: string, kind: DoubaoFailureKind): string {
  const cleaned = rawMessage.replace(/\s+/g, " ").trim();
  if (kind === "quota") return cleaned.slice(0, 60) || "今日额度已耗尽";
  if (kind === "captcha") return "触发人机验证";
  if (kind === "logged_out") return "登录态已失效";
  if (kind === "rate_limit") return "请求过于频繁";
  if (kind === "subscription_required") return "该账号未解锁此会员模型";
  if (/Chromium|意外退出|Browser|WebSocket/i.test(cleaned)) return cleaned.slice(0, 60);
  if (/超时|timeout/i.test(cleaned)) return "生成等待超时";
  return cleaned.slice(0, 60) || "平台返回异常";
}

function emitFailoverNotice(
  params: { onProgress?: (progress: ProviderProgress) => void },
  account: DoubaoAccountRecord,
  pool: DoubaoPoolKind,
  kind: DoubaoFailureKind,
  shortReason: string,
): void {
  const poolLabel = pool === "image" ? "图片" : "视频";
  if (kind === "quota") {
    const message = `账号「${account.label}」今日${poolLabel}额度已耗尽（已降为 C 级），正在自动切换其他可用账号继续生成…`;
    params.onProgress?.({
      stage: "queued",
      percent: 10,
      message,
      notice: {
        id: `quota-${account.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        type: "warning",
        title: "账号额度耗尽，已自动切换账号",
        message,
      },
    });
    return;
  }

  const message = `账号「${account.label}」生成失败（原因：${shortReason}），已自动切换其他可用账号继续任务…`;
  params.onProgress?.({
    stage: "queued",
    percent: 10,
    message,
    notice: {
      id: `fail-${account.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      type: "warning",
      title: "账号生成失败，已自动切换账号",
      message,
    },
  });
}

function buildExhaustedError(pool: DoubaoPoolKind, attemptErrors: string[], acquireErr?: unknown): Error {
  const poolLabel = pool === "image" ? "图片" : "视频";
  const detail = attemptErrors.length ? `已尝试账号均失败：${attemptErrors.join("；")}。` : "";
  const extra = acquireErr instanceof Error ? acquireErr.message : "";
  const msg = `${detail}${extra || `当前所有可用账号的${poolLabel}池均已达到 C 级或暂不可用，将于次日北京时间 00:00 自动重置回 A 级。`}`;
  return new Error(msg);
}

export async function generateDoubaoImage(params: DoubaoGenerateImageParams): Promise<DoubaoGeneratedAsset[]> {
  const prompt = params.prompt.trim();
  if (!prompt) throw new Error("生图提示词不能为空");

  const config = await doubaoStore.getConfig();
  const timeoutMs = config.imageTimeoutSec * 1000;
  const modelKey = params.modelId || params.model;
  const req = resolveModelPlatformRequirement(modelKey);
  const targetPlatform: DoubaoPlatform | undefined = params.platform ?? req.platform;
  const requireVip = targetPlatform === "dola" ? false : req.requireVip;
  const enabledCount = await doubaoStore.getEnabledCount(targetPlatform);
  const maxAttempts = Math.max(8, enabledCount + 2);

  const excludeIds = new Set<string>();
  const attemptErrors: string[] = [];

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    params.signal?.throwIfAborted();
    const sendAttempt = { sent: false };
    params.onProgress?.({
      stage: "queued",
      percent: 8,
      message:
        attempt > 0
          ? "正在切换其他可用豆包 / Dola 账号继续生图…"
          : requireVip
            ? "正在分配豆包付费订阅账号…"
            : "正在排队分配可用生图账号…",
    });

    let lease: { account: DoubaoAccountRecord; release: () => void };
    try {
      lease = await doubaoStore.acquireForTask(excludeIds, params.signal, {
        pool: "image",
        platform: targetPlatform,
        requireVip,
        model: modelKey,
      });
    } catch (error) {
      if (params.signal?.aborted) throw error;
      if (attemptErrors.length > 0) throw buildExhaustedError("image", attemptErrors, error);
      throw error;
    }

    const { account, release } = lease;
    excludeIds.add(account.id);

    try {
      const assets = await activeImageAttemptRunner(account, params, timeoutMs, sendAttempt);
      const points = calcImageQuotaPoints(account.platform, modelKey);
      await doubaoStore.recordPoolUsage(account.id, "image", points);
      if (isCreativeVipTier(account.subscriptionTier)) {
        void refreshDoubaoAccountEntitlement(account.id).catch(() => null);
      }
      return assets;
    } catch (error) {
      if (params.signal?.aborted) throw error;
      const err = error instanceof Error ? error : new Error(String(error));
      const kind = classifyDoubaoFailure(err.message);
      const shortReason = summarizeFailureReason(err.message, kind);
      attemptErrors.push(`${account.label}（${shortReason}）`);

      if (kind === "quota") {
        await doubaoStore.markPoolExhausted(account.id, "image", err.message, modelKey);
      } else {
        await doubaoStore.markFailure(account.id, kind, err.message, { pool: "image", model: modelKey });
      }
      emitFailoverNotice(params, account, "image", kind, shortReason);
    } finally {
      release();
    }
  }

  throw buildExhaustedError("image", attemptErrors);
}

export async function generateDoubaoVideo(params: DoubaoGenerateVideoParams): Promise<DoubaoGeneratedAsset> {
  const prompt = params.prompt.trim();
  if (!prompt) throw new Error("生视频提示词不能为空");

  const config = await doubaoStore.getConfig();
  const timeoutMs = config.videoTimeoutSec * 1000;
  const modelKey = params.modelId || params.model;
  const req = resolveModelPlatformRequirement(modelKey, params.duration);
  const targetPlatform: DoubaoPlatform | undefined = params.platform ?? req.platform;
  const requireVip = targetPlatform === "dola" ? false : req.requireVip;
  const enabledCount = await doubaoStore.getEnabledCount(targetPlatform);
  const maxAttempts = Math.max(8, enabledCount + 2);

  const excludeIds = new Set<string>();
  const attemptErrors: string[] = [];

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    params.signal?.throwIfAborted();
    const sendAttempt = { sent: false };
    params.onProgress?.({
      stage: "queued",
      percent: 8,
      message:
        attempt > 0
          ? "正在切换其他可用豆包 / Dola 账号继续生成视频…"
          : requireVip
            ? "正在分配豆包付费订阅账号…"
            : "正在排队分配可用生视频账号…",
    });

    let lease: { account: DoubaoAccountRecord; release: () => void };
    try {
      lease = await doubaoStore.acquireForTask(excludeIds, params.signal, {
        pool: "video",
        platform: targetPlatform,
        requireVip,
        model: modelKey,
      });
    } catch (error) {
      if (params.signal?.aborted) throw error;
      if (attemptErrors.length > 0) throw buildExhaustedError("video", attemptErrors, error);
      throw error;
    }

    const { account, release } = lease;
    excludeIds.add(account.id);

    try {
      const asset = await activeVideoAttemptRunner(account, params, timeoutMs, sendAttempt);
      const points = calcVideoQuotaPoints(account.platform, modelKey, params.duration ?? 5, params.resolution ?? "720p");
      await doubaoStore.recordPoolUsage(account.id, "video", points);
      if (isCreativeVipTier(account.subscriptionTier)) {
        void refreshDoubaoAccountEntitlement(account.id).catch(() => null);
      }
      return asset;
    } catch (error) {
      if (params.signal?.aborted) throw error;
      const err = error instanceof Error ? error : new Error(String(error));

      if (isDoubaoPendingFailure(err)) {
        const points = calcVideoQuotaPoints(account.platform, modelKey, params.duration ?? 5, params.resolution ?? "720p");
        await doubaoStore.recordPoolUsage(account.id, "video", points);
        const switchMsg = `账号「${account.label}」的视频仍在平台生成中但未能及时取回（可在该账号历史记录中查看），已自动切换其他可用账号重新生成…`;
        attemptErrors.push(`${account.label}（等待结果超时，平台仍在生成中）`);
        params.onProgress?.({
          stage: "queued",
          percent: 10,
          message: switchMsg,
          notice: {
            id: `pending-${account.id}-${Date.now()}`,
            type: "warning",
            title: "账号等待结果超时，已自动切换账号",
            message: switchMsg,
          },
        });
        continue;
      }

      const kind = classifyDoubaoFailure(err.message);
      const shortReason = summarizeFailureReason(err.message, kind);
      attemptErrors.push(`${account.label}（${shortReason}）`);

      if (kind === "quota") {
        await doubaoStore.markPoolExhausted(account.id, "video", err.message, modelKey);
      } else {
        await doubaoStore.markFailure(account.id, kind, err.message, { pool: "video", model: modelKey });
      }
      // 无论主提示词是否已发送（含额度耗尽/人机验证/登录失效/浏览器意外退出等），均通知用户并自动切换其他账号继续任务
      emitFailoverNotice(params, account, "video", kind, shortReason);
    } finally {
      release();
    }
  }

  throw buildExhaustedError("video", attemptErrors);
}
