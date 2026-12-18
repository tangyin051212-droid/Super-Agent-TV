import { imageFingerprint, imageFingerprintPattern } from "@/utils/media/imageFingerprint";
import { withTaskTab, withNativeDownload, withForeground, closeIdleTaskHosts } from "@/utils/media/taskTabs";
import { accountPanelFromProfile, readAccountPanel } from "@/utils/media/loginIdentity";
import { maskedLogin } from "@super-agent-tv/providers/loginAccount";
import { downloadDoubaoImageCandidate, inspectDoubaoImageTurn, originalFromReply, resultControls, validateOriginal, type DoubaoImageTurn } from "./dolaImage";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import net, { type AddressInfo } from "node:net";
import { join } from "node:path";
import { existsSync, mkdir, rm, writeFile } from "@super-agent-tv/file";
import { z } from "zod";
import type { ProviderProgress, ProviderTaskData } from "@super-agent-tv/providers";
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
import { DirectIpv4Relay, fetchWithProxy, MuseProxyRelay, normalizeProxy, shouldPreferIpv4Relay } from "@/utils/muse/proxyRelay";
import type { MuseProxyConfig } from "@/utils/muse/types";
import {
  classifyDoubaoFailure,
  doubaoStore,
  getDoubaoDataDir,
  getDoubaoProfileDir,
  hasEssentialDoubaoCookie,
  platformMeta,
} from "./accountStore";
import {
  calcImageQuotaPoints,
  calcVideoQuotaPoints,
  getSubscriptionTierLabel,
  isCreativeVipTier,
  resolveDoubaoSubscriptionTier,
  resolveModelPlatformRequirement,
} from "./types";
import type {
  DoubaoAccountEntitlement,
  DoubaoAccountIdentity,
  DoubaoAccountRecord,
  DoubaoGeneratedAsset,
  DoubaoGenerateImageParams,
  DoubaoGenerateVideoParams,
  DoubaoInteractiveSessionState,
  DoubaoMediaInput,
  DoubaoPlatform,
} from "./types";
import { beginVideoTurn, readVideoTurn, readVideoTurnState, downloadReplyVideo, downloadReplyUrl, tryConfirmVideoButton, sendVideoConfirmationReply, startReplyVideo, type VideoTurn, type VideoSpec } from "./videoReply";

const defaultUserAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

const doubaoStorageKeys = ["__tea_cache_tokens_497858", "samantha_web_web_id"];

const confirmAskPattern =
  /确认后|是否确认|请(?:先)?确认|回复[「“"']?确认[」”"']?|确认无误|无误后|确认一下|确认按|按(?:以上|这个|此)(?:参数|方案|分镜)?(?:直接)?(?:开始)?(?:生成|制作)|没问题的话|如果没问题|生成吗|制作吗|建议先按|建议用|我就直接生成|需要我.*(?:生成|制作|开始)|是否(?:直接)?(?:开始|继续)|需要多长时间|分辨率是多少|请问.*(?:时长|比例|分辨率)/;
const futureOrProgressClausePattern =
  /(?:视频)?(?:生成完成|生成好了|生成好|制作完成|做好)后(?:会|将|立即|马上|自动)?[^。！？\n]*|正在(?:为你|为您)?(?:生成|制作|渲染)[^。！？\n]*/g;
// 严格区分「视频生成完成后会发给你」（未完成预告）与「你的视频生成好了。」（真实完成）
const strictVideoCompletionPattern =
  /你的视频生成好了|【视频生成完成】|视频(?:已经?|已为您|已为你)(?:生成好了|生成完成|制作完成|制作好了|生成完毕|完成|生成)(?![后将即会])|视频(?:生成好了|生成完成|制作完成|制作好了|生成完毕)(?![后将即会])|(?:已为你|已为您)生成(?:了)?视频|video is ready|video generated/i;

export function isVideoCompletedText(text: string): boolean {
  if (!text) return false;
  const cleaned = text.replace(futureOrProgressClausePattern, " ").replace(/\b(?:when|once|until|if|not|isn.t|will|after)\b[^.!?\n]*?video (?:is ready|generated)/gi, " ");
  return strictVideoCompletionPattern.test(cleaned);
}

const quotaTextPattern =
  /6110601(?:1[6-9]|2\d|3[0-3])|免费(?:次数|数量|额度|体验).{0,8}(?:已)?(?:用完|耗尽|用尽)|今日.{0,12}(?:免费|视频).{0,12}(?:数量|次数|额度).{0,6}(?:用完|耗尽|用尽)|免费体验套餐不可用于创作|不可用于创作使用|额度不足|额度用完|额度已用完|(?:达到|超过|已达)每日上限|配额已?用完|out of credits|(?:usage|daily) limit (?:reached|exceeded)|(?:reached|exceeded) (?:your )?(?:usage|daily) limit/i;
const rateLimitTextPattern = /访问频繁|请求过于频繁|rate\s*limit|too many requests/i;
const captchaTextPattern = /710022002|710022004|人机验证|安全验证|滑块验证|请完成验证|captcha|security verification/i;
// Dola 明确拒绝生成或提示缺少参考图时属于终态，继续等待只会拖到超时。
const dolaRefusalPattern = /(?:抱歉|对不起|很遗憾)[^。\n]{0,24}(?:无法|不能|没办法|暂不支持)[^。\n]{0,30}(?:生成|满足|完成|提供|创建|制作)|我(?:无法|不能)(?:为|帮)?(?:你|您)?(?:生成|创建|制作)|(?:无法|不能)(?:生成|满足)(?:你|您)(?:要求|指定)的|I (?:can't|cannot|am unable to) (?:generate|create|produce)|unable to (?:generate|create|produce)/i;
const dolaReferenceRequiredPattern = /(?:请|先|需要)?(?:上传|提供|添加)(?:一张|一张图片|图片)?参考图|(?:请|先)?(?:上传|提供|添加)(?:一张)?(?:主体|人物|参考)(?:图片|图)|需要(?:先)?(?:看到|确认|上传|提供).{0,16}(?:主体|参考|人物)|没有(?:上传|提供).{0,12}(?:主体|人物|参考|图片)|参考图.{0,8}(?:未上传|缺少|缺失)|需要.{0,10}参考图|(?:请|先)上传.{0,8}图片|upload.{0,20}reference image|please (?:upload|provide) (?:a |an )?reference/i;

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

// 豆包和 Dola 的后台任务使用无头浏览器，每个账号保留独立的持久化 profile 和浏览器默认 UA。
// 交互式登录和验证另走 openControlledBrowser，不复用任务进程。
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
  await closeIdleTaskHosts("doubao:").catch(() => {});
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
  navigationMs = 25000,
): Promise<void> {
  let lastErr = "";
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal?.throwIfAborted();
    const res = (await page
      .send("Page.navigate", { url }, navigationMs)
      .catch(error => ({ errorText: error instanceof Error ? error.message : String(error) }))) as {
      errorText?: string;
    };
    if (!res?.errorText) {
      await sleep(300, signal);
      const currentHref = await page.js<string>("location.href || ''", { timeoutMs: 4000 }).catch(() => "");
      if (currentHref && currentHref !== "about:blank" && !currentHref.startsWith("chrome-error://")) {
        try { console.info("[平台导航] ok", new URL(currentHref).origin + new URL(currentHref).pathname); } catch { console.info("[平台导航] ok"); }
        return;
      }
      lastErr = "页面加载落入网络错误页（chrome-error）";
    } else {
      lastErr = res.errorText;
    }
    console.warn("[平台导航]", lastErr.match(/ERR_[A-Z_]+/)?.[0] ?? "navigationFailed", attempt + 1);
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
  initialUrl?: string,
): Promise<T> {
  return withTaskTab("doubao:" + account.id, hold => openAccountWindow(account, hold), async ctx => {
    // 独立无头窗口可并行导航；回退到普通标签时仍先前置再导航。
    await withForeground(ctx.page, () => navigateWithRetry(ctx.page, initialUrl || platformMeta(account.platform).chatUrl, signal, 2, 60000), signal);
    if (!maskedLogin(account.loginAccount ?? "") || !account.nickname) {
      const panel = await readAccountPanel(ctx.page, account.platform === "dola" ? "dola.com" : "doubao.com", false).catch(() => null);
      if (panel) {
        const patch: { loginAccount?: string; nickname?: string } = {};
        if (!maskedLogin(account.loginAccount ?? "") && panel.identity) patch.loginAccount = panel.identity;
        if (!account.nickname && panel.nickname) patch.nickname = panel.nickname;
        if (patch.loginAccount || patch.nickname) await doubaoStore.updateAccount(account.id, patch);
      }
    }
    return fn(ctx);
  }, signal, { idleMs: 90_000, isolatedWindow: true });
}

async function openAccountWindow<T>(
  account: DoubaoAccountRecord,
  fn: (ctx: { port: number; browserWsUrl: string; browserContextId?: string; downloadDir: string }) => Promise<T>,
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

  // 账号使用固定工作目录；并行任务仅新增页面，不轮换浏览器身份。
  const profileDir = getDoubaoProfileDir(createHash("sha256").update(account.id).digest("hex"));
  const isPersistentProfile = true;
  await mkdir(profileDir, { recursive: true });
  lockedProfileDirs.add(profileDir);

  let proxyRelay: MuseProxyRelay | null = null;
  let directIpv4Relay: DirectIpv4Relay | null = null;
  let handle: WorkerChromeHandle | null = null;
  let pageCdp: MuseCdpClient | null = null;

  try {
    const args = [
      chromium.path,
      "--headless=new",
      "--window-size=1280,900",
      "--no-first-run",
      "--no-default-browser-check",
      "--no-service-autorun",
      "--disable-features=msEdgeStartupBoost",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      `--remote-debugging-port=${port}`,
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${profileDir}`,
    ];
    if (account.proxy?.server) {
      proxyRelay = new MuseProxyRelay(account.proxy);
      const localProxy = await proxyRelay.start();
      args.push(`--proxy-server=${localProxy}`, "--proxy-bypass-list=<-loopback>");
    } else if (await shouldPreferIpv4Relay(new URL(meta.origin).hostname)) {
      directIpv4Relay = new DirectIpv4Relay();
      const localDirect = await directIpv4Relay.start();
      console.info("[豆包网络] 检测到 IPv6 异常，已启用 IPv4 优先直连中继");
      args.push(`--proxy-server=${localDirect}`, "--proxy-bypass-list=<-loopback>");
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
    // 维持一个空白宿主页，任务只操作各自的新标签页。

    const result = await fn({ port, browserWsUrl, downloadDir });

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
    if (directIpv4Relay) await directIpv4Relay.stop().catch(() => {});
    await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ========================= Interactive Browser Login / Verify =========================

type ActiveSessionRuntime = {
  state: DoubaoInteractiveSessionState;
  browser: ControlledBrowserSession;
  profileDir: string;
  proxyRelay: MuseProxyRelay | DirectIpv4Relay | null;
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
        const firstSync = !runtime.lastSyncedAt;
        runtime.lastSyncedAt = Date.now();
        if (firstSync) {
          const httpIdentity = await fetchDoubaoAccountIdentity({
            platform: runtime.state.platform,
            cookies: info.cookies,
            proxy: runtime.proxyConfig,
          }).catch(() => null);
          let identity = httpIdentity?.loginAccount ?? "";
          let nickname = httpIdentity?.nickname ?? "";
          if (!identity || !nickname) {
            const panel = await accountPanelFromProfile(
              await runtime.browser.listPages().catch(() => []),
              runtime.state.platform === "dola" ? "dola.com" : "doubao.com",
            );
            if (!identity && panel.identity) identity = panel.identity;
            if (!nickname && panel.nickname) nickname = panel.nickname;
          }
          if (runtime.stopped) return false;
          const patch: { loginAccount?: string; nickname?: string } = {};
          if (identity) patch.loginAccount = identity;
          if (nickname) patch.nickname = nickname;
          if (patch.loginAccount || patch.nickname) await doubaoStore.updateAccount(runtime.state.targetAccountId, patch);
        }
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
      await closeIdleTaskHosts("doubao:" + savedId).catch(() => {});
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
      let entitlement = await refreshDoubaoAccountEntitlement(savedId).catch(() => null);
      const afterHttp = await doubaoStore.getAccount(savedId);
      const needDomIdentity = !maskedLogin(afterHttp?.loginAccount ?? "") || !afterHttp?.nickname;
      const needDomTier = runtime.state.platform === "doubao" && !entitlement;
      if (!info.hasLoginDialog && info.hasComposer && (needDomIdentity || needDomTier)) {
        const panel = await accountPanelFromProfile(
          await runtime.browser.listPages().catch(() => []),
          runtime.state.platform === "dola" ? "dola.com" : "doubao.com",
        );
        const patch: { loginAccount?: string; nickname?: string } = {};
        if (!maskedLogin(afterHttp?.loginAccount ?? "") && panel.identity) patch.loginAccount = panel.identity;
        if (!afterHttp?.nickname && panel.nickname) patch.nickname = panel.nickname;
        if (patch.loginAccount || patch.nickname) await doubaoStore.updateAccount(savedId, patch);
        if (needDomTier && panel.subscriptionLabel) {
          const resolved = resolveDoubaoSubscriptionTier({
            displayName: panel.subscriptionLabel,
            platform: runtime.state.platform,
          });
          entitlement = {
            subscriptionTier: resolved.tier,
            subscriptionSku: "",
            subscriptionLabel: resolved.label,
            officialQuotaRemaining: null,
            officialQuotaTotal: null,
            detectedAt: Date.now() / 1000,
          };
          await doubaoStore.updateEntitlement(savedId, entitlement);
        }
      }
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

  let proxyRelay: MuseProxyRelay | DirectIpv4Relay | null = null;
  try {
    let localProxy = "";
    if (proxyConfig?.server) {
      proxyRelay = new MuseProxyRelay(proxyConfig);
      localProxy = await proxyRelay.start();
    } else if (await shouldPreferIpv4Relay(new URL(meta.origin).hostname)) {
      proxyRelay = new DirectIpv4Relay();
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
  fingerprint?: string;
};

function referenceFingerprints(refs: MaterializedRef[]) {
  return refs.flatMap(ref => ref.fingerprint ? [ref.fingerprint] : []);
}

async function materializeReferenceImages(
  inputs: DoubaoMediaInput[] | undefined,
  tempDir: string,
  proxy: MuseProxyConfig | null,
  signal?: AbortSignal,
): Promise<MaterializedRef[]> {
  if (!inputs?.length) return [];
  if (inputs.length > maxRefFiles) throw new Error(`参考图最多支持 ${maxRefFiles} 张`);
  const slice = inputs;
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

    const origFingerprint = await imageFingerprint(bytes).catch(() => undefined);
    // 优化大体积无透明通道参考图上传速度：常见 3~6MB 2K/3K 无损 PNG 转为高质量 JPEG（~500KB，画质无肉眼损失），
    // 可将低上行带宽下的单张参考图上传耗时从 30~80 秒缩短到 3~5 秒。含透明通道的 PNG 保持原格式。
    let uploadBytes = bytes;
    let uploadMime = mimeType;
    const isOpaquePng = uploadMime.toLowerCase().includes("png") && bytes.byteLength > 700_000
      && bytes.byteLength > 26 && bytes[25] !== 4 && bytes[25] !== 6;
    const isHugeJpeg = (uploadMime.toLowerCase().includes("jpeg") || uploadMime.toLowerCase().includes("jpg"))
      && bytes.byteLength > 1_500_000;
    if (isOpaquePng || isHugeJpeg) {
      const optimized = await new Bun.Image(bytes, { maxPixels: 48_000_000 })
        .resize(2048, 2048, { fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 90 })
        .bytes()
        .catch(() => null);
      if (optimized && optimized.byteLength > 0 && optimized.byteLength < bytes.byteLength * 0.8) {
        uploadBytes = optimized;
        uploadMime = "image/jpeg";
      }
    }

    const ext = extFromMime(uploadMime);
    const name = item.name?.trim() || `ref_${i + 1}.${ext}`;
    const filePath = join(tempDir, `ref_${i + 1}_${randomHex(4)}.${ext}`);
    await writeFile(filePath, uploadBytes);
    const dims = readImageDimensions(uploadBytes);
    const sha256 = createHash("sha256").update(uploadBytes).digest("hex");
    refs.push({
      filePath,
      name,
      mimeType: uploadMime,
      width: dims.width,
      height: dims.height,
      size: uploadBytes.byteLength,
      sha256,
      fingerprint: origFingerprint,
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
  let lastStage = "";
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    let lastProbeError = "";
    const state = await checkPageStatus(page, platform).catch(error => {
      lastProbeError = error instanceof Error ? error.message.slice(0, 80) : String(error).slice(0, 80);
      return null;
    });
    if (!state && lastProbeError && lastProbeError !== lastStage) { console.warn("[平台页面]", platform, "probeFailed", lastProbeError); lastStage = lastProbeError; }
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
      const onOrigin = URL.canParse(state.url) && new URL(state.url).origin === meta.origin;
      const stage = state.url.startsWith("chrome-error:") ? "networkError" : !onOrigin ? "offOrigin" : !state.hasComposer ? "editorMissing" : "editorReady";
      if (lastStage !== stage) { console.info("[平台页面]", platform, stage); lastStage = stage; }
      const ready =
        onOrigin
        && (state.readyState === "complete" || state.readyState === "interactive")
        && (requireBdms ? state.hasBdms : state.hasComposer);
      if (ready) return;
    }
    await sleep(200, signal);
  }
  throw new Error(`等待 ${meta.label} 页面加载就绪超时，请检查网络或代理设置`);
}

const usageReceipt = z.strictObject({ id: z.uuid(), createdAt: z.number().int().positive(), points: z.number().finite().nonnegative() });
const doubaoImageReceipt = z.strictObject({
  usage: usageReceipt.optional(),
  browserResult: z.literal("doubaoImage"),
  platform: z.enum(["dola", "doubao"]),
  accountId: z.string().regex(/^[\w.:-]{1,128}$/),
  thread: z.string().regex(/^[\w-]{1,128}$/),
  anchor: z.string().regex(/^message:[\w-]{1,128}$/).optional(),
  replyId: z.string().regex(/^message:[\w-]{1,128}$/).optional(),
  promptHash: z.string().regex(/^[a-f0-9]{64}$/),
  ratio: z.string().regex(/^(?:auto|\d+:\d+)$/),
  size: z.enum(["1K", "2K", "4K"]).nullable(),
  count: z.number().int().min(1).max(4),
  referenceImages: z.array(z.string().regex(imageFingerprintPattern)).max(12).optional(),
  referenceHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(100).optional(),
}).refine(value => Boolean(value.anchor || value.replyId), { message: "缺少稳定消息标识" });

type DoubaoImageReceipt = z.infer<typeof doubaoImageReceipt>;

function parseDoubaoImageReceipt(data: unknown): DoubaoImageReceipt {
  const result = doubaoImageReceipt.safeParse(data);
  if (!result.success) throw new Error("豆包 / Dola 图片任务回执无效，无法定位原会话");
  return result.data;
}

function imagePromptHash(text: string): string {
  return createHash("sha256").update(text.normalize("NFC").replace(/[\s​-‍﻿]+/g, "")).digest("hex");
}

function imageMessageIdKey(value: unknown): string {
  const raw = typeof value === "number" && Number.isFinite(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!raw || raw.startsWith("dom:") || /^(?:message:)?local_/.test(raw)) return "";
  if (/^message:[\w-]{1,128}$/.test(raw)) return raw;
  return /^[\w-]{1,128}$/.test(raw) ? `message:${raw}` : "";
}

function imageThreadFromUrl(url: string): string {
  try {
    return new URL(url).pathname.match(/^\/chat\/(?!create-image\/?$)([\w-]+)\/?$/)?.[1] ?? "";
  } catch {
    return "";
  }
}

function imageRequest(params: DoubaoGenerateImageParams) {
  const count = Math.max(1, Math.min(4, params.n ?? 1));
  const prompt = count === 1 ? params.prompt.trim() : `请生成 ${count} 张图片。\n${params.prompt.trim()}`;
  return { prompt, count, ratio: params.ratio || "1:1" };
}

async function sendImageOnPage(page: MuseCdpClient, platform: DoubaoPlatform, params: DoubaoGenerateImageParams,
  refs: MaterializedRef[], prompt: string, ratio: string) {
  const { origin, label } = platformMeta(platform);
  const { signal, onProgress, model } = params;
  if (!["auto", "9:16", "2:3", "3:4", "1:1", "4:3", "3:2", "16:9"].includes(ratio)
    && !(platform === "doubao" && ["21:9", "9:21"].includes(ratio))) throw new Error(`${label}图片比例不支持，未提交任务`);
  await withForeground(page, async () => {
    onProgress?.({ stage: "submitting", step: "selectImageModel", message: `正在核对${label}图片模型…` });
    await selectComposerModel(page, model, signal, "image");
    onProgress?.({ stage: "submitting", step: "imageRatio", message: `正在核对${label}图片比例…` });
    if ((await readDoubaoComposerState(page, true)).ratio !== ratio) {
      await trySelectDoubaoVideoRatioAndDuration(page, ratio, undefined, undefined, signal, true);
    }
    onProgress?.({ stage: "submitting", step: "imageDraft", message: `正在核对${label}图片提示词与附件…` });
    await prepareComposerDraft(page, prompt, signal);
    await checkComposerAttachments(page, refs, signal);
    const state = await readDoubaoComposerState(page, true);
    if (state.mode !== "image" || !state.model || videoModelKey(state.model) !== videoModelKey(model) || state.ratio !== ratio) {
      throw new Error(`${label}图片模型或比例未确认，未提交任务`);
    }
    console.info("[图片发送前已核对]", platform, state.model, state.ratio);
    signal?.throwIfAborted();
    onProgress?.({ stage: "submitting", percent: 26, step: "sending", message: `正在发送${label}生图请求` });
    if (params.attemptState) params.attemptState.sent = true;
    const sent = await page.js<boolean>(String.raw`(() => {
      const creation = location.pathname === '/chat/create-image';
      if (location.origin !== ${JSON.stringify(origin)} || (!creation && (${platform === "dola"} || !/^\/chat\/?$/.test(location.pathname)))
        || document.querySelector('[data-testid=send_message],[role=dialog],[aria-modal=true]')) return false;
      const input = ${composerPickExpr};
      const root = input?.closest('[data-testid=chat_input],form');
      const button = root?.querySelector('[data-testid=chat_input_send_button]:not([disabled],[aria-disabled=true])');
      if (creation && !root?.querySelector('[data-testid=creation-skill-switch-tab-image][aria-selected=true]')) return false;
      if (!button || ${composerAttachments}(root,${JSON.stringify(attachmentNames(refs))},true) !== 'ready') return false;
      const norm = text => text.replace(/\s+/g,'');
      if (norm(${composerDraftText}(input)) !== norm(${JSON.stringify(prompt)})) return false;
      const r = button.getBoundingClientRect();
      if (!button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))) return false;
      button.click();
      return true;
    })()`);
    if (!sent) {
      if (params.attemptState) params.attemptState.sent = false;
      throw new Error(`${label}生图发送按钮或原会话未确认，未提交任务`);
    }
  }, signal);
}

// 旧的独立生图流可能没有可复查的对话，也不会走网页下载时的水印设置。
// 从新会话提交一次，拿到正式消息锚点后，首次取回和复查走同一条网页原件下载路径。
async function runDoubaoImageOnPage(
  page: MuseCdpClient, account: DoubaoAccountRecord, params: DoubaoGenerateImageParams, refs: MaterializedRef[], downloadDir: string,
): Promise<DoubaoGeneratedAsset[]> {
  const { signal, onProgress } = params;
  const { origin } = platformMeta("doubao");
  const { prompt, count, ratio } = imageRequest(params);
  onProgress?.({ stage: "submitting", percent: 12, message: "正在打开豆包图片生成页面…" });
  // 首页有时只有技能标签，没有模型栏。仅在上传、输入前切换到官方 AI 创作页。
  await waitForPlatformReady(page, "doubao", false, 180000, signal);
  onProgress?.({ stage: "submitting", step: "imageMode", message: "正在确认豆包图片模式…" });
  const ready = await withForeground(page, async () => {
    await activateComposer(page, signal, 4000);
    if (!await trySelectComposerSkill(page, "image", signal)) return false;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const state = await readDoubaoComposerState(page, true);
      if (state.mode === "image" && state.model && state.ratio) return true;
      await sleep(200, signal);
    }
    return false;
  }, signal);
  if (!ready) {
    onProgress?.({ stage: "submitting", step: "retryImageMode", message: "正在打开豆包 AI 创作页…" });
    if (!await enterCreationPage(page, "doubao", "image", signal)) throw new Error("豆包图片模型未确认，未提交任务");
  }
  if (refs.length) {
    onProgress?.({ stage: "preparing", step: "upload", percent: 20, message: "正在上传豆包参考图…" });
    await attachFilesToComposer(page, refs, signal);
  }
  await sendImageOnPage(page, "doubao", params, refs, prompt, ratio);
  const turn: DoubaoImageTurn = { origin, thread: "", promptHash: imagePromptHash(prompt), prompt };
  onProgress?.({ stage: "submitting", step: "awaitingReceipt", message: "正在核对豆包图片任务回执…" });
  const sentAt = Date.now();
  while (true) {
    signal?.throwIfAborted();
    if (!page.isOpen) throw new Error("豆包页面连接已断开，未取得完整生成结果");
    await sleep(400, signal);
    const snapshot = await inspectDoubaoImageTurn(page, turn);
    if (snapshot) {
      for (const reply of snapshot.replies) {
        if (!reply.cards.length) {
          if (quotaTextPattern.test(reply.text)) throw new Error("豆包账号图片额度不足");
          if (rateLimitTextPattern.test(reply.text)) throw new Error("豆包提示访问频繁，请稍后再试");
          if (captchaTextPattern.test(reply.text)) throw new Error("豆包要求人工验证");
          if (/生成失败|无法生成|不能生成|暂不支持|涉及违规|违反.{0,8}(?:规定|政策)|failed to generate|cannot generate/i.test(reply.text)) {
            throw new Error("豆包平台拒绝图片生成");
          }
        }
      }
    }
    if (!snapshot?.thread || !snapshot.anchor.startsWith("message:") || snapshot.thread.startsWith("local_") || snapshot.anchor.startsWith("message:local_")) {
      if (Date.now() - sentAt >= 90000) throw new Error("豆包未确认本轮消息，未重复提交");
      continue;
    }
    const receipt = doubaoImageReceipt.parse({
      browserResult: "doubaoImage", platform: "doubao", accountId: account.id, thread: snapshot.thread,
      anchor: snapshot.anchor, promptHash: turn.promptHash, ratio, size: null, count,
      referenceHashes: refs.map(ref => ref.sha256), referenceImages: referenceFingerprints(refs),
    });
    await params.saveReceipt?.(receipt);
    onProgress?.({ stage: "generating", step: "sent", message: "豆包已接收本轮生图请求" });
    return recoverDoubaoImageTask(page, receipt, downloadDir, signal, onProgress);
  }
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

async function readDoubaoComposerState(page: MuseCdpClient, imageMode = false): Promise<{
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
          const comp = input.closest('[data-testid=chat_input],form');
          if (!comp) return { mode: 'chat' };
          const tab = [...comp.querySelectorAll('[data-testid^=creation-skill-switch-tab-][aria-selected=true]')].find(visible);
          const activeTab = tab?.getAttribute('data-testid');
          const buttons = [...comp.querySelectorAll('button,[role=button]')].filter(n => visible(n) && !n.closest('[contenteditable=true],[data-testid=attachment_area]'));
          const settings = buttons.filter(n => n.hasAttribute('data-creation-params-panel-id'));
          const nearTexts = buttons.filter(n => n.getAttribute('aria-haspopup') === 'menu' || n.hasAttribute('data-creation-params-panel-id'))
            .map(n => norm(n.innerText || n.getAttribute('aria-label')));
          const modelRaw = nearTexts.map(s => s.match(/(?:Dreamina\\s*)?${imageMode ? "Seedream" : "Seedance"}\\s*\\d+(?:\\.\\d+)?(?:\\s*(?:Mini|Fast|Flash|Pro|Lite))?/i)?.[0]).find(Boolean) || '';
          const model = modelRaw ? modelRaw.replace(/^(?:模型|Model)[:：]?\\s*/, '').trim() : undefined;
          let ratio;
          let resolution;
          let duration;
          for (const raw of settings.map(n => norm(n.innerText))) {
            if (!ratio && /自动|auto/i.test(raw)) ratio = 'auto';
            if (!ratio) {
              const rm = raw.replace(/\uFF1A/g, ':').replace(/\\s*:\\s*/g, ':').match(/(?:^|[^0-9])(\\d+:\\d+)(?:$|[^0-9])/);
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
          if (location.pathname === '/chat/create-image' || location.hostname === 'www.dola.com') {
            const mode = activeTab === 'creation-skill-switch-tab-video' ? 'video' : activeTab === 'creation-skill-switch-tab-image' ? 'image' : 'chat';
            return { mode, model, ratio, resolution, duration };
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
  await activateComposer(page, signal, 5000).catch(() => false);

  // 技能标签先于模型及参数栏出现，尤其是首次打开的账号。仅标签就绪不代表可选参。
  const waitVideoControlsMounted = async () => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const state = await readDoubaoComposerState(page);
      if (state.mode === "video" && state.model && state.ratio && state.duration) return true;
      await sleep(200, signal);
    }
    return false;
  };

  if ((await readDoubaoComposerState(page)).mode === "video") return waitVideoControlsMounted();

  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    // 优先直接 DOM 点击精确的 skill_bar_button_17（排除工作台 work-home-scene-suggestions 推荐 tab，该按钮不会拉起视频模型栏）
    const probe = await page
      .js<{ clicked: boolean; workbenchOnly: boolean }>(
        `(() => {
          const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
          const norm = s => (s || '').replace(/\\s+/g, ' ').trim();
          const exact = [...document.querySelectorAll('[data-testid=skill_bar_button_17]')].find(visible);
          const fallback = [...document.querySelectorAll('[data-testid^=skill_bar_button_],[data-testid=chat_input] button,[data-testid=chat_input] [role=button],[role=menuitem]')].find(n =>
            visible(n) && !n.closest('[data-testid=work-home-scene-suggestions]') && /^(?:AI\\s*)?(?:视频生成|生成视频)$/i.test(norm(n.innerText || n.getAttribute('aria-label'))),
          );
          const target = exact || fallback;
          if (!target) {
            const hasWorkbench = Boolean(document.querySelector('[data-testid=work-home-scene-suggestions]'))
              && Boolean([...document.querySelectorAll('[data-testid=skill-item-create_action_node_task]')].find(visible));
            return { clicked: false, workbenchOnly: hasWorkbench };
          }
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
          return { clicked: true, workbenchOnly: false };
        })()`,
      )
      .catch(() => ({ clicked: false, workbenchOnly: false }));

    if (probe.clicked) return waitVideoControlsMounted();
    // 新版工作台首页仅有场景推荐按钮与侧栏「AI 创作」入口，立即退出转由 enterCreationPage 通过 SPA 进入创作页。
    if (probe.workbenchOnly) return false;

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
      await sleep(300, signal);
      const clickedItem = await page
        .js<boolean>(
          `(() => {
            const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
            const item = [...document.querySelectorAll('[role=menuitem],[role=option],button,[role=button]')].find(n =>
              visible(n) && !n.closest('[data-testid=work-home-scene-suggestions]') && /^(?:AI\\s*)?(?:视频生成|生成视频)$/i.test((n.innerText || '').replace(/\\s+/g, ' ').trim()),
            );
            if (!item) return false;
            item.click();
            return true;
          })()`,
        )
        .catch(() => false);
      if (clickedItem) return waitVideoControlsMounted();
    }
    await sleep(300, signal);
  }
  return false;
}

async function selectComposerModel(page: MuseCdpClient, model: string, signal?: AbortSignal, kind: "image" | "video" = "video"): Promise<void> {
  const family = kind === "image" ? "Seedream" : "Seedance";
  const label = kind === "image" ? "图片" : "视频";
  const current = await readDoubaoComposerState(page, kind === "image");
  if (current.model && videoModelKey(current.model) === videoModelKey(model)) return;

  // 等待「模型」按钮挂载完成
  const openModelMenu = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      signal?.throwIfAborted();
      const alreadyOpen = await page
        .js<boolean>(
          `(() => [...document.querySelectorAll('[role=menu],[role=listbox]')].some(m => {
            try { return m.getBoundingClientRect().width > 0 && /${family}/i.test(m.innerText || ''); } catch { return false; }
          }))()`,
        )
        .catch(() => false);
      if (alreadyOpen) return true;

      await page
        .js<boolean>(
          `(() => {
            const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
            const comp = ${composerPickExpr}?.closest('[data-testid=chat_input],form');
            if (!comp) return false;
            const target = [...comp.querySelectorAll('button[aria-haspopup=menu],[role=button][aria-haspopup=menu]')].find(n =>
              visible(n) && /${family}/i.test((n.innerText || n.getAttribute('aria-label') || '').trim()),
            );
            if (!target) return false;
            target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
            target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            target.click();
            return true;
          })()`,
        )
        .catch(() => false);
      for (let w = 0; w < 7; w++) {
        await sleep(100, signal);
        const opened = await page.js<boolean>(
          `(() => [...document.querySelectorAll('[role=menu],[role=listbox]')].some(m => {
            try { return m.getBoundingClientRect().width > 0 && /${family}/i.test(m.innerText || ''); } catch { return false; }
          }))()`,
        ).catch(() => false);
        if (opened) return true;
      }
    }
    return false;
  };

  if (!(await openModelMenu())) throw new Error(`${label}模型菜单未确认`);
  const picked = await page
    .js<string>(
      `(() => {
        const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
        const menu = [...document.querySelectorAll('[role=menu],[role=listbox]')].find(m => vis(m) && /${family}/i.test(m.innerText || ''));
        if (!menu) return null;
        const rawItems = [...menu.querySelectorAll('[role=menuitem],[role=option],[data-radix-collection-item]')].filter(vis);
        const parsed = rawItems.map(el => {
          const rawText = el.innerText || '';
          const firstLine = rawText.split(/\\r?\\n/).map(s => s.trim()).filter(Boolean)[0] || '';
          const locked = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true' || /升级|开通会员|VIP/.test(rawText));
          return { el, name: firstLine, norm: firstLine.replace(/\\s+/g, '').toLowerCase(), locked };
        }).filter(x => x.name);

        const item = parsed.find(x => x.norm.replace(/^dreamina/, '') === ${JSON.stringify(videoModelKey(model))});
        if (!item) return 'missing';
        if (item.locked) return 'locked';
        item.el.click();
        return 'picked';
      })()`,
    );
  if (picked === "locked") throw new Error(`${label}模型需要开通订阅`);
  if (picked !== "picked") throw new Error(`${label}模型未确认`);
  // 切换模型会异步重建参数按钮，不能拿上一模型的摘要作核验。
  for (let i = 0; i < 80; i++) {
    await sleep(150, signal);
    const state = await readDoubaoComposerState(page, kind === "image");
    if (state.mode === kind && videoModelKey(state.model ?? "") === videoModelKey(model)
      && state.ratio && (kind === "image" || state.duration)) return;
  }
  throw new Error(`${label}模型或参数未确认，未提交任务`);
}

function videoModelKey(model: string) {
  return model.replace(/\s+/g, "").toLowerCase().replace(/^dreamina/, "");
}

/** 探测当前账号的视频模型菜单：同时返回模型解锁状态与是否出现会员「升级」标记。 */
async function inspectDoubaoVideoModels(page: MuseCdpClient, signal?: AbortSignal): Promise<{ known: boolean; subscribed: boolean; models: { name: string; locked: boolean }[] } | null> {
  const result = await page.js<{ known: boolean; subscribed: boolean; models: { name: string; locked: boolean }[] } | null>(`(() => {
    const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
    const open = [...document.querySelectorAll('[role=menu],[role=listbox],[data-testid="model-menu-v4"]')].some(m => vis(m) && /Seedance/i.test(m.innerText || ''));
    if (!open) {
      const comp = document.querySelector('[data-testid="chat_input"]') || document;
      const target =
        [...comp.querySelectorAll('[data-testid="chat_input_action_model"], button, [role=button]')].find(n => vis(n) && (n.matches('[data-testid="chat_input_action_model"]') || /模型|Seedance|即梦/i.test((n.innerText || n.getAttribute('aria-label') || '').trim())));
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
    const menu = [...document.querySelectorAll('[role=menu],[role=listbox],[data-testid="model-menu-v4"]')].find(m => vis(m) && /Seedance/i.test(m.innerText || ''));
    if (!menu) return null;
    const models = [...menu.querySelectorAll('[role=menuitem],[role=option],[data-radix-collection-item],[class*="model-item"]')].filter(vis).map(el => {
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
  imageMode = false,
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
          // 滑块的 aria 数值是从 0 开始的索引，实际秒数上下限位于轨道的兄弟节点。
          const sectionText = panelText;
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
      for (let i = 0; i < 12; i++) {
        await sleep(80, signal);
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
    await sleep(100, signal);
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
    if (res) await sleep(120, signal);
    return res;
  };

  const applyAllOnce = async () => {
    try {
      // 1. 选择画面比例（如 16:9）
      if (normRatio) {
        if (await openPanelFor("ratio")) {
          await selectInVisiblePanel(
            `(txt) => txt.replace(/\\s+/g, '').replace(/：/g, ':') === ${JSON.stringify(normRatio === "auto" ? "自动" : normRatio)}`,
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
                const diff = Math.abs(state.currentSec - clamped);
                const key = state.currentSec > clamped ? "ArrowLeft" : "ArrowRight";
                const vk = key === "ArrowLeft" ? 37 : 39;
                const burst = diff > 3 ? Math.min(4, diff - 1) : 1;
                await page
                  .js<boolean>(
                    `(() => {
                      const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
                      const s = [...document.querySelectorAll('[data-creation-params-panel-id][role=menu] [role=slider],[role=menu] [role=slider],[role=slider]')].find(visible);
                      if (!s) return false;
                      s.focus();
                      for (let k = 0; k < ${burst}; k++) {
                        s.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, code: ${JSON.stringify(key)}, keyCode: ${vk}, which: ${vk}, bubbles: true, cancelable: true }));
                      }
                      return true;
                    })()`,
                  )
                  .catch(() => false);
                await sleep(30, signal);
                const afterJs = await readPanel();
                if (afterJs && afterJs.currentSec !== state.currentSec) {
                  if (afterJs.currentSec === clamped) break;
                  continue;
                }
                await pressCdpKey(page, key).catch(() => {});
                await sleep(40, signal);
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
    const ui = await readDoubaoComposerState(page, imageMode);
    const ratioOk = !normRatio || ui.ratio === normRatio;
    const resOk = !normResolution || ui.resolution === normResolution;
    const durOk = !targetDuration || ui.duration === targetDuration;
    if (ratioOk && resOk && durOk) return;
    await sleep(500, signal);
  }
  throw new Error(imageMode ? "图片比例未确认，未提交任务" : "视频参数未确认");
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
            skillBar: [...document.querySelectorAll('[data-testid^=skill_bar_button_],[data-testid=work-home-scene-suggestions] button')].filter(visible).length,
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

    await sleep(200, signal);
  }
  const finalState = await readState();
  return finalState.skillBar > 0 || Boolean(finalState.chip) || finalState.fileInputs > 0;
}

let composerScopeSeq = 0;

/** 标记当前活动 composer 根节点，供上传入口与附件状态检查绑定到同一个 composer。 */
async function markActiveComposer(page: MuseCdpClient): Promise<{ scope: string; ok: boolean }> {
  const scope = `vc${++composerScopeSeq}`;
  const result = await page.js<{ anchored: boolean }>(`(() => {
    document.querySelectorAll('[data-db-video-composer]').forEach(n => { try { n.removeAttribute('data-db-video-composer'); } catch {} });
    const editor = ${composerPickExpr};
    if (!editor || !editor.isConnected) return { anchored: false };
    let root = editor.closest('[data-testid=chat_input],form');
    if (!root) {
      let node = editor.parentElement;
      for (let i = 0; i < 6 && node; i++) {
        if (node.querySelector('input[type=file],[data-testid=upload_file_button]') || /chat_input|input_box|composer/i.test(node.getAttribute('data-testid') || '')) { root = node; break; }
        node = node.parentElement;
      }
    }
    if (!root) root = editor.parentElement;
    if (!root) return { anchored: false };
    root.setAttribute('data-db-video-composer', ${JSON.stringify(scope)});
    return { anchored: true };
  })()`).catch(() => ({ anchored: false }));
  return { scope, ok: Boolean(result?.anchored) };
}

/**
 * 取 composer 的上传入口。
 *
 * 视频/图片技能模式下页面会渲染 `input[data-testid=upload-file-input]`（accept 含图片与视频），
 * 优先用它；否则退回任意 `input[type=file]`。返回前会先激活 composer。
 * bindToComposer 为 true 时（视频任务）只接受当前活动 composer 内的入口，或页面根部唯一且不属于其它表单/弹窗的入口。
 */
async function waitForComposerFileInput(
  page: MuseCdpClient,
  signal?: AbortSignal,
  timeoutMs = 20000,
  options: { bindToComposer?: boolean; onStage?: (stage: string) => void } = {},
): Promise<number[]> {
  let stage = "inputMissing";
  const report = (next: string) => {
    if (next === stage) return;
    stage = next;
    options.onStage?.(next);
  };
  const queryBoundInputs = async (): Promise<number[]> => {
    const marked = await markActiveComposer(page);
    if (!marked.ok) {
      report("editorMissing");
      return [];
    }
    const doc = (await page.send("DOM.getDocument")) as { root?: { nodeId?: number } };
    const rootId = doc.root?.nodeId;
    if (!rootId) return [];
    const scopeSel = `[data-db-video-composer="${marked.scope}"]`;
    for (const selector of [
      `${scopeSel} input[type=file][data-testid=upload-file-input]`,
      `${scopeSel} input[type=file]`,
    ]) {
      const queried = (await page.send("DOM.querySelectorAll", { nodeId: rootId, selector }).catch(() => ({}))) as { nodeIds?: number[] };
      if (queried.nodeIds?.length) {
        report("inputLocated");
        return queried.nodeIds;
      }
    }
    // 上传入口可能挂在 composer 外的页面根部；仅接受唯一且不属于其它表单/弹窗/侧栏的候选，避免绑到别的上传控件。
    const token = `fi${++composerScopeSeq}`;
    const tagged = await page.js<{ count: number; token: string }>(`(() => {
      document.querySelectorAll('[data-db-video-file-input]').forEach(n => { try { n.removeAttribute('data-db-video-file-input'); } catch {} });
      const safe = [...document.querySelectorAll('input[type=file]')].filter(i => {
        if (i.disabled) return false;
        if (i.closest('aside,nav,header,[role=dialog],[aria-modal=true],dialog[open],[data-testid*=attachment i]')) return false;
        const area = i.closest('form,[data-testid=chat_input]');
        if (area && area.getAttribute('data-db-video-composer') !== ${JSON.stringify(marked.scope)}) return false;
        return true;
      });
      if (safe.length !== 1) return { count: safe.length, token: '' };
      safe[0].setAttribute('data-db-video-file-input', ${JSON.stringify(token)});
      return { count: 1, token: ${JSON.stringify(token)} };
    })()`).catch(() => ({ count: 0, token: "" }));
    if (tagged?.count === 1 && tagged.token) {
      const queried = (await page.send("DOM.querySelectorAll", { nodeId: rootId, selector: `[data-db-video-file-input="${tagged.token}"]` }).catch(() => ({}))) as { nodeIds?: number[] };
      if (queried.nodeIds?.length) {
        report("inputLocated");
        return queried.nodeIds;
      }
    }
    report(tagged && tagged.count > 1 ? "inputAmbiguous" : "inputMissing");
    return [];
  };
  const queryInputs = async (): Promise<number[]> => {
    if (options.bindToComposer) return queryBoundInputs();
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
            const search = ${options.bindToComposer ? "document.querySelector('[data-db-video-composer]')" : "document"};
            if (!search) return null;
            const btn = [...search.querySelectorAll('[data-testid=upload_file_button],button[aria-label*="upload" i],button[aria-label*="attach" i],button[aria-label*="上传"],[role=menuitem]')].find(n => visible(n) && (n.getAttribute('role') !== 'menuitem' || /upload|attach|上传/i.test(n.innerText)));
            if (!btn) return null;
            try { btn.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch {}
            const r = btn.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
        )
        .catch(() => null);
      if (pt) {
        await clickCdpPoint(page, pt, signal).catch(() => {});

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
          const rawUrl = typeof input === 'string' ? input : (input instanceof URL ? input.href : (input && input.url) || '');
          const u = rewriteIfDeadVod(rawUrl);
          if (/ApplyImageUpload/i.test(u)) {
            const p = origFetch.apply(this, arguments);
            p.then(res => res.clone().json().then(j => {
              const hosts = [
                ...(j?.Result?.UploadAddress?.UploadHosts || []),
                ...(j?.Result?.FallbackUploadAddress?.UploadHosts || []),
              ].filter(h => typeof h === 'string' && /snssdk\\.com$/i.test(h));
              for (const h of hosts) {
                if (!wd.healthyHosts.includes(h)) wd.healthyHosts.push(h);
              }
            }).catch(() => {})).catch(() => {});
            return p;
          }
          if (/CommitImageUpload/i.test(u)) {
            const p = origFetch.apply(this, arguments);
            p.then(res => { if (res.ok) wd.commits += 1; }).catch(() => {});
            return p;
          }
          if (!isTosUpload(u)) return origFetch.apply(this, arguments);
          const nextInput = u !== rawUrl ? (typeof input === 'string' ? u : new Request(u, input)) : input;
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

const videoAttachmentAreaSelector = '[data-testid=attachment_area],[class*="attachment-list"],[class*="attachmentList"],[data-testid*="attachment-area"],[class*="attachment_area"],[class*="attachment-preview"],[class*="attachmentPreview"],[class*="upload-list"],[class*="uploadList"]';
const videoAttachmentCardSelector = '[data-testid=attachment-image-card],[data-kind=image],[data-kind=video],[data-kind=file],[data-kind=attachment],[class*="attachment-card"],[class*="attachmentCard"],[class*="attachment-item"],[class*="attachmentItem"],[class*="file-item"],[class*="fileItem"],[class*="image-preview"],[class*="imagePreview"]';

// 上传、重试判断和点击前复核使用同一个输入区范围。新版图片卡本身就是 role=button。
const composerAttachments = String.raw`((root, expected, final) => {
  if (!root?.isConnected) return 'editorMissing';
  const visible = n => n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden' && !n.closest('[hidden],[aria-hidden=true]');
  const area = [...root.querySelectorAll('[data-testid=attachment_area]')].find(visible)
    || [...root.querySelectorAll(${JSON.stringify(videoAttachmentAreaSelector)})].find(visible) || root;
  const specific = [...area.querySelectorAll('[data-testid=attachment-image-card],[data-kind=image],[data-kind=video],[data-kind=file]')].filter(visible);
  const found = specific.length ? specific : [...area.querySelectorAll(${JSON.stringify(videoAttachmentCardSelector)})].filter(visible);
  const cards = found.filter(c => !c.closest('aside,nav,header,[role=dialog]') && !found.some(parent => parent !== c && parent.contains(c)));
  const alerts = [...root.querySelectorAll('[role=alert],[data-testid*=error]')].filter(visible).map(n => n.innerText).join(' ');
  if (/上传失败|不支持.*格式|超出限制|文件过大|upload failed|unsupported file/i.test(alerts)) return 'uploadRejected';
  if (cards.length !== expected.length) return 'uploadCount';
  const busy = '[role=progressbar],[aria-busy=true],[class*=uploading],[class*=loading-mask],[class*=thumb-loading]';
  const send = root.querySelector('[data-testid=chat_input_send_button]');
  for (const [index, card] of cards.entries()) {
    if (/失败|重试|上传错误|不支持|过大|failed|unsupported/i.test(card.innerText || '') ||
        [...card.querySelectorAll('[data-testid*=retry],[data-testid*=error],[class*=error],[class*=fail]')].some(visible)) return 'uploadRejected';
    const name = [card.getAttribute('aria-label'),card.title,card.querySelector('img')?.alt,card.innerText].join(' ').match(/ref_\d+_[a-f0-9]+\.\w+/i)?.[0];
    if (name && name !== expected[index]) return 'uploadOrder';
    if (card.matches(busy) || [...card.querySelectorAll(busy)].some(visible) || /上传中|处理中|uploading/i.test(card.innerText || '')) return 'uploadPending';
    const image = card.querySelector('img');
    const decoded = image?.complete && image.naturalWidth > 0 && !/^data:image\/svg/i.test(image.currentSrc || image.src);
    // Dola 的 SVG 也可解码。必须另外看到对应文件名，并在草稿完成后验证发送控件。
    if (!decoded && !(name && (card.dataset.status === 'success' || (!final || (send && !send.disabled && send.getAttribute('aria-disabled') !== 'true'))))) return 'uploadPending';
  }
  return 'ready';
})`;

function attachmentNames(refs: MaterializedRef[]) {
  return refs.map(ref => ref.filePath.split(/[\\/]/).pop()!);
}

async function checkComposerAttachments(page: MuseCdpClient, refs: MaterializedRef[], signal?: AbortSignal, final = true) {
  const started = Date.now();
  const deadline = started + (final ? 6000 : 60000);
  // 已识别到正确数量的附件仍在上传时允许继续等待，不重传或重复提交。
  const pendingDeadline = !final ? started + 180000 : deadline;
  let stable = 0;
  let status = "editorMissing";
  do {
    signal?.throwIfAborted();
    const marked = await markActiveComposer(page);
    status = marked.ok ? await page.js<string>(`${composerAttachments}(document.querySelector('[data-db-video-composer="${marked.scope}"]'),${JSON.stringify(attachmentNames(refs))},${final})`, { timeoutMs: 5000 }) : "editorMissing";
    if (status === "ready") {
      if (++stable >= (final ? 1 : 2)) return;
    } else stable = 0;
    if (status === "uploadRejected" || status === "uploadOrder") break;
    await sleep(200, signal);
  } while (Date.now() < (status === "uploadPending" || stable > 0 ? pendingDeadline : deadline));
  console.warn("[参考图上传]", status, refs.length, Date.now() - started);
  if (status === "uploadCount") throw new Error("参考图附件数量不符，未提交任务");
  if (status === "uploadOrder") throw new Error("参考图附件顺序未确认，未提交任务");
  if (status === "uploadRejected") throw new Error("参考图上传失败，未提交任务");
  if (status === "editorMissing") throw new Error("附件上传输入框未找到，未提交任务");
  throw new Error("仍有附件上传中，未提交任务");
}

async function attachFilesToComposer(page: MuseCdpClient, refs: MaterializedRef[], signal?: AbortSignal) {
  if (!refs.length) return;
  // 关键：挂载 TOS 上传加速看门狗，把黑洞节点 tos-*.bytedancevod.com 改写至健康的 *.snssdk.com，避免上传卡死 2~3 分钟。
  await installDoubaoUploadWatchdog(page);
  // 按输入顺序一次只追加一张。移除并追加会改变首尾帧含义，失败时保留原顺序并停止。
  await checkComposerAttachments(page, [], signal);
  for (let i = 0; i < refs.length; i++) {
    await withForeground(page, async () => {
      const ids = await waitForComposerFileInput(page, signal, 12000, { bindToComposer: true });
      if (ids.length !== 1) throw new Error("参考图上传入口不唯一或未找到，未提交任务");
      signal?.throwIfAborted();
      await page.send("DOM.setFileInputFiles", { files: [refs[i]!.filePath], nodeId: ids[0]! });
    }, signal);
    await checkComposerAttachments(page, refs.slice(0, i + 1), signal, false);
  }
}

// Dola 技能是编辑器里的不可编辑标签，不属于用户草稿。只在克隆上剔除，保留页面编辑器状态。
const composerDraftText = String.raw`(input => {
  if (typeof input.value === 'string') return input.value;
  const copy = input.cloneNode(true);
  copy.querySelectorAll('[contenteditable=false]').forEach(el => {
    if (/^(创意视频|创意图片|创意设计|图片生成|图像生成|生成图片|生成图像|创意图像|图片创作|图片设计|图像创作|create images?|generate images?|creative video|creative image|image generation)$/i.test(el.textContent.trim())) el.remove();
  });
  return (copy.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g,'');
})`;

async function prepareComposerDraft(page: MuseCdpClient, trimmed: string, signal?: AbortSignal): Promise<number> {
  const focusInfo = await page.js<{ ok: boolean; hasFocus: boolean }>(
    `(() => {
      const n = ${composerPickExpr};
      if (!n || ${composerDraftText}(n).trim()) return { ok: false, hasFocus: false };
      n.focus();
      if (n.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(n);
        range.collapse(false);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
      return { ok: true, hasFocus: document.hasFocus() };
    })()`,
  );
  if (!focusInfo?.ok) throw new Error("未找到页面输入框");

  const readDraft = () =>
    page
      .js<string>(
        `(() => {
          const n = ${composerPickExpr};
          if (!n) return '';
          const raw = ${composerDraftText}(n);
          return String(raw).replace(/\\u00a0/g, ' ').trim();
        })()`,
      )
      .catch(() => "");

  const normDraft = (s: string) => s.replace(/\s+/g, "");
  const waitDraftMatch = async (maxMs: number) => {
    const end = Date.now() + maxMs;
    while (true) {
      const text = await readDraft();
      if (normDraft(text) === normDraft(trimmed)) return normDraft(text).length;
      if (Date.now() >= end) return 0;
      await sleep(60, signal);
    }
  };

  // 离屏无焦点窗口下（hasFocus=false）Input.insertText 常被 ProseMirror 忽略，直接走 execCommand('insertText') 省去无效等待。
  if (focusInfo.hasFocus) {
    await page.send("Input.insertText", { text: trimmed });
    const matchedLen = await waitDraftMatch(300);
    if (matchedLen) return matchedLen;
  }

  await page
    .js(
      `(() => {
        const n = ${composerPickExpr};
        if (!n || ${composerDraftText}(n).trim()) return false;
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
          if (n.querySelector('[contenteditable=false]')) return false;
          n.textContent = ${JSON.stringify(trimmed)};
        }
        n.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: ${JSON.stringify(trimmed)} }));
        n.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`,
    )
    .catch(() => {});

  const beforeDraftLen = await waitDraftMatch(600);
  if (!beforeDraftLen) throw new Error("输入框草稿未确认，未提交任务");
  return beforeDraftLen;
}

type PageReplyMessage = { downloads?: number; id: string; role: "user" | "assistant" | "unknown"; text: string };
type PageReplySnapshot = { url: string; messages: PageReplyMessage[]; error?: string };
function normalizePageReplyText(text: string): string {
  return text
    .replace(/\u00a0/g, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean)
    .join("\n");
}

function sameTurn(rendered: string, prompt: string, ratio: string): boolean {
  const clean = (text: string) => normalizePageReplyText(text)
    .replace(/\s+/g, "")
    .replace(/[。！？!?.,，]+$/, "");
  const left = clean(rendered);
  const right = clean(prompt);
  if (!left || !right) return false;
  if (left === right) return true;
  // Dola 技能模式会把已选技能标签作为前缀渲染到用户消息正文里（可能带冒号或空格）。
  const body = left.replace(/^(?:创意图片|创意设计|图片生成|图像生成|生成图片|生成图像|创意图像|图片创作|图片设计|图像创作|createimages?|generateimages?|创意视频|视频生成|生成视频|creativevideo|creativeimage|imagegeneration)(?:：|:)?/i, "");
  return body === right || (ratio !== "auto" && (body === `${right}，${ratio}` || body === `${right},${ratio}`));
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
      let downloads = 0;
      if (location.hostname.endsWith('dola.com') && entry.role === 'assistant') {
        const nodes = window.__dolaResultNodes ||= new Map();
        nodes.set(entry.id, entry.node);
        downloads = ${resultControls}(entry.node).length;
      }
      result.messages.push({ id: entry.id, role: entry.role, text, downloads });
    }
  } catch { result.error = 'message-snapshot-unavailable'; }
  return result;
})()`;

// Dola 2.1 的普通聊天技能不提供模型和参数；AI 创作工作台的两个标签共用同一路径。
async function enterCreationPage(page: MuseCdpClient, platform: DoubaoPlatform, kind: "image" | "video", signal?: AbortSignal) {
  const { origin } = platformMeta(platform);
  // 若当前已在同源页面且不在创作页，先尝试点击侧栏「AI 创作」入口做 SPA 路由切换，避免整页重载损失 10s+。
  const currentLoc = await page.js<{ origin: string; pathname: string }>("({ origin: location.origin, pathname: location.pathname })", { timeoutMs: 4000 }).catch(() => null);
  let onCreatePage = currentLoc?.origin === origin && currentLoc?.pathname === "/chat/create-image";
  let usedSpa = false;
  if (!onCreatePage && currentLoc?.origin === origin) {
    // 侧栏「AI 创作」外层是 DIV，真实路由链接在内部的 <A href="/chat/create-image">，须点击内部链接才能触发无刷新 SPA 切换。
    let clickedSpa = false;
    const findEntryDeadline = Date.now() + 2500;
    while (Date.now() < findEntryDeadline) {
      clickedSpa = await page.js<boolean>(`(() => {
        const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden'; } catch { return false; } };
        const entry = [...document.querySelectorAll('[data-testid=skill-item-create_action_node_task]')].find(vis);
        if (!entry) return false;
        const target = entry.querySelector('a,button,[role=button]') || entry;
        target.click();
        return true;
      })()`, { timeoutMs: 3000 }).catch(() => false);
      if (clickedSpa) break;
      await sleep(200, signal);
    }
    if (clickedSpa) {
      const spaDeadline = Date.now() + 4000;
      while (Date.now() < spaDeadline) {
        await sleep(150, signal);
        const path = await page.js<string>("location.pathname", { timeoutMs: 3000 }).catch(() => "");
        if (path === "/chat/create-image") {
          onCreatePage = true;
          usedSpa = true;
          break;
        }
      }
    }
  }
  if (!onCreatePage) {
    await withForeground(page, () => navigateWithRetry(page, origin + "/chat/create-image", signal, 2, 60000), signal);
  }
  await waitForPlatformReady(page, platform, false, 180000, signal);
  return withForeground(page, async () => {
    const startedAt = Date.now();
    const deadline = startedAt + 60000;
    let lastSwitchAt = 0;
    let lastFocusAt = 0;
    let retriedReload = false;
    let lastTab = "missing";
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      // 若 SPA 切换后 15 秒仍未挂载创作页标签与模型栏（常见于冷启动异步 chunk 卡住），执行一次整页加载兜底。
      if (usedSpa && !retriedReload && Date.now() - startedAt >= 15000) {
        retriedReload = true;
        console.warn("[创作页] SPA 切换未就绪，执行整页重载兜底", platform, kind, lastTab);
        await navigateWithRetry(page, origin + "/chat/create-image", signal, 2, 60000).catch(() => {});
        await waitForPlatformReady(page, platform, false, 30000, signal).catch(() => {});
        lastFocusAt = 0;
        lastSwitchAt = 0;
      }
      const canClickSwitch = Date.now() - lastSwitchAt >= 1200;
      const canFocusEditor = Date.now() - lastFocusAt >= 2000;
      const tab = await page.js<string>(`(() => {
        if (location.origin !== ${JSON.stringify(origin)} || location.pathname !== '/chat/create-image') return 'missing';
        const el = document.querySelector('[data-testid=chat_input] [data-testid=creation-skill-switch-tab-${kind}]');
        if (!el?.getClientRects().length || el.disabled || el.getAttribute('aria-disabled') === 'true') {
          if (${canFocusEditor}) {
            const ed = document.querySelector('[data-testid=chat_input] [contenteditable=true],[data-testid=chat_input] textarea');
            if (ed && ed.getClientRects().length) { try { ed.focus(); ed.click(); } catch {} return 'focused'; }
          }
          return 'missing';
        }
        if (el.getAttribute('aria-selected') === 'true') return 'active';
        if (${canClickSwitch} && el.getAttribute('aria-selected') === 'false') {
          el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
          el.click();
          return 'switched';
        }
        return 'waiting';
      })()`).catch(() => "missing");
      lastTab = tab;
      if (tab === "focused") lastFocusAt = Date.now();
      if (tab === "switched") lastSwitchAt = Date.now();
      if (tab === "active") {
        const state = await readDoubaoComposerState(page, kind === "image");
        if (state.mode === kind && state.model && state.ratio && (kind === "image" || state.duration)) return true;
      }
      await sleep(200, signal);
    }
    const diagState = await readDoubaoComposerState(page, kind === "image").catch(() => null);
    const diagPath = await page.js<string>("location.pathname", { timeoutMs: 2000 }).catch(() => "");
    console.warn("[创作页] 进入超时", platform, kind, JSON.stringify({ path: diagPath, lastTab, state: diagState }));
    return false;
  }, signal);
}

const composerSkillState = String.raw`(kind => {
  const visible = el => el && el.getClientRects().length && !el.closest('[hidden],[inert],[aria-hidden=true]') && getComputedStyle(el).visibility !== 'hidden';
  // 菜单在门户中打开时，输入区可能被标为 aria-hidden；仍须从原按钮取得菜单关联。
  // 新版技能面板渲染为独立 region（data-testid=skill-panel-v2），触发按钮可能不带展开属性。
  const skillPanel = [...document.querySelectorAll('[data-testid=skill-panel-v2]')].find(visible);
  const opened = document.querySelector('[data-testid=general-agent-skill-button]:is([data-state=open],[aria-expanded=true])');
  const comp = opened?.closest('[data-testid=chat_input]') || [...document.querySelectorAll('[data-testid=chat_input]')].find(visible);
  const trigger = opened || comp?.querySelector('[data-testid=general-agent-skill-button]');
  const label = el => (el?.innerText || el?.getAttribute('aria-label') || '').trim();
  const pattern = kind === 'video' ? /^(创意视频|视频生成|生成视频|creative video|video generation|create video)/i : /^(创意图片|创意设计|图片生成|图像生成|生成图片|生成图像|创意图像|图片创作|图片设计|图像创作|create images?|generate images?|image generation|creative image)/i;
  const menuOpen = trigger?.getAttribute('data-state') === 'open' || trigger?.getAttribute('aria-expanded') === 'true' || !!skillPanel;
  const chip = [...document.querySelectorAll('[data-testid=skill_input_exit_button]')].find(visible);
  const legacy = [...document.querySelectorAll('[data-testid^=skill_bar_button_]')].filter(visible).find(b =>
    b.dataset.testid === (kind === 'video' ? 'skill_bar_button_17' : 'skill_bar_button_3') || pattern.test(label(b)));
  const agentPresent = !!comp && !!visible(trigger);
  // 仅检查已选技能。草稿、菜单项、推荐和上传文件名都可能包含同样的词。
  const editor = comp?.querySelector('[contenteditable=true],textarea');
  const placeholder = editor?.getAttribute('placeholder') || editor?.getAttribute('data-placeholder') || '';
  const selected = agentPresent && !menuOpen && [...comp.querySelectorAll('button,[role=button],[data-testid*=skill],[class*=chip i],[class*=tag i],span')].some(n =>
    visible(n) && n !== trigger && !trigger.contains(n) && !n.contains(editor) && !n.closest('[role=menu],[role=listbox],[contenteditable=true],[data-testid=attachment_area],[data-radix-popper-content-wrapper]') &&
    label(n).length <= 18 && pattern.test(label(n)));
  const chipActive = !!chip && pattern.test(label(chip));
  const inline = [...(editor?.querySelectorAll('[contenteditable=false] button,[contenteditable=false][role=button]') || [])]
    .filter(n => visible(n) && /^(创意视频|创意图片|创意设计|图片生成|图像生成|生成图片|生成图像|创意图像|图片创作|图片设计|图像创作|create images?|generate images?|creative video|creative image|image generation)$/i.test(label(n)));
  const agentActive = agentPresent && !menuOpen && (inline.length ? inline.length === 1 && pattern.test(label(inline[0])) : selected || chipActive || pattern.test(placeholder));
  const mode = comp?.querySelector('[data-testid=chat_input_action_mode]');
  const active = chipActive || agentActive || (!agentPresent && visible(mode) && pattern.test(label(mode))) ||
    (!agentPresent && (kind === 'video' ? /描述你想要的视频/ : /描述你想要的图片|描述你想生成的图片/).test(placeholder));
  let target = legacy || trigger;
  if (menuOpen) {
    const popup = trigger ? document.getElementById(trigger.getAttribute('aria-controls') || '') : null;
    const menus = [...(popup && visible(popup) ? [popup] : []), ...(skillPanel ? [skillPanel] : []), ...document.querySelectorAll('[role=menu],[data-radix-popper-content-wrapper],[role=listbox]')].filter(visible);
    // 新版技能列表可渲染在独立浮层中，标签与说明分为不同节点，条目不一定是 menuitem。
    const option = 'button,[role=button],[role=menuitem],[role=option],[data-radix-collection-item],[data-skill-panel-action=item]';
    const choices = new Set();
    // 新版技能列表在 chat_input 内部另行渲染，aria-controls 指向的外层菜单可能没有子项。
    for (const root of [...menus, comp].filter(Boolean)) {
      for (const el of root.querySelectorAll(option)) {
        if (!visible(el) || el === trigger || el.contains(trigger) || trigger?.contains(el) || el.closest('aside,nav,header,[data-message-id],[data-testid=attachment_area],[contenteditable=true],[data-testid=chat_input_input]')) continue;
        const text = label(el);
        if (text.length > 120 || !text.split(/\n/).some(line => pattern.test(line.trim()))) continue;
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        choices.add(el);
      }
    }
    const items = [...choices].filter(el => ![...choices].some(child => child !== el && el.contains(child)));
    // 新版技能面板会同时在“常用”和完整分组里重复渲染同一技能，按技能 ID 或标题去重后再判断是否唯一。
    const distinct = new Map();
    for (const el of items) {
      const key = el.getAttribute('data-skill-panel-item-id') || (label(el).split(/\n/)[0] || '').trim();
      if (!distinct.has(key)) distinct.set(key, el);
    }
    target = distinct.size === 1 ? [...distinct.values()][0] : null;
  }
  const state = { active: !!active, agentPresent, agentActive, legacyPresent: !!legacy, menuOpen, action: menuOpen ? 'item' : legacy ? 'legacy' : 'menu',
    diag: { inputs: document.querySelectorAll('[data-testid=chat_input]').length, comp: !!comp, trigger: !!trigger, visible: visible(trigger), rect: target ? (() => { const q = target.getBoundingClientRect(); return [Math.round(q.left), Math.round(q.top), Math.round(q.width), Math.round(q.height)]; })() : null, inline: inline.length, chip: !!chip, editor: !!editor, hit: null, panel: !!skillPanel } };
  if (active || !visible(target) || target.disabled || target.getAttribute('aria-disabled') === 'true') return state;
  const r = target.getBoundingClientRect();
  const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
  if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) {
    target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    state.diag.offscreen = true;
    return state;
  }
  const hit = document.elementFromPoint(x, y);
  if (!hit || !target.contains(hit)) { state.diag.hit = hit ? hit.tagName + (hit.getAttribute('data-testid') || '') : null; return state; }
  return { ...state, point: { x, y } };
})`;

function readComposerSkillUi(page: MuseCdpClient, kind: "image" | "video" = "video") {
  return page.js<{ active: boolean; agentPresent: boolean; agentActive: boolean; legacyPresent: boolean;
    menuOpen: boolean; diag?: Record<string, unknown>; action: "menu" | "item" | "legacy"; point?: { x: number; y: number } }>(`${composerSkillState}(${JSON.stringify(kind)})`, { timeoutMs: 4000 });
}

async function trySelectComposerSkill(page: MuseCdpClient, kind: "image" | "video", signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + 7000;
  let lastAction = "";
  let retryAt = 0;
  let selections = 0;
  let openings = 0;
  let menuSeen = false;
  let lastDiag: unknown = null;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const ui = await readComposerSkillUi(page, kind);
    menuSeen ||= ui.menuOpen;
    lastDiag = ui.diag ?? lastDiag;
    if (ui.active) return true;
    // 新版工作台首页既无经典 skill_bar_button 也无 general-agent-skill-button，直接返回 false 让调用方秒切 AI 创作页。
    if (!ui.legacyPresent && !ui.agentPresent && !ui.menuOpen) {
      const hasWorkbench = await page.js<boolean>(`Boolean(document.querySelector('[data-testid=work-home-scene-suggestions]') && document.querySelector('[data-testid=skill-item-create_action_node_task]'))`, { timeoutMs: 2000 }).catch(() => false);
      if (hasWorkbench) return false;
    }
    if (!ui.point || (Date.now() < retryAt && !(lastAction === "menu" && ui.action === "item"))) {
      await sleep(150, signal);
      continue;
    }
    const { x, y } = ui.point;
    if (ui.action === "menu" ? ++openings > 3 : ++selections > 2) break;
    await clickCdpPoint(page, { x, y }, signal);
    lastAction = ui.action;
    retryAt = Date.now() + 1800;
    await sleep(150, signal);
  }
  const pageInfo = await page.js<Record<string, unknown>>(`(() => {
    const vis = n => { try { return n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden'; } catch { return false; } };
    const editors = [...document.querySelectorAll('[contenteditable=true],textarea,[role=textbox]')];
    return { ready: document.readyState, editors: editors.length, visibleEditors: editors.filter(vis).length,
      chatInputs: document.querySelectorAll('[data-testid=chat_input]').length, skills: document.querySelectorAll('[data-testid=general-agent-skill-button]').length,
      ids: [...new Set([...document.querySelectorAll('[data-testid]')].filter(vis).map(n => n.getAttribute('data-testid')))].filter(x => /chat|input|composer|skill|upload/i.test(x)).slice(0, 24),
      dialogs: [...document.querySelectorAll('[role=dialog],[aria-modal=true]')].filter(vis).length };
  })()`).catch(() => null);
  console.warn("[生成模式]", kind, selections ? "selectionUnconfirmed" : menuSeen ? "itemMissing" : openings ? "menuClosed" : "triggerMissing", JSON.stringify(lastDiag), JSON.stringify(pageInfo));
  return false;
}

// 首次生成和复查共用同一组候选。只重试下载，已成功的卡片不再点击，未出图时继续等待。
function collectDolaImages(
  page: MuseCdpClient, downloadDir: string, request: Pick<DoubaoImageReceipt, "count" | "ratio" | "size" | "referenceImages" | "referenceHashes">,
  signal?: AbortSignal, onProgress?: (progress: ProviderProgress) => void,
) {
  const hashes = new Set<string>(request.referenceHashes);
  const assets = new Map<string, DoubaoGeneratedAsset>();
  const attempts = new Map<string, { count: number; next: number }>();
  let lastReason = "原图下载未完成";
  return async (replies: PageReplyMessage[]) => {
    const candidates = replies.flatMap(reply => {
      if (quotaTextPattern.test(reply.text)) {
        console.warn("[Dola] 图片额度", reply.text.match(/预计.{0,48}恢复/)?.[0] ?? "quota");
        throw new Error("Dola 账号图片额度不足");
      }
      if (rateLimitTextPattern.test(reply.text)) throw new Error("Dola 提示访问频繁，请稍后再试");
      if (captchaTextPattern.test(reply.text)) throw new Error("Dola 要求人工验证");
      if (!reply.downloads && dolaRefusalPattern.test(reply.text)) throw Object.assign(new Error("Dola 拒绝生成该图片，请修改提示词或参数后重试"), { code: "MEDIA_TASK_FAILED" });
      if (!reply.downloads && dolaReferenceRequiredPattern.test(reply.text)) throw Object.assign(new Error("Dola 提示该请求需要参考图，请添加参考图后重试"), { code: "MEDIA_TASK_FAILED" });
      return Array.from({ length: reply.downloads ?? 0 }, (_, index) => ({ id: reply.id, index, key: `${reply.id}:${index}` }));
    });
    for (const { id, index, key } of candidates) {
      const prior = attempts.get(key);
      if (assets.has(key) || (prior && (prior.count >= 2 || Date.now() < prior.next))) continue;
      signal?.throwIfAborted();
      onProgress?.({ stage: "downloading", step: "original", percent: 92, message: "正在取回并校验 Dola 原图…" });
      try {
        const bytes = await withNativeDownload(page, downloadDir, () => originalFromReply(page, id, index, downloadDir, signal));
        signal?.throwIfAborted();
        if (!bytes) throw new Error("原图下载未完成");
        assets.set(key, await validateOriginal(page, bytes, request.ratio, request.size ?? undefined, hashes, "Dola", request.referenceImages));
        if (assets.size === request.count) return [...assets.values()];
      } catch (error) {
        signal?.throwIfAborted();
        lastReason = error instanceof Error && error.message.startsWith("Dola ") ? error.message : "原图下载未完成";
        attempts.set(key, { count: (prior?.count ?? 0) + 1, next: Date.now() + 15000 });
      }
    }
    if (candidates.length >= request.count && candidates.every(({ key }) => assets.has(key) || attempts.get(key)?.count === 2)) {
      throw new Error(`本轮成品尚未取回：${lastReason}（原图 ${assets.size}/${request.count}），请查看平台原任务，未重复生成`);
    }
  };
}

async function runDolaImageOnPage(
  page: MuseCdpClient,
  params: DoubaoGenerateImageParams,
  refs: MaterializedRef[],
  downloadDir: string,
  accountId: string,
): Promise<DoubaoGeneratedAsset[]> {
  const { signal, onProgress } = params;
  onProgress?.({ stage: "submitting", percent: 12, message: "正在连接 Dola 页面…" });
  if (!await enterCreationPage(page, "dola", "image", signal)) throw new Error("Dola 图片模式或参数未确认，未提交任务");
  if (refs.length) {
    onProgress?.({ stage: "preparing", percent: 20, step: "upload", message: "正在上传 Dola 参考图…" });
    await attachFilesToComposer(page, refs, signal);
  }
  const { prompt, count, ratio } = imageRequest(params);
  const baseline = await page.js<PageReplySnapshot>(pageReplySnapshotScript);
  if (baseline.error) throw new Error("无法识别 Dola 对话，未提交任务");
  const old = new Set(baseline.messages.map(m => m.id));
  const collect = collectDolaImages(page, downloadDir, {
    ratio, size: null, count, referenceHashes: refs.map(ref => ref.sha256), referenceImages: referenceFingerprints(refs),
  }, signal, onProgress);
  let receiptKey = "";
  await sendImageOnPage(page, "dola", params, refs, prompt, ratio);
  onProgress?.({ stage: "submitting", step: "awaitingReceipt", message: "已发送，等待 Dola 本轮回执" });
  const sentAt = Date.now();
  let accepted = false;
  let lastProbe = "";
  // 生成等待不设时长上限，直到取得成品、平台明确拒绝/额度不足或主动取消。
  while (true) {
    signal?.throwIfAborted();
    if (!page.isOpen) throw new Error("Dola 页面连接已断开，未取得完整生成结果");
    await sleep(2000, signal);
    const status = await checkPageStatus(page, "dola").catch(() => null);
    if (status?.regionRestricted || status?.hasCaptcha || status?.hasLoginDialog) throw new Error("Dola 页面要求登录、验证或访问受限，请在平台检查");
    const snapshot = await page.js<PageReplySnapshot>(pageReplySnapshotScript).catch(() => null);
    if (!snapshot || snapshot.error) {
      if (!accepted && !receiptKey && Date.now() - sentAt >= 90000) throw new Error("Dola 未确认本轮消息，未重复提交");
      continue;
    }
    const fresh = snapshot.messages.filter(m => !old.has(m.id));
    const user = fresh.findLastIndex(m => m.role === "user");
    const anchor = fresh[user];
    const matched = !!anchor && sameTurn(anchor.text, prompt, ratio);
    const replies = matched ? fresh.slice(user + 1).filter(m => m.role === "assistant") : [];
    const thread = imageThreadFromUrl(snapshot.url);
    const anchorKey = matched && anchor ? imageMessageIdKey(anchor.id) : "";
    const stableReplyKeys = [...new Set(replies.filter(m => m.downloads).map(m => imageMessageIdKey(m.id)).filter(Boolean))];
    const replyKey = stableReplyKeys.length === 1 ? stableReplyKeys[0] : "";
    if (matched && anchor && thread && !thread.startsWith("local_") && anchorKey && !anchorKey.startsWith("message:local_") && params.saveReceipt) {
      const key = [thread, anchorKey, replyKey].join("|");
      if (key !== receiptKey) {
        const receipt = doubaoImageReceipt.safeParse({
          browserResult: "doubaoImage",
          platform: "dola",
          accountId,
          thread,
          anchor: anchorKey,
          ...(replyKey ? { replyId: replyKey } : {}),
          // 已确认用户消息的页面文本指纹，复查丢锚点时按同一渲染文本重新定位。
          referenceHashes: refs.map(ref => ref.sha256), referenceImages: referenceFingerprints(refs),
          promptHash: imagePromptHash(anchor.text),
          ratio,
          size: null,
          count,
        });
        if (receipt.success) {
          await params.saveReceipt(receipt.data);
          receiptKey = key;
        }
      }
    }
    if (!accepted && matched && replies.some(r => r.downloads || /已排队|正在生成|开始为你生成|generating your image/i.test(r.text))) {
      accepted = true;
      onProgress?.({ stage: "generating", step: "sent", message: "Dola 已受理本轮图片请求" });
    }
    if (!matched && !accepted && !receiptKey && Date.now() - sentAt >= 90000) throw new Error("Dola 未确认本轮消息，未重复提交");
    const probe = JSON.stringify({ matched, messages: fresh.length, replies: replies.length, downloads: replies.map(m => m.downloads) });
    if (probe !== lastProbe) { console.info("[Dola] 本轮回执", probe); lastProbe = probe; }
    const assets = await collect(replies);
    if (assets) return assets;
  }
}

async function withDoubaoImageThreadPage<T>(
  account: DoubaoAccountRecord,
  thread: string,
  fn: (ctx: { page: MuseCdpClient; downloadDir: string }) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withTaskTab("doubao:" + account.id, hold => openAccountWindow(account, hold), async ctx => {
    await navigateWithRetry(ctx.page, `${platformMeta(account.platform).origin}/chat/${thread}`, signal);
    await waitForPlatformReady(ctx.page, account.platform, false, 45000, signal);
    return fn(ctx);
  }, signal, { idleMs: 90_000, isolatedWindow: true });
}

async function recoverDolaImageTask(
  page: MuseCdpClient,
  saved: DoubaoImageReceipt,
  downloadDir: string,
  signal?: AbortSignal,
  onProgress?: (progress: ProviderProgress) => void,
): Promise<DoubaoGeneratedAsset[]> {
  const collect = collectDolaImages(page, downloadDir, saved, signal, onProgress);
  let lastProbe = "";
  onProgress?.({ stage: "downloading", step: "recheck", message: "正在核对 Dola 原任务会话…" });
  while (true) {
    signal?.throwIfAborted();
    if (!page.isOpen) throw new Error("Dola 页面连接已断开，请重新复查原任务");
    const status = await checkPageStatus(page, "dola").catch(() => null);
    if (status?.regionRestricted) throw new Error("Dola 页面地区受限，请检查原任务");
    if (status?.hasCaptcha) throw new Error("Dola 要求人工验证，请在平台检查原任务");
    if (status?.hasLoginDialog) throw new Error("Dola 页面要求登录，请检查账号状态");
    const snapshot = await page.js<PageReplySnapshot>(pageReplySnapshotScript).catch(() => null);
    if (!snapshot || snapshot.error) {
      await sleep(2000, signal);
      continue;
    }
    const thread = imageThreadFromUrl(snapshot.url);
    if (thread && thread !== saved.thread) throw new Error("Dola 当前会话与原任务不一致，未重复生成");
    if (!thread) {
      await sleep(2000, signal);
      continue;
    }
    const messages = snapshot.messages;
    let userIndex = -1;
    if (saved.anchor) userIndex = messages.findLastIndex(m => m.role === "user" && imageMessageIdKey(m.id) === saved.anchor);
    if (!saved.anchor && saved.replyId) {
      const replyIndex = messages.findIndex(m => m.role === "assistant" && imageMessageIdKey(m.id) === saved.replyId);
      if (replyIndex > 0) userIndex = messages.slice(0, replyIndex).findLastIndex(m => m.role === "user" && imagePromptHash(m.text) === saved.promptHash);
    }
    if (userIndex >= 0 && imagePromptHash(messages[userIndex].text) !== saved.promptHash) userIndex = -1;
    if (userIndex < 0) {
      await sleep(2000, signal);
      continue;
    }
    let turnEnd = messages.length;
    for (let i = userIndex + 1; i < messages.length; i++) {
      if (messages[i].role === "user") {
        turnEnd = i;
        break;
      }
    }
    let replies = messages.slice(userIndex + 1, turnEnd).filter(m => m.role === "assistant");
    if (saved.replyId) {
      const sameReply = replies.filter(m => imageMessageIdKey(m.id) === saved.replyId);
      replies = sameReply;
    }
    const probe = JSON.stringify({ matched: true, replies: replies.length, downloads: replies.map(m => m.downloads ?? 0) });
    if (probe !== lastProbe) {
      console.info("[Dola] 复查原任务", probe);
      lastProbe = probe;
    }
    const assets = await collect(replies);
    if (assets) return assets;
    await sleep(2000, signal);
  }
}

async function recoverDoubaoImageTask(
  page: MuseCdpClient, saved: DoubaoImageReceipt, downloadDir: string, signal?: AbortSignal, onProgress?: (progress: ProviderProgress) => void,
): Promise<DoubaoGeneratedAsset[]> {
  const { thread, anchor, replyId, promptHash } = saved;
  const turn: DoubaoImageTurn = { origin: platformMeta("doubao").origin, thread, anchor, replyId, promptHash };
  const hashes = new Set<string>(saved.referenceHashes);
  const assets = new Map<string, DoubaoGeneratedAsset>();
  let missingControlSince = 0;
  while (true) {
    signal?.throwIfAborted();
    if (!page.isOpen) throw new Error("豆包页面连接已断开，请重新复查原任务");
    const status = await checkPageStatus(page, "doubao").catch(() => null);
    if (status?.regionRestricted) throw new Error("豆包页面地区受限，请检查原任务");
    if (status?.hasCaptcha) throw new Error("豆包要求人工验证，请在平台检查原任务");
    if (status?.hasLoginDialog) throw new Error("豆包页面要求登录，请检查账号状态");
    const snapshot = await inspectDoubaoImageTurn(page, turn);
    if (!snapshot?.anchor) {
      if (status?.url && imageThreadFromUrl(status.url) && imageThreadFromUrl(status.url) !== thread) {
        throw new Error("豆包当前会话与原任务不一致，未重复生成");
      }
      await sleep(2000, signal);
      continue;
    }
    for (const reply of snapshot.replies) {
      if (!reply.cards.length) {
        if (quotaTextPattern.test(reply.text)) throw new Error("豆包账号图片额度不足");
        if (rateLimitTextPattern.test(reply.text)) throw new Error("豆包提示访问频繁，请稍后再试");
        if (captchaTextPattern.test(reply.text)) throw new Error("豆包要求人工验证");
        if (/生成失败|无法生成|不能生成|暂不支持|涉及违规|违反.{0,8}(?:规定|政策)|failed to generate|cannot generate/i.test(reply.text)) {
          throw new Error("豆包平台拒绝图片生成");
        }
        continue;
      }
      for (const cardId of reply.cards) {
        if (assets.has(cardId)) continue;
        onProgress?.({ stage: "downloading", percent: 92, message: "正在按豆包账号水印设置下载原图…" });
        const bytes = await downloadDoubaoImageCandidate(page, downloadDir, turn, { replyId: reply.id, cardId }, signal);
        signal?.throwIfAborted();
        if (!bytes) {
          missingControlSince ||= Date.now();
          if (Date.now() - missingControlSince >= 90000) throw new Error("豆包官方下载入口不可用，请复查原任务");
          continue;
        }
        missingControlSince = 0;
        assets.set(cardId, await validateOriginal(page, bytes, saved.ratio, saved.size ?? undefined, hashes, "豆包", saved.referenceImages, true));
        if (assets.size === saved.count) return [...assets.values()];
      }
    }
    await sleep(1000, signal);
  }
}

export async function resumeDoubaoImage(data: ProviderTaskData, signal?: AbortSignal, onProgress?: (progress: ProviderProgress) => void): Promise<DoubaoGeneratedAsset[]> {
  let saved: DoubaoImageReceipt;
  try {
    saved = parseDoubaoImageReceipt(data);
  } catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { code: "MEDIA_TASK_FAILED" });
  }
  const { account, release } = await doubaoStore.acquireForTask(new Set(), signal, {
    accountId: saved.accountId, platform: saved.platform, pool: "image",
  });
  try {
    if (account.platform !== saved.platform) throw Object.assign(new Error("原账号平台与图片任务回执不一致，无法取回"), { code: "MEDIA_TASK_FAILED" });
    const results = await withDoubaoImageThreadPage(account, saved.thread, async ({ page, downloadDir }) => {
      onProgress?.({ stage: "downloading", step: "recheck", message: "正在复查原图片任务会话…" });
      return saved.platform === "dola"
        ? recoverDolaImageTask(page, saved, downloadDir, signal, onProgress)
        : recoverDoubaoImageTask(page, saved, downloadDir, signal, onProgress);
    }, signal);
    if (saved.usage) await doubaoStore.recordPoolUsage(saved.accountId, "image", saved.usage.points, saved.usage);
    return results;
  } catch (error) {
    if (signal?.aborted || (error as { code?: unknown } | null)?.code === "MEDIA_TASK_FAILED") throw error;
    const message = error instanceof Error ? error.message : String(error);
    // 明确拒绝、额度/验证/登录受限或原会话不一致属于终态；等待取回超时保持中断态供再次复查。
    if (/回执无效|回执不一致|当前会话与原任务不一致|额度不足|提示访问频繁|要求人工验证|要求登录|人机验证|地区受限|平台拒绝|弹出登录框|登录态已过期/.test(message)) {
      throw Object.assign(error instanceof Error ? error : new Error(message), { code: "MEDIA_TASK_FAILED" });
    }
    throw error;
  } finally {
    release();
  }
}

type VideoAttempt = { usage: z.infer<typeof usageReceipt>; referenceHashes?: string[]; accountId: string; sent: boolean; onReceipt: () => Promise<void> };

function videoSettingsMatch(ui: Awaited<ReturnType<typeof readDoubaoComposerState>>, spec: VideoSpec) {
  return ui.mode === "video" && videoModelKey(ui.model ?? "") === videoModelKey(spec.model)
    && ui.ratio === spec.ratio && ui.duration === spec.duration && (ui.resolution ?? "auto") === spec.resolution;
}

function confirmationModelKey(model: string) {
  return videoModelKey(model)
    .replace(/\(?dola\)?$/i, "")
    .replace(/[-_·]*dola/gi, "")
    .replace(/[-_]/g, "");
}

/**
 * 平台要求确认时采用「安全黑名单 + 结构化冲突拦截」：
 * - 全文严拦付费/授权/会员/积分/登录验证；
 * - 拦截明确的多选一分支提问（无法用“确认”回答）；
 * - 仅在豆包明确写出的结构化参数行与目标规格直接冲突时拦截，不再对开场白叙述、创意描述行或大模型省略字段做死板白名单校验，
 *   最终通过确认回复本身显式锁定模型、比例、分辨率与时长。
 */
export function verifyVideoConfirmQuestion(text: string, spec: VideoSpec): { ok: boolean; reason: string; detail?: string } {
  const t = (text || "").trim();
  if (!t) return { ok: false, reason: "ambiguous", detail: "empty" };
  const paymentHit = t.match(/授权|同意|许可|版权|协议|条款|隐私|订阅|升级|开通|会员|付费|支付|付款|购买|充值|收费|扣费|消耗|积分|点数|金币|额度|余额|钱包|试用|续费|续订|解锁|验证|登录|无权|禁止|费用|价格|优惠|折扣|优惠券|自动续|人民币|美元|authoriz|permission|consent|agree|license|subscri|upgrade|premium|membership|payment|\bpay\b|purchase|credit|charge|coins?|points?|billing|balance|wallet|trial|renew|unlock|sign in|log in|\b(?:price|cost|fee|discount|coupon|invoice|rmb|usd)\b|[$¥￥]/i);
  if (paymentHit) {
    return { ok: false, reason: "payment", detail: paymentHit[0] };
  }
  const mainBody = t.split(/\r?\n\s*(?:分镜表|分镜设计|镜头表|分镜脚本|表格)\b/i)[0] ?? t;
  const lines = mainBody.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

  const multiChoiceHit = mainBody.match(/方案\s*[A-Z1-9一二三][\s\S]{0,80}?方案\s*[B-Z2-9二三四]|选项\s*[A-Z1-9一二][\s\S]{0,80}?选项\s*[B-Z2-9二三]|请(?:回复|选择)\s*[1A一]\s*(?:或|\/|还是)\s*[2B二]|你(?:更)?想选哪(?:一|个)|选哪(?:一|个)方案|which\s+(?:option|plan)\s+do\s+you\s+prefer/i);
  if (multiChoiceHit) {
    return { ok: false, reason: "ambiguous", detail: multiChoiceHit[0].slice(0, 40) };
  }

  const findFieldLine = (pattern: RegExp) => lines.find(line => pattern.test(line)) ?? "";
  const stripKey = (line: string) => line.replace(/^[^:：]{1,16}[:：]\s*/, "");

  const ratioLine = findFieldLine(/^(?:[-•*·\d.]+\s*)?(?:画面|视频)?比例\s*[:：]/);
  if (ratioLine && spec.ratio !== "auto") {
    const ratios = [...stripKey(ratioLine).matchAll(/(\d{1,2})\s*[:：]\s*(\d{1,2})/g)].map(m => `${m[1]}:${m[2]}`);
    if (ratios.length && ratios.some(r => r !== spec.ratio)) {
      return { ok: false, reason: "params", detail: `ratio=${ratios.join(",")} expect=${spec.ratio}` };
    }
  }

  const durationLine = findFieldLine(/^(?:[-•*·\d.]+\s*)?(?:视频)?时长\s*[:：]/);
  if (durationLine) {
    const cleanedDur = stripKey(durationLine).replace(/\d{1,3}\s*[-–—~至到]\s*\d{1,3}\s*(?:秒|s(?![a-z0-9]))/gi, " ");
    const durations = [...cleanedDur.matchAll(/(\d{1,3})\s*(?:秒|s(?![a-z0-9]))/gi)]
      .map(m => Number(m[1]))
      .filter(n => Number.isFinite(n) && n >= 1 && n <= 120);
    if (durations.length && durations.some(n => n !== spec.duration)) {
      return { ok: false, reason: "params", detail: `duration=${durations.join(",")} expect=${spec.duration}` };
    }
  }

  const resolutionLine = findFieldLine(/^(?:[-•*·\d.]+\s*)?(?:输出)?(?:清晰度|分辨率|画质)\s*[:：]/);
  if (resolutionLine) {
    const resolutions = [...stripKey(resolutionLine).matchAll(/(?:^|[^\d])(480p|720p|1080p|2k|4k)(?![\d])/gi)].map(m => m[1]!.toLowerCase());
    if (spec.resolution.toLowerCase() === "auto") {
      if (resolutions.some(r => !["480p", "720p", "1080p"].includes(r))) {
        return { ok: false, reason: "params", detail: `resolution=${resolutions.join(",")} expect=auto` };
      }
    } else if (resolutions.length && resolutions.some(r => r !== spec.resolution.toLowerCase())) {
      return { ok: false, reason: "params", detail: `resolution=${resolutions.join(",")} expect=${spec.resolution}` };
    }
  }

  const modelLine = findFieldLine(/^(?:[-•*·\d.]+\s*)?(?:使用)?(?:视频)?模型\s*[:：]/);
  if (modelLine) {
    const models = [...stripKey(modelLine).matchAll(/Seedance\s*\d+(?:\.\d+)?(?:\s*(?:Mini|Fast|Flash|Pro|Lite))?/gi)].map(m => confirmationModelKey(m[0]));
    if (models.length && models.some(m => m !== confirmationModelKey(spec.model))) {
      return { ok: false, reason: "params", detail: `model=${models.join(",")} expect=${spec.model}` };
    }
  }

  return { ok: true, reason: "" };
}

function videoSpec(params: DoubaoGenerateVideoParams, platform: DoubaoPlatform): VideoSpec {
  const model = params.model.trim();
  const key = videoModelKey(model);
  const duration = params.duration ?? 5;
  const ratio = params.ratio?.trim() || "16:9";
  const selectable = platform === "doubao" && (key === "seedance2.5" || key === "seedance2.5flash");
  const resolution = params.resolution?.trim().toLowerCase() || (selectable ? "720p" : "auto");
  const maxDuration = platform === "dola" ? 10 : selectable ? 30 : 15;
  const resolutions = selectable ? (key === "seedance2.5" ? ["720p", "1080p"] : ["720p"]) : ["auto"];
  if (!Number.isInteger(duration) || duration < 4 || duration > maxDuration
    || !["auto", "3:4", "4:3", "9:16", "16:9", "1:1", "21:9"].includes(ratio) || !resolutions.includes(resolution)) {
    throw new Error(`视频参数不支持：当前模型可选 4–${maxDuration} 秒，分辨率 ${resolutions.join(" / ")}，未提交任务`);
  }
  return { model, duration, ratio, resolution };
}

async function runVideoOnPage(
  page: MuseCdpClient, platform: DoubaoPlatform, params: DoubaoGenerateVideoParams,
  refs: MaterializedRef[], downloadDir: string, attempt: VideoAttempt,
): Promise<DoubaoGeneratedAsset> {
  const { signal, onProgress } = params;
  const { origin } = platformMeta(platform);
  const spec = videoSpec(params, platform);
  const prompt = [params.prompt.trim(), params.extra?.trim()].filter(Boolean).join("。");
  onProgress?.({ stage: "submitting", percent: 12, message: "正在打开视频生成页面…" });
  let ready = false;
  if (platform === "doubao") {
    await waitForPlatformReady(page, platform, false, 180000, signal);
    ready = await withForeground(page, () => enterDoubaoVideoMode(page, signal), signal);
  }
  if (!ready && !await enterCreationPage(page, platform, "video", signal)) throw new Error("视频模式未确认");
  onProgress?.({ stage: "submitting", percent: 18, step: "selectModel", message: "正在核对视频模型…" });
  await withForeground(page, async () => {
    await selectComposerModel(page, spec.model, signal);
    onProgress?.({ stage: "submitting", step: "settings", message: "正在核对比例、时长和分辨率…" });
    if (!videoSettingsMatch(await readDoubaoComposerState(page), spec)) {
      await trySelectDoubaoVideoRatioAndDuration(page, spec.ratio, spec.duration, spec.resolution === "auto" ? undefined : spec.resolution, signal);
      if (!videoSettingsMatch(await readDoubaoComposerState(page), spec)) throw new Error("视频参数未确认");
    }
  }, signal);
  if (refs.length) {
    onProgress?.({ stage: "preparing", percent: 22, step: "upload", message: "正在上传视频参考图…" });
    await attachFilesToComposer(page, refs, signal);
  }
  const turn = await withForeground(page, async () => {
    onProgress?.({stage: "submitting", step: "draft", message: "正在核对发送内容…"});
    if (!await prepareComposerDraft(page, prompt, signal)) throw new Error("视频草稿未确认");
    const draftOk = await page.js<boolean>(`(() => {
      const input = ${composerPickExpr};
      if (!input) return false;
      const norm = s => String(s ?? '').replace(/\\s+/g, '');
      return norm(${composerDraftText}(input)) === norm(${JSON.stringify(prompt)});
    })()`).catch(() => false);
    if (!draftOk) throw new Error("视频草稿未确认");
    // 上传、编辑或页面重载可能重置参数或附件。点击前最后一次同时复核附件就绪与参数一致；任何读取失败都中止提交。
    await checkComposerAttachments(page, refs, signal);
    const state = await readDoubaoComposerState(page);
    if (!videoSettingsMatch(state, spec)) throw new Error("视频参数未确认");
    console.info("[视频发送前已核对]", platform, state.model, state.ratio, state.duration, state.resolution ?? "auto");
    onProgress?.({stage: "submitting", step: "bind", message: "正在确认本次会话…"});
    const readyTurn = await beginVideoTurn(page, origin, prompt);
    onProgress?.({ stage: "submitting", percent: 26, step: "sending", message: "正在提交视频请求…" });
    signal?.throwIfAborted();
    // 在点击前锁定本次尝试。即使页面切换导致点击结果丢失，也只核对原对话。
    attempt.sent = true;
    const clicked = await page.js<boolean>(`(() => {
      const input = ${composerPickExpr};
      const comp = input?.closest('[data-testid=chat_input],form');
      if (!comp || location.origin !== ${JSON.stringify(origin)}) return false;
      const norm = s => String(s).replace(/\\s+/g, '');
      if (norm(${composerDraftText}(input)) !== norm(${JSON.stringify(prompt)})) return false;
      if (${composerAttachments}(comp,${JSON.stringify(attachmentNames(refs))},true) !== 'ready') return false;
      if (document.querySelector('[role=dialog],[aria-modal=true]')) return false;
      if (${!ready} && (location.pathname !== '/chat/create-image' || !comp.querySelector('[data-testid=creation-skill-switch-tab-video][aria-selected=true]'))) return false;
      const button = comp.querySelector('[data-testid=chat_input_send_button]') || [...comp.querySelectorAll('button,[role=button]')].find(el => /^(发送|Send)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));
      if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
      button.scrollIntoView({ block: 'nearest' });
      const r = button.getBoundingClientRect();
      if (!button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))) return false;
      button.click();
      return true;
    })()`).catch(() => null);
    if (clicked === false) { attempt.sent = false; throw new Error("视频发送按钮未就绪"); }
    return readyTurn;
  }, signal);
  onProgress?.({ stage: "submitting", step: "awaitingReceipt", message: "正在核对本轮视频回执…" });
  attempt.referenceHashes = refs.map(ref => ref.sha256);
  return waitForVideoResult(page, downloadDir, turn, spec, platform, params, attempt);
}

const videoReceipt = z.object({
  usage: usageReceipt.optional(),
  referenceHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(12).optional(),
  browserResult: z.literal("doubao"), platform: z.enum(["dola", "doubao"]), accountId: z.string().min(1).max(128),
  thread: z.string().regex(/^[\w-]{1,128}$/), anchor: z.string().regex(/^message:[\w-]{1,128}$/),
  promptHash: z.string().regex(/^[a-f0-9]{64}$/), prompt: z.string().trim().min(1).max(50000), replyId: z.string().max(180), mediaId: z.string().max(180),
  // matched=仅定位到本轮消息/回复（平台尚未受理）；accepted=平台已确认受理或已出片。旧回执缺省按 matched 处理。
  accepted: z.boolean().optional(),
  spec: z.object({ model: z.string().max(128), duration: z.number().int().min(4).max(30), ratio: z.string().regex(/^(?:auto|\d+:\d+)$/), resolution: z.enum(["auto", "720p", "1080p"]) }),
});

export async function resumeDoubaoVideo(data: ProviderTaskData, signal?: AbortSignal, onProgress?: (p: ProviderProgress) => void, saveReceipt?: DoubaoGenerateVideoParams["saveReceipt"]) {
  const saved = videoReceipt.parse(data);
  const { platform, accountId, thread, anchor, promptHash, prompt, spec } = saved;
  const { account, release } = await doubaoStore.acquireForTask(new Set(), signal, { accountId, platform, pool: "video" });
  try {
    const origin = platformMeta(platform).origin;
    return await withDoubaoAccountPage(account, async ({ page, downloadDir }) => {
      const turn = { origin, thread, anchor, promptHash, prompt, oldIds: [], fixedThread: true };
      const asset = await waitForVideoResult(page, downloadDir, turn, spec, platform, { signal, onProgress, saveReceipt }, undefined, saved);
      return [asset];
    }, signal, origin + "/chat/" + thread);
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    // 明确拒绝或账号/页面受限属于终态；仍在排队/生成/未取回的超时保持中断态供再次复查。
    if (/音频涉及版权限制|平台拒绝视频生成|额度不足|访问频繁|要求人工验证|登录态已失效|地区受限|要求确认视频参数/.test(message)) {
      throw Object.assign(error instanceof Error ? error : new Error(message), { code: "MEDIA_TASK_FAILED" });
    }
    throw error;
  } finally { release(); }
}

async function waitForVideoResult(page: MuseCdpClient, downloadDir: string, turn: VideoTurn, spec: VideoSpec, platform: DoubaoPlatform,
  { signal, onProgress, saveReceipt }: Pick<DoubaoGenerateVideoParams, "signal" | "onProgress" | "saveReceipt">,
  attempt?: VideoAttempt, saved?: z.infer<typeof videoReceipt>): Promise<DoubaoGeneratedAsset> {
  const { origin } = turn;
  let confirmed = false;
  let confirmedAt = 0;
  let confirmSeenAt = 0;
  let lastConfirmText = "";
  let confirmStableSince = 0;
  let lastRejectLog = "";
  let anchorLogged = false;
  let receiptKey = "";
  let boundReply = saved?.replyId ?? "";
  let boundMedia = saved?.mediaId ?? "";
  const persistReceipt = async (accepted: boolean) => {
    const accountId = attempt?.accountId ?? saved?.accountId;
    if (!accountId || !saveReceipt || !turn.thread || turn.thread.startsWith("local_") || !turn.anchor.startsWith("message:")) return;
    const key = [turn.thread, turn.anchor, boundReply, boundMedia, accepted].join("|");
    if (key === receiptKey) return;
    const usage = attempt?.usage ?? saved?.usage;
    const referenceHashes = attempt?.referenceHashes ?? saved?.referenceHashes;
    const receipt = videoReceipt.safeParse({ browserResult: "doubao", platform, accountId,
      ...(usage ? { usage } : {}), ...(referenceHashes ? { referenceHashes } : {}),
      thread: turn.thread, anchor: turn.anchor, promptHash: turn.promptHash, prompt: turn.prompt,
      replyId: boundReply, mediaId: boundMedia, accepted, spec });
    if (!receipt.success) return;
    await saveReceipt(receipt.data);
    receiptKey = key;
  };
  const recordUsage = async () => {
    if (attempt) await attempt.onReceipt();
    else if (saved?.usage) await doubaoStore.recordPoolUsage(saved.accountId, "video", saved.usage.points, saved.usage);
  };
  const canConfirm = Boolean(attempt) && !saved;
  const started = Date.now();
  // 只有平台已确认受理/出片的回执才算 accepted；仅匹配到本轮消息的旧回执不能当作已受理。
  let accepted = saved?.accepted === true;
  let lastVideoState = "";
  let completedAt = 0;
  const downloads = new Map<string, { count: number; next: number; attempts: number }>();
  const videoStarted = new Map<string, number>();
  const matchesSavedTarget = (reply: { id: string; stableMediaId: string; aliases?: string[] }) =>
    (!boundReply || reply.id === boundReply) && (!boundMedia || reply.stableMediaId === boundMedia || reply.aliases?.includes(boundMedia) === true);
  // 生成等待不设时长上限，直到取得成品、平台明确失败或主动取消。
  while (true) {
    signal?.throwIfAborted();
    if (!page.isOpen) throw new Error("视频页面连接已断开，未取得完整生成结果");
    const status = await checkPageStatus(page, platform).catch(() => null);
    if (status?.hasCaptcha) throw new Error("视频生成需要人机验证");
    if (status?.hasLoginDialog) throw new Error("视频页面登录态已失效");
    if (status?.regionRestricted) throw new Error("视频页面地区受限");
    const { replies, streaming } = await readVideoTurnState(page, turn);
    if (!accepted && !turn.pageAnchor && !anchorLogged && Date.now() - (confirmedAt || started) >= 90000) {
      throw new Error("视频未确认本轮消息，未重复提交");
    }
    if (turn.pageAnchor && turn.anchor && !anchorLogged) {
      await persistReceipt(accepted);
      anchorLogged = true;
      onProgress?.({
        stage: accepted ? "generating" : "submitting", step: "matched",
        message: saved
          ? (accepted ? "已定位本轮已受理任务，继续等待视频结果" : "已定位本轮对话消息，等待平台受理回执")
          : "已定位本轮对话等待平台回执",
      });
    }
    // 续查回执已绑定具体回复/媒资时，只读取同一回复，避免把同轮其它回复误当成本次成品。
    const scopedReplies = boundReply || boundMedia
      ? replies.filter(matchesSavedTarget)
      : replies;
    const text = scopedReplies.map(reply => reply.text).join("\n");
    const latest = replies.at(-1)?.text ?? "";
    const asks = confirmAskPattern.test(latest) || /是否.*(?:制作|生成)|确认.*[?？]|please confirm|shall i (?:start|generate)|confirm to (?:start|generate)/i.test(latest);
    const complete = isVideoCompletedText(text) || scopedReplies.some(r => r.hasVideo && !r.rendering);
    const acceptedText = /本次使用[\s\S]{0,90}?(?:分钟|发送给你|主动发送)|视频生成好后[\s\S]{0,20}?(?:发送|发给你)|生成完成后会(?:直接)?(?:交付|发送|发给你)|已(?:经)?开始为你生成|已(?:经)?开始[^。！？\n]{0,40}(?:生成|制作|渲染|完成后)|收到.{0,12}开始生成|好的.{0,12}(?:开始|马上)(?:为你|为您)?(?:生成|制作)|正在为你生成.{0,12}视频|已进入生成队列/i.test(text) && !asks;
    if (captchaTextPattern.test(text)) throw new Error("视频生成需要人机验证");
    if (!complete && quotaTextPattern.test(latest)) { console.warn("[视频额度]", platform, latest.match(/预计.{0,48}恢复/)?.[0] ?? "quota"); throw new Error("视频额度不足"); }
    if (!complete && rateLimitTextPattern.test(latest)) throw new Error("视频生成访问频繁");
    if (!complete && /(?:生成的)?(?:音频|内容|作品).{0,12}(?:涉及|可能涉及)?版权限制|涉及版权限制|更换输入内容后重试|audio.{0,24}copyright|copyright.{0,24}(?:restriction|retry)|change (?:your )?input and try again/i.test(latest)) {
      throw new Error("平台提示音频涉及版权限制，请修改提示词后重新生成");
    }
    if (!complete && /当前权益不可使用|权益不可使用|需要开通.{0,8}会员|仅限订阅|升级套餐/.test(text)) {
      throw new Error("视频模型需要开通订阅");
    }
    if (!complete && /生成失败|无法生成视频|不能生成视频|暂不支持生成|涉及违规|违反.*(?:规定|政策)|failed to generate|generation failed|cannot generate/i.test(text)) {
      throw new Error("平台拒绝视频生成");
    }
    if (!complete && dolaRefusalPattern.test(latest)) {
      throw new Error("平台拒绝视频生成");
    }
    if (!complete && dolaReferenceRequiredPattern.test(latest)) {
      throw Object.assign(new Error("平台提示该请求需要参考图，请添加参考图后重试"), { code: "MEDIA_TASK_FAILED" });
    }
    const queued = /排队中|正在排队|队列中|等待生成|已进入队列|in queue|queued/i.test(text);
    const progress = scopedReplies.findLast(reply => reply.percent !== null)?.percent;
    const rendering = scopedReplies.some(reply => reply.rendering || (reply.hasCard && reply.percent !== null))
      || /(?:正在|已开始)(?:为你|为您)?(?:生成|制作|渲染)(?:中|视频)|视频(?:正在|已开始)?(?:生成|制作|渲染)中|视频任务已(?:提交|受理)|generating (?:your |the )?video|video is (?:being generated|rendering)/i.test(text);
    const needsConfirmation = !complete && !acceptedText && !queued && !rendering && asks && !scopedReplies.some(reply => reply.hasVideo);
    const videoState = JSON.stringify({ platform, matched: !!turn.pageAnchor, replies: replies.length, accepted, acceptedText, queued, rendering, complete, needsConfirmation,
      cards: scopedReplies.filter(r => r.hasCard).length, videos: scopedReplies.filter(r => r.hasVideo).length });
    if (lastVideoState !== videoState) { console.info("[视频回执]", videoState); lastVideoState = videoState; }
    if (needsConfirmation) {
      if (!confirmSeenAt) confirmSeenAt = Date.now();
      if (verifyVideoConfirmQuestion(latest, spec).reason === "payment") throw new Error("平台要求付费或授权确认，未自动确认，请查看平台原对话");
      if (accepted) throw new Error("平台要求确认视频参数，请查看原任务");
      if (!confirmed && canConfirm) {
        const question = scopedReplies.at(-1);
        if (question) {
          if (question.text !== lastConfirmText) {
            lastConfirmText = question.text;
            confirmStableSince = Date.now();
          }
          // 等待平台流式输出参数确认清单结束并稳定后再核对与确认，避免在半截文本上误判或过早操作。
          const settled = !streaming && Date.now() - confirmStableSince >= 500;
          if (settled) {
            const verdict = verifyVideoConfirmQuestion(question.text, spec);
            if (!verdict.ok) {
              const rejectKey = `${verdict.reason}:${verdict.detail ?? ""}:${question.text.length}`;
              if (rejectKey !== lastRejectLog) {
                console.info("[视频确认] 未自动确认", verdict.reason, verdict.detail ?? "");
                lastRejectLog = rejectKey;
              }
              if (verdict.reason === "payment") throw new Error("平台要求付费或授权确认，未自动确认，请查看平台原对话");
            } else {
              // 优先点击原回复内嵌的原生确认按钮；若豆包仅返回纯文本确认清单（无按钮），则在原会话发送明确参数确认回复并推进回执基线。
              const clickedButton = await withForeground(page, () => tryConfirmVideoButton(page, turn, question), signal);
              if (clickedButton) {
                confirmed = true;
                confirmedAt = Date.now();
                console.info("[视频确认] 已点击页面确认按钮");
                onProgress?.({ stage: "submitting", step: "confirmed", message: "已确认视频参数，等待平台受理…" });
              } else if (turn.thread && turn.anchor.startsWith("message:")) {
                const resPart = spec.resolution !== "auto" ? `、${spec.resolution}` : "";
                const confirmReply = `确认，请按 ${spec.model}、${spec.ratio}${resPart}、${spec.duration}秒 直接开始生成视频。`;
                const nextTurn = await withForeground(page, () => sendVideoConfirmationReply(page, turn, question, confirmReply, signal), signal);
                if (nextTurn) {
                  Object.assign(turn, nextTurn);
                  anchorLogged = false;
                  confirmed = true;
                  confirmedAt = Date.now();
                  console.info("[视频确认] 已发送参数确认回复", spec.model, spec.ratio, spec.duration, spec.resolution);
                  onProgress?.({ stage: "submitting", step: "confirmed", message: "已确认视频参数，等待平台受理…" });
                }
              }
            }
          }
        }
      }
      if (!confirmed && Date.now() - confirmSeenAt > 45000) {
        throw new Error(saved ? "平台要求确认视频参数，续查不发送消息，请查看平台原对话" : "平台要求确认视频参数");
      }
      if (confirmed && Date.now() - confirmedAt > 60000) throw new Error("平台要求确认视频参数");
      await sleep(600, signal);
      continue;
    }
    if (!accepted && (queued || rendering || complete || acceptedText)) {
      await recordUsage();
      accepted = true;
      onProgress?.({ stage: "queued", percent: 30, step: "sent", message: "平台已受理本轮视频任务" });
    }
    const targets = scopedReplies.filter(r => r.hasVideo || r.videoCard || (r.downloads && (r.hasCard || isVideoCompletedText(r.text) || (acceptedText && r !== scopedReplies[0]))));
    const uniqueTarget = targets.length === 1 ? targets[0] : undefined;
    // 续查回执指定了回复/媒资时只认同一件成品；候选不唯一或对不上时宁可等待，也不回退到页面上别的视频。
    const target = uniqueTarget && matchesSavedTarget(uniqueTarget) ? uniqueTarget : undefined;
    if (target && (target.hasVideo || target.videoCard || isVideoCompletedText(target.text))) {
      if (target.id.startsWith("message:")) boundReply ||= target.id;
      if (/^[\w:-]{1,180}$/.test(target.stableMediaId)) boundMedia ||= target.stableMediaId;
    }
    await persistReceipt(accepted);
    const now = Date.now();
    if (complete && !completedAt) completedAt = now;
    if (platform === "dola" && target?.videoCard && !target.hasVideo && (videoStarted.get(target.id) ?? 0) <= now) {
      const opened = await withForeground(page, async () => {
        const current = (await readVideoTurn(page, turn)).find(reply => reply.id === target.id && reply.mediaId === target.mediaId && matchesSavedTarget(reply));
        return current && !current.hasVideo && startReplyVideo(page, current);
      }, signal).catch(() => false);
      if (opened) {
        videoStarted.set(target.id, now + 15000);
        onProgress?.({ stage: "downloading", percent: 92, message: "正在打开本轮作品播放器…" });
        await sleep(1500, signal);
        continue;
      }
    }
    for (const reply of scopedReplies) {
      if (reply !== target || !matchesSavedTarget(reply)) continue;
      if (reply.rendering || (reply.percent !== null && reply.percent < 100 && !isVideoCompletedText(reply.text))) continue;
      const downloadKey = reply.id + ":" + reply.mediaId;
      const prior = downloads.get(downloadKey);
      if (prior && prior.count === reply.downloads && now < prior.next) continue;
      downloads.set(downloadKey, { count: reply.downloads, next: now + 15000, attempts: (prior?.attempts ?? 0) + 1 });
      onProgress?.({ stage: "downloading", percent: 95, message: "正在下载并校验本轮视频…" });
      // 豆包播放器是展示源，只有成品卡片的下载操作会应用当前账号的水印设置。
      let asset = platform === "dola" && reply.mediaUrl ? await downloadReplyUrl(reply.mediaUrl, spec, signal).catch(() => undefined) : undefined;
      if (!asset) asset = await downloadReplyVideo(page, downloadDir, turn, reply, spec, signal);
      if (!asset && platform === "doubao" && prior && complete) throw new Error("豆包官方下载入口不可用，请核对原任务和「AI 生成水印设置」");
      if (asset) {
        if (!accepted) { await recordUsage(); await persistReceipt(true); onProgress?.({ stage: "downloading", step: "sent", message: "本轮视频已交付" }); }
        onProgress?.({ stage: "downloading", step: "validated", message: "视频完整性校验通过" });
        return asset;
      }
    }
    if (completedAt && now - completedAt >= 60000) {
      // 平台已出片但当前页面取不到可下载原件时，刷新原会话继续尝试，不因等待时长结束任务。
      onProgress?.({ stage: "downloading", step: "recheck", message: "正在刷新原视频任务并重试取回…" });
      if (turn.thread && turn.anchor.startsWith("message:") && status?.url && new URL(status.url).origin === origin
        && new URL(status.url).pathname.replace(/\/$/, "") === `/chat/${turn.thread}`) {
        await page.send("Page.reload").catch(() => {});
      }
      downloads.clear();
      videoStarted.clear();
      completedAt = 0;
    } else if (accepted && !completedAt) {
      onProgress?.(queued ? { stage: "queued", message: "视频正在排队…" }
        : { stage: "generating", percent: progress == null ? undefined : Math.min(95, progress), exact: progress != null, message: "视频正在生成…" });
    }
    await sleep(accepted ? 2000 : 600, signal);
  }
}

// ========================= Entitlement & Identity Auto-Detection =========================

const doubaoCommonQuery =
  "version_code=20800&language=zh&device_platform=web&doubao_device_platform=web&aid=497858&os=windows&real_aid=497858";
const doubaoEntryConfigUrl = `https://www.doubao.com/alice/commerce/sale/subscription/entry/config/?${doubaoCommonQuery}`;
const doubaoQuotaSummaryUrl = `https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/?${doubaoCommonQuery}`;
const doubaoAccountInfoUrl = `https://www.doubao.com/alice/user/get_account_info?${doubaoCommonQuery}`;
const doubaoPassportInfoUrl = "https://accounts.doubao.com/passport/account/info/v2/?aid=497858&device_platform=web";
const dolaAccountInfoUrl = "https://www.dola.com/alice/user/get_account_info?version_code=20800&device_platform=web";
const dolaPassportInfoUrl = "https://accounts.dola.com/passport/account/info/v2/?device_platform=web";

function cleanIdentityNickname(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim().slice(0, 64);
  if (!text || maskedLogin(text)) return undefined;
  return text;
}

function formatPassportPhone(mobile: unknown, countryCode: unknown): string {
  const raw = typeof mobile === "string" ? mobile.trim() : "";
  if (!raw) return "";
  if (raw.startsWith("+")) return maskedLogin(raw);
  const cc = typeof countryCode === "number" || typeof countryCode === "string" ? String(countryCode).replace(/[^\d]/g, "") : "";
  if (cc && cc !== "0") {
    const withCode = maskedLogin(`+${cc} ${raw}`);
    if (withCode) return withCode;
  }
  return maskedLogin(raw);
}

async function fetchJsonWithRetry<T>(
  url: string,
  init: Omit<RequestInit, "signal">,
  proxy: MuseProxyConfig | null,
  timeoutMs: number,
  parse: (json: unknown) => T | null,
): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let ipv4Relay: DirectIpv4Relay | null = null;
    try {
      let resp: Response;
      if (attempt === 1 && !proxy?.server) {
        // 部分 TUN/VPN 环境下直连 IPv6 会触发 ECONNRESET，二次尝试改走 IPv4 优先中继。
        ipv4Relay = new DirectIpv4Relay();
        const localProxyUrl = await ipv4Relay.start();
        resp = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), proxy: localProxyUrl } as RequestInit);
      } else {
        resp = await fetchWithProxy(
          url,
          { ...init, signal: AbortSignal.timeout(timeoutMs) },
          proxy,
        );
      }
      if (!resp.ok) return null;
      const json = await resp.json().catch(() => null);
      return parse(json);
    } catch {
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 250));
    } finally {
      if (ipv4Relay) await ipv4Relay.stop().catch(() => {});
    }
  }
  return null;
}

/**
 * 直连豆包 / Dola 官方账号接口获取脱敏手机号/邮箱与昵称（无需启动浏览器）：
 * - `/alice/user/get_account_info`：返回绑定手机号及第三方平台邮箱/名称（含 Dola Google OAuth 账号）
 * - `accounts.{doubao|dola}.com/passport/account/info/v2/`：返回账号昵称 `screen_name` / `name` 与手机号/邮箱
 */
export async function fetchDoubaoAccountIdentity(
  account: Pick<DoubaoAccountRecord, "platform" | "cookies" | "proxy">,
): Promise<DoubaoAccountIdentity | null> {
  if (!hasEssentialDoubaoCookie(account.platform, account.cookies)) return null;
  const cookieHeader = buildCookieHeader(account.cookies);
  if (!cookieHeader) return null;

  const isDola = account.platform === "dola";
  const meta = platformMeta(account.platform);
  const accountInfoUrl = isDola ? dolaAccountInfoUrl : doubaoAccountInfoUrl;
  const passportUrl = isDola ? dolaPassportInfoUrl : doubaoPassportInfoUrl;

  type AccountInfoResponse = {
    code?: number;
    data?: {
      base_account_info?: { mobile?: string; email?: string } | null;
      connect_account_info?: Array<{
        platform?: string;
        platform_screen_name?: string;
        platform_email?: string;
      }> | null;
    } | null;
  };

  type PassportInfoResponse = {
    message?: string;
    data?: {
      screen_name?: string;
      name?: string;
      mobile?: string;
      country_code?: number | string;
      email?: string;
      connects?: Array<{
        platform?: string;
        platform_screen_name?: string;
      }> | null;
    } | null;
  };

  // 先请求主站 get_account_info；顺序请求可避免 Dola 并发连 accounts.dola.com 时触发连接重置。
  const accountInfo = await fetchJsonWithRetry(
    accountInfoUrl,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/plain, */*",
        "Agw-Js-Conv": "str",
        Referer: meta.chatUrl,
        Origin: meta.origin,
        "User-Agent": defaultUserAgent,
        Cookie: cookieHeader,
      },
      body: "{}",
    },
    account.proxy,
    10000,
    raw => {
      const json = raw as AccountInfoResponse | null;
      if (!json || typeof json !== "object") return null;
      if (typeof json.code === "number" && json.code !== 0) return null;
      return json.data ?? null;
    },
  );

  const connectsFromAccount = Array.isArray(accountInfo?.connect_account_info) ? accountInfo.connect_account_info : [];
  const connectEmail = connectsFromAccount
    .map(item => maskedLogin(String(item?.platform_email ?? "")))
    .find(Boolean) ?? "";
  const primaryLogin =
    maskedLogin(String(accountInfo?.base_account_info?.mobile ?? ""))
    || maskedLogin(String(accountInfo?.base_account_info?.email ?? ""))
    || connectEmail
    || undefined;
  const accountConnectNickname = connectsFromAccount
    .map(item => cleanIdentityNickname(item?.platform_screen_name))
    .find(Boolean);

  // Dola Google 等第三方登录账号在 get_account_info 中已同时返回脱敏邮箱与昵称，无需再请求 accounts.dola.com。
  if (isDola && primaryLogin && accountConnectNickname) {
    return { loginAccount: primaryLogin, nickname: accountConnectNickname };
  }

  const passportInfo = await fetchJsonWithRetry(
    passportUrl,
    {
      method: "GET",
      headers: {
        Accept: "application/json, text/plain, */*",
        Referer: meta.chatUrl,
        Origin: meta.origin,
        "User-Agent": defaultUserAgent,
        Cookie: cookieHeader,
      },
    },
    account.proxy,
    10000,
    raw => {
      const json = raw as PassportInfoResponse | null;
      if (!json || typeof json !== "object" || !json.data) return null;
      if (typeof json.message === "string" && json.message && json.message.toLowerCase() !== "success") return null;
      return json.data;
    },
  );

  if (!accountInfo && !passportInfo) return null;

  const connectsFromPassport = Array.isArray(passportInfo?.connects) ? passportInfo.connects : [];

  const loginAccount =
    primaryLogin
    || formatPassportPhone(passportInfo?.mobile, passportInfo?.country_code)
    || maskedLogin(String(passportInfo?.email ?? ""))
    || undefined;

  const nickname =
    cleanIdentityNickname(passportInfo?.screen_name)
    || cleanIdentityNickname(passportInfo?.name)
    || accountConnectNickname
    || connectsFromPassport.map(item => cleanIdentityNickname(item?.platform_screen_name)).find(Boolean);

  if (!loginAccount && !nickname) return null;
  return { loginAccount, nickname };
}

/**
 * 直连官方接口快速识别账号订阅档位与实时剩余额度（无需启动浏览器）：
 * - Dola：固定返回 dola_free（无付费档）
 * - 豆包：并发拉取 `/subscription/entry/config/` 与 `/subscription/quota/summary/`（携带 `Agw-Js-Conv: str` 与 `product_line: "membership"`），
 *   结合 `membership_display_name`、`subs_status`、`is_gift`、`sku_key` 精确区分「免费体验 / 标准套餐 / 加强套餐 / 高级套餐」。
 * 接口全部失败时返回 null，不覆盖现有档位。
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

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    "Agw-Js-Conv": "str",
    Referer: "https://www.doubao.com/chat/",
    Origin: "https://www.doubao.com",
    "User-Agent": defaultUserAgent,
    Cookie: cookieHeader,
  };

  type EntryConfigResponse = {
    code?: number;
    data?: {
      has_active_subscription?: boolean;
      membership_display_name?: string;
      subs_status?: string;
      subscription?: {
        sku_key?: string;
        is_gift?: boolean;
      } | null;
    } | null;
  };

  type QuotaSummaryResponse = {
    code?: number;
    data?: {
      current_subscription?: {
        sku_key?: string;
        name?: string;
        is_gift?: boolean;
        display?: { short_name?: string; product_name?: string } | null;
      } | null;
      member_info?: { hasActiveSubscription?: boolean } | null;
      sku_key?: string;
      quota_remaining_amount?: number | string | null;
      quota_total_amount?: number | string | null;
      remaining_amount?: number | string | null;
      total_amount?: number | string | null;
      quota_blance_usage?: Array<{ total_amount?: number | string | null }>;
    } | null;
  };

  try {
    const [entryData, quotaData] = await Promise.all([
      fetchJsonWithRetry(
        doubaoEntryConfigUrl,
        { method: "POST", headers, body: "{}" },
        account.proxy,
        12000,
        raw => {
          const json = raw as EntryConfigResponse | null;
          if (!json || typeof json !== "object") return null;
          if (typeof json.code === "number" && json.code !== 0) return null;
          return json.data && typeof json.data === "object" ? json.data : null;
        },
      ),
      fetchJsonWithRetry(
        doubaoQuotaSummaryUrl,
        { method: "POST", headers, body: JSON.stringify({ product_line: "membership" }) },
        account.proxy,
        12000,
        raw => {
          const json = raw as QuotaSummaryResponse | null;
          if (!json || typeof json !== "object") return null;
          if (typeof json.code === "number" && json.code !== 0) return null;
          return json.data && typeof json.data === "object" ? json.data : null;
        },
      ),
    ]);

    if (!entryData && !quotaData) return null;

    const skuKey = String(
      entryData?.subscription?.sku_key
      ?? quotaData?.current_subscription?.sku_key
      ?? quotaData?.sku_key
      ?? "",
    ).trim();
    const displayName = String(
      entryData?.membership_display_name
      ?? quotaData?.current_subscription?.display?.short_name
      ?? quotaData?.current_subscription?.name
      ?? "",
    ).trim();
    const subsStatus = typeof entryData?.subs_status === "string" ? entryData.subs_status.trim() : "";
    const isGift =
      entryData?.subscription?.is_gift === true || quotaData?.current_subscription?.is_gift === true
        ? true
        : entryData?.subscription?.is_gift === false || quotaData?.current_subscription?.is_gift === false
          ? false
          : null;
    const hasActiveSubscription =
      typeof entryData?.has_active_subscription === "boolean"
        ? entryData.has_active_subscription
        : typeof quotaData?.member_info?.hasActiveSubscription === "boolean"
          ? quotaData.member_info.hasActiveSubscription
          : null;

    const mapped = resolveDoubaoSubscriptionTier({
      skuKey,
      displayName,
      subsStatus,
      isGift,
      hasActiveSubscription,
      platform: "doubao",
    });

    const parseQuotaNum = (val: unknown): number | null => {
      if (val === undefined || val === null || val === "") return null;
      const cleaned = String(val).replace(/,/g, "").trim();
      if (!cleaned) return null;
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : null;
    };

    const parsedRem = parseQuotaNum(quotaData?.quota_remaining_amount ?? quotaData?.remaining_amount);

    let officialQuotaTotal = parseQuotaNum(quotaData?.quota_total_amount ?? quotaData?.total_amount);
    if (officialQuotaTotal === null && Array.isArray(quotaData?.quota_blance_usage) && quotaData.quota_blance_usage.length > 0) {
      let sum = 0;
      let anyValid = false;
      for (const entry of quotaData.quota_blance_usage) {
        const amt = parseQuotaNum(entry?.total_amount);
        if (amt !== null) {
          sum += amt;
          anyValid = true;
        }
      }
      if (anyValid) officialQuotaTotal = sum;
    }

    // 免费体验赠送额度也会有可用余额，仅当无任何额度记录（剩余为 0 且总额缺失/为 0）时记为 null。
    const officialQuotaRemaining =
      mapped.tier === "free" && parsedRem === 0 && (officialQuotaTotal === null || officialQuotaTotal === 0)
        ? null
        : parsedRem;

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

/** 刷新单个账号的订阅档位、官方剩余额度与脱敏身份/昵称并写回 store；永不抛错。 */
export async function refreshDoubaoAccountEntitlement(id: string): Promise<DoubaoAccountEntitlement | null> {
  try {
    const account = await doubaoStore.getAccount(id);
    if (!account || !hasEssentialDoubaoCookie(account.platform, account.cookies)) return null;
    const [info, identity] = await Promise.all([
      fetchDoubaoAccountEntitlement(account),
      fetchDoubaoAccountIdentity(account).catch(() => null),
    ]);
    if (identity) {
      const patch: { loginAccount?: string; nickname?: string } = {};
      if (identity.loginAccount && identity.loginAccount !== account.loginAccount) {
        patch.loginAccount = identity.loginAccount;
      }
      if (identity.nickname && identity.nickname !== account.nickname) {
        patch.nickname = identity.nickname;
      }
      if (patch.loginAccount || patch.nickname) {
        await doubaoStore.updateAccount(id, patch).catch(() => null);
      }
    }
    if (!info) return null;
    await doubaoStore.updateEntitlement(id, info);
    return info;
  } catch {
    return null;
  }
}

let startupEntitlementRefreshStarted = false;

/** 服务启动时对尚未识别过档位或缺少身份信息/过期的账号进行后台非阻塞识别。 */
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
    // 1. 先直连官方接口快速获取精确订阅档位、实时剩余额度以及脱敏账号/昵称
    let [entitlement, httpIdentity] = await Promise.all([
      fetchDoubaoAccountEntitlement(account),
      fetchDoubaoAccountIdentity(account).catch(() => null),
    ]);
    let unlockedModels: string[] | undefined;
    let modelSummary = "";

    const result = await withDoubaoAccountPage(account, async ({ page }) => {
      await waitForPlatformReady(page, account.platform, account.platform === "doubao", 35000);
      const harvested = await harvestPageSession(page, account.platform);
      if (!hasEssentialDoubaoCookie(account.platform, harvested.cookies)) {
        throw new Error(`${meta.label} 登录态已失效，请重新登录`);
      }

      // 若页面刷新了 Cookie，重新补一次官方档位与身份查询（若前面未取到）
      if ((!entitlement && account.platform === "doubao") || !httpIdentity?.loginAccount || !httpIdentity?.nickname) {
        const refreshedCred = {
          platform: account.platform,
          cookies: harvested.cookies,
          proxy: account.proxy,
        };
        const [retryEntitlement, retryIdentity] = await Promise.all([
          !entitlement && account.platform === "doubao" ? fetchDoubaoAccountEntitlement(refreshedCred) : Promise.resolve(null),
          !httpIdentity?.loginAccount || !httpIdentity?.nickname ? fetchDoubaoAccountIdentity(refreshedCred).catch(() => null) : Promise.resolve(null),
        ]);
        if (retryEntitlement) entitlement = retryEntitlement;
        if (retryIdentity) {
          httpIdentity = {
            loginAccount: httpIdentity?.loginAccount || retryIdentity.loginAccount,
            nickname: httpIdentity?.nickname || retryIdentity.nickname,
          };
        }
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
      if (account.platform === "dola") {
        // 账号校验只核实创作入口，不填写草稿或提交生成；入口不可用不等于登录失效。
        const available = await enterCreationPage(page, "dola", "video").catch(() => false);
        modelSummary = available ? "（视频入口可用）" : "（视频入口未确认）";
        console.info("[Dola 入口]", available ? "videoReady" : "videoUnavailable");
      }

      let resolvedLogin = httpIdentity?.loginAccount ?? "";
      let resolvedNickname = httpIdentity?.nickname ?? "";
      // 若直连接口未取到身份或档位，再打开设置面板（含跨 Frame 读取）兜底；设置面板会遮住创作入口，须在模型校验后执行。
      if (!resolvedLogin || !resolvedNickname || (account.platform === "doubao" && !entitlement)) {
        const panel = await readAccountPanel(page, account.platform === "dola" ? "dola.com" : "doubao.com", true).catch(() => null);
        if (panel) {
          if (!resolvedLogin && panel.identity) resolvedLogin = panel.identity;
          if (!resolvedNickname && panel.nickname) resolvedNickname = panel.nickname;
          if (account.platform === "doubao" && !entitlement && panel.subscriptionLabel) {
            const mapped = resolveDoubaoSubscriptionTier({ displayName: panel.subscriptionLabel, platform: "doubao" });
            entitlement = {
              subscriptionTier: mapped.tier,
              subscriptionSku: "",
              subscriptionLabel: mapped.label,
              officialQuotaRemaining: null,
              officialQuotaTotal: null,
              unlockedModels,
              detectedAt: Date.now() / 1000,
            };
          }
        }
      }
      const identityPatch: { loginAccount?: string; nickname?: string } = {};
      if (resolvedLogin && resolvedLogin !== account.loginAccount) identityPatch.loginAccount = resolvedLogin;
      if (resolvedNickname && resolvedNickname !== account.nickname) identityPatch.nickname = resolvedNickname;
      if (identityPatch.loginAccount || identityPatch.nickname) {
        await doubaoStore.updateAccount(id, identityPatch);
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
    console.warn("[账号校验]", kind, msg.slice(0, 120));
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
  attemptState: { sent: boolean },
) => Promise<DoubaoGeneratedAsset[]>;

type VideoAttemptRunner = (
  account: DoubaoAccountRecord,
  params: DoubaoGenerateVideoParams,
  attemptState: VideoAttempt,
) => Promise<DoubaoGeneratedAsset>;

const defaultImageAttemptRunner: ImageAttemptRunner = async (account, params, attemptState) =>
  withDoubaoAccountPage(
    account,
    async ({ page, downloadDir }) => {
      const refs = await materializeReferenceImages(params.images, downloadDir, account.proxy, params.signal);
      return account.platform === "dola"
        ? runDolaImageOnPage(page, { ...params, attemptState }, refs, downloadDir, account.id)
        : runDoubaoImageOnPage(page, account, { ...params, attemptState }, refs, downloadDir);
    },
    params.signal,
    account.platform === "dola" ? `${platformMeta("dola").origin}/chat/create-image` : undefined,
  );

const defaultVideoAttemptRunner: VideoAttemptRunner = async (account, params, attemptState) =>
  withDoubaoAccountPage(
    account,
    async ({ page, downloadDir }) => {
      const refs = await materializeReferenceImages(params.images, downloadDir, account.proxy, params.signal);
      return runVideoOnPage(page, account.platform, params, refs, downloadDir, attemptState);
    },
    params.signal,
    account.platform === "dola" ? `${platformMeta("dola").origin}/chat/create-image` : undefined,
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

export async function generateDoubaoImage(params: DoubaoGenerateImageParams): Promise<DoubaoGeneratedAsset[]> {
  const prompt = params.prompt.trim();
  if (!prompt) throw new Error("生图提示词不能为空");

  if (params.size && params.size !== "auto") throw new Error("网页不提供图片尺寸选项，未提交任务");
  const modelKey = params.modelId || params.model;
  const req = resolveModelPlatformRequirement(modelKey);
  const targetPlatform: DoubaoPlatform | undefined = params.platform ?? req.platform;
  const requireVip = targetPlatform === "dola" ? false : req.requireVip;
  params.signal?.throwIfAborted();
  params.onProgress?.({ stage: "preparing", step: "allocate", percent: 8, message: "正在分配图片任务窗口…" });
  const { account, release } = await doubaoStore.acquireForTask(new Set(), params.signal, {
    pool: "image", platform: targetPlatform, requireVip, model: modelKey,
    onWait: (used, limit) => params.onProgress?.({ stage: "queued", step: "waitingSlot", message: `当前并发已满 ${used}/${limit}，正在排队等待…` }),
  });
  const sendAttempt = { sent: false };
  const usageInfo = { id: randomUUID(), createdAt: Date.now(), points: calcImageQuotaPoints(account.platform, modelKey) };
  let receiptSaved = false;
  let accepted = false;
  const attemptParams: DoubaoGenerateImageParams = {
    ...params,
    onProgress(progress) {
      if (progress.step === "sent" || progress.stage === "downloading") accepted = true;
      params.onProgress?.(progress);
    },
    saveReceipt: params.saveReceipt ? async data => {
      await params.saveReceipt!({ ...data, usage: usageInfo });
      receiptSaved = true;
    } : undefined,
  };
  params.onProgress?.({ stage: "preparing", step: `slot:${account.id.slice(-6)}`, message: "已分配任务窗口" });

  try {
    const assets = await activeImageAttemptRunner(account, attemptParams, sendAttempt);
    await doubaoStore.recordPoolUsage(account.id, "image", usageInfo.points, usageInfo);
    if (account.platform === "doubao" && (isCreativeVipTier(account.subscriptionTier) || account.officialQuotaRemaining !== null)) {
      void refreshDoubaoAccountEntitlement(account.id).catch(() => null);
    }
    return assets;
  } catch (error) {
    if (params.signal?.aborted) throw error;
    const err = error instanceof Error ? error : new Error(String(error));
    if (err.message.startsWith("豆包官方下载") || err.message.includes("未确认本轮消息")) throw err;
    const kind = classifyDoubaoFailure(err.message);
    if (account.platform === "doubao") {
      const step = kind !== "transient" ? kind : sendAttempt.sent ? "noImage"
        : /图片模式/.test(err.message) ? "imageModeMissing" : /图片模型或比例/.test(err.message) ? "imageSettingsChanged"
        : /图片模型/.test(err.message) ? "imageModelMissing" : /图片比例/.test(err.message) ? "imageRatioMissing"
        : /发送按钮/.test(err.message) ? "imageSendUnavailable" : /上传|附件/.test(err.message) ? "uploadFailed"
        : /草稿|输入框/.test(err.message) ? "imageDraftMissing" : "pageUnavailable";
      params.onProgress?.({ stage: accepted ? "generating" : "submitting", step });
      if (!sendAttempt.sent && kind === "transient") throw Object.assign(err, { code: "MEDIA_TASK_FAILED" });
    }
    if (account.platform === "dola") {
      const step = /导航到目标页面失败|页面加载就绪超时/.test(err.message) ? "pageUnavailable"
        : /图片模式/.test(err.message) ? "imageModeMissing" : /图片模型|图片比例/.test(err.message) ? "imageSettingsChanged"
        : /上传|附件/.test(err.message) ? "uploadFailed" : /发送按钮/.test(err.message) ? "sendUnavailable"
        : /发送状态/.test(err.message) ? "sendUnknown" : /输入框|输入文字|草稿/.test(err.message) ? "editorUnavailable"
        : /原图|下载图片/.test(err.message) ? "originalUnavailable" : /超时/.test(err.message) ? "timeout" : kind;
      console.warn("[Dola] 任务未完成", step, err.stack?.split("\n").find(l => l.includes("engine.ts:"))?.match(/engine.ts:\d+/)?.[0] ?? "");
      params.onProgress?.({ stage: accepted ? "generating" : "submitting", step });
      if (kind !== "transient") await doubaoStore.markFailure(account.id, kind, err.message, { pool: "image", model: modelKey });
      // 已落盘原会话回执且属于等待/取回类问题时沿用中断态，由恢复入口只读复查原任务。
      if (receiptSaved && kind === "transient") throw err;
      throw Object.assign(new Error(err.message || "Dola 图片未交付"), { code: "MEDIA_TASK_FAILED" });
    }
    if (kind !== "transient") await doubaoStore.markFailure(account.id, kind, err.message, { pool: "image", model: modelKey });
    throw err;
  } finally {
    release();
  }
}

export async function generateDoubaoVideo(params: DoubaoGenerateVideoParams): Promise<DoubaoGeneratedAsset> {
  const prompt = params.prompt.trim();
  if (!prompt) throw new Error("生视频提示词不能为空");

  const modelKey = params.modelId || params.model;
  const req = resolveModelPlatformRequirement(modelKey, params.duration);
  const targetPlatform: DoubaoPlatform | undefined = params.platform ?? req.platform;
  const requireVip = targetPlatform === "dola" ? false : req.requireVip;
  params.signal?.throwIfAborted();
  params.onProgress?.({ stage: "preparing", step: "allocate", percent: 8, message: "正在分配视频任务窗口…" });
  const { account, release } = await doubaoStore.acquireForTask(new Set(), params.signal, {
    pool: "video", platform: targetPlatform, requireVip, model: modelKey,
    onWait: (used, limit) => params.onProgress?.({ stage: "queued", step: "waitingSlot", message: `当前并发已满 ${used}/${limit}，正在排队等待…` }),
  });
  let usage: Promise<void> | undefined;
  const usageInfo = { id: randomUUID(), createdAt: Date.now(), points: calcVideoQuotaPoints(account.platform, modelKey, params.duration ?? 5, params.resolution ?? "720p") };
  const sendAttempt: VideoAttempt = {
    usage: usageInfo, accountId: account.id, sent: false,
    onReceipt() {
      return usage ??= doubaoStore.recordPoolUsage(account.id, "video", usageInfo.points, usageInfo);
    },
  };
  try {
    params.onProgress?.({ stage: "preparing", step: `slot:${account.id.slice(-6)}`, message: "已分配任务窗口" });
    const asset = await activeVideoAttemptRunner(account, params, sendAttempt);
    if (account.platform === "doubao" && (isCreativeVipTier(account.subscriptionTier) || account.officialQuotaRemaining !== null)) {
      void refreshDoubaoAccountEntitlement(account.id).catch(() => null);
    }
    return asset;
  } catch (error) {
    params.signal?.throwIfAborted();
    const reason = error instanceof Error ? error.message : "";
    if (reason.startsWith("豆包官方下载") || reason.includes("未确认本轮消息")) throw error;
    if (/音频涉及版权限制/.test(reason)) throw Object.assign(new Error("平台提示音频涉及版权限制，请修改提示词后重新生成"), { code: "MEDIA_TASK_FAILED" });
    if (/平台要求付费或授权确认/.test(reason)) throw new Error("平台要求付费或授权确认，未自动确认，请查看平台原对话");
    if (/平台要求确认视频参数/.test(reason)) throw new Error("平台要求确认视频参数，未自动确认，请查看平台原对话");
    const kind = classifyDoubaoFailure(reason);
    const failure = {
      quota: "视频额度不足", captcha: "视频生成需要人机验证", rate_limit: "视频生成访问频繁",
      logged_out: "视频页面登录态已失效", subscription_required: "视频模型需要开通订阅", transient: "视频页面暂不可用",
    }[kind];
    if (kind !== "transient") {
      await doubaoStore.markFailure(account.id, kind, failure, { pool: "video", model: modelKey });
      if (!usage) throw Object.assign(new Error(failure), { code: "MEDIA_TASK_FAILED" });
      throw new Error(failure);
    }
    if (!sendAttempt.sent) {
      if (/^视频(?:模式|参数|模型)/.test(reason)) console.warn("[视频提交前]", account.platform, reason);
      const step = /导航到目标页面失败|页面加载就绪超时|CDP 调用超时/.test(reason) ? "pageUnavailable" : /附件顺序/.test(reason) ? "uploadOrder" : /视频模式/.test(reason) ? "modeMissing" : /视频模型/.test(reason) ? "modelMissing"
        : /上传入口|附件上传输入框/.test(reason) ? "uploadInputMissing" : /附件数量/.test(reason) ? "uploadCount"
        : /上传失败|文件过大|格式不支持|数量超限/.test(reason) ? "uploadRejected" : /附件上传中|仍有附件/.test(reason) ? "uploadPending"
        : /上传|参考图|附件/.test(reason) ? "refMissing" : /视频发送按钮/.test(reason) ? "buttonMissing"
        : /草稿|输入框/.test(reason) ? "draftMissing" : "settingsMissing";
      params.onProgress?.({ stage: "submitting", step });
      throw Object.assign(new Error("视频页面或参数未确认，未提交任务"), { code: "MEDIA_TASK_FAILED" });
    }
    if (/视频模式|视频参数|视频模型|视频草稿|视频会话|视频发送按钮|输入框|地区受限/.test(reason)) {
      throw new Error(sendAttempt.sent ? "视频提交未确认，请查看平台原任务" : "视频页面或参数未确认，未提交任务");
    }
    if (/上传|附件|参考图/.test(reason)) throw new Error("视频参考图未就绪");
    if (reason === "平台拒绝视频生成") throw Object.assign(new Error("平台拒绝视频生成"), { code: "MEDIA_TASK_FAILED" });
    if (sendAttempt.sent || usage) throw new Error("视频未交付，请查看平台原任务，未重复提交");
    throw new Error(failure);
  } finally {
    release();
  }
}
