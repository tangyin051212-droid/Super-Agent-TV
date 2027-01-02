import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { existsSync, mkdir, readdir, readFile, rm, stat, writeFile } from "@super-agent-tv/file";
import { z } from "zod";
import type { ProviderProgress, ProviderTaskData } from "@super-agent-tv/providers";
import {
  detectDesktopVisibility,
  findFreePort,
  injectCdpCookies,
  openControlledBrowser,
  type ControlledBrowserSession,
} from "@/utils/muse/browserSession";
import { MuseCdpClient } from "@/utils/muse/cdpClient";
import { applyConsistentHeadlessUserAgent } from "@/utils/media/browserHeadless";
import { assignedTaskId, bindTaskBrowser, type AccountPage } from "@/utils/media/taskAccount";
import { ensureEnglishPrompt } from "@/utils/media/promptEnglish";
import { detectChromiumExecutable as detectMuseChromium } from "@/utils/muse/engine";
import {
  applyLoginPromptStep,
  inspectLoginPrompt,
  pickActiveLoginPage,
  type LoginPromptStepPayload,
} from "@/utils/muse/loginPrompt";
import { fetchWithProxy, MuseProxyRelay, normalizeProxy } from "@/utils/muse/proxyRelay";
import { cacheAvatar, cleanNickname, readAccountPanel } from "@/utils/media/loginIdentity";
import {
  accountErrorNotice,
  accountReadNotice,
  classifyAccountError,
  type AccountReadStatus,
} from "@/utils/media/errorNotice";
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
  DoubaoGenerateMusicParams,
  DoubaoInteractiveSessionState,
  DoubaoMediaInput,
  DoubaoPlatform,
  DoubaoPoolKind,
} from "./types";
import {
  decodeDoubaoPlaybackUrl,
  captureLatestDoubaoVideoScript,
  downloadCleanHdVideo,
  selectCleanVideoUrl,
  type SharedDoubaoVideo,
} from "./videoShare";

const defaultUserAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

const doubaoPcVersion = "3.36.0";
const doubaoVersionCode = "20800";
const doubaoDefaultBotId = "7338286299411103781";
const doubaoCompletionPath = "/chat/completion";
const doubaoAsyncStreamPath = "/samantha/chat/async/stream";
const doubaoRiskErrorCodes = [710022002, 710022004];
const doubaoStorageKeys = ["__tea_cache_tokens_497858", "samantha_web_web_id"];

const confirmAskPattern =
  /确认后|是否确认|请确认|确认按|生成吗|建议先按|建议用|我就直接生成|按这个生成|需要我|是否开始|是否按.*(?:参数|以上).*(?:开始|生成)|需要多长时间|分辨率是多少|请问.*(?:时长|比例|分辨率)|confirm.*(?:generate|start|proceed)|would you like (?:me|to)|do you want (?:me|to)|shall i|should i|please confirm|keep this fixed|standard parameter|ready to feed|do you want me to keep/i;
const futureOrProgressClausePattern =
  /(?:视频)?(?:生成完成|生成好了|生成好|制作完成|做好)后(?:会|将|立即|马上|自动)?[^。！？\n]*|正在(?:为你|为您)?(?:生成|制作|渲染)[^。！？\n]*/g;
// 严格区分「视频生成完成后会发给你」（未完成预告）与「你的视频生成好了。」（真实完成）
const strictVideoCompletionPattern =
  /你的视频生成好了|你的视频已生成|【视频生成完成】|视频(?:已经?|已为您|已为你)(?:生成好了|生成完成|制作完成|制作好了|生成完毕|完成|生成)(?![后将即会])|视频(?:生成好了|生成完成|制作完成|制作好了|生成完毕)(?![后将即会])|(?:已为你|已为您)生成(?:了)?视频|video is ready|video generated/i;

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
  /6110601(?:1[6-9]|2\d|3[0-3])|免费次数已?用完|免费数量已?用完|免费额度.{0,4}(?:用完|耗尽)|近\s*7\s*天的免费额度|本月额度已用完|今日.{0,8}(?:次数|数量)已?(?:用完|耗尽)|配额已?(?:用完|耗尽)|点数不足|额度点不足|剩余点数不足|额度不足|out of credits|insufficient (?:points|credits|balance)|daily limit|usage limit exceeded/i;
const rateLimitTextPattern = /访问频繁|稍后重试|请求过于频繁|rate\s*limit|too many requests|try again later/i;
const captchaTextPattern = /710022002|710022004|人机验证|安全验证|滑块验证|请完成验证|captcha|security verification/i;

const maxRefFiles = 10;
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


// ========================= True Headless Chrome Worker Pool =========================
// 真无头模式（--headless=new）：
// 1. 统一 UA 为 Chrome/<真实版本> 并同步 userAgentMetadata（Sec-CH-UA 与 fullVersionList 一致），
//    不篡改 navigator.webdriver（Bun.spawn 原生启动不带 --enable-automation，navigator.webdriver 默认即为 false）。
// 2. 每任务使用一次性全新临时 profile（实测持久化 profile 易积累设备风控 710022004），用完即清理。
//    桌面完全无窗口、任务栏无图标。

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

async function restorePageStorage(page: MuseCdpClient, account: DoubaoAccountRecord) {
  const saved = Object.entries(account.localStorage ?? {}).filter(([key, value]) => Boolean(key && value));
  if (!saved.length) return;
  const { origin } = platformMeta(account.platform);
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `try {
      if (location.origin === ${JSON.stringify(origin)}) {
        for (const [k, v] of ${JSON.stringify(saved)}) {
          if (!localStorage.getItem(k)) localStorage.setItem(k, v);
        }
      }
    } catch {}`,
  }).catch(() => {});
}

const trackedConversationsByPage = new WeakMap<MuseCdpClient, Set<string>>();
const pageTaskStartTimeByPage = new WeakMap<MuseCdpClient, number>();
const localIdToCidByPage = new WeakMap<MuseCdpClient, Map<string, string>>();

// acquireForTask 为每次分配返回独立快照。查额度期间已可查看该账号，生成页就绪后再定位到对应会话。
const taskViews = new WeakMap<DoubaoAccountRecord, { page?: MuseCdpClient; unbind: () => void }>();

export async function doubaoTaskPage(accountId: string, path?: string): Promise<AccountPage> {
  const account = await doubaoStore.getAccount(accountId);
  if (!account) throw Object.assign(new Error("未找到本次任务使用的豆包或 Dola 账号"), { status: 404 });
  const meta = platformMeta(account.platform);
  return {
    executablePath: (await detectDoubaoChromium()).path,
    proxy: account.proxy,
    url: path && /^\/chat\/\d{6,32}\/?$/.test(path) ? meta.origin + path : meta.chatUrl,
    async prepare(page) {
      await restorePageStorage(page, account);
      await injectCookiesToPage(page, account);
    },
  };
}

function bindDoubaoTask(account: DoubaoAccountRecord, signal: AbortSignal) {
  const unbind = bindTaskBrowser(signal, account.id, async () => {
    const current = taskViews.get(account)?.page;
    const conversation = current && Array.from(trackedConversationsByPage.get(current) ?? []).at(-1);
    const path = conversation ? `/chat/${conversation}` : await current?.js<string>("location.pathname", { timeoutMs: 2000 }).catch(() => "");
    return doubaoTaskPage(account.id, path);
  });
  taskViews.set(account, { unbind });
  return () => {
    taskViews.delete(account);
    unbind();
  };
}

function trackDoubaoEventsFromStream(page: MuseCdpClient, newEvents: string[]): void {
  const ids = new Set<string>(trackDoubaoConversationExtractOnly(newEvents));
  for (const cid of ids) trackDoubaoConversation(page, cid);
}

function trackDoubaoConversationExtractOnly(events: string[]): string[] {
  const found = new Set<string>();
  for (const raw of events) {
    for (const m of raw.matchAll(/"conversation_id"\s*:\s*"(\d{6,32})"/g)) found.add(m[1]!);
  }
  return [...found];
}


function trackDoubaoConversation(page: MuseCdpClient, conversationId: string | undefined | null): void {
  const cid = String(conversationId ?? "").trim();
  if (!/^\d{6,32}$/.test(cid)) return;
  let set = trackedConversationsByPage.get(page);
  if (!set) {
    set = new Set();
    trackedConversationsByPage.set(page, set);
  }
  set.add(cid);
}

function extractConversationIdsFromEvents(events: string[]): string[] {
  const found = new Set<string>();
  for (const raw of events) {
    for (const m of raw.matchAll(/"conversation_id"\s*:\s*"(\d{6,32})"/g)) {
      found.add(m[1]!);
    }
  }
  return [...found];
}

/**
 * 后台归档本次任务新建的官方会话：
 * 仅调用官方 `POST /im/conversation/batch_operate`（`operate_type: 8` 为归档，`deleted` 保持 `false`，会话仍可在归档列表找回）。
 * 注意：绝不调用 `/alice/conversation/archive` —— 实测该接口会将会话标记为 `deleted=true`，导致 `/im/chain/single` 无法读取消息链。
 * `operate_type: 8` 实测可将会话从网页/App 常规侧边栏隐藏，同时保持 `/im/chain/single` 正常可读。
 */
async function archiveTrackedDoubaoConversations(page: MuseCdpClient, platform: DoubaoPlatform): Promise<void> {
  const ids = new Set(trackedConversationsByPage.get(page) ?? []);
  await page.js(`(async () => {
    const ids = ${JSON.stringify([...ids])};
    const isDola = ${JSON.stringify(platform === "dola")} || location.hostname.indexOf('dola.com') >= 0;
    const aid = isDola ? '495671' : '497858';
    const baseHeaders = { 'Content-Type': 'application/json; encoding=utf-8', 'Agw-Js-Conv': 'str' };

    if (!ids.length) return true;
    for (let round = 0; round < 3; round++) {
      try {
        const r = await fetch('/im/conversation/batch_operate?aid=' + aid + '&device_platform=web&version_code=20800', {
          method: 'POST', credentials: 'include',
          headers: baseHeaders,
          body: JSON.stringify({
            cmd: 1125,
            uplink_body: { batch_operate_conv_uplink_body: { operate_type: 8, conversation_id_list: ids } },
            sequence_id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())),
            channel: 2,
            version: '1',
          }),
        });
        const j = await r.json().catch(() => null);
        const body = j && j.downlink_body && j.downlink_body.batch_operate_conv_downlink_body;
        if (j && Number(j.status_code) === 0 && body && !body.has_failure) return true;
      } catch {}
      await new Promise(r => setTimeout(r, 1200));
    }
    return false;
  })()`, { awaitPromise: true, timeoutMs: 25000 }).catch(() => false);
}

function extractTosResourceUri(rawUrl: string): string | null {
  if (typeof rawUrl !== "string" || !rawUrl) return null;
  const cleaned = rawUrl.replace(/\\\//g, "/").replace(/\\u0026/g, "&").trim();
  try {
    const u = new URL(cleaned);
    const m = decodeURIComponent(u.pathname).match(/(tos-[a-z0-9-]+\/[^\s?~]+)/i);
    if (m?.[1]) return m[1];
  } catch {
    const m = cleaned.match(/(tos-[a-z0-9-]+\/[^\s?~]+)/i);
    if (m?.[1]) return m[1];
  }
  return null;
}

/**
 * 调用豆包官方 `POST /creativity/resource/get_without_watermark` 在取回阶段获取无水印原图/视频地址。
 * 官方返回 `without_watermark: true` 时，`download_image[uri].url` 为 `cgen_wm0` 无损原图（与官方开启「去水印导出」一致）。
 */
async function fetchOfficialWithoutWatermark(
  page: MuseCdpClient,
  options: { uris?: string[]; vids?: string[] },
  signal?: AbortSignal,
): Promise<{
  withoutWatermark: boolean;
  declined?: boolean;
  downloads?: Map<string, string>;
  imageUrls: string[];
  videos: Array<{ vid: string; downloadUrl?: string; videoModel?: unknown }>;
}> {
  const uris = [...new Set((options.uris ?? []).filter(Boolean))].slice(0, 20);
  const vids = [...new Set((options.vids ?? []).filter(Boolean))].slice(0, 20);
  if (!uris.length && !vids.length) return { withoutWatermark: false, imageUrls: [], videos: [] };

  const raw = await page.js<{
    withoutWatermark?: boolean;
    downloadImage?: Record<string, { url?: string }>;
    previewImage?: Record<string, { url?: string }>;
    downloadVideo?: Record<string, { download_url?: string; video_model?: unknown }>;
    previewVideo?: Record<string, { download_url?: string; video_model?: unknown }>;
  }>(`(async () => {
    try {
      const cookie = (name) => { const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : ''; };
      const headers = { 'Content-Type': 'application/json', 'agw-js-conv': 'str' };
      const csrf = cookie('passport_csrf_token');
      if (csrf) headers['x-tt-passport-csrf-token'] = csrf;
      const aid = location.hostname.indexOf('dola.com') >= 0 ? '495671' : '497858';
      const res = await fetch('/creativity/resource/get_without_watermark?version_code=20800&language=zh&device_platform=web&aid=' + aid, {
        method: 'POST', credentials: 'include', headers,
        body: JSON.stringify(${JSON.stringify({ ...(uris.length ? { uri: uris } : {}), ...(vids.length ? { vid: vids } : {}) })}),
      });
      if (!res.ok) return {};
      const json = await res.json();
      const data = json && json.data;
      if (!data || json.code !== 0) return {};
      return {
        withoutWatermark: data.without_watermark,
        downloadImage: data.download_image || {},
        previewImage: data.preview_image || {},
        downloadVideo: data.download_video || {},
        previewVideo: data.preview_video || {},
      };
    } catch { return {}; }
  })()`, { awaitPromise: true, timeoutMs: 15000 }).catch(() => null);

  if (raw?.withoutWatermark !== true) return { withoutWatermark: false, declined: raw?.withoutWatermark === false, imageUrls: [], videos: [] };

  // 按资源 ID 关联正式下载文件。旧版 Dola 仍用其独立的候选列表。
  const downloads = new Map<string, string>();
  const imageUrls: string[] = [];
  for (const uri of uris) {
    const url = raw.downloadImage?.[uri]?.url;
    if (typeof url === "string" && /^https?:\/\//i.test(url)) downloads.set(uri, url);
    for (const candidate of [raw.downloadImage?.[uri]?.url, raw.previewImage?.[uri]?.url]) {
      if (typeof candidate === "string" && /^https?:\/\//i.test(candidate) && !imageUrls.includes(candidate)) {
        imageUrls.push(candidate);
      }
    }
  }

  const videos: Array<{ vid: string; downloadUrl?: string; videoModel?: unknown }> = [];
  for (const vid of vids) {
    const item = raw.downloadVideo?.[vid] ?? raw.previewVideo?.[vid];
    if (!item) continue;
    videos.push({
      vid,
      ...(typeof item.download_url === "string" && /^https?:\/\//i.test(item.download_url) ? { downloadUrl: item.download_url } : {}),
      ...(item.video_model ? { videoModel: item.video_model } : {}),
    });
  }
  return { withoutWatermark: true, downloads, imageUrls, videos };
}

function isCleanImageUrlCandidate(url: string): boolean {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return false;
  const u = url.replace(/\\u0026/g, "&").replace(/&amp;/g, "&").toLowerCase();
  // 官方无水印导出通道（cgen_wm0 / lr=unwatermarked / image_ori_raw / image_raw / ppe_image_raw）视为干净原图
  if (/cgen_wm0|lr=unwatermarked|ppe_image_raw|image_ori_raw|image_raw/i.test(u) && !/lwm|downsize_watermark/i.test(u)) {
    return true;
  }
  // 明确拦截任何带水印模板或水印参数的图片 URL（如 ppe_i_dld_wm_15、ppe_i_pre_wm_15、ppe_hcg_wm_1_5、lwm 等）
  if (/watermark|downsize_watermark|cgen_lwm|_lwm|lwm_|_wm_|ppe_[a-z0-9_]*wm|logo_type=watermark/i.test(u)) return false;
  return true;
}

/**
 * 从生成事件块中提取「生成的图片」条目（排除用户上传的参考图 attachment_block），按生成顺序排列。
 * 兼容官方三种返回块：2074 creation_block、10084 rich_media_layout_block、10010 gen_image_block、content_type 2010。
 */
type GeneratedImageEntry = { key: string; uri: string | null; urls: string[]; originals?: string[] };

function extractGeneratedImageEntriesFromEvents(events: string[]): GeneratedImageEntry[] {
  const byKey = new Map<string, GeneratedImageEntry>();

  const collectFromImageObj = (image: Record<string, unknown>, fallbackKey?: string) => {
    const rawKey = String(image.key ?? image.uri ?? fallbackKey ?? "").trim();
    const uriFromKey = extractTosResourceUri(String(image.key ?? "")) || extractTosResourceUri(String(image.uri ?? ""));
    const candidates = [
      (image.image_ori_raw as { url?: string } | undefined)?.url,
      (image.image_raw as { url?: string } | undefined)?.url,
      (image.image_ori as { url?: string } | undefined)?.url,
      image.origin_url,
      image.download_url,
      (image.image_preview as { url?: string } | undefined)?.url,
      image.url,
      typeof image.uri === "string" && /^https?:\/\//i.test(image.uri) ? image.uri : undefined,
    ]
      .filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u))
      .map(u => u.replace(/\\u0026/g, "&").replace(/&amp;/g, "&"));
    const originals = [image.image_ori_raw, image.image_raw].map(value => unwrapDoubaoEvent(value)?.url)
      .filter((url): url is string => typeof url === "string" && /^https?:\/\//i.test(url))
      .map(url => url.replace(/\\u0026/g, "&").replace(/&amp;/g, "&"));
    const cleanCandidates = candidates.filter(isCleanImageUrlCandidate);
    const orderedUrls = [...cleanCandidates, ...candidates.filter(u => !cleanCandidates.includes(u))];
    const dedupeKey = uriFromKey || originals[0] || orderedUrls[0] || rawKey;
    if (!dedupeKey) return;
    const existing = byKey.get(dedupeKey);
    if (existing) {
      if (!existing.uri && uriFromKey) existing.uri = uriFromKey;
      existing.originals = [...new Set([...originals, ...existing.originals ?? []])];
      for (const u of orderedUrls) {
        if (!existing.urls.includes(u)) existing.urls.push(u);
      }
    } else {
      byKey.set(dedupeKey, { key: dedupeKey, uri: uriFromKey, urls: orderedUrls, originals });
    }
  };

  const readCreations = (creations: unknown) => {
    if (!Array.isArray(creations)) return;
    for (const c of creations as Array<Record<string, unknown>>) {
      if (!c || Number(c.type) !== 1) continue;
      const image = unwrapDoubaoEvent(c.image) as Record<string, unknown> | null;
      if (image) collectFromImageObj(image, typeof c.id === "string" ? c.id : undefined);
    }
  };

  const readBlock = (blockRaw: unknown) => {
    const block = unwrapDoubaoEvent(blockRaw);
    if (!block) return;
    const bt = Number(block.block_type);
    const content = unwrapDoubaoEvent(block.content) ?? {};
    const contentObj = unwrapDoubaoEvent(block.content_obj) ?? {};
    if (bt === 2074) {
      readCreations(
        (content.creation_block as Record<string, unknown> | undefined)?.creations
        ?? (contentObj.creation_block as Record<string, unknown> | undefined)?.creations
        ?? contentObj.creations
        ?? content.creations,
      );
    } else if (bt === 10084) {
      const layout = (content.rich_media_layout_block ?? contentObj.rich_media_layout_block ?? content) as Record<string, unknown>;
      readCreations(layout.creations);
      const media = Array.isArray(layout?.media) ? layout.media as Array<Record<string, unknown>> : [];
      for (const item of media) {
        const creation = unwrapDoubaoEvent(item?.creation) as Record<string, unknown> | null;
        if (!creation || Number(creation.type) !== 1) continue;
        const image = unwrapDoubaoEvent(creation.image) as Record<string, unknown> | null;
        if (image) collectFromImageObj(image);
      }
    } else if (bt === 10010) {
      const genBlock = (content.gen_image_block ?? contentObj.gen_image_block ?? content) as Record<string, unknown>;
      const images = Array.isArray(genBlock?.images) ? genBlock.images as Array<Record<string, unknown>> : [];
      for (const item of images) {
        // gen_image_block 的 item.uri 常是完整 CDN URL（含 watermark 模板），提取其真实 TOS 资源 URI
        const uri = extractTosResourceUri(String(item.uri ?? item.key ?? ""));
        collectFromImageObj({ ...item, key: uri ?? item.key ?? item.uri }, uri ?? undefined);
      }
    }
  };

  const readBlocks = (blocks: unknown) => {
    if (!Array.isArray(blocks)) return;
    for (const b of blocks) readBlock(b);
  };

  const readContainer = (val: unknown, depth = 0) => {
    if (depth > 5) return;
    const container = unwrapDoubaoEvent(val);
    if (!container) return;
    if (Number(container.user_type) === 1 || container.role === "user") return;
    if (Array.isArray(container)) return readBlocks(container);
    if (container.block_type) readBlock(container);
    if (container.message) readContainer(container.message, depth + 1);
    const data = unwrapDoubaoEvent(container.event_data);
    if (data) readContainer(data, depth + 1);
    if (container.content_block) readBlocks(container.content_block);
    if (container.content_blocks) readBlocks(container.content_blocks);
    if (container.content_blocks_v2) readBlocks(container.content_blocks_v2);
    if (container.content) {
      const c = unwrapDoubaoEvent(container.content);
      if (c && (c.content_block || c.content_blocks || c.content_blocks_v2)) readContainer(c, depth + 1);
    }
    // content_type 2010 (samantha 图片块)
    if (Number(container.content_type) === 2010) {
      const content = unwrapDoubaoEvent(container.content);
      const items = Array.isArray(content?.data) ? content.data as Array<Record<string, unknown>> : [];
      for (const item of items) {
        collectFromImageObj({ ...item, key: item.key ?? item.uri ?? item.id });
      }
    }
    const packets = unwrapDoubaoEvent(unwrapDoubaoEvent(container.ext)?.creation_full_content);
    if (Array.isArray(packets)) {
      for (const p of packets as Array<{ BlockInfo?: { BlockContent?: unknown } }>) {
        const bc = p?.BlockInfo?.BlockContent;
        readContainer(bc, depth + 1);
        const parsedBc = unwrapDoubaoEvent(bc);
        if (parsedBc?.block_type) readBlock(parsedBc);
      }
    }
    if (Array.isArray(container.patch_op)) {
      for (const op of container.patch_op as Array<{ patch_object?: number; patch_value?: unknown }>) {
        if (op && (op.patch_object === 1 || op.patch_object === 50 || op.patch_value)) {
          readContainer(op.patch_value, depth + 1);
        }
      }
    }
  };

  for (const raw of events) {
    const event = unwrapDoubaoEvent(raw);
    if (!event) continue;
    readContainer(event);
  }
  return [...byKey.values()];
}

function extractTosUrisFromEvents(events: string[]): string[] {
  // 只收集生成块中的 TOS URI（绝不把用户上传的参考图 URI 当生成结果下载！）
  return extractGeneratedImageEntriesFromEvents(events)
    .map(entry => entry.uri)
    .filter((u): u is string => Boolean(u));
}

function extractVidsFromText(text: string): string[] {
  const vids = new Set<string>();
  for (const m of text.matchAll(/"vid"\s*:\s*"([A-Za-z0-9_-]{8,80})"/g)) vids.add(m[1]!);
  for (const m of text.matchAll(/[?&]vid=([A-Za-z0-9_-]{8,80})/g)) vids.add(m[1]!);
  return [...vids];
}

type PulledChainVideo = {
  vid: string;
  videoModel?: Record<string, unknown>;
  downloadUrl?: string;
  urls: string[];
};

type PulledDoubaoChain = {
  statusCode: number;
  messageCount: number;
  text: string;
  imageEntries: GeneratedImageEntry[];
  needsImageConfirmation?: boolean;
  videos: PulledChainVideo[];
};

function isLikelyPlaceholderImageEntry(entry: { key: string; uri: string | null; urls: string[] }): boolean {
  const blob = `${entry.key} ${entry.uri ?? ""} ${entry.urls.join(" ")}`.toLowerCase();
  if (/9a2cc9beb40cb5f3e801a803dec2aa47|user-avatar|passport-sign|app_icon/.test(blob)) return true;
  // 若 URL 是 tplv-downsize / image-thumb 小缩略图且完全没有原图字段，不算无水印高清原图
  const hasRawCandidate = entry.urls.some(u => isCleanImageUrlCandidate(u) && !/downsize|image-thumb|image_thumb/i.test(u));
  return !hasRawCandidate;
}

/**
 * 通过官方 IM 接口 `/im/chain/single` 拉取指定会话的消息链。
 * 用于 SSE 流结束后异步完成的图片（`image_ori_raw`）与视频（`video_model` / `download_url`）可靠取回。
 * 注意：只对未删除（`deleted !== true`）的会话有效；归档（`operate_type: 8`）的会话依然可正常读取。
 */
export async function pullDoubaoChainMessages(
  page: MuseCdpClient,
  conversationId: string,
  platform: DoubaoPlatform,
  signal?: AbortSignal,
  includeImageResources = false,
): Promise<PulledDoubaoChain> {
  signal?.throwIfAborted();
  if (!/^\d{6,32}$/.test(conversationId)) {
    return { statusCode: -1, messageCount: 0, text: "", imageEntries: [], videos: [] };
  }
  const aid = platform === "dola" ? "495671" : "497858";
  const res = await page.js<{ statusCode?: number; messages?: unknown[] }>(`(async () => {
    try {
      const attempt = async (ct) => {
        const r = await fetch('/im/chain/single?version_code=20800&language=zh&device_platform=web&aid=${aid}', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json; encoding=utf-8', 'Agw-Js-Conv': 'str' },
          body: JSON.stringify({
            cmd: 3100,
            uplink_body: { pull_singe_chain_uplink_body: { conversation_id: ${JSON.stringify(conversationId)}, anchor_index: 9007199254740991, conversation_type: ct, direction: 1, limit: 50, ext: {}, filter: { index_list: [] } } },
            sequence_id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())),
            channel: 2, version: '1',
          }),
        });
        return await r.json();
      };
      let j = await attempt(3);
      if (Number(j && j.status_code) !== 0) {
        try { j = await attempt(1); } catch {}
      }
      const msgs = (j && j.downlink_body && j.downlink_body.pull_singe_chain_downlink_body && j.downlink_body.pull_singe_chain_downlink_body.messages) || [];
      return { statusCode: Number((j && (j.status_code != null ? j.status_code : j.code)) ?? -1), messages: msgs };
    } catch (e) { return { statusCode: -2, messages: [] }; }
  })()`, { awaitPromise: true, timeoutMs: 20000 }).catch(() => ({ statusCode: -3, messages: [] as unknown[] }));

  const statusCode = Number(res?.statusCode ?? -1);
  const rawMsgs = Array.isArray(res?.messages) ? res.messages as Array<Record<string, unknown>> : [];
  const syntheticEvents: string[] = [];
  const videosByKey = new Map<string, PulledChainVideo>();
  let text = "";

  const collectBlocks = (blocks: unknown[]) => {
    for (const rawB of blocks) {
      const b = unwrapDoubaoEvent(rawB);
      if (!b) continue;
      const bt = Number(b.block_type);
      const content = unwrapDoubaoEvent(b.content) ?? (b.content_obj && typeof b.content_obj === "object" ? b.content_obj as Record<string, unknown> : null);
      if (!content) continue;
      if (bt === 10000) {
        const tb = content.text_block as { text?: unknown } | undefined;
        if (typeof tb?.text === "string") text += tb.text + "\n";
      }
      if (bt === 2074 || bt === 10084) {
        const cb = (content.creation_block as Record<string, unknown> | undefined) ?? (content.rich_media_layout_block as Record<string, unknown> | undefined);
        const creations = Array.isArray(cb?.creations) ? cb.creations : [];
        for (const rawC of creations) {
          const c = unwrapDoubaoEvent(rawC);
          if (!c || Number(c.type) !== 2) continue;
          const v = unwrapDoubaoEvent(c.video);
          if (!v) continue;
          const vid = String(v.vid ?? v.video_id ?? "").trim();
          let vm: Record<string, unknown> | undefined;
          try {
            const parsed = typeof v.video_model === "string" ? JSON.parse(v.video_model) : v.video_model;
            if (parsed && typeof parsed === "object") vm = parsed as Record<string, unknown>;
          } catch {}
          const downloadUrl = typeof v.download_url === "string" && /^https?:\/\//i.test(v.download_url)
            ? v.download_url.replace(/^http:\/\//i, "https://")
            : undefined;
          const urls: string[] = [];
          if (vm && vm.video_list && typeof vm.video_list === "object") {
            try {
              const cleanU = selectCleanVideoUrl(vm, false);
              if (cleanU) urls.push(cleanU);
            } catch {}
          }
          if (downloadUrl && !urls.includes(downloadUrl)) urls.push(downloadUrl);
          const dedupe = vid || urls[0] || JSON.stringify(v).slice(0, 60);
          if (!dedupe) continue;
          const existing = videosByKey.get(dedupe);
          if (existing) {
            if (!existing.videoModel && vm) existing.videoModel = vm;
            for (const u of urls) if (!existing.urls.includes(u)) existing.urls.push(u);
          } else {
            videosByKey.set(dedupe, { vid, ...(vm ? { videoModel: vm } : {}), ...(downloadUrl ? { downloadUrl } : {}), urls });
          }
        }
      }
    }
  };

  for (const m of rawMsgs) {
    if (Number(m.user_type) === 1 || m.role === "user") continue;
    let blocks: unknown[] | null = null;
    if (typeof m.content === "string") {
      try {
        const p = JSON.parse(m.content);
        if (Array.isArray(p)) blocks = p;
        else if (p && typeof p === "object" && typeof p.text === "string") text += p.text + "\n";
      } catch {}
    }
    if (!blocks?.length && Array.isArray(m.content_block)) blocks = m.content_block;
    if (!blocks?.length && Array.isArray(m.content)) blocks = m.content;
    if (blocks?.length) collectBlocks(blocks);
    if (blocks?.length || includeImageResources) syntheticEvents.push(JSON.stringify(blocks ? { ...m, content_block: blocks } : m));
  }

  const allImageEntries = extractGeneratedImageEntriesFromEvents(syntheticEvents)
    .filter(entry => includeImageResources || !isLikelyPlaceholderImageEntry(entry));
  // 仅原会话首轮明确询问是否开始生图、且没有任何工具调用或媒体时才允许确认。
  const needsImageConfirmation = includeImageResources && statusCode === 0 && rawMsgs.length === 2
    && syntheticEvents.length === 1 && !allImageEntries.length
    && !/doubao_create_picture|image_generation|async_task_id|rc_gen_image|image_ori|image_preview|gen_image_block/i.test(syntheticEvents[0]!)
    && /(?:do you want me to|would you like me to|shall i) (?:directly )?(?:launch|start|generate|create)(?: the)? (?:image|picture)[^?\n]{0,90}\?\s*$|(?:是否|要我|需要我|要不要)(?:直接|现在|立即|开始|为你|帮你|按此提示词){0,4}(?:生成图片|生图|出图)(?:吗)?[？?]\s*$/i.test(text)
    && !/another (?:image|picture)|regenerat|再生成|重新生成|正在生成/.test(text);

  return {
    statusCode,
    messageCount: rawMsgs.length,
    text: text.trim(),
    imageEntries: allImageEntries,
    needsImageConfirmation,
    videos: [...videosByKey.values()],
  };
}


function isDolaImageDailyQuotaText(text: string, rawJoined = ""): boolean {
  const combined = `${text}\n${rawJoined}`;
  if (!combined.trim()) return false;
  return /免费(?:数量|次数|额度)?(?:已)?(?:用完|耗尽)|今日[^。\n]{0,12}免费[^。\n]{0,10}(?:用完|耗尽)|out of (?:free )?credits|daily (?:free )?(?:image|picture)?\s*limit/i.test(combined)
    || (/doubao_create_picture/.test(combined) && /is_subs_cta|cta_limit|answer_quota_limit|single_function_limit/i.test(combined));
}

function isDoubaoImagePointQuotaText(text: string, rawJoined = ""): boolean {
  const combined = `${text}\n${rawJoined}`;
  if (!combined.trim()) return false;
  return /点数不足|额度点不足|额度已?用完|本月额度已用完|当前权益不可使用|升级到标准套餐|升级.{0,6}套餐.{0,8}额度/i.test(combined)
    || (/doubao_create_picture/.test(combined) && /cta_limit|paid_quota_exhausted|wall_scenario/i.test(combined));
}

/**
 * 下载无水印原画视频：优先解包 video_model 内 `lr=unwatermarked` 的 `video_list`，其次 `fallback_api` 与官方无水印接口。
 */
async function downloadCleanVideoFromCandidates(
  page: MuseCdpClient,
  account: DoubaoAccountRecord,
  candidates: {
    videos?: PulledChainVideo[];
    urls?: string[];
    vids?: string[];
    downloadUrlsFallback?: string[];
  },
  signal?: AbortSignal,
): Promise<DoubaoGeneratedAsset | null> {
  const cookieHeader = buildCookieHeader(account.cookies);
  const seenModel = new Set<string>();
  for (const item of candidates.videos ?? []) {
    const key = item.vid || item.urls[0] || "";
    if (key && seenModel.has(key)) continue;
    if (key) seenModel.add(key);
    if (item.videoModel) {
      try {
        const dl = await downloadCleanHdVideo(
          { vid: item.vid, model: item.videoModel as SharedDoubaoVideo["model"], ...(item.downloadUrl ? { directUrls: [item.downloadUrl] } : {}) },
          account.proxy ?? null,
          signal,
          cookieHeader,
        );
        if (dl.data.byteLength >= 8192) return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
      } catch {}
    }
    for (const u of item.urls) {
      if (/watermark|logo_type=1/i.test(u)) continue;
      try {
        const dl = await downloadMediaBytes(page, u, account, "video", signal);
        if (dl.data.byteLength >= 8192) return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
      } catch {}
    }
  }

  const vids = [...new Set([...(candidates.vids ?? []), ...(candidates.urls ?? []).flatMap(u => extractVidsFromText(u)), ...((candidates.videos ?? []).map(v => v.vid).filter(Boolean))])];
  if (vids.length) {
    const clean = await fetchOfficialWithoutWatermark(page, { vids }, signal)
      .catch(() => ({ withoutWatermark: false, imageUrls: [] as string[], videos: [] as Array<{ vid: string; downloadUrl?: string; videoModel?: unknown }> }));
    if (clean.withoutWatermark) {
      for (const item of clean.videos) {
        if (item.videoModel) {
          try {
            const vm = (typeof item.videoModel === "string" ? JSON.parse(item.videoModel) : item.videoModel) as Record<string, unknown>;
            const dl = await downloadCleanHdVideo({ vid: item.vid, model: vm as SharedDoubaoVideo["model"] }, account.proxy ?? null, signal, cookieHeader);
            if (dl.data.byteLength >= 8192) return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
          } catch {}
        }
        if (item.downloadUrl) {
          try {
            const dl = await downloadMediaBytes(page, item.downloadUrl, account, "video", signal);
            if (dl.data.byteLength >= 8192) return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
          } catch {}
        }
      }
    }
  }

  const urls = [...(candidates.urls ?? []), ...(candidates.downloadUrlsFallback ?? [])].filter(Boolean);
  const ordered = [...urls.filter(u => !/watermark|logo_type=1/i.test(u)), ...urls.filter(u => /watermark|logo_type=1/i.test(u))];
  for (const u of ordered) {
    try {
      const dl = await downloadMediaBytes(page, u, account, "video", signal);
      if (dl.data.byteLength >= 8192) return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
    } catch {}
  }
  return null;
}

/** 优先取回官方无水印图片；无水印接口不可用时回退到已解析的原图 URL。 */
async function downloadImageWithoutWatermark(
  page: MuseCdpClient,
  fallbackUrls: string[],
  uris: string[],
  account: DoubaoAccountRecord,
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; mimeType: string }> {
  const allUris = [...new Set([...uris, ...fallbackUrls.map(extractTosResourceUri).filter((x): x is string => Boolean(x))])];
  if (allUris.length) {
    const clean = await fetchOfficialWithoutWatermark(page, { uris: allUris }, signal).catch(() => ({ withoutWatermark: false, imageUrls: [], videos: [] }));
    if (clean.withoutWatermark && clean.imageUrls.length) {
      for (const u of clean.imageUrls) {
        signal?.throwIfAborted();
        try {
          const dl = await downloadMediaBytes(page, u, account, "image", signal);
          if (dl.data.byteLength >= 30_000) return dl;
        } catch {
          // 尝试下一个无水印地址
        }
      }
    }
  }
  let lastError: unknown = new Error("未找到可用的无水印图片地址");
  const cleanFallbacks = fallbackUrls.filter(isCleanImageUrlCandidate);
  for (const url of cleanFallbacks) {
    try {
      return await downloadMediaBytes(page, url, account, "image", signal);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function withDoubaoAccountPage<T>(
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
  const view = taskViews.get(account);

  try {
    const args = [
      chromium.path,
      "--headless=new",
      "--window-size=1280,900",
      "--disable-blink-features=AutomationControlled",
      "--disable-quic",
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
      "--remote-allow-origins=*",
      `--user-data-dir=${profileDir}`,
    ];
    if (account.proxy?.server) {
      if (!account.proxy.username) {
        args.push(`--proxy-server=${account.proxy.server}`);
      } else {
        proxyRelay = new MuseProxyRelay(account.proxy);
        const localProxy = await proxyRelay.start();
        args.push(`--proxy-server=${localProxy}`, "--proxy-bypass-list=<-loopback>");
      }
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
    if (view) view.page = pageCdp;
    pageTaskStartTimeByPage.set(pageCdp, Date.now());
    await pageCdp.send("Network.enable");
    await pageCdp.send("Page.enable");
    await pageCdp.send("Runtime.enable");
    await pageCdp.send("DOM.enable");
    await applyConsistentHeadlessUserAgent((method, params, timeout) => pageCdp!.send(method, params, timeout));
    await pageCdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    await pageCdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    }).catch(() => {});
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
    await restorePageStorage(pageCdp, account);

    await injectCookiesToPage(pageCdp, account);
    await navigateWithRetry(pageCdp, meta.chatUrl, signal);

    const result = await fn({ page: pageCdp, downloadDir });

    // 回收刷新后的 Cookie 与 localStorage
    const harvested = await harvestPageSession(pageCdp, account.platform).catch(() => ({ cookies: {}, cookiesExp: {}, localStorage: {} }));
    if (hasEssentialDoubaoCookie(account.platform, harvested.cookies) && account.id) {
      await doubaoStore.syncSessionData(account.id, {
        cookies: harvested.cookies,
        cookiesExp: harvested.cookiesExp,
        localStorage: harvested.localStorage,
      }).catch(() => {});
    }

    return result;
  } finally {
    view?.unbind();
    // 无论成功、失败还是取消，都在关闭页面之前归档本次后台任务新建的官方会话（只归档不删除）。
    if (pageCdp) {
      await archiveTrackedDoubaoConversations(pageCdp, account.platform).catch(() => {});
    }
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
  createdAccountId: string | null;
  lastCapturedSession: { cookies: Record<string, string>; cookiesExp: Record<string, number>; localStorage: Record<string, string> } | null;
  finalizing: boolean;
};

function idleSessionState(platform: DoubaoPlatform): DoubaoInteractiveSessionState {
  return {
    active: false,
    sessionId: "",
    status: "idle",
    mode: "add",
    platform,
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
}

let lastSessionState: DoubaoInteractiveSessionState = idleSessionState("doubao");

// 豆包与 Dola 各自独立的交互登录会话槽位：互不打断、互不抢弹窗、状态互不串台。
const activeSessions = new Map<DoubaoPlatform, ActiveSessionRuntime>();
const lastSessionStates = new Map<DoubaoPlatform, DoubaoInteractiveSessionState>([
  ["doubao", lastSessionState],
  ["dola", idleSessionState("dola")],
]);

function updateSessionStateFor(platform: DoubaoPlatform, patch: Partial<DoubaoInteractiveSessionState>) {
  const prev = lastSessionStates.get(platform) ?? idleSessionState(platform);
  const next = { ...prev, ...patch, platform, updatedAt: Date.now() };
  lastSessionStates.set(platform, next);
  const runtime = activeSessions.get(platform);
  if (runtime) runtime.state = next;
  if (platform === "doubao") lastSessionState = next;
}

async function cleanupSessionRuntime(runtime: ActiveSessionRuntime): Promise<void> {
  if (runtime.stopped) return;
  runtime.stopped = true;
  if (runtime.pollTimer) {
    clearInterval(runtime.pollTimer);
    runtime.pollTimer = null;
  }
  if (activeSessions.get(runtime.state.platform) === runtime) activeSessions.delete(runtime.state.platform);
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
    if (activePage.url && activePage.url !== runtime.state.currentUrl) {
      updateSessionStateFor(runtime.state.platform, { currentUrl: activePage.url });
    }
    const pageCdp = await new MuseCdpClient().connect(activePage.wsUrl, 4000).catch(() => null);
    if (!pageCdp) return;
    try {
      const snapshot = await inspectLoginPrompt(pageCdp, "doubao");
      if (snapshot.ready || snapshot.hasCaptcha || snapshot.pageUrl) {
        updateSessionStateFor(runtime.state.platform, { prompt: snapshot });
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
  const plat = runtime.state.platform;
  try {
    const info = await inspectInteractiveBrowser(runtime.browser, plat);
    const meta = platformMeta(plat);
    if (info.activeUrl && info.activeUrl !== runtime.state.currentUrl) {
      updateSessionStateFor(plat, { currentUrl: info.activeUrl });
    }

    if (info.regionRestricted) {
      updateSessionStateFor(plat, {
        message: `${meta.label} 提示当前地区受限，请为该账号配置可用代理后重试`,
      });
      await refreshDoubaoLoginPrompt(runtime);
      return false;
    }

    const hasSession = hasEssentialDoubaoCookie(plat, info.cookies);
    if (hasSession) {
      runtime.lastCapturedSession = { cookies: info.cookies, cookiesExp: info.cookiesExp, localStorage: info.localStorage };
    }
    if (!hasSession) {
      if (runtime.state.mode === "session" && !force) return false;
      if (force) {
        throw Object.assign(
          new Error(`尚未在浏览器中检测到有效的 ${meta.label} 登录态，请先完成登录后再读取`),
          { status: 400 },
        );
      }
      await refreshDoubaoLoginPrompt(runtime);
      return false;
    }

    if (runtime.state.mode === "session") {
      if (!force && runtime.state.targetAccountId) {
        if (Date.now() - runtime.lastSyncedAt >= 8000) {
          runtime.lastSyncedAt = Date.now();
          await doubaoStore.syncSessionData(runtime.state.targetAccountId, {
            cookies: info.cookies,
            cookiesExp: info.cookiesExp,
            localStorage: info.localStorage,
            replaceAll: true,
          }).catch(() => {});
        }
        return false;
      }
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

    updateSessionStateFor(plat, { status: "capturing", message: "正在读取登录态与设备凭证…" });

    let savedId = runtime.state.targetAccountId ?? runtime.createdAccountId;
    const isExistingTarget = runtime.state.mode === "relogin" || runtime.state.mode === "verify" || runtime.state.mode === "session" || Boolean(runtime.createdAccountId);
    if (savedId && isExistingTarget) {
      await doubaoStore.syncSessionData(savedId, {
        cookies: info.cookies,
        cookiesExp: info.cookiesExp,
        localStorage: info.localStorage,
        replaceAll: true,
        markHealthy: true,
      });
      if (runtime.proxyConfig !== null) {
        await doubaoStore.updateAccount(savedId, { proxy: runtime.proxyConfig }).catch(() => {});
      }
    } else {
      // 按平台 + 核心会话 Cookie 去重，避免顶栏登录已有账号产生重复卡片
      const records = await doubaoStore.listRecords().catch(() => []);
      const sessKey = plat === "dola" ? (info.cookies["sessionid"] || info.cookies["sessionid_ss"] || "") : (info.cookies["sessionid"] || info.cookies["sessionid_ss"] || "");
      const duplicate = sessKey ? records.find(r => r.platform === plat && (r.cookies["sessionid"] === sessKey || r.cookies["sessionid_ss"] === sessKey)) : undefined;
      if (duplicate) {
        savedId = duplicate.id;
        runtime.createdAccountId = duplicate.id;
        await doubaoStore.syncSessionData(savedId, { cookies: info.cookies, cookiesExp: info.cookiesExp, localStorage: info.localStorage, replaceAll: true, markHealthy: true });
      } else {
        const created = await doubaoStore.addAccount({
          label: runtime.state.label || undefined,
          platform: plat,
          cookies: info.cookies,
          cookiesExp: info.cookiesExp,
          localStorage: info.localStorage,
          proxy: runtime.proxyConfig,
          health: "healthy",
        });
        savedId = created.id;
        runtime.createdAccountId = created.id;
      }
    }

    runtime.finalizing = true;
    updateSessionStateFor(plat, {
      active: true,
      status: "capturing",
      accountId: savedId,
      prompt: null,
      message: `${meta.label} 登录成功，正在自动识别昵称、头像、手机号或邮箱、订阅套餐与点数…`,
    });
    // 先关闭登录窗口，再在独立无头环境跑与「重新识别」完全一致的整套识别（昵称/头像/邮箱或手机号/套餐/点数/登录状态）。
    await runtime.browser.close().catch(() => {});
    if (savedId) {
      await recheckDoubaoAccountFull(savedId);
      await refreshDoubaoAccountEntitlement(savedId).catch(() => null);
    }

    const doneText = runtime.state.mode === "session"
      ? `${meta.label} 账号会话已同步并完成资料与点数识别`
      : runtime.state.mode === "verify"
        ? `${meta.label} 人机验证已同步，账号资料与额度已自动识别`
        : runtime.state.mode === "relogin"
          ? `${meta.label} 重新登录成功，已自动识别账号资料与点数`
          : `${meta.label} 账号登录成功，已自动识别昵称、头像、套餐与点数`;

    updateSessionStateFor(plat, {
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

export function getDoubaoInteractiveStatus(platform?: DoubaoPlatform): DoubaoInteractiveSessionState {
  if (platform) return { ...(lastSessionStates.get(platform) ?? idleSessionState(platform)) };
  // 未指定平台时返回当前活跃的平台会话，便于旧调用兼容
  for (const p of ["doubao", "dola"] as const) {
    if (activeSessions.get(p) && !activeSessions.get(p)!.stopped) {
      return { ...activeSessions.get(p)!.state };
    }
  }
  return { ...lastSessionState };
}

export function getDoubaoInteractiveStatuses(): Record<DoubaoPlatform, DoubaoInteractiveSessionState> {
  return {
    doubao: { ...(lastSessionStates.get("doubao") ?? idleSessionState("doubao")) },
    dola: { ...(lastSessionStates.get("dola") ?? idleSessionState("dola")) },
  };
}

function resolveSessionRuntime(platform?: DoubaoPlatform): ActiveSessionRuntime | null {
  if (platform) return activeSessions.get(platform) ?? null;
  for (const r of activeSessions.values()) {
    if (!r.stopped) return r;
  }
  return null;
}

export async function focusDoubaoInteractiveWindow(platform?: DoubaoPlatform): Promise<{ ok: boolean }> {
  const runtime = resolveSessionRuntime(platform);
  if (!runtime || runtime.stopped) {
    throw Object.assign(new Error("当前没有活跃的豆包/Dola 浏览器窗口"), { status: 400 });
  }
  const ok = await runtime.browser.focusWindow();
  return { ok };
}

export async function startDoubaoInteractiveSession(params: {
  platform?: DoubaoPlatform;
  mode?: "add" | "relogin" | "verify" | "session";
  accountId?: string;
  label?: string;
  proxy?: unknown;
}): Promise<DoubaoInteractiveSessionState> {
  const desktop = await detectDesktopVisibility();
  const chromium = await detectDoubaoChromium();
  if (!chromium.path) {
    throw Object.assign(
      new Error("未检测到本机 Chrome / Edge 浏览器，请在「运行设置」中填写浏览器路径，或点击「导入 Cookie」手动导入"),
      { status: 400 },
    );
  }

  const mode = params.mode ?? (params.accountId ? "relogin" : "add");
  let existingAccount: DoubaoAccountRecord | null = null;
  if (mode === "relogin" || mode === "verify" || mode === "session") {
    if (!params.accountId) throw Object.assign(new Error("缺少目标账号 ID"), { status: 400 });
    existingAccount = await doubaoStore.getAccount(params.accountId);
    if (!existingAccount) throw Object.assign(new Error("未找到目标豆包/Dola 账号"), { status: 404 });
  }

  const platform: DoubaoPlatform = existingAccount?.platform ?? (params.platform === "dola" ? "dola" : "doubao");
  const meta = platformMeta(platform);
  const prevRuntime = activeSessions.get(platform);
  if (prevRuntime && !prevRuntime.stopped) {
    await cleanupSessionRuntime(prevRuntime);
  }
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
            await restorePageStorage(pageCdp, existingAccount);
            if (mode === "verify" || mode === "session") {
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
      mode === "session"
        ? `已加载该账号 Cookie 并打开 ${meta.label} 真实会话页面，窗口保持打开供你查看；关闭窗口或点击同步后自动更新资料与点数。`
        : mode === "verify"
        ? `正在加载 ${meta.label} 会话页面，完成后点击「已完成，同步并关闭」`
        : desktop.visible
          ? `正在加载 ${meta.label} 登录面板，可在窗口或下方直接登录/扫码，完成后自动同步并保存`
          : `正在加载 ${meta.label} 登录选项，请直接在下方完成登录，成功后将自动读取 Cookie 并保存`;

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
      createdAccountId: null,
      lastCapturedSession: null,
      finalizing: false,
    };
    activeSessions.set(platform, runtime);
    lastSessionStates.set(platform, state);
    if (platform === "doubao") lastSessionState = state;

    if (mode === "add" || mode === "relogin") {
      void openDoubaoLoginDialog(browser, platform)
        .then(() => refreshDoubaoLoginPrompt(runtime))
        .catch(() => {});
    } else {
      void refreshDoubaoLoginPrompt(runtime);
    }

    browser.onExit(() => {
      if (runtime.stopped || runtime.finalizing) return;
      const closedTargetId = runtime.state.targetAccountId ?? runtime.createdAccountId;
      const isSessionClose = runtime.state.mode === "session" && Boolean(closedTargetId);
      if (isSessionClose && closedTargetId) {
        updateSessionStateFor(platform, {
          active: false,
          status: "success",
          accountId: closedTargetId,
          prompt: null,
          message: `${meta.label} 账号窗口已关闭，正在后台同步最新资料与点数`,
        });
        void cleanupSessionRuntime(runtime);
        void recheckDoubaoAccountFull(closedTargetId);
        return;
      }
      // 非 session 登录窗口被用户手动关闭：只要轮询已捕获登录 Cookie，立即保存并后台执行整套识别，绝不判为“已取消”丢弃。
      if (runtime.lastCapturedSession && hasEssentialDoubaoCookie(platform, runtime.lastCapturedSession.cookies)) {
        runtime.finalizing = true;
        const cap = runtime.lastCapturedSession;
        void (async () => {
          let accId = closedTargetId ?? null;
          try {
            if (accId) {
              await doubaoStore.syncSessionData(accId, { cookies: cap.cookies, cookiesExp: cap.cookiesExp, localStorage: cap.localStorage, replaceAll: true, markHealthy: true });
            } else {
              const records = await doubaoStore.listRecords().catch(() => []);
              const sessKey = cap.cookies["sessionid"] || cap.cookies["sessionid_ss"] || "";
              const duplicate = sessKey ? records.find(r => r.platform === platform && (r.cookies["sessionid"] === sessKey || r.cookies["sessionid_ss"] === sessKey)) : undefined;
              if (duplicate) {
                accId = duplicate.id;
                await doubaoStore.syncSessionData(accId, { cookies: cap.cookies, cookiesExp: cap.cookiesExp, localStorage: cap.localStorage, replaceAll: true, markHealthy: true });
              } else {
                const created = await doubaoStore.addAccount({
                  label: runtime.state.label || undefined,
                  platform,
                  cookies: cap.cookies,
                  cookiesExp: cap.cookiesExp,
                  localStorage: cap.localStorage,
                  proxy: runtime.proxyConfig,
                  health: "healthy",
                });
                accId = created.id;
              }
            }
            runtime.createdAccountId = accId;
            updateSessionStateFor(platform, { active: false, status: "capturing", accountId: accId, prompt: null, message: "窗口已关闭，正在后台自动识别账号资料与点数…" });
            await cleanupSessionRuntime(runtime);
            if (accId) {
              await recheckDoubaoAccountFull(accId);
              await refreshDoubaoAccountEntitlement(accId).catch(() => null);
            }
            updateSessionStateFor(platform, { active: false, status: "success", accountId: accId, prompt: null, message: `${meta.label} 账号已自动识别资料与点数` });
          } catch {
            await cleanupSessionRuntime(runtime);
            updateSessionStateFor(platform, { active: false, status: "cancelled", prompt: null, message: "登录窗口已关闭" });
          }
        })();
        return;
      }
      updateSessionStateFor(platform, {
        active: false,
        status: "cancelled",
        accountId: null,
        prompt: null,
        message: "登录会话已关闭，未捕获到完整登录态",
      });
      void cleanupSessionRuntime(runtime);
    });

    runtime.pollTimer = setInterval(() => {
      if (runtime.stopped || runtime.finalizing) return;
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
  step: LoginPromptStepPayload & { platform?: DoubaoPlatform },
): Promise<DoubaoInteractiveSessionState> {
  const runtime = resolveSessionRuntime(step.platform);
  if (!runtime || runtime.stopped) {
    throw Object.assign(new Error("当前没有进行中的登录会话，请重新点击登录"), { status: 400 });
  }
  const plat = runtime.state.platform;
  const domainKeyword = plat === "dola" ? "dola.com" : "doubao.com";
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
  return getDoubaoInteractiveStatus(plat);
}

export async function captureDoubaoSessionNow(platform?: DoubaoPlatform): Promise<DoubaoInteractiveSessionState> {
  const runtime = resolveSessionRuntime(platform);
  if (!runtime || runtime.stopped) {
    throw Object.assign(new Error("当前没有打开的登录浏览器窗口"), { status: 400 });
  }
  await finalizeInteractiveSession(runtime, true);
  return getDoubaoInteractiveStatus(platform ?? runtime.state.platform);
}

export async function cancelDoubaoInteractiveSession(platform?: DoubaoPlatform): Promise<DoubaoInteractiveSessionState> {
  const runtime = resolveSessionRuntime(platform);
  const targetPlat = runtime?.state.platform ?? platform ?? "doubao";
  if (!runtime || runtime.stopped) {
    updateSessionStateFor(targetPlat, { active: false, status: "idle", prompt: null, message: "" });
    return getDoubaoInteractiveStatus(targetPlat);
  }
  updateSessionStateFor(targetPlat, { active: false, status: "cancelled", prompt: null, message: "已取消登录 / 验证窗口" });
  await cleanupSessionRuntime(runtime);
  return getDoubaoInteractiveStatus(targetPlat);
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
  if (inputs.length > maxRefFiles) throw new Error(`参考图数量超过模型上限（最多 ${maxRefFiles} 张，当前 ${inputs.length} 张）`);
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
  signal?.throwIfAborted();
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true }, 3000).catch(() => {});
  const x = Math.round(point.x);
  const y = Math.round(point.y);
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await sleep(45, signal);
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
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

/**
 * 等待豆包页面完成冷启动并挂载 bdms 签名组件：
 * 冷 profile 下 chat.js 等主包下载可能耗时 20–70s（并行任务时尤甚），若 25s 仍无 bdms 或页面空白未挂载，则自动 reload 一次利用缓存续传恢复。
 */
/**
 * 等待豆包页面完成冷启动并挂载 bdms 签名组件：
 * 冷 profile 下 chat.js 主包下载耗时约 13–60s（并行或弱网时更长），绝不在下载中途 reload（否则大文件永远下载不完）。
 * 仅当完整等待 110s 后仍未挂载 bdms 时才兜底刷新一次（利用已下载缓存），总预算 150s。
 */
async function ensureDoubaoPageBootedWithBdms(page: MuseCdpClient, platform: DoubaoPlatform, signal?: AbortSignal, totalBudgetMs = 140_000): Promise<boolean> {
  const deadline = Date.now() + totalBudgetMs;
  const firstPhaseDeadline = Math.min(deadline - 10_000, Date.now() + Math.min(110_000, totalBudgetMs - 10_000));
  while (Date.now() < firstPhaseDeadline) {
    signal?.throwIfAborted();
    const ok = await page.js<boolean>("typeof window.bdms?.frontierSign === 'function'", { timeoutMs: 5000 }).catch(() => false);
    if (ok) return true;
    await sleep(1500, signal);
  }
  if (Date.now() >= deadline) return false;
  const meta = platformMeta(platform);
  await navigateWithRetry(page, meta.chatUrl, signal, 2).catch(() => {});
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const ok = await page.js<boolean>("typeof window.bdms?.frontierSign === 'function'", { timeoutMs: 5000 }).catch(() => false);
    if (ok) return true;
    await sleep(1500, signal);
  }
  return false;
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
  const validPayload = (mimeType: string, bytes: Uint8Array): boolean => {
    const lowerMime = mimeType.toLowerCase();
    if (lowerMime.startsWith("text/html") || lowerMime.includes("application/json") || lowerMime.includes("mpegurl")) return false;
    const minSize = expectedKind === "video" ? 8192 : 1024;
    if (bytes.byteLength < minSize) return false;
    if (expectedKind === "image") {
      const isMagicImage = (bytes[0] === 0xff && bytes[1] === 0xd8) || (bytes[0] === 0x89 && bytes[1] === 0x50)
        || (Buffer.from(bytes.subarray(0, 4)).toString("latin1") === "RIFF");
      if (!lowerMime.startsWith("image/") && !isMagicImage) return false;
      return true;
    }
    const head = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 256))).toString("latin1");
    if (/^\s*(?:\{\s*["']|#EXTM3U|<html)/i.test(head)) return false;
    return head.includes("ftyp") || (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
      || lowerMime.startsWith("video/") || lowerMime === "application/octet-stream";
  };

  const timeoutMs = expectedKind === "video" ? 40_000 : 22_000;
  const cookieHeader = buildCookieHeader(account.cookies);
  const { lookup: dnsPromisesLookup } = await import("node:dns/promises");

  // Race up to 6 IPv4 CDN edge addresses in parallel for a URL so a single blackholed edge never blocks retrieval.
  const fetchIpv4Native = async (targetUrl: string, withCookie: boolean, useProxy: boolean): Promise<{ data: Uint8Array; mimeType: string }> => {
    signal?.throwIfAborted();
    const u = new URL(targetUrl);

    if (useProxy && account.proxy?.server) {
      return await new Promise((resolve, reject) => {
        let u0: URL;
        try { u0 = new URL(targetUrl); } catch { reject(new Error("Invalid URL")); return; }
        const timer = setTimeout(() => { cReq.destroy(); req?.destroy(new Error("download timeout")); }, timeoutMs);
        let req: import("node:http").ClientRequest;
        const onResponse = (res: import("node:http").IncomingMessage) => {
          const status = res.statusCode || 0;
          if (status !== 200) { clearTimeout(timer); res.resume(); reject(new Error("HTTP " + status)); return; }
          const mimeType = String(res.headers["content-type"] || fallbackMime).split(";")[0]!.trim() || fallbackMime;
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            clearTimeout(timer);
            const bytes = new Uint8Array(Buffer.concat(chunks));
            if (!validPayload(mimeType, bytes)) { reject(new Error("invalid media payload")); return; }
            resolve({ data: bytes, mimeType });
          });
          res.on("error", err => { clearTimeout(timer); reject(err); });
        };
        const pUrl = new URL(account.proxy!.server!);
        const cReq = http.request({ host: pUrl.hostname, port: Number(pUrl.port || 80), method: "CONNECT", path: u0.hostname + ":443" });
        cReq.on("connect", (res, socket) => {
          if (res.statusCode !== 200) { clearTimeout(timer); socket.destroy(); reject(new Error("Proxy CONNECT failed")); return; }
          req = https.request({ host: u0.hostname, port: 443, path: u0.pathname + u0.search, method: "GET", headers: { "User-Agent": defaultUserAgent }, createConnection: () => tlsConnect(socket, u0.hostname) }, onResponse);
          req.on("error", err => { clearTimeout(timer); reject(err); });
          req.end();
        });
        cReq.on("error", err => { clearTimeout(timer); reject(err); });
        cReq.end();
      });
    }

    let addresses: string[] = [];
    try {
      const list = await dnsPromisesLookup(u.hostname, { family: 4, all: true });
      addresses = [...new Set(list.map(a => a.address))].slice(0, 6);
    } catch {}
    if (!addresses.length) addresses = [u.hostname]; // fallback to OS default resolution

    const runOne = (ipOrHost: string, isLiteralIp: boolean) => new Promise<{ data: Uint8Array; mimeType: string }>((resolve, reject) => {
      let req: import("node:http").ClientRequest;
      const timer = setTimeout(() => { req.destroy(new Error("download timeout")); }, timeoutMs);
      const reqHeaders: Record<string, string> = {
        "User-Agent": defaultUserAgent,
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      };
      if (withCookie && u.origin === meta.origin && cookieHeader) reqHeaders.Cookie = cookieHeader;
      const onResponse = (res: import("node:http").IncomingMessage) => {
        const status = res.statusCode || 0;
        if (status !== 200) { clearTimeout(timer); res.resume(); reject(new Error("HTTP " + status)); return; }
        const mimeType = String(res.headers["content-type"] || fallbackMime).split(";")[0]!.trim() || fallbackMime;
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          chunks.push(chunk);
          if (total > 160 * 1024 * 1024) req.destroy(new Error("file too large"));
        });
        res.on("end", () => {
          clearTimeout(timer);
          const bytes = new Uint8Array(Buffer.concat(chunks, total));
          if (!validPayload(mimeType, bytes)) { reject(new Error("invalid media payload")); return; }
          resolve({ data: bytes, mimeType });
        });
        res.on("error", err => { clearTimeout(timer); reject(err); });
      };
      const opts: import("node:http").RequestOptions = { headers: reqHeaders, agent: false };
      if (isLiteralIp) opts.lookup = ((_h: string, o: { all?: boolean } | number | undefined, cb: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void) => {
        const wantAll = Boolean(typeof o === "object" && o && o.all);
        if (wantAll) cb(null, [{ address: ipOrHost, family: 4 }]);
        else cb(null, ipOrHost, 4);
      }) as never;
      const mod = u.protocol === "http:" ? http : https;
      req = mod.get(u, opts, onResponse);
      req.on("error", err => { clearTimeout(timer); reject(err); });
    });

    return await Promise.any(addresses.map((a) => runOne(a, a !== u.hostname)));
  };

  function tlsConnect(socket: import("node:net").Socket, servername: string) {
    const tls = require("node:tls") as typeof import("node:tls");
    return tls.connect({ socket, servername });
  }

  const pageFetchPromise = page.js<{ ok: boolean; mimeType?: string; base64?: string }>(
    `(async () => {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 25000);
        const res = await fetch(${JSON.stringify(url)}, { signal: ctrl.signal });
        clearTimeout(t);
        if (!res.ok) return { ok: false };
        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        if (bytes.byteLength < ${expectedKind === "video" ? 8192 : 1024}) return { ok: false };
        let binary = '';
        for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 32768)));
        return { ok: true, mimeType: res.headers.get('content-type') || '', base64: btoa(binary) };
      } catch { return { ok: false }; }
    })()`,
    { awaitPromise: true, timeoutMs: 30_000 },
  ).then((r) => {
    if (!r?.ok || !r.base64) throw new Error("page fetch failed");
    const bytes = new Uint8Array(Buffer.from(r.base64, "base64"));
    if (!validPayload(r.mimeType || fallbackMime, bytes)) throw new Error("page fetch invalid payload");
    return { data: bytes, mimeType: r.mimeType || fallbackMime };
  });

  const attempts: Array<Promise<{ data: Uint8Array; mimeType: string }>> = [
    fetchIpv4Native(url, false, false),
    pageFetchPromise,
  ];
  if (account.proxy?.server) attempts.push(fetchIpv4Native(url, false, true));
  if (new URL(url).origin === meta.origin) attempts.push(fetchIpv4Native(url, true, false));

  try {
    return await Promise.any(attempts);
  } catch (nativeErr) {
    const firstErr = (nativeErr as AggregateError)?.errors?.find((e): e is Error => e instanceof Error);
    throw firstErr || new Error("媒体下载失败（无水印原图暂不可达，请重试）");
  }
}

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
        const isDola = location.hostname.indexOf('dola.com') >= 0;
        const aid = isDola ? '495671' : '497858';
        const pcVer = isDola ? '3.52.0' : ${JSON.stringify(doubaoPcVersion)};
        const tea = (() => {
          try {
            const primary = JSON.parse(read('__tea_cache_tokens_' + aid) || '{}').web_id || '';
            if (primary) return primary;
            const fallback = JSON.parse(read('__tea_cache_tokens_497858') || '{}').web_id || '';
            return fallback;
          } catch { return ''; }
        })();
        const samantha = (() => { try { const s = JSON.parse(read('samantha_web_web_id') || '{}'); return s.web_id || s.user_unique_id || ''; } catch { return read('samantha_web_web_id'); } })();
        const teaId = tea || samantha || '';
        const cookie = (name) => { const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : ''; };
        const params = {
          aid: aid, real_aid: aid,
          device_id: samantha || teaId, device_platform: 'web', doubao_device_platform: 'web',
          web_platform: 'browser', fp: cookie('s_v_web_id'), language: 'zh',
          pc_version: pcVer, doubao_pc_version: pcVer,
          pkg_type: 'release_version', region: cookie('flow_user_country') || (isDola ? 'JP' : 'CN'), sys_region: cookie('flow_user_country') || (isDola ? 'JP' : 'CN'),
          samantha_web: '1', tea_uuid: teaId || samantha, tz_name: 'Asia/Shanghai',
          'use-olympus-account': '1', version_code: ${JSON.stringify(doubaoVersionCode)}, web_id: teaId || samantha,
          msToken: cookie('msToken'), web_tab_id: (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)),
        };
        const query = Object.keys(params).sort()
          .filter((k) => params[k] !== '' && params[k] != null)
          .map((k) => k + '=' + encodeURIComponent(params[k])).join('&');
        let bogus = '';
        try {
          for (let w = 0; w < 120 && !(window.bdms && typeof window.bdms.frontierSign === 'function'); w++) {
            await new Promise((r) => setTimeout(r, 500));
          }
          if (!window.bdms || typeof window.bdms.frontierSign !== 'function') {
            buffer.error = '生成签名失败：页面 bdms 签名组件未就绪（等待60s超时）';
            buffer.done = true;
            return;
          }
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

export async function runDoubaoSignedStream(
  page: MuseCdpClient,
  payload: unknown,
  path: string,
  timeoutMs: number,
  signal?: AbortSignal,
  onChunk?: (totalEvents: number, chunk: string[]) => void | Promise<void>,
): Promise<string[]> {
  const requestId = `db_${Date.now().toString(36)}_${randomHex(6)}`;
  const events: string[] = [];
  // SSE 单次流读取保留有限上限以防死连接挂死（默认 5 分钟）；超时后外层用 partialEvents + 官方消息链继续无限制等待成品。
  const streamReadLimitMs = Number.isFinite(timeoutMs) ? timeoutMs : 300_000;
  const deadline = Date.now() + streamReadLimitMs;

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
        trackDoubaoEventsFromStream(page, pulled.events);
        await onChunk?.(events.length, pulled.events);
      }
      if (pulled.error) throw Object.assign(new Error(pulled.error), { partialEvents: events });
      if (pulled.done) return events;
    }
    throw Object.assign(new Error("豆包接口流式响应超时"), { partialEvents: events });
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
  // Skip user-sent echo messages when collecting assistant reply text
  const data0 = unwrapDoubaoEvent(event.event_data ?? event);
  const msg0 = unwrapDoubaoEvent(data0?.message ?? data0);
  if (Number(msg0?.user_type ?? data0?.user_type ?? event.user_type ?? 0) === 1) return "";

  const readBlocksText = (blocks: unknown): string => {
    if (!Array.isArray(blocks)) return "";
    let out = "";
    for (const b of blocks as Array<Record<string, unknown>>) {
      if (Number(b?.block_type) !== 10000) continue;
      const bc = unwrapDoubaoEvent(b.content) ?? b.content;
      const tb = (bc as Record<string, unknown> | undefined)?.text_block as { text?: string } | undefined;
      if (typeof tb?.text === "string") out += tb.text;
    }
    return out;
  };

  if (Array.isArray(event.patch_op)) {
    let patchText = "";
    for (const op of event.patch_op as Array<Record<string, unknown>>) {
      const pv = unwrapDoubaoEvent(op.patch_value);
      const t = readBlocksText(pv?.content_block);
      if (t) patchText += t;
    }
    if (patchText) return patchText;
  }

  const fin = (event.msg_finish_attr ?? event.msgFinishAttr) as { brief?: string } | undefined;
  const content = msg0?.content ?? event.content;
  if (typeof content === "string") {
    try {
      const parsed = JSON.parse(content);
      if (typeof parsed?.text === "string") return parsed.text;
      const arrText = readBlocksText(parsed);
      if (arrText) return arrText;
      return typeof parsed === "object" && parsed !== null ? "" : content;
    } catch {
      return content;
    }
  } else if (content && typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    const t = readBlocksText(obj.content_block);
    if (t) return t;
  }
  if (typeof event.text === "string" && event.user_type !== 1) return event.text;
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
        (item.image_ori_raw as { url?: string } | undefined)?.url
        || (item.image_raw as { url?: string } | undefined)?.url
        || (item.image_ori as { url?: string } | undefined)?.url
        || (item.download_url as string | undefined)
        || (item.image_preview as { url?: string } | undefined)?.url
        || (item.image_thumb as { url?: string } | undefined)?.url
        || item.url;
      addUrl(String(item.key ?? item.id ?? item.uri ?? ""), url);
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
          (image?.image_ori_raw as { url?: string } | undefined)?.url,
          (image?.image_raw as { url?: string } | undefined)?.url,
          (image?.image_ori as { url?: string } | undefined)?.url,
          (image?.origin_url as string | undefined),
          (image?.download_url as string | undefined),
          (image?.image_preview as { url?: string } | undefined)?.url,
          (image?.image_thumb as { url?: string } | undefined)?.url,
        ].find(v => typeof v === "string" && /^https?:\/\//i.test(v));
        addUrl(String(image?.uri ?? image?.key ?? creation.id ?? ""), url);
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
    return { error: new Error(`豆包账号点数不足：${text.slice(0, 80)}`), text, imageUrls: urls };
  }
  if (!urls.length && rateLimitTextPattern.test(text)) {
    return { error: new Error("豆包提示当前访问频繁，请稍后重试"), text, imageUrls: urls };
  }
  return { error: null, text, imageUrls: urls };
}

function mapDoubaoImageDisplayModel(model: string): string {
  const v = model.trim().toLowerCase();
  if (/5\.5/.test(v)) return "Seedream 5.5";
  if (/5\.0\s*pro/.test(v)) return "Seedream 5.0 Pro";
  if (/5\.0\s*flash/.test(v)) return "Seedream 5.0 Flash";
  if (/4\.5/.test(v)) return "Seedream 4.5";
  return "Seedream 4.0";
}

function buildDoubaoImageChatAbilityPayload(
  modelDisplay: string,
  ratio: string,
  cleanPrompt: string,
  attachments: UploadedTosAttachment[],
  platform: DoubaoPlatform = "doubao",
): Record<string, unknown> {
  const nowMs = Date.now();
  const textText = `Generate image: ${cleanPrompt}${ratio && ratio !== "auto" ? ` (${ratio})` : ""}`;
  const abilityParam = {
    ability_param: {
      model: modelDisplay,
      ratio: ratio || "auto",
      transparent: "false",
      input_box_content: {
        user_input_content: cleanPrompt,
        reply_message_format: "Generate image: %s",
      },
    },
    ability_type: 1,
  };
  return {
    client_meta: {
      local_conversation_id: `local_${randomHex(16)}`,
      conversation_id: "",
      bot_id: platform === "dola" ? "7339470689562525703" : doubaoDefaultBotId,
      last_section_id: "",
      last_message_index: null,
      local_permissions: [
        { permission_name: "ACCESS_COARSE_LOCATION", status: 3 },
        { permission_name: "ACCESS_FINE_LOCATION", status: 3 },
        { permission_name: "ACCESS_BACKGROUND_LOCATION", status: 3 },
      ],
    },
    messages: [
      ...(attachments.length ? [buildDoubaoAttachmentMessage(attachments)] : []),
      {
        local_message_id: randomUUID(),
        content_block: [
          {
            block_type: 10000,
            content: {
              text_block: { text: textText, icon_url: "", icon_url_dark: "", summary: "" },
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
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: "",
      no_replace_for_regen: false,
      message_from: 0,
      shared_app_name: "",
      shared_app_id: "",
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_ai_playground: false,
      is_old_user: true,
      general_task_param: { server_do_compare: true },
      queue_client_state: { queue_enabled: true, queue_is_empty: true, queue_submit_mode: 2 },
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(nowMs / 1000), append_sse_event_scene: 0 },
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
      model_config: { model_item_key: "", model_extra_params: {} },
      aggregate_params: {
        mention_skill_list: "[]",
        mention_plugin_list: "[]",
        mention_ext: "[{}]",
        conversation_mode: "1",
        mode_id: "",
        model_item_key: "",
        agent_mode: "2",
        reasoning_effort: "",
        provider_id: "",
      },
      conversation_mode: 1,
    },
    chat_ability: {
      ability_type: 3,
      ability_param: JSON.stringify(abilityParam),
    },
    user_context: [],
    ext: {
      answer_with_suggest: "0",
      agent_mode: "2",
      sub_conv_firstmet_type: "1",
      general_task_param: JSON.stringify({ server_do_compare: true }),
      collection_id: "",
      is_finish: "1",
      conversation_init_option: JSON.stringify({ need_ack_conversation: true }),
      commerce_credit_config_enable: "0",
    },
  };
}

const imageResourceId = z.string().max(1024).regex(/^tos-[a-z0-9-]+\/[^\\\s?~#&]+$/i);
const doubaoImageReceipt = z.strictObject({
  browserResult: z.literal("doubaoImage"),
  accountId: z.string().regex(/^doubao_[a-f0-9]{10}$/),
  path: z.string().regex(/^\/chat\/\d{6,32}$/).nullable(),
  count: z.number().int().min(1).max(4),
  uris: z.array(imageResourceId).max(4),
  model: z.string().min(1).max(80),
  ratio: z.string().max(16),
  confirmed: z.boolean().optional(),
});
type ImageReceipt = z.infer<typeof doubaoImageReceipt>;
type ImageCallbacks = Pick<DoubaoGenerateImageParams, "signal" | "onProgress" | "saveReceipt">;

function imageConversation(events: string[]) {
  for (const raw of events) {
    const event = unwrapDoubaoEvent(raw);
    const data = unwrapDoubaoEvent(event?.event_data) ?? event;
    for (const obj of [event?.ack_client_meta, data?.ack_client_meta, event?.msg_finish_attr, data?.message, data]) {
      const id = unwrapDoubaoEvent(obj)?.conversation_id;
      if (typeof id === "string" && /^\d{6,32}$/.test(id)) return id;
    }
  }
  return extractConversationIdsFromEvents(events)[0];
}

function usableOriginal(url: string, uri: string, official: boolean) {
  if (!/^https?:\/\//i.test(url)) return false;
  const resource = extractTosResourceUri(url);
  if (resource && resource !== uri) return false;
  let value: string;
  try { value = decodeURIComponent(url).toLowerCase(); } catch { return false; }
  const clean = /cgen_wm0(?!\d)|[?&]lr=unwatermarked(?:&|$)/.test(value);
  const rest = value.replace(/cgen_wm0(?!\d)|[?&]lr=unwatermarked(?=&|$)/g, "");
  if (/watermark|(?:^|[_/-])l?wm[_1-9]|_lwm|logo_type=1|downsize|preview|image[-_]thumb|_pre_/.test(rest)) return false;
  return official || (clean && resource === uri);
}

async function confirmImageStart(page: MuseCdpClient, cid: string, receipt: ImageReceipt, signal?: AbortSignal) {
  const text = `Yes, start generating one image now using the image generation tool with ${receipt.model}, aspect ratio ${receipt.ratio}. Use my original prompt and references in this conversation.`;
  const payload = {
    client_meta: { local_conversation_id: "", conversation_id: cid, bot_id: doubaoDefaultBotId, last_section_id: "", last_message_index: null },
    messages: [{
      local_message_id: randomUUID(), message_status: 0,
      content_block: [{ block_type: 10000, content: { text_block: { text } }, block_id: randomUUID(), parent_id: "", meta_info: [], extra_info: {} }],
    }],
    option: { create_time_ms: Date.now(), need_create_conversation: false, is_regen: false, agent_mode: 1,
      unique_key: randomUUID(), sse_recv_event_options: { support_chunk_delta: true } },
    ext: { agent_mode: "1", sub_conv_firstmet_type: "0", is_finish: "1" },
  };
  const events = await runDoubaoSignedStream(page, payload, doubaoCompletionPath, 120_000, signal)
    .catch(error => {
      signal?.throwIfAborted();
      return (error as { partialEvents?: string[] }).partialEvents ?? [];
    });
  const error = parseDoubaoStreamErrors(events).error;
  const entries = extractGeneratedImageEntriesFromEvents(events);
  if (error && !entries.length) throw error;
  return entries;
}

// 仅使用生成块中的资源。预览地址可以帮助定位资源，但不能当成成品下载。
async function collectDoubaoOriginals(
  page: MuseCdpClient, account: DoubaoAccountRecord, receipt: ImageReceipt,
  initial: GeneratedImageEntry[], { signal, onProgress, saveReceipt }: ImageCallbacks,
): Promise<DoubaoGeneratedAsset[]> {
  const taskId = assignedTaskId(signal);
  const cid = receipt.path?.slice(6);
  const sources = new Map<string, string[]>();
  const assets = new Map<string, DoubaoGeneratedAsset>();
  const started = Date.now();
  let pending = initial;
  let rejections = 0;
  let replyText = "";
  for (let round = 0; ; round++) {
    signal?.throwIfAborted();
    if (cid && (round || !pending.length)) {
      const chain = await pullDoubaoChainMessages(page, cid, "doubao", signal, true).catch(() => null);
      signal?.throwIfAborted();
      pending = chain?.imageEntries ?? [];
      if (chain?.text) replyText = chain.text;
      if (!receipt.uris.length && !receipt.confirmed && chain?.needsImageConfirmation) {
        await waitForPlatformReady(page, "doubao", true, 60000, signal);
        // 先记录确认动作，即使确认后的网络响应丢失，也只会继续查询同一会话。
        receipt.confirmed = true;
        await saveReceipt?.({ ...receipt, uris: [] });
        signal?.throwIfAborted();
        console.info("[豆包原会话确认开始生图]", { taskId });
        onProgress?.({ stage: "generating", percent: 86, message: "豆包正在等待确认，已在原会话确认开始生图…" });
        pending = await confirmImageStart(page, cid, receipt, signal);
      }
      if (!receipt.uris.length && (!round || round % 5 === 0)) {
        console.info("[豆包原图查询]", { taskId, round, status: chain?.statusCode, messages: chain?.messageCount, entries: pending.length });
      }
      if (!receipt.uris.length && !pending.length && chain && isDoubaoImagePointQuotaText(chain.text)) {
        throw new Error("豆包提示点数不足，请查看原会话，未重复提交");
      }
    }
    const previous = receipt.uris.length;
    for (const entry of pending) {
      const uri = extractTosResourceUri(entry.uri ?? "") ?? [...entry.originals ?? [], ...entry.urls].map(extractTosResourceUri).find(Boolean);
      if (!uri || !imageResourceId.safeParse(uri).success || /user-avatar|passport-sign|app_icon|9a2cc9beb40cb5f3e801a803dec2aa47/i.test(uri)) continue;
      if (receipt.uris.length < receipt.count && !receipt.uris.includes(uri)) receipt.uris.push(uri);
      if (receipt.uris.includes(uri) && entry.originals?.length) sources.set(uri, entry.originals);
    }
    pending = [];
    if (receipt.uris.length !== previous) await saveReceipt?.({ ...receipt, uris: [...receipt.uris] });
    if (!receipt.uris.length && (!cid || Date.now() - started > 300_000)) {
      throw new Error("未取得豆包图片资源，请查看原会话，未重复提交");
    }

    const missing = receipt.uris.filter(uri => !assets.has(uri));
    if (missing.length) {
      onProgress?.({ stage: "downloading", percent: 90, exact: true, message: round
        ? `豆包已生成图片，正在第 ${round} 次重试取回原图，不会重新生成…`
        : "正在从豆包获取官方无水印原图…" });
      const result = await fetchOfficialWithoutWatermark(page, { uris: missing }, signal);
      signal?.throwIfAborted();
      rejections = result.declined ? rejections + 1 : 0;
      if (rejections >= 3) throw new Error("豆包未允许导出无水印原图，请在原账号查看作品和导出权限。未保存预览图，未重新生成。");
      for (const uri of missing) {
        const official = result.downloads?.get(uri);
        const candidates = new Set([official, ...sources.get(uri) ?? []]);
        for (const url of candidates) {
          signal?.throwIfAborted();
          if (result.declined || !url || !usableOriginal(url, uri, url === official)) continue;
          try {
            // 逐个尝试，只有同一文件的不同网络路径可以并发。
            const { data } = await downloadMediaBytes(page, url, account, "image", signal);
            const image = new Bun.Image(data, { maxPixels: 48_000_000 });
            const { width, height, format } = await image.metadata();
            if (Math.max(width, height) < 1024 || !["png", "jpeg", "webp"].includes(format)) continue;
            await image.resize(32, 32).png().bytes();
            signal?.throwIfAborted();
            assets.set(uri, { mediaType: "image", type: "binary", data, mimeType: "image/" + format });
            console.info("[豆包原图取回]", { taskId,
              index: receipt.uris.indexOf(uri), source: url === official ? "official_download" : "explicit_original",
              retry: round, width, height, bytes: data.byteLength, sha256: createHash("sha256").update(data).digest("hex"),
            });
            break;
          } catch {
            signal?.throwIfAborted();
          }
        }
      }
      if (assets.size === receipt.uris.length && (assets.size === receipt.count || !cid || round >= 2)) {
        onProgress?.({ stage: "saving", percent: 98, exact: true, message: "豆包原图已取回，正在保存…" });
        return receipt.uris.map(uri => assets.get(uri)!);
      }
      console.warn("[豆包原图待取回]", { taskId, retry: round, received: assets.size, resources: receipt.uris.length,
        export: result.declined ? "declined" : result.withoutWatermark ? "allowed" : "unavailable",
        downloads: result.downloads?.size ?? 0 });
    } else if (assets.size && round >= 2) {
      return receipt.uris.map(uri => assets.get(uri)!);
    } else {
      onProgress?.({ stage: "generating", percent: 86, replyText, message: "正在等待豆包原会话的图片结果…" });
    }
    await sleep(receipt.uris.length ? Math.min(30_000, 4000 * (round + 1)) : 4000, signal);
  }
}

export async function resumeDoubaoImage(data: ProviderTaskData, signal?: AbortSignal,
  onProgress?: ImageCallbacks["onProgress"], saveReceipt?: ImageCallbacks["saveReceipt"]) {
  const saved = doubaoImageReceipt.safeParse(data);
  if (!saved.success || (!saved.data.path && !saved.data.uris.length)) throw new Error("豆包原图回执无效，未重新生成");
  const receipt = saved.data;
  console.info("[豆包原图续取]", { taskId: assignedTaskId(signal), resources: receipt.uris.length });
  const { account, release } = await doubaoStore.acquireForTask(new Set(), signal, {
    platform: "doubao", pool: "image", resultAccountId: receipt.accountId,
  });
  const unbind = signal && bindDoubaoTask(account, signal);
  try {
    return await withDoubaoAccountPage(account, async ({ page }) => {
      trackDoubaoConversation(page, receipt.path?.slice(6));
      return collectDoubaoOriginals(page, account, receipt, [], { signal, onProgress, saveReceipt });
    }, signal);
  } finally {
    unbind?.();
    release();
  }
}

async function runDoubaoImageOnPage(
  page: MuseCdpClient,
  account: DoubaoAccountRecord,
  params: DoubaoGenerateImageParams,
  refs: MaterializedRef[],
  timeoutMs: number,
  attemptState: { sent: boolean },
): Promise<DoubaoGeneratedAsset[]> {
  params.onProgress?.({ stage: "submitting", percent: 12, message: "正在连接豆包页面…" });
  await waitForPlatformReady(page, account.platform, account.platform === "doubao", 60000, params.signal);
  if (account.platform === "doubao") {
    params.onProgress?.({ stage: "submitting", percent: 15, message: "正在初始化后台无头生图环境…" });
    await ensureDoubaoPageBootedWithBdms(page, "doubao", params.signal, 140_000);
    await waitForDoubaoSessionWarm(page, params.signal);
  }

  const modelDisplay = mapDoubaoImageDisplayModel(params.model || "Seedream 4.5");
  const ratio = params.ratio || "1:1";
  const count = Math.max(1, Math.min(4, params.n ?? 1));
  const enPrompt = await ensureEnglishPrompt(params.prompt, params.signal);
  if (refs.length) {
    params.onProgress?.({ stage: "submitting", percent: 18, message: `正在上传 ${refs.length} 张参考图…` });
  }
  const attachments = refs.length ? await uploadDoubaoRefFilesToTos(page, refs, params.signal) : [];
  params.onProgress?.({ stage: "submitting", percent: 26, message: `正在向豆包提交 ${modelDisplay} 生图任务…` });

  const receipt: ImageReceipt = { browserResult: "doubaoImage", accountId: account.id, path: null, count, uris: [], model: modelDisplay, ratio };
  const rememberConversation = async (events: string[]) => {
    if (receipt.path) return;
    const cid = imageConversation(events);
    if (!cid) return;
    receipt.path = `/chat/${cid}`;
    trackDoubaoConversation(page, cid);
    await params.saveReceipt?.({ ...receipt, uris: [] });
  };

  const payload = buildDoubaoImageChatAbilityPayload(modelDisplay, ratio, enPrompt, attachments);
  let events: string[];
  attemptState.sent = true;
  console.info("[豆包图片提交]", { taskId: assignedTaskId(params.signal), model: modelDisplay, count, ratio });
  try {
    events = await runDoubaoSignedStream(page, payload, doubaoCompletionPath, timeoutMs, params.signal, async (n, chunk) => {
      await rememberConversation(chunk);
      params.onProgress?.({ stage: "generating", percent: Math.min(86, 32 + n * 2), message: `豆包 ${modelDisplay} 图片生成中…` });
    });
  } catch (error) {
    params.signal?.throwIfAborted();
    const partial = (error as { partialEvents?: string[] })?.partialEvents;
    if (!partial?.length) throw error;
    events = partial;
  }
  await rememberConversation(events);
  const parsed = parseDoubaoStreamErrors(events);
  const entries = extractGeneratedImageEntriesFromEvents(events);
  if (!entries.length) {
    if (parsed.error) throw parsed.error;
    const raw = events.join("\n");
    if (isDoubaoImagePointQuotaText(parsed.text, raw) || (isDolaImageDailyQuotaText(parsed.text, raw) && /doubao_create_picture/.test(raw))) {
      throw Object.assign(new Error("豆包生图点数不足或当前权益受限"), { code: "DOUBAO_QUOTA_LIMIT" });
    }
    if (!receipt.path) throw new Error("未取得豆包生图回执，请先查看原账号，未重复提交");
  }
  return collectDoubaoOriginals(page, account, receipt, entries, params);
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

async function readVideoModelInBar(page: MuseCdpClient): Promise<string> {
    const t = await page.js<string>(`((document.querySelector('[data-testid="chat_input"]')?.innerText) || '').replace(/\\s+/g, ' ').trim()`).catch(() => "");
    const m = t.match(/模型\s+((?:Dreamina\s+)?Seedance\s*[\d.]+(?:\s+(?:Flash|Mini|Pro|Fast))?)/i);
    return m?.[1]?.trim() || "";
}

async function trySelectDoubaoVideoModel(page: MuseCdpClient, model: string, account: DoubaoAccountRecord, signal?: AbortSignal): Promise<string> {
  void account;
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true }, 3000).catch(() => {});
  const normName = (s: string) => s.replace(/\s+/g, "").toLowerCase();

  let lastVisible: string[] = [];
  for (let round = 0; round < 3; round++) {
    signal?.throwIfAborted();
    const barText = await page.js<string>(`((document.querySelector('[data-testid="chat_input"]')?.innerText) || '').replace(/\\s+/g, ' ').trim()`).catch(() => "");
    const barModel = await readVideoModelInBar(page);
    if (barModel && normName(barModel) === normName(model) && /Seedance|Dreamina/i.test(barModel)) {
      return barModel;
    }

    const btnPt = await page.js<{ x: number; y: number } | null>(
      `(() => {
        const vis = n => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const exactKey = document.querySelector('[data-input-engine-actionbar-control-key="video-model"]');
        const comp = document.querySelector('[data-testid="chat_input"]') || document;
        const btn = (exactKey && vis(exactKey) ? exactKey : null)
          || [...document.querySelectorAll('button,[role=button]')].find(n => vis(n) && /^(?:模型\\s+)?(?:Dreamina\\s+)?Seedance/i.test((n.innerText || '').trim()))
          || [...comp.querySelectorAll('button,[role=button]')].find(n => vis(n) && /模型|Seedance|Dreamina/i.test((n.innerText || '').trim()) && !/视频生成$/.test((n.innerText || '').trim()));
        if (!btn) return null;
        btn.scrollIntoView({ block: 'center', inline: 'center' });
        const r = btn.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`
    ).catch(() => null);
    if (!btnPt) { await sleep(1200, signal); continue; }

    // Close any open menu first
    await pressCdpKey(page, "Escape").catch(() => {});
    await sleep(300, signal);
    await clickCdpPoint(page, btnPt, signal);
    await sleep(1300, signal);

    const itemPt = await page.js<{ x: number; y: number } | null>(
      `(() => {
        const vis = n => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const items = [...document.querySelectorAll('[role=menuitem],[role=option],[data-radix-collection-item]')].filter(el => vis(el));
        const wanted = '__WANTED_MODEL__';
        const list = items.map(el => {
          const first = (el.innerText || '').trim().split('\\n')[0].trim();
          const r = el.getBoundingClientRect();
          return { first, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        }).filter(x => x.first);
        const hit = list.find(x => x.first.replace(/\\s+/g, '').toLowerCase() === wanted);
        return hit ? { x: hit.x, y: hit.y } : null;
      })()`.replace("'__WANTED_MODEL__'", JSON.stringify(normName(model)))
    ).catch(() => null);

    if (itemPt) {
      await clickCdpPoint(page, itemPt, signal);
      await sleep(1500, signal);
      await pressCdpKey(page, "Escape").catch(() => {});
      await sleep(400, signal);
      const afterModel = await readVideoModelInBar(page);
      if (afterModel && normName(afterModel) === normName(model)) return afterModel;
    } else {
      const visNames = await page.js<string[]>(`(() => [...document.querySelectorAll('[role=menuitem],[role=option],[data-radix-collection-item]')].filter(e => e.getBoundingClientRect().width > 0).map(e => (e.innerText || '').trim().split('\\n')[0].trim()).filter(Boolean))()`).catch(() => []);
      lastVisible = visNames;
      console.log(`[Doubao] 模型菜单未找到「${model}」第 ${round + 1} 次，当前菜单项: ${visNames.join("、") || "空"}`);
      await pressCdpKey(page, "Escape").catch(() => {});
    }
    await sleep(1200, signal);
  }

  const finalModel = await readVideoModelInBar(page);
  if (finalModel && normName(finalModel) === normName(model)) return finalModel;
  throw new Error(`模型菜单未能切换到「${model}」（当前：${finalModel || "未知"}，可见模型：${lastVisible.join("、") || "未读取到"}）`);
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
  const normResolutionRaw = resolution?.trim().toLowerCase();
  const normResolution = normResolutionRaw && normResolutionRaw !== "auto" ? normResolutionRaw : undefined;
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

  let lastUi: Awaited<ReturnType<typeof readDoubaoComposerState>> = { mode: "video" };
  for (let round = 0; round < 3; round++) {
    await applyAllOnce();
    const ui = await readDoubaoComposerState(page);
    lastUi = ui;
    const ratioOk = !normRatio || !ui.ratio || ui.ratio === normRatio;
    const resOk = !normResolution || !ui.resolution || ui.resolution === normResolution;
    const durOk = !targetDuration || !ui.duration || ui.duration === targetDuration;
    if (ratioOk && resOk && durOk) return;
    await sleep(500, signal);
  }
  if ((targetDuration && lastUi.duration !== undefined && lastUi.duration !== targetDuration)
    || (normResolution && lastUi.resolution && lastUi.resolution !== normResolution)) {
    throw new Error(`页面视频参数设置未生效：期望 ${normResolution || "默认清晰度"} / ${targetDuration ?? "默认"}s，实际 ${lastUi.resolution || "auto"} / ${lastUi.duration ?? "未知"}s`);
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
  const curHost = await page.js<string>("location.hostname || ''", { timeoutMs: 4000 }).catch(() => "");
  // Dola 走海外 vodupload.com 直传，跨洋链路需要完整超时窗口；watchdog 的 doubao.com 死链改写与 9.5s 中止逻辑仅用于 doubao.com。
  if (!/dola\.com$/i.test(curHost)) {
    await installDoubaoUploadWatchdog(page);
  }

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
    let targetId = ids[0]!;
    try {
      const doc = await page.send("DOM.getDocument", { depth: 1 }) as { root?: { nodeId?: number } };
      if (doc.root?.nodeId) {
        const q = await page.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: 'input[type="file"][data-testid="upload-file-input"]' }) as { nodeId?: number };
        if (q.nodeId) targetId = q.nodeId;
      }
    } catch {}
    await page.send("DOM.setFileInputFiles", { files: filePaths, nodeId: targetId });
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
            const txt = (c.innerText || '').trim();
            const hasRetryMask = Boolean(c.querySelector('[title="点击重试"],[class*="retry-mask"],[class*="retry-icon"]'));
            const hasPctOverlay = /\b\d{1,3}\s*%/.test(txt) || /^\d{1,3}\s*%$/.test(txt);
            const hasErr = hasRetryMask
              || /失败|重试|error|failed/i.test(txt)
              || /^[!！]$/.test(txt)
              || Boolean([...c.querySelectorAll('[class*="error"],[class*="fail"],[data-testid*="retry"]')].find(visible));
            if (hasErr) failedIndices.push(idx);
            else if (hasBusy || hasPctOverlay || !isDecoded) stuckIndices.push(idx);
          });

          const scope = area || document;
          const globalUploadingEls = [...scope.querySelectorAll('[role=progressbar],[aria-busy=true],[class*="uploading"],[class*="loading-mask"],[class*="thumb-loading"]')].filter(n => {
            if (!visible(n)) return false;
            // 若在全局扫描，只计入附件区/输入框附近的上传遮罩
            if (!area && !n.closest('[data-testid=chat_input],[data-testid=attachment_area],[data-testid=attachment-image-card],form')) return false;
            return true;
          });
          const uploadingCount = stuckIndices.length;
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
      `参考图上传未完成（就绪 ${Math.max(0, finalState.cards - finalState.failedIndices.length - finalState.stuckIndices.length)}/${refs.length}，卡住 ${finalState.uploadingCount} 张，失败 ${finalState.failedIndices.length} 张${finalState.failed ? `：${finalState.failed}` : ""}），已中止提交，未产生豆包任务，请重试`,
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
  const base = [prompt.trim(), extra?.trim()].filter(Boolean).join(". ");
  const specs = [
    effectiveModel ? `model ${effectiveModel}` : "",
    ratio && /^\d+:\d+$/.test(ratio) ? `aspect ratio ${ratio}` : "",
    resolution?.trim() && resolution.trim().toLowerCase() !== "auto" ? `resolution ${resolution.trim().toUpperCase()}` : "",
    duration > 0 ? `duration ${duration} seconds` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const specInstruction = specs
    ? `Please generate using ${specs}. Start generating directly, do not ask for confirmation.`
    : "Start generating directly, do not ask for confirmation.";
  if (hasRef) {
    return `Generate a video based on the uploaded reference images: ${base}\n${specInstruction}`;
  }
  return `Generate a video: ${base}\n${specInstruction}`;
}

/**
 * 在豆包视频页安装轻量网络拦截器，实时捕获：
 * 1. 视频异步任务信号（task_id / async_task / creation_block / video_model）；
 * 2. 服务端下发的 vid + fallback_api / video_list 及 MP4/VOD 直链，解决 MSE blob: 播放器无法在 DOM 里找到 mp4 地址的问题。
 */
async function installDoubaoVideoNetworkCapture(page: MuseCdpClient): Promise<void> {
  await page.js(`(() => {
    window.__DB_VID_CAP__ = window.__DB_VID_CAP__ || { hasTask: false, completionPostCount: 0, shared: [], urls: [], urlTimes: {}, taskAt: 0 };
    return true;
  })()`).catch(() => {});
  return;
  /* Legacy interception is intentionally disabled. The page/fiber/global creation
     card scanner below is the authoritative source and avoids fragile injected
     regular-expression literals across Chrome versions. */
  /* await page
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
    .catch(() => {}); */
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
  const pt = await page
    .js<{ x: number; y: number } | null>(
      `(() => {
        const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden'; } catch { return false; } };
        // 1. 优先找完成文本附近的消息卡片海报（video > img）
        const completeLeafs = Array.from(document.querySelectorAll('*'))
          .filter(node => node.children.length === 0 && /你的视频生成好了|视频已生成|视频生成完成/.test((node.textContent || '').trim()))
          .filter(vis);
        const complete = completeLeafs.at(-1);
        const pickMediaIn = (root) => {
          if (!root) return null;
          const nodes = Array.from(root.querySelectorAll('video, img'));
          return nodes.reverse().find(n => {
            if (!vis(n) || n.closest('[data-testid=send_message],[data-message-role=user],[data-testid=attachment_area],aside,nav,header')) return false;
            const r = n.getBoundingClientRect();
            return r.width >= 140 && r.width <= 800 && r.height >= 80 && r.height <= 600 && r.top < window.innerHeight + 200 && r.bottom > 0;
          }) || null;
        };
        let target = null;
        if (complete) {
          let scope = complete.parentElement;
          for (let level = 0; scope && level < 9; level += 1, scope = scope.parentElement) {
            target = pickMediaIn(scope);
            if (target) break;
          }
          if (!target) {
            // 完成文本下方的兄弟消息卡片（Dola 异步推送「你的视频生成好了」后视频卡片在同一条或下一条）
            let sib = complete.parentElement;
            for (let u = 0; u < 4 && sib && !target; u += 1, sib = sib.parentElement) {
              let next = sib.nextElementSibling;
              for (let k = 0; k < 3 && next && !target; k += 1, next = next.nextElementSibling) {
                target = pickMediaIn(next);
              }
            }
          }
        }
        if (!target) {
          const searchRoot = document.querySelector('main') || document;
          target = pickMediaIn(searchRoot);
        }
        if (!target) return null;
        try { target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
        const r = target.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`,
    )
    .catch(() => null);
  if (!pt) return false;
  await clickCdpPoint(page, pt, signal);
  await sleep(2800, signal);
  // 若 CDP 点击未挂载 video，再补一次 DOM click
  const hasVid = await page.js<boolean>("document.querySelectorAll('video').length > 0").catch(() => false);
  if (!hasVid) {
    await page.js(`(() => {
      const el = document.elementFromPoint(${pt.x}, ${pt.y});
      if (el) (el.closest('button,a,[role=button]') || el).click();
      return true;
    })()`).catch(() => {});
    await sleep(1500, signal);
  }
  return true;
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
        // 取流前先通过官方 get_without_watermark 获取无水印视频流（支持 vid 参数），失败再走 video_list/fallback_api
        if (shared.vid) {
          const officialClean = await fetchOfficialWithoutWatermark(page, { vids: [shared.vid] }, signal).catch(() => ({ withoutWatermark: false, imageUrls: [] as string[], videos: [] as Array<{ vid: string; downloadUrl?: string; videoModel?: unknown }> }));
          const cleanEntry = officialClean.videos.find(v => v.vid === shared.vid) ?? officialClean.videos[0];
          if (officialClean.withoutWatermark && cleanEntry) {
            if (cleanEntry.downloadUrl) {
              try {
                const dl = await downloadMediaBytes(page, cleanEntry.downloadUrl, account, "video", signal);
                return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
              } catch { /* 继续尝试 video_model */ }
            }
            if (cleanEntry.videoModel) {
              let vm: Record<string, unknown> | undefined;
              try { vm = (typeof cleanEntry.videoModel === "string" ? JSON.parse(cleanEntry.videoModel) : cleanEntry.videoModel) as Record<string, unknown>; } catch {}
              if (vm) {
                try {
                  const { selectCleanVideoUrl } = await import("./videoShare");
                  const cleanUrl = selectCleanVideoUrl(vm, true);
                  const dl = await downloadMediaBytes(page, cleanUrl, account, "video", signal);
                  return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
                } catch { /* 回退 */ }
              }
            }
          }
        }
        const hdSignal = signal ? AbortSignal.any([AbortSignal.timeout(18000), signal]) : AbortSignal.timeout(18000);
        const clean = await downloadCleanHdVideo(shared, account.proxy, hdSignal, cookieHeader);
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

  const readVideoTagSrcs = async () => page
    .js<string[]>(
      `[...document.querySelectorAll('video')].map(v => v.currentSrc || v.getAttribute('src') || v.querySelector('source')?.getAttribute('src') || '').filter(u => /^https?:\\/\\//i.test(u))`,
    )
    .catch(() => [] as string[]);
  const tryVideoTagSrcs = async (srcs: string[]): Promise<DoubaoGeneratedAsset | null> => {
    const freshSrcs = [...new Set(srcs)].reverse().filter(u => !baselineVideoSrcs.has(u));
    const vids = extractVidsFromText(freshSrcs.join("\n"));
    if (vids.length) {
      const clean = await fetchOfficialWithoutWatermark(page, { vids }, signal).catch(() => ({ withoutWatermark: false, imageUrls: [] as string[], videos: [] as Array<{ vid: string; downloadUrl?: string; videoModel?: unknown }> }));
      if (clean.withoutWatermark) {
        for (const item of clean.videos) {
          if (!item.downloadUrl) continue;
          try {
            const dl = await downloadMediaBytes(page, item.downloadUrl, account, "video", signal);
            return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
          } catch {}
        }
      }
    }
    const orderedSrcs = [
      ...freshSrcs.filter(u => !/watermark|logo_type/i.test(u)),
      ...freshSrcs.filter(u => /watermark|logo_type/i.test(u)),
    ];
    for (const targetUrl of orderedSrcs) {
      try {
        const dl = await downloadMediaBytes(page, targetUrl, account, "video", signal);
        return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
      } catch (error) {
        console.warn(`[Doubao:${account.label}] video 标签流下载失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return null;
  };
  const boundedTryHd = async (): Promise<DoubaoGeneratedAsset | null> =>
    Promise.race([
      tryHd(),
      sleep(22_000).then(() => null),
    ]).catch(() => null);

  // 1. 优先走官方无水印 HD 通道（get_without_watermark / logo_type=unwatermarked，严格 22s 上限）
  const hdDirect = await boundedTryHd();
  if (hdDirect) return hdDirect;

  // 2. 再尝试页面 video 流（内部仍优先按 vid 查询官方 get_without_watermark）
  const initialTagSrcs = await readVideoTagSrcs();
  const tagHit = await tryVideoTagSrcs(initialTagSrcs);
  if (tagHit) return tagHit;

  // 3. 点击完成卡片唤醒播放器后重试 video src 与 HD 通道
  const opened = await clickCompletedVideoCard(page, signal).catch(() => false);
  if (opened) {
    const afterClickTagSrcs = await readVideoTagSrcs();
    const tagHit2 = await tryVideoTagSrcs(afterClickTagSrcs);
    if (tagHit2) return tagHit2;
    const hdAfterClick = await boundedTryHd();
    if (hdAfterClick) return hdAfterClick;
  }

  const netAfterClick = await readCapturedDoubaoNetwork(page);
  const videoTagSrcs = await readVideoTagSrcs();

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
          if (new RegExp('\\\\.(mp4|webm|mov)(\\\\?|$)', 'i').test(href)) push(href);
        }
        const html = document.documentElement.innerHTML || '';
        const htmlUrlPattern = new RegExp("https?://[^\\x20\\\"'<>]+", "gi");
        for (const m of html.matchAll(htmlUrlPattern)) {
          const u = m[0].replaceAll('&amp;', '&');
          push(u);
        }
        return urls;
      })()`,
    )
    .catch(() => []);

  const looksLikeVideoUrl = (u: string) => /\.mp4(\?|$)|mime_type=video|video_mp4|\/video\/tos\//i.test(u) || /bytevcloud|vlabvod|douyinvod|videoweb|\.dola\.com\/.*video/i.test(u);
  const allUrls = [...new Set([...netAfterClick.urls, ...domUrls])].filter(looksLikeVideoUrl);
  const freshUrls = allUrls.filter(u => !baselineVideoSrcs.has(u) && !videoTagSrcs.includes(u)).slice(0, 10);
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
  if (/ic_mini/.test(v)) return "ic_mini";
  // 官方 /chat/completion ability_type 17 模型 option_key（实测 item_conf 与 exact-video payload）：
  // Dreamina Seedance 1.0 (Dola) = ic_mini；2.6 = seedance_v2.6；2.6 Flash = seedance_v2.6_flash；
  // 2.5 = seedance_v2.5；2.5 Flash = seedance_v2.5_flash；
  // 2.0 标准版 = seedance_v2.0_std；2.0 Fast = seedance_v2.0；2.0 Mini = seedance_v2.0_mini。
  if (/2\.6\s*flash/.test(v)) return "seedance_v2.6_flash";
  if (/2\.6/.test(v)) return "seedance_v2.6";
  if (/2\.5\s*flash/.test(v)) return "seedance_v2.5_flash";
  if (/2\.5/.test(v)) return "seedance_v2.5";
  if (/mini/.test(v)) return "seedance_v2.0_mini";
  if (/fast/.test(v)) return "seedance_v2.0";
  if (/1\.0/.test(v)) return "ic_mini";
  return "seedance_v2.0_std";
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
  const isDola = platform === "dola" || account.platform === "dola";
  const platLabel = isDola ? "Dola" : "豆包";
  const meta = platformMeta(isDola ? "dola" : "doubao");
  const botId = isDola ? "7339470689562525703" : doubaoDefaultBotId;
  await waitForPlatformReady(page, isDola ? "dola" : "doubao", false, 45000, params.signal);
  if (!isDola) {
    await ensureDoubaoPageBootedWithBdms(page, "doubao", params.signal, 140_000);
    await waitForDoubaoSessionWarm(page, params.signal).catch(() => {});
  }

  const duration = isDola
    ? Math.min(10, Math.max(4, Math.round(params.duration ?? 5)))
    : Math.min(30, Math.max(4, Math.round(params.duration ?? 5)));
  const ratio = params.ratio || "16:9";
  const resolutionRaw = params.resolution?.trim().toLowerCase() || "";
  // 官方 Dola 视频模型（seedance_v2.0 / ic_mini）不接收 resolution 字段；豆包 2.0 系列亦无分辨率选择器
  const abilityModel = mapAbilityModel(params.model || (isDola ? "Dreamina Seedance 2.0 Fast" : "Seedance 2.0 Fast"));
  const supportsResolution = !isDola;
  const resolution = supportsResolution && resolutionRaw && resolutionRaw !== "auto" ? resolutionRaw : undefined;

  const cleanUserPrompt = await ensureEnglishPrompt(
    params.extra ? `${params.prompt.trim()}. ${params.extra.trim()}` : params.prompt.trim(),
    params.signal,
  );
  const abilityParam: Record<string, unknown> = {
    ratio,
    model: abilityModel,
    duration,
    ...(resolution ? { resolution } : {}),
    input_box_content: {
      user_input_content: cleanUserPrompt,
      reply_message_format: "Generate video: %s",
    },
  };

  let attachments: UploadedTosAttachment[] = [];
  if (refs.length) {
    params.onProgress?.({ stage: "submitting", percent: 15, message: `正在向${platLabel}上传 ${refs.length} 张参考图…` });
    attachments = await uploadDoubaoRefFilesToTos(page, refs, params.signal);
  }

  const keepRefsHint = attachments.length
    ? ` (Note: ${attachments.length} reference images have been uploaded. Please use all ${attachments.length} reference images completely and do not omit any.)`
    : "";
  const text = `Generate video: ${cleanUserPrompt}${keepRefsHint}`;
  const inputSkillJson = JSON.stringify({ skill_id: "17", skill_type: 17 });

  const makePayload = (msgText: string, conversationId: string, withAbility: boolean, withAttachments: boolean) => {
    const nowMs = Date.now();
    return {
      client_meta: {
        local_conversation_id: conversationId ? "" : `local_${randomHex(16)}`,
        conversation_id: conversationId,
        bot_id: botId,
        last_section_id: "",
        last_message_index: null,
        local_permissions: [
          { permission_name: "ACCESS_COARSE_LOCATION", status: 3 },
          { permission_name: "ACCESS_FINE_LOCATION", status: 3 },
          { permission_name: "ACCESS_BACKGROUND_LOCATION", status: 3 },
        ],
      },
      messages: [
        ...(withAttachments && attachments.length ? [buildDoubaoAttachmentMessage(attachments)] : []),
        {
          local_message_id: crypto.randomUUID(),
          content_block: [
            {
              block_type: 10000,
              content: { text_block: { text: msgText, icon_url: "", icon_url_dark: "", summary: "" }, pc_event_block: "" },
              block_id: crypto.randomUUID(),
              parent_id: "",
              meta_info: [],
              extra_info: {},
              append_fields: [],
            },
          ],
          message_status: 0,
        },
      ],
      option: {
        send_message_scene: "",
        create_time_ms: nowMs,
        is_audio: false,
        answer_with_suggest: false,
        agent_mode: 1,
        need_deep_think: 0,
        is_regen: false,
        scene_type: 0,
        unique_key: crypto.randomUUID(),
        need_create_conversation: !conversationId,
        conversation_init_option: { need_ack_conversation: true },
        sse_recv_event_options: { support_chunk_delta: true },
        is_old_user: true,
        aggregate_params: {
          mention_skill_list: "[]",
          mention_plugin_list: "[]",
          mention_ext: "[{}]",
          conversation_mode: "",
          mode_id: "17",
          model_item_key: "",
          agent_mode: "1",
          reasoning_effort: "",
          provider_id: "",
        },
        conversation_mode: 2,
      },
      user_context: [],
      ext: {
        answer_with_suggest: "0",
        agent_mode: "1",
        input_skill: inputSkillJson,
        commerce_credit_config_enable: "0",
        sub_conv_firstmet_type: conversationId ? "0" : "1",
        is_finish: "1",
      },
      ...(withAbility ? { chat_ability: { ability_type: 17, ability_param: JSON.stringify(abilityParam) } } : {}),
    };
  };

  const extractMeta = (rawEvents: string[]) => {
    let taskId = "";
    let conversationId = "";
    let fullText = "";
    let ctaLimited = false;
    let toolRunning = false;
    const videoUrls: string[] = [];
    const vids = new Set<string>();
    const rawJoined = rawEvents.join("\n");

    for (const m of extractVidsFromText(rawJoined)) vids.add(m);
    if (/cta_limit|"unavailable_reason"|inner_paywall_cta_param/i.test(rawJoined) && /doubao_create_video/i.test(rawJoined)) {
      ctaLimited = true;
    }

    for (const raw of rawEvents) {
      if (/"failure_reason"\s*:\s*"cta_limit"/.test(raw)) ctaLimited = true;
      if (/"status"\s*:\s*4(?=[,}])/.test(raw) || /\\"status\\":4/.test(raw)) toolRunning = true;
      const ev = unwrapDoubaoEvent(raw);
      if (!ev) continue;
      if (!conversationId) {
        const topCid = (ev.ack_client_meta as Record<string, unknown> | undefined)?.conversation_id ?? ev.conversation_id;
        if (typeof topCid === "string" && /^\d{6,}$/.test(topCid)) conversationId = topCid;
      }
      const nested = unwrapDoubaoEvent(ev.event_data);
      const nestedCode = Number(nested?.error_code ?? nested?.code ?? nested?.err_code ?? 0);
      if (nestedCode && doubaoRiskErrorCodes.includes(nestedCode)) {
        throw new Error(`${platLabel} 触发人机验证（${nestedCode}），请在设置中完成验证后重试`);
      }
      const msg = unwrapDoubaoEvent(unwrapDoubaoEvent(ev.event_data ?? ev)?.message ?? ev.event_data ?? ev);
      if (!conversationId && msg) {
        const cid = msg.conversation_id;
        if (typeof cid === "string" && /^\d{6,}$/.test(cid)) conversationId = cid;
      }
      // 从 fin_reason.async_task / msg.task_id 提取异步任务 ID
      for (const src of [msg, ev, nested]) {
        if (!src || typeof src !== "object") continue;
        const fin = ((src as Record<string, unknown>).fin_reason ?? (src as Record<string, unknown>).finReason) as Record<string, unknown> | undefined;
        const asyncTask = (fin?.async_task ?? fin?.asyncTask ?? (src as Record<string, unknown>).async_task) as Record<string, unknown> | undefined;
        const candidate = asyncTask?.id ?? fin?.async_task_id ?? fin?.asyncTaskId ?? (src as Record<string, unknown>).task_id ?? (src as Record<string, unknown>).async_task_id;
        if (!taskId && candidate && String(candidate) !== "0" && String(candidate).length >= 6) taskId = String(candidate);
      }
      const isThinking = /"thinking_block"|"file_operation_block"|"elapsed_block"|"loading_block"/.test(raw);
      if (!isThinking) fullText += extractDoubaoEventText(ev);
      const briefStr = (ev.msg_finish_attr as { brief?: string } | undefined)?.brief ?? (msg as Record<string, unknown> | null)?.brief;
      if (typeof briefStr === "string" && briefStr && briefStr !== "[卡片]" && !fullText.includes(briefStr.slice(0, 20))) {
        fullText += briefStr;
      }
      if (/本月额度已用完|额度已用完|免费额度.{0,6}用完|免费数量.{0,4}用完|免费次数.{0,4}用完|付费额度.{0,4}耗尽|paid_quota_exhausted/.test(rawJoined)) {
        ctaLimited = true;
      }
      for (const m of raw.match(/https?:\\?\/\\?\/[^\s"'\\]+/g) ?? []) {
        const clean = m.replace(/\\\//g, "/").replace(/\\u0026/g, "&").replace(/&amp;/g, "&");
        if (/(\.mp4|\.m3u8|\/video\/|bytevcloud|vlabvod|video_id=)/i.test(clean) && !/\.(png|jpe?g|webp|gif)(\?|$)/i.test(clean)) {
          if (!videoUrls.includes(clean)) videoUrls.push(clean);
        }
      }
    }
    // Also look for async_task IDs in raw string JSON fields
    if (!taskId) {
      const m = rawJoined.match(/"async_task(?:_id)?"\s*:\s*(?:\{\s*"id"\s*:\s*)?"([0-9]{6,32})"/);
      if (m) taskId = m[1]!;
    }
    return { taskId, conversationId, fullText, videoUrls, vids: [...vids], ctaLimited, toolRunning };
  };

  const downloadCleanVideoUrls = async (
    urls: string[],
    vidList: string[],
    chainVideos: PulledChainVideo[] = [],
  ): Promise<DoubaoGeneratedAsset | null> => {
    return downloadCleanVideoFromCandidates(page, account, { urls, vids: vidList, videos: chainVideos }, params.signal);
  };

  const quotaErr = (msg: string, isQuota = false) => Object.assign(
    new Error(msg),
    { code: isDola && isQuota ? "DOUBAO_DOLA_VIDEO_DAILY_QUOTA" : "DOUBAO_VIDEO_QUOTA_LIMIT" },
  );

  params.onProgress?.({ stage: "submitting", percent: 18, message: `正在向${platLabel}提交英文视频任务（${params.model || abilityModel}，${duration}s）…` });
  await installDoubaoVideoNetworkCapture(page);
  let submitEvents: string[] = [];
  try {
    submitEvents = await runDoubaoSignedStream(page, makePayload(text, "", true, true), doubaoCompletionPath, 120000, params.signal);
  } catch (streamErr) {
    if (params.signal?.aborted) throw streamErr;
    const partial = (streamErr as { partialEvents?: string[] } | null)?.partialEvents;
    if (/接口流式响应超时/.test(streamErr instanceof Error ? streamErr.message : String(streamErr)) && partial?.length) {
      // 流已收到事件说明请求已到达官方服务器：置 sent=true 并用已收事件进入消息链轮询，绝不回退 UI 重复提交。
      if (params.attemptState) params.attemptState.sent = true;
      submitEvents = partial;
    } else {
      throw streamErr;
    }
  }
  let info = extractMeta(submitEvents);
  if (info.conversationId || info.taskId) {
    if (params.attemptState) params.attemptState.sent = true;
  }
  if (info.conversationId) trackDoubaoConversation(page, info.conversationId);
  console.log(`[${platLabel}:${account.label}] API 视频提交回执: conversation=${info.conversationId || "none"} task=${info.taskId || "none"} vids=${info.vids.length} text=${JSON.stringify(info.fullText.slice(0, 200))}`);

  if (info.ctaLimited || /当前权益不可使用|免费数量用完|免费次数用完|免费额度.{0,4}用完/.test(info.fullText) || info.vids.length > 0 && false) {
    if (info.ctaLimited || /免费数量用完|免费次数用完|免费额度.{0,4}用完/.test(info.fullText)) {
      const officialBrief = info.fullText.match(/[^。\n]{0,16}(?:额度已用完|免费数量用完|免费次数用完|免费额度用完|本月额度已用完|近\s*7\s*天的免费额度用完了)[^。\n]{0,30}/)?.[0] || "";
      throw quotaErr(
        isDola
          ? `Dola 视频生成免费次数/周期额度已用完（官方提示：${officialBrief || "免费额度已用完"}），需开通 Dola 会员或待官方免费周期重置后重试`
          : `豆包视频生成点数不足或当前套餐额度已用完（官方提示：${officialBrief || "本月额度已用完"}）。豆包视频生成消耗额度点数，请在豆包官网充值点数/购买额度包或升级套餐后重试。`,
        true,
      );
    }
  }
  if (captchaTextPattern.test(info.fullText)) throw new Error(`${platLabel} 要求完成人机验证，请在设置中过验证后重试`);
  if (quotaTextPattern.test(info.fullText)) {
    throw quotaErr(
      isDola ? `Dola 视频免费额度不足：${info.fullText.slice(0, 80)}` : `豆包账号视频生成点数不足：${info.fullText.slice(0, 80)}`,
      true,
    );
  }
  if (/cannot generate video|无法为您生成视频|未能生成视频|视频生成失败/i.test(info.fullText) && !info.vids.length && !info.videoUrls.length) {
    throw new Error(`${platLabel} 视频生成未完成：${info.fullText.slice(0, 160)}`);
  }

  const firstTurnRaw = submitEvents.join("\n");
  const calledVideoTool = /"tool_name"\s*:\s*"video_generation"/.test(firstTurnRaw) || info.toolRunning || info.vids.length > 0 || info.videoUrls.length > 0;
  if (info.conversationId && !calledVideoTool && !info.ctaLimited && (confirmAskPattern.test(info.fullText) || /视频生成面板|不能直接|无法直接|不能生成|整理好的.*提示词|prompt.*ready/i.test(info.fullText))) {
    params.onProgress?.({ stage: "queued", percent: 28, message: "已确认生成参数，正在提交视频队列…" });
    // 实测确认轮不传 chat_ability 且 last_message_index=null 时，mainagent 会直接调用 video_generation 工具执行渲染
    const confirmText = `Confirm: please start generating the video immediately with model ${params.model || abilityModel}, duration ${duration}s, aspect ratio ${ratio}${resolution ? `, resolution ${resolution}` : ""}, using the exact prompt: ${cleanUserPrompt}`;
    const confirmEvents = await runDoubaoSignedStream(
      page,
      makePayload(confirmText, info.conversationId, false, false),
      doubaoCompletionPath,
      120000,
      params.signal,
    );
    const confirmed = extractMeta(confirmEvents);
    if (confirmed.conversationId) trackDoubaoConversation(page, confirmed.conversationId);
    info = {
      taskId: confirmed.taskId || info.taskId,
      conversationId: info.conversationId,
      fullText: confirmed.fullText || info.fullText,
      videoUrls: [...info.videoUrls, ...confirmed.videoUrls],
      vids: [...new Set([...info.vids, ...confirmed.vids])],
      ctaLimited: info.ctaLimited || confirmed.ctaLimited,
      toolRunning: info.toolRunning || confirmed.toolRunning,
    };
    if (confirmed.ctaLimited || confirmEvents.join("\n").includes('"failure_reason":"cta_limit"') || /免费数量用完|免费次数用完|本月额度已用完|额度已用完/.test(confirmed.fullText)) {
      throw quotaErr(isDola ? "Dola 今日视频生成免费数量已用完，请待官方周期重置或开通 Dola 会员后重试" : "豆包视频点数不足，请充值后重试", true);
    }
  }

  if (info.videoUrls.length || info.vids.length) {
    params.onProgress?.({ stage: "downloading", percent: 94, exact: true, message: `正在通过官方无水印通道取回 ${platLabel} 原画视频…` });
    const directAsset = await downloadCleanVideoUrls(info.videoUrls, info.vids);
    if (directAsset) return directAsset;
  }

  const labelForStage = isDola ? "Dola" : "豆包";
  params.onProgress?.({ stage: "generating", percent: 32, message: `${labelForStage} 视频已受理，官方生成中…` });
  const apiSubmittedAt = Date.now();
  const apiDeadline = apiSubmittedAt + Math.max(timeoutMs, isDola ? 15 * 60 * 1000 : 20 * 60 * 1000);

  // 优先通过官方 /im/chain/single 消息链拉取异步完成的 video_model（含 lr=unwatermarked 无水印原画流），并辅以会话页/异步流检查
  if (info.conversationId) {
    const chainCid = info.conversationId;
    // 初始等待渲染起步后再进入会话页，避免打断卡片推送
    await sleep(8000, params.signal);
    await navigateWithRetry(page, `${meta.origin}/chat/${chainCid}`, params.signal).catch(() => {});
    await installDoubaoVideoNetworkCapture(page).catch(() => {});
    let completedDetectedAt = 0;
    let lastChainPollAt = 0;
    while (Date.now() < apiDeadline) {
      params.signal?.throwIfAborted();

      // 每 ~6 秒拉取一次官方消息链（最准确、不受 DOM 渲染/MSE 播放器限制）
      if (Date.now() - lastChainPollAt >= 5500) {
        lastChainPollAt = Date.now();
        const pulled = await pullDoubaoChainMessages(page, chainCid, isDola ? "dola" : "doubao", params.signal).catch(() => null);
        if (pulled) {
          const recentChainText = pulled.text || "";
          if (pulled.videos.length > 0) {
            params.onProgress?.({ stage: "downloading", percent: 94, exact: true, message: `正在通过官方无水印通道取回 ${platLabel} 原画视频…` });
            const asset = await downloadCleanVideoUrls([], [], pulled.videos);
            if (asset) return asset;
          }
          if (/免费数量用完|免费次数用完|免费额度.{0,4}用完|当前权益不可使用|本月额度已用完/.test(recentChainText)) {
            throw quotaErr(
              isDola ? "Dola 今日视频生成免费数量已用完，需开通 Dola 会员或待官方免费次数重置后重试" : "豆包视频额度点数不足或当前套餐权益受限，请在豆包官网充值点数后重试",
              true,
            );
          }
          if (/视频生成失败|视频未能生成|未能生成视频|无法为您生成视频|暂时无法生成/.test(recentChainText)) {
            throw new Error(`${platLabel} 视频生成未完成：${recentChainText.slice(0, 140)}`);
          }
        }
      }

      const status = await checkPageStatus(page, isDola ? "dola" : "doubao").catch(() => null);
      if (status?.hasCaptcha) throw new Error(`${platLabel} 视频生成触发人机验证，请在设置中完成验证`);
      if (status?.hasLoginDialog) throw new Error(`${platLabel} 登录态已失效，请重新登录`);

      const st = await page.js<{ mainText: string; newVideoSrcs: string[] }>(
        `(() => {
          const main = document.querySelector('main') || document.body;
          const mainText = main.innerText || '';
          const newVideoSrcs = [...document.querySelectorAll('video')].map(v => v.currentSrc || v.getAttribute('src') || '').filter(s => /^https?:\/\//i.test(s));
          return { mainText, newVideoSrcs };
        })()`,
        { timeoutMs: 8000 },
      ).catch(() => ({ mainText: "", newVideoSrcs: [] as string[] }));

      const recentText = st.mainText.slice(-1800);
      if (/免费数量用完|免费次数用完|免费额度.{0,4}用完|当前权益不可使用/.test(recentText) && !/生成完成|已生成/.test(recentText.slice(-200))) {
        throw quotaErr(
          isDola ? "Dola 今日视频生成免费数量已用完，需开通 Dola 会员或待官方免费次数重置后重试" : "豆包视频额度/权益不足，请在豆包官网充值点数后重试",
          true,
        );
      }
      if (/视频生成失败|视频未能生成|未能生成视频|无法为您生成视频/.test(recentText) && !isVideoCompletedText(recentText)) {
        throw new Error(`${platLabel} 视频生成失败：${recentText.slice(-140)}`);
      }

      const netCap = await readCapturedDoubaoNetwork(page, apiSubmittedAt - 5000).catch(() => ({ hasTaskFresh: false, urls: [] as string[], shared: [] as SharedDoubaoVideo[] }));
      const hasFreshVideoUrl = [...st.newVideoSrcs, ...netCap.urls].some(u => /\.mp4|mime_type=video|video_mp4|\/video\/tos\//i.test(u));
      const completedByText = isVideoCompletedText(recentText);

      if (hasFreshVideoUrl || completedByText || netCap.shared.length > 0) {
        if (completedByText && !completedDetectedAt) completedDetectedAt = Date.now();
        const vidsFromNet = [...new Set([...extractVidsFromText(netCap.urls.join(" ")), ...extractVidsFromText(st.newVideoSrcs.join(" "))])];
        const asset = await downloadCleanVideoUrls(netCap.urls, vidsFromNet);
        if (asset) return asset;
        const domAsset = await extractVideoFromCurrentPage(page, account, new Set(), "", params.signal, downloadDir).catch(() => null);
        if (domAsset) return domAsset;
        if (completedByText && completedDetectedAt && Date.now() - completedDetectedAt > 3 * 60 * 1000) break;
      }

      const pct = Math.min(90, 32 + Math.floor((Date.now() - apiSubmittedAt) / 12000));
      params.onProgress?.({ stage: "generating", percent: pct, message: `${labelForStage} 视频生成中（官方渲染通常需 1–5 分钟）…` });
      await sleep(5000, params.signal);
    }
  } else if (info.taskId) {
    while (Date.now() < apiDeadline) {
      params.signal?.throwIfAborted();
      await sleep(5000, params.signal);
      const pollBody: Record<string, unknown> = { task_id: info.taskId, event_id: 0 };
      const pollEvents = await runDoubaoSignedStream(page, pollBody, doubaoAsyncStreamPath, 30000, params.signal).catch(() => [] as string[]);
      const rawAll = pollEvents.join("\n");
      if (/cta_limit/.test(rawAll) && /doubao_create_video/.test(rawAll)) {
        throw quotaErr(isDola ? "Dola 今日视频免费额度已用完" : "豆包视频生成点数不足", true);
      }
      const polled = extractMeta(pollEvents);
      if (polled.conversationId) trackDoubaoConversation(page, polled.conversationId);
      if (polled.conversationId && !info.conversationId) info.conversationId = polled.conversationId;
      if (polled.conversationId) {
        const pulled = await pullDoubaoChainMessages(page, polled.conversationId, isDola ? "dola" : "doubao", params.signal).catch(() => null);
        if (pulled?.videos.length) {
          params.onProgress?.({ stage: "downloading", percent: 94, exact: true, message: `正在通过官方无水印通道取回 ${platLabel} 原画视频…` });
          const asset = await downloadCleanVideoUrls([], [], pulled.videos);
          if (asset) return asset;
        }
      }
      if (polled.videoUrls.length || polled.vids.length) {
        params.onProgress?.({ stage: "downloading", percent: 94, exact: true, message: `正在通过官方无水印通道取回 ${platLabel} 原画视频…` });
        const directAsset = await downloadCleanVideoUrls(polled.videoUrls, polled.vids);
        if (directAsset) return directAsset;
      }
    }
  }

  throw Object.assign(
    new Error(`${labelForStage} 视频生成等待超时，平台尚未返回失败提示，可稍后重试`),
    { code: "DOUBAO_VIDEO_TIMEOUT", doubaoPending: false },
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

  const enPrompt = await ensureEnglishPrompt(params.prompt, params.signal);
  const enExtra = params.extra ? await ensureEnglishPrompt(params.extra, params.signal) : undefined;
  const fullPrompt = formatDoubaoVideoPrompt(
    enPrompt,
    ratio,
    requestedDuration,
    actualModel,
    refs.length > 0,
    enExtra,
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

    // 主动探测网络捕获与 React fiber 中的视频对象（新版豆包完成卡片默认不挂载 <video>，但 fiber/SSE 已有 vid + fallback_api / video_list）。
    // 只采信「本次提交之后」捕获到的地址与任务信号，避免历史会话视频被误判为本次结果。
    //
    // 网络拦截器在部分 Chromium 版本上必须保持关闭，否则会破坏豆包自身的
    // fetch/XHR。此时 __DB_VID_CAP__.hasTaskFresh 永远为 false，而完成卡片的
    // React fiber 仍然是可靠的结果来源。页面已经返回本轮“视频生成完成”文本时，
    // 放行 fiber 提取，不应再把一个永远为 false 的网络标志当成硬门槛，否则会
    // 无限等待直到 45 分钟上限，表现为前端节点长时间不回填。
    const netCap = await readCapturedDoubaoNetwork(page, sentAt);
    if (netCap.hasTaskFresh) sawAnySignal = true;
    const latestShared = await page.js<SharedDoubaoVideo | null>(captureLatestDoubaoVideoScript).catch(() => null);
    const completedByText = Boolean(allReplyText && isVideoCompletedText(allReplyText));
    const hasNetVideo = netCap.shared.some(item => (!baselineVid || item.vid !== baselineVid) && Boolean(item.model?.fallback_api || item.model?.video_list))
      || netCap.urls.some(u => !baselineVideos.has(u));
    // fiber 扫描是整页级的。若已收到本轮完成文本，文本本身就是提交后的
    // 任务信号，允许直接从完成卡片提取视频。网络拦截成功时仍优先使用其
    // 更精确的时间戳过滤。
    const hasFiberVideo = Boolean(
      latestShared
      && (!baselineVid || !latestShared.vid || latestShared.vid !== baselineVid)
      && (latestShared.model?.fallback_api || latestShared.model?.video_list || latestShared.directUrls?.length),
    ) && (netCap.hasTaskFresh || completedByText || mediaState.hasNewVideo);
    const hasNewSharedVid = hasNetVideo || hasFiberVideo;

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
    if (/当前权益不可使用|不能直接切换为/.test(latestAssistantText) && !completedByText && !hasNewSharedVid) {
      throw Object.assign(new Error(`豆包页面返回权益或模型路由异常：${latestAssistantText.slice(0, 100)}`), { code: "DOUBAO_ENTITLEMENT_ROUTE" });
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
        // 直接在原会话用带 chat_ability 的签名请求确认，避免输入框退出技能模式丢失模型参数而回落到默认 2.0/2.5。
        const convId = await page.js<string>("(location.pathname.match(/\\/chat\\/(\\d+)/) || [])[1] || ''").catch(() => "");
        if (convId) {
          const confirmAbilityParam = {
            model: mapAbilityModel(preferredModel),
            duration: requestedDuration,
            ratio: ratio || "16:9",
            ...(resolution && resolution.toLowerCase() !== "auto" ? { resolution: resolution.toLowerCase() } : {}),
          };
          await runDoubaoSignedStream(
            page,
            {
              client_meta: { local_conversation_id: "", conversation_id: convId, bot_id: doubaoDefaultBotId, last_section_id: "", last_message_index: 0 },
              messages: [{
                local_message_id: crypto.randomUUID(),
                content_block: [{ block_type: 10000, content: { text_block: { text: "Confirm, start generating the video directly with the specified model, aspect ratio and duration. No further confirmation needed.", icon_url: "", icon_url_dark: "", summary: "" }, pc_event_block: "" }, block_id: crypto.randomUUID(), parent_id: "", meta_info: [], append_fields: [], is_finish: true, patch_type: 2 }],
                message_status: 0,
              }],
              option: {
                send_message_scene: "", create_time_ms: Date.now(), collect_id: "", is_audio: false, answer_with_suggest: false,
                agent_mode: 2, tts_switch: false, need_deep_think: 0, need_create_conversation: false,
                sse_recv_event_options: { support_chunk_delta: true }, conversation_mode: "1",
              },
              chat_ability: { ability_type: 17, ability_param: JSON.stringify(confirmAbilityParam) },
              ext: { use_deep_think: "0", agent_mode: "2", sub_conv_firstmet_type: "0", is_finish: "1", commerce_credit_config_enable: "0" },
            } as Record<string, unknown>,
            doubaoCompletionPath,
            120000,
            params.signal,
          ).catch(e => { console.warn("[Doubao] 签名确认请求异常:", e instanceof Error ? e.message : e); return []; });
        } else {
          const confirmReply = `Confirm. Please use the ${preferredModel} model to start generating the video immediately with the parameters above. Do not ask again.`;
          await typeAndSendInComposer(page, confirmReply, params.signal).catch(() => {});
        }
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

function isNonAccountInputError(message: string): boolean {
  return /参考图数量超过模型上限|参数无效|不支持的豆包模型|音乐内容未通过审核|Dola 网页暂无音乐生成技能/.test(message || "");
}

async function ensureDolaDialogMode(page: MuseCdpClient, signal?: AbortSignal): Promise<boolean> {
  for (let round = 0; round < 4; round++) {
    signal?.throwIfAborted();
    const state = await page.js<{ modeText: string; hasSkillBar: boolean; hasChip: boolean }>(`(() => {
      const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
      const modeBtn = document.querySelector('[data-testid=chat_input_action_mode]');
      const skillCount = [...document.querySelectorAll('[data-testid=skill_bar_button_3],[data-testid=skill_bar_button_17]')].filter(vis).length;
      const chip = [...document.querySelectorAll('[data-testid=skill_input_exit_button]')].find(vis);
      return {
        modeText: modeBtn ? (modeBtn.innerText || '').replace(/\\s+/g, ' ').trim() : '',
        hasSkillBar: skillCount > 0,
        hasChip: Boolean(chip),
      };
    })()`).catch(() => ({ modeText: "", hasSkillBar: false, hasChip: false }));

    if (state.modeText === "对话") return true;
    if (!state.modeText && (state.hasSkillBar || state.hasChip)) return true;

    await page.js(`(() => {
      for (const b of document.querySelectorAll('button')) {
        const t = (b.innerText || '').trim();
        const tc = (b.textContent || '').trim(); if (tc === '我知道了' || tc === '知道了' || tc === 'Got it' || tc.includes('我知道了')) b.click();
      }
      return true;
    })()`).catch(() => {});

    await page.js<boolean>(`(() => {
      const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
      const cands = [...document.querySelectorAll('button,[role=tab]')].filter(n => {
        if (!vis(n)) return false;
        const r = n.getBoundingClientRect();
        const txt = (n.innerText || '').replace(/\s+/g, ' ').trim();
        if (txt !== '对话') return false;
        // 优先底部标签栏按钮（宽度 >= 90），排除侧栏窄项
        return r.width >= 90;
      });
      if (!cands.length) return false;
      cands.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
      const el = cands[0];
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      const opts = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', clientX: Math.round(r.left + r.width/2), clientY: Math.round(r.top + r.height/2) };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.click();
      return true;
    })()`).catch(() => false);
    await sleep(2500, signal);

    const after = await page.js<string>(`(() => { const m = document.querySelector('[data-testid=chat_input_action_mode]'); return m ? (m.innerText || '').trim() : ''; })()`).catch(() => "");
    if (after === "对话") return true;

    if (round >= 1) {
      await page.js<boolean>(`(() => {
        const m = document.querySelector('[data-testid=chat_input_action_mode]');
        if (!m) return false;
        const r = m.getBoundingClientRect();
        const opts = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', clientX: Math.round(r.left + r.width/2), clientY: Math.round(r.top + r.height/2) };
        m.dispatchEvent(new PointerEvent('pointerdown', opts));
        m.dispatchEvent(new MouseEvent('mousedown', opts));
        m.dispatchEvent(new PointerEvent('pointerup', opts));
        m.dispatchEvent(new MouseEvent('mouseup', opts));
        m.click();
        return true;
      })()`).catch(() => false);
      await sleep(800, signal);
      await page.js<boolean>(`(() => {
        const vis = n => n.getBoundingClientRect().width > 0;
        const items = [...document.querySelectorAll('[role=menuitem],[role=option],li,[data-radix-collection-item]')].filter(el => vis(el) && (el.innerText || '').trim() === '对话');
        if (!items.length) return false;
        items[0].click();
        return true;
      })()`).catch(() => false);
      await sleep(2000, signal);
    }
  }
  return false;
}

async function trySelectDolaImageModel(page: MuseCdpClient, model: string, signal?: AbortSignal): Promise<string> {
  const normName = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  let visible: string[] = [];
  for (let round = 0; round < 3; round++) {
    signal?.throwIfAborted();
    const current = await readDoubaoComposerState(page);
    if (current.model && normName(current.model) === normName(model)) return current.model;

    await page.js<boolean>(`(() => {
      const vis = n => n.getBoundingClientRect().width > 0 && n.getBoundingClientRect().height > 0;
      const c = document.querySelector('[data-testid="chat_input"]');
      if (!c) return false;
      const b = [...c.querySelectorAll('button,[role=button]')].find(x => vis(x) && /Seedream|模型/.test(x.innerText || ''));
      if (!b) return false;
      const r = b.getBoundingClientRect();
      const opts = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', clientX: Math.round(r.left + r.width/2), clientY: Math.round(r.top + r.height/2) };
      b.dispatchEvent(new PointerEvent('pointerdown', opts));
      b.dispatchEvent(new MouseEvent('mousedown', opts));
      b.dispatchEvent(new PointerEvent('pointerup', opts));
      b.dispatchEvent(new MouseEvent('mouseup', opts));
      b.click();
      return true;
    })()`).catch(() => false);
    await sleep(1000, signal);

    const res = await page.js<{ picked: string; available: string[] } | null>(`(() => {
      const vis = n => n.getBoundingClientRect().width > 0;
      const items = [...document.querySelectorAll('[role=menuitem],[role=option],[data-radix-collection-item]')].filter(vis);
      const wanted = '__WANTED_DOLA_IMG_NORM__';
      const parsed = items.map(el => {
        const first = (el.innerText || '').trim().split(/\\r?\\n/)[0].trim();
        return { el, name: first, norm: first.replace(/\\s+/g, '').toLowerCase() };
      }).filter(x => x.name);
      const hit = parsed.find(x => x.norm === wanted);
      if (!hit) return { picked: '', available: [...new Set(parsed.map(x => x.name))] };
      hit.el.click();
      return { picked: hit.name, available: [...new Set(parsed.map(x => x.name))] };
    })()`.replace("'__WANTED_DOLA_IMG_NORM__'", JSON.stringify(normName(model)))).catch(() => null);
    if (res) visible = res.available;
    await sleep(700, signal);
    if (res?.picked) {
      await pressCdpKey(page, "Escape").catch(() => {});
      await sleep(600, signal);
      const after = await readDoubaoComposerState(page);
      if (!after.model || normName(after.model) === normName(model)) return after.model || res.picked;
    } else {
      await pressCdpKey(page, "Escape").catch(() => {});
      await sleep(1000, signal);
    }
  }
  throw new Error(`Dola 图片模型菜单未找到「${model}」（可选：${visible.join("、") || "未读取到"}）`);
}

async function trySelectDolaSkill(page: MuseCdpClient, kind: "image" | "video", signal?: AbortSignal): Promise<boolean> {
  // 硬超时：技能栏迟迟不出现时不能无限等待，否则整条任务会一直挂在
  // 「正在进入视频生成模式…」，前端进度条也停住。
  const hardDeadline = Date.now() + 45000;

  // Dola 默认进入「云电脑」工作模式，必须先切到「对话」模式才有图片/视频技能栏
  await ensureDolaDialogMode(page, signal);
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

    // 只点击一次！严禁 CDP click 与合成 click 连发：技能按钮是 toggle，连点会「开了又关」导致提示词落入普通对话模式！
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
          btn.click();
          return true;
        })()`,
      )
      .catch(() => {});

    for (let wait = 0; wait < 30; wait++) {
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
  params.onProgress?.({ stage: "submitting", percent: 12, message: "正在连接 Dola 后台无头会话…" });
  await waitForPlatformReady(page, "dola", false, 45000, params.signal);

  const modelDisplay = mapDoubaoImageDisplayModel(params.model || "Seedream 4.5");
  const ratio = params.ratio || "1:1";
  const count = Math.max(1, Math.min(4, params.n ?? 1));
  const enPrompt = await ensureEnglishPrompt(params.prompt, params.signal);
  if (refs.length) {
    params.onProgress?.({ stage: "submitting", percent: 16, message: `正在上传 ${refs.length} 张参考图到 Dola…` });
  }
  const attachments = refs.length ? await uploadDoubaoRefFilesToTos(page, refs, params.signal) : [];
  params.onProgress?.({ stage: "submitting", percent: 24, message: `正在向 Dola 提交 ${modelDisplay} 英文生图任务…` });

  const dolaQuotaErr = (detail?: string) => Object.assign(
    new Error(detail || "Dola 今日图片生成免费次数已用完（官方提示「今日图片生成免费数量用完了」，需开通 Dola 会员或待官方免费次数周期重置后重试）"),
    { code: "DOUBAO_DOLA_IMAGE_DAILY_QUOTA" },
  );

  const payload = buildDoubaoImageChatAbilityPayload(modelDisplay, ratio, enPrompt, attachments, "dola");
  const events = await runDoubaoSignedStream(
    page,
    payload,
    doubaoCompletionPath,
    timeoutMs,
    params.signal,
    (n) => {
      params.onProgress?.({ stage: "generating", percent: Math.min(86, 30 + n), message: `Dola ${modelDisplay} 图片生成中…` });
    },
  );
  const dolaCids = extractConversationIdsFromEvents(events).filter(cid => /^\d{15,24}$/.test(cid));
  for (const cid of dolaCids) trackDoubaoConversation(page, cid);

  const rawAll = events.join("\n");
  const parsed = parseDoubaoStreamErrors(events);
  if (isDolaImageDailyQuotaText(parsed.text, rawAll)) {
    throw dolaQuotaErr();
  }
  if (parsed.error) throw parsed.error;

  const isUsableEntry = (e: { key: string; uri: string | null; urls: string[] }) =>
    !isLikelyPlaceholderImageEntry(e) && e.urls.some(u => isCleanImageUrlCandidate(u));

  let entries = extractGeneratedImageEntriesFromEvents(events).filter(isUsableEntry);
  const sseCleanUrls = (parsed.imageUrls || [])
    .filter(u => isCleanImageUrlCandidate(u) && !/9a2cc9beb40cb5f3e801a803dec2aa47|user-avatar/i.test(u));

  // 通过 /im/chain/single 拉取官方最终落库的 image_ori_raw（SSE 里常只推 image_ori 带水印模板，chain 内 image_ori_raw 才是无水印原图）
  let chainImageEntries: Array<{ key: string; uri: string | null; urls: string[] }> = [];
  if (dolaCids.length) {
    const hasRawAlready = entries.some(e => e.urls.some(u => /image_ori_raw|ppe_image_raw|cgen_wm0/i.test(u)));
    const chainDeadline = Date.now() + (hasRawAlready && entries.length >= count ? 12_000 : 95_000);
    if (!hasRawAlready || entries.length < count) {
      while (Date.now() < chainDeadline) {
        params.signal?.throwIfAborted();
        if (chainImageEntries.length >= count || (Date.now() >= chainDeadline)) break;
        const pulled = await pullDoubaoChainMessages(page, dolaCids[0]!, "dola", params.signal).catch(() => null);
        if (pulled) {
          if (isDolaImageDailyQuotaText(pulled.text) && pulled.imageEntries.length === 0) {
            throw dolaQuotaErr(`Dola 今日图片生成免费次数已用完（${pulled.text.split("\n")[0]?.slice(0, 60) || "官方免费次数已用完"}）`);
          }
          if (pulled.imageEntries.length) {
            chainImageEntries = pulled.imageEntries;
            if (chainImageEntries.length >= count || !/免费数量用完/.test(pulled.text)) {
              // 若本次先返回了部分原图，稍候 2 秒再确认一次是否已齐
              if (chainImageEntries.length < count && Date.now() + 4000 < chainDeadline) {
                await sleep(2500, params.signal);
                const again = await pullDoubaoChainMessages(page, dolaCids[0]!, "dola", params.signal).catch(() => null);
                if (again?.imageEntries.length) chainImageEntries = again.imageEntries;
              }
              break;
            }
          }
          // 若 SSE 已有其它干净原图可用，则无需无限等待 chain
          if (entries.length >= count && Date.now() - chainDeadline > 45_000) break;
        }
        params.onProgress?.({ stage: "generating", percent: 85, message: `正在等待 Dola 高清原图生成完成…` });
        await sleep(4000, params.signal);
      }
    }
  }

  const mergedMap = new Map<string, { key: string; uri: string | null; urls: string[] }>();
  for (const e of [...chainImageEntries, ...entries]) {
    if (!isUsableEntry(e)) continue;
    const k = e.uri || e.key;
    if (!mergedMap.has(k)) mergedMap.set(k, e);
  }
  const mergedEntries = [...mergedMap.values()];
  const allCandidateUris = [...new Set(mergedEntries.map(e => e.uri).filter((u): u is string => Boolean(u)))];

  params.onProgress?.({ stage: "downloading", percent: 90, exact: true, message: "正在通过官方无水印通道取回 Dola 高清原图…" });

  // 尝试官方 get_without_watermark（开启去水印权限时返回 cgen_wm0）
  const officialByUri = new Map<string, string>();
  for (let i = 0; i < allCandidateUris.length; i += 6) {
    const batch = allCandidateUris.slice(i, i + 6);
    const cleanBatch = await fetchOfficialWithoutWatermark(page, { uris: batch }, params.signal)
      .catch(() => ({ withoutWatermark: false, imageUrls: [] as string[], videos: [] as Array<{ vid: string; downloadUrl?: string; videoModel?: unknown }> }));
    if (cleanBatch.withoutWatermark && cleanBatch.imageUrls.length === batch.length) {
      batch.forEach((uri, idx) => {
        const u = cleanBatch.imageUrls[idx];
        if (u && isCleanImageUrlCandidate(u)) officialByUri.set(uri, u);
      });
    }
  }

  const assets: DoubaoGeneratedAsset[] = [];
  const seenUris = new Set<string>();
  const pushCandidate = async (urls: string[], uri: string | null) => {
    if (assets.length >= count) return;
    const dedupe = uri || urls[0] || "";
    if (dedupe && seenUris.has(dedupe)) return;
    seenUris.add(dedupe);
    const ordered = [
      ...(uri && officialByUri.get(uri) ? [officialByUri.get(uri)!] : []),
      ...urls.filter(u => isCleanImageUrlCandidate(u) && /image_ori_raw|ppe_image_raw|cgen_wm0|image_raw/i.test(u)),
      ...urls.filter(u => isCleanImageUrlCandidate(u) && !/image_ori_raw|ppe_image_raw|cgen_wm0|image_raw/i.test(u)),
    ].filter((u, idx, arr) => arr.indexOf(u) === idx);
    for (const u of ordered) {
      try {
        params.signal?.throwIfAborted();
        const dl = await downloadMediaBytes(page, u, account, "image", params.signal);
        if (dl.data.byteLength < 30_000) continue;
        assets.push({ mediaType: "image", type: "binary", data: dl.data, mimeType: dl.mimeType });
        return;
      } catch {}
    }
  };

  for (const entry of mergedEntries) {
    await pushCandidate(entry.urls, entry.uri);
  }
  if (assets.length < count) {
    for (const u of sseCleanUrls.slice(0, count)) {
      await pushCandidate([u], extractTosResourceUri(u));
    }
  }

  if (!assets.length) {
    throw new Error("Dola 无水印原图取回未完成：官方会话未返回可下载的 image_ori_raw 原图，请稍后直接重新生成。");
  }
  params.onProgress?.({ stage: "saving", percent: 98, exact: true, message: "无水印原图取回完成，正在保存…" });
  return assets.slice(0, count);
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
        window.__DOLA_IMAGES__ = [];
        window.__DOLA_VIDEOS__ = window.__DOLA_VIDEOS__ || [];
        if (window.__DOLA_IMG_PATCHED__) return true;
        window.__DOLA_IMG_PATCHED__ = true;

        const seenBases = new Set();
        const pushBest = (u) => {
          if (typeof u !== 'string' || !u) return;
          const clean = u.replace(/\\u0026/g, '&').replace(/&amp;/g, '&').replace(/\\\//g, '/');
          if (!/^https?:\/\//i.test(clean)) return;
          if (!/rc_gen_image\//i.test(clean) && !/~tplv[^?]*image\.image/i.test(clean)) return;
          if (/avatar|icon|logo|image_thumb|downsize|image-qvalue|passport/i.test(clean)) return;
          const base = clean.split('?')[0].split('~')[0];
          // Replace existing URL of same image base if new URL is higher priority (caller pushes best first per scan)
          if (seenBases.has(base)) return;
          seenBases.add(base);
          window.__DOLA_IMAGES__.unshift(clean);
        };

        const scan = (text) => {
          if (!text || typeof text !== 'string') return;
          const t = text.replace(/\\u0026/g, '&').replace(/\\\//g, '/');
          // Extract JSON "image":{...} blocks where possible, plus explicit image_ori_raw / image_ori / image_preview url fields
          const blockRe = /"image"\s*:\s*\{[^{}]*(?:"image_thumb"\s*:\s*\{[^{}]*\}[^{}]*)?"image_ori_raw"\s*:\s*\{[^{}]*\}/g;
          // Direct field extraction in priority order (raw > ori > preview, never thumb)
          const patterns = [
            /"image_ori_raw"\s*:\s*\{[^{}]{0,1200}?"url"\s*:\s*"([^"]+)"/g,
            /"image_ori"\s*:\s*\{[^{}]{0,1200}?"url"\s*:\s*"([^"]+)"/g,
            /"image_preview"\s*:\s*\{[^{}]{0,1200}?"url"\s*:\s*"([^"]+)"/g,
          ];
          for (const re of patterns) {
            let m;
            while ((m = re.exec(t))) {
              // image_ori comes before image_preview in same message; raw overrides via priority below
              const u = m[1];
              if (!u || /avatar|icon|logo|passport/i.test(u)) continue;
              const clean = u.replace(/\\u0026/g, '&');
              const base = clean.split('?')[0].split('~')[0];
              const existingIdx = window.__DOLA_IMAGES__.findIndex(x => x.split('?')[0].split('~')[0] === base);
              if (existingIdx >= 0) {
                // Prefer raw/original tplv over preview
                const cur = window.__DOLA_IMAGES__[existingIdx];
                if (clean.includes('image_raw') && !cur.includes('image_raw')) {
                  window.__DOLA_IMAGES__.splice(existingIdx, 1);
                  window.__DOLA_IMAGES__.unshift(clean);
                }
              } else {
                window.__DOLA_IMAGES__.unshift(clean);
              }
            }
          }
          // Video URLs (mp4 etc.) for video flows
          const vre = /https?:\/\/[^\s"'<>\\]+(?:\.mp4|douyinvod|bytevcloud|vlabvod)[^\s"'<>\\]*/gi;
          let vm;
          while ((vm = vre.exec(t))) {
            const v = vm[0].replace(/\\u0026/g, '&');
            if (window.__DOLA_VIDEOS__.indexOf(v) < 0) window.__DOLA_VIDEOS__.push(v);
          }
        };

        const isTarget = (u) => typeof u === 'string' && (/\/(?:samantha\/)?chat\/(?:completion|async\/)/.test(u) || /\/im\/(?:chain|message|conversation)\//.test(u));

        const of = window.fetch;
        window.fetch = function() {
          const a = arguments;
          const u = typeof a[0] === 'string' ? a[0] : (a[0] && a[0].url) || '';
          const p = of.apply(this, a);
          if (!isTarget(u)) return p;
          return p.then(res => {
            try {
              const copy = res.clone();
              (async () => {
                try {
                  const reader = copy.body.getReader();
                  const decoder = new TextDecoder();
                  let buf = '';
                  for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    buf = (buf + decoder.decode(value, { stream: true })).slice(-120000);
                    scan(buf);
                  }
                  scan(buf + decoder.decode());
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
          if (isTarget(xhr.__u)) {
            xhr.addEventListener('load', function() {
              try { scan(xhr.responseText || ''); } catch {}
            });
          }
          return os.apply(this, arguments);
        };
        window.__DOLA_SCAN_TEXT__ = scan;
        return true;
      })()`,
    )
    .catch(() => {});
}

/** Dola 页面 UI 出图（无 bdms 签名时的回退路径）。 */

async function trySelectDolaImageRatio(page: MuseCdpClient, ratio: string, signal?: AbortSignal): Promise<void> {
  const want = (ratio || "16:9").replace(/\s+/g, "");
  for (let round = 0; round < 3; round++) {
    signal?.throwIfAborted();
    const barNow = await page.js<string>("(document.querySelector('[data-testid=chat_input]')?.innerText || '').replace(/\\s+/g, ' ')").catch(() => "");
    if (barNow.includes(want)) return;
    const btnPt = await page.js<{ x: number; y: number } | null>(
      `(() => {
        const comp = document.querySelector('[data-testid="chat_input"]') || document;
        const btns = [...comp.querySelectorAll('button,[role=button],div,span')].filter(e => {
          const r = e.getBoundingClientRect();
          const t = (e.innerText || '').replace(/\\s+/g, ' ').trim();
          return r.width > 20 && r.height > 10 && r.height < 60 && (t === '比例' || /^比例\\s*\\d+:\\d+$/.test(t) || /^\\d+:\\d+$/.test(t)) && e.children.length <= 3;
        });
        btns.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
        if (!btns.length) return null;
        const el = btns[0];
        try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`
    ).catch(() => null);
    if (!btnPt) { await sleep(1000, signal); continue; }
    await clickCdpPoint(page, btnPt, signal);
    await sleep(1200, signal);

    const itemPt = await page.js<{ x: number; y: number } | null>(
      `(() => {
        const vis = n => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const popups = [...document.querySelectorAll('[role=menu],[role=listbox],[data-radix-popper-content-wrapper],div')].filter(m => vis(m) && m.tagName !== 'BUTTON' && !m.closest('[data-testid="chat_input"]') && /16:9/.test(m.innerText || '') && /1:1|4:3|3:2/.test(m.innerText || ''));
        const root = popups.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width)[0] || document;
        const items = [...root.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],button,[data-radix-collection-item],div,span')].filter(n => {
          if (!vis(n)) return false;
          const t = (n.innerText || '').replace(/\\s+/g, '').trim();
          return t === ${JSON.stringify(want)} && n.children.length <= 2;
        });
        items.sort((a, b) => {
          const ca = a.matches('button,[role=menuitem],[role=option],[role=menuitemradio]') ? 0 : 10000;
          const cb = b.matches('button,[role=menuitem],[role=option],[role=menuitemradio]') ? 0 : 10000;
          return (ca - cb) || (a.getBoundingClientRect().width - b.getBoundingClientRect().width);
        });
        if (!items.length) return null;
        const el = items[0];
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`
    ).catch(() => null);
    if (itemPt) {
      await clickCdpPoint(page, itemPt, signal);
      await sleep(1000, signal);
      await pressCdpKey(page, "Escape").catch(() => {});
      await sleep(400, signal);
    } else {
      await pressCdpKey(page, "Escape").catch(() => {});
      await sleep(500, signal);
    }
  }
}



async function runDolaImageViaUi(
  page: MuseCdpClient,
  account: DoubaoAccountRecord,
  params: DoubaoGenerateImageParams,
  refs: MaterializedRef[],
  timeoutMs: number,
): Promise<DoubaoGeneratedAsset[]> {
  const enteredImgSkill = await trySelectDolaSkill(page, "image", params.signal).catch(() => false);
  const ratio = params.ratio || "1:1";
  const model = params.model || "Seedream 4.5";
  let actualImgModel = model;
  if (enteredImgSkill) {
    actualImgModel = await trySelectDolaImageModel(page, model, params.signal);
    await trySelectDolaImageRatio(page, ratio, params.signal).catch((err) => {
      console.log(`[Dola] 图片比例设置提示: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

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
  const enPrompt = await ensureEnglishPrompt(params.prompt, params.signal);
  const prompt = [
    `Use the ${actualImgModel} model to generate ${count} image(s) with aspect ratio ${ratio}. Start generating directly, do not ask for confirmation.`,
    enPrompt,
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
        await typeAndSendInComposer(page, "Confirm, start generating directly with the specified parameters.", params.signal).catch(() => {});
        continue;
      }
    }

    // 优先使用网络层捕获到的成品图（Dola 结果不渲染 <img>）
    await page.js(`(() => { if (window.__DOLA_SCAN_TEXT__) window.__DOLA_SCAN_TEXT__(document.documentElement.innerHTML || ''); return true; })()`).catch(() => {});
    const captured = await page.js<string[]>("window.__DOLA_IMAGES__ || []").catch(() => []);
    const candidates = captured.length
      ? captured
      : await page
          .js<string[]>(
            `(() => {
              const baseline = ${JSON.stringify([...baselineImgs])};
              const urls = [];
              const push = u => { if (u && !baseline.includes(u) && !urls.includes(u)) urls.push(u); };
              const scoredImgs = [...document.querySelectorAll('img')]
                .filter(img => !img.closest('[data-testid=attachment-image-card],[data-testid=attachment_area],header,nav,aside'))
                .filter(img => (img.naturalWidth || 0) >= 512 && (img.currentSrc || img.src || '').startsWith('http'))
                .sort((a, b) => (b.naturalWidth * b.naturalHeight) - (a.naturalWidth * a.naturalHeight));
              for (const img of scoredImgs) { push(img.currentSrc || img.src || ''); }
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

    for (const url of candidates.slice(0, 6)) {
      if (Date.now() >= deadline) break;
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      if (baselineImgs.has(url) || baselineImgs.has(url.split("?")[0]) || [...baselineImgs].some(b => b.split("?")[0] === url.split("?")[0])) continue;
      if (/avatar|icon|logo|passport|sf-flow-web-cdn/i.test(url)) continue;
      try {
        const urlUri = extractTosResourceUri(url);
        const dl = await downloadImageWithoutWatermark(page, [url], urlUri ? [urlUri] : [], account, params.signal);
        if (dl.data.byteLength < 30_000) { console.log("[Dola 校验] 跳过过小文件:", dl.data.byteLength); continue; }
        const meta = await new Bun.Image(dl.data).metadata().catch(() => null);
        if (!meta || Math.min(meta.width, meta.height) < 512) {
          console.log("[Dola 校验] 跳过非成品尺寸图片:", meta?.width, meta?.height, url.slice(0, 80));
          continue;
        }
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

async function ensureDolaVideoChipPresent(page: MuseCdpClient, signal?: AbortSignal): Promise<boolean> {
  const hasChip = await page.js<boolean>(`(() => {
    const chip = [...document.querySelectorAll('[data-testid=skill_input_exit_button]')].find(n => n.getBoundingClientRect().width > 0);
    return Boolean(chip && /视频|video/i.test(chip.innerText || ''));
  })()`).catch(() => false);
  if (hasChip) return true;
  await page.js(`(() => {
    const b = document.querySelector('[data-testid=skill_bar_button_17]');
    if (b) { b.click(); return true; }
    return false;
  })()`).catch(() => false);
  for (let i = 0; i < 12; i++) {
    await sleep(500, signal);
    const ok = await page.js<boolean>(`(() => {
      const chip = [...document.querySelectorAll('[data-testid=skill_input_exit_button]')].find(n => n.getBoundingClientRect().width > 0);
      return Boolean(chip && /视频|video/i.test(chip.innerText || ''));
    })()`).catch(() => false);
    if (ok) return true;
  }
  return false;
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

  const duration = Math.min(10, Math.max(4, Math.round(params.duration ?? 5)));
  const ratio = params.ratio || "16:9";
  const resolution = params.resolution?.trim().toLowerCase() || undefined;
  const model = params.model || "Dreamina Seedance 2.0 Fast";

  if (enteredVideo) {
    await trySelectDoubaoVideoModel(page, model, account, params.signal).catch(e => {
      console.warn(`[Dola:${account.label}] 视频模型下拉切换告警（将结合栏位与提示词指定）: ${e instanceof Error ? e.message : String(e)}`);
      return model;
    });
    await trySelectDoubaoVideoRatioAndDuration(page, ratio, duration, undefined, params.signal).catch(e => {
      console.warn(`[Dola:${account.label}] 视频比例/时长弹层设置告警（将通过提示词显式指定）: ${e instanceof Error ? e.message : String(e)}`);
    });
    console.log(`[Dola:${account.label}] 视频参数已配置: model=${model} ratio=${ratio} duration=${duration}s`);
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


  const enPrompt = await ensureEnglishPrompt(params.prompt, params.signal);
  const enExtra = params.extra ? await ensureEnglishPrompt(params.extra, params.signal) : "";
  const prompt = [
    `Use the ${model} model to generate a video of ${duration} seconds, aspect ratio ${ratio}${resolution ? `, resolution ${resolution.toUpperCase()}` : ""}. Start generating directly, do not ask for confirmation.`,
    enPrompt,
    enExtra,
  ]
    .filter(Boolean)
    .join("\n");

  if (enteredVideo) {
    const chipStillOn = await ensureDolaVideoChipPresent(page, params.signal);
    console.log(`[Dola:${account.label}] 提交前视频技能 chip 状态: ${chipStillOn ? "已选中" : "未挂载（对话模式带显式视频指令提交）"}`);
  }
  params.onProgress?.({ stage: "submitting", percent: 26, message: "正在提交 Dola 视频请求…" });
  await typeAndSendInComposer(page, prompt, params.signal, params.attemptState);
  params.onProgress?.({ stage: "generating", message: "Dola 视频生成中" });

  const dolaSubmittedAt = Date.now();
  const deadline = dolaSubmittedAt + Math.max(timeoutMs, 15 * 60 * 1000);
  let autoConfirmed = false;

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
    const mainCheckText = await page.js<string>("((document.querySelector('main') || document.body).innerText || '').slice(-2000)").catch(() => snapshot.latestText || "");
    const dolaDailyVideoQuotaHit = /免费数量用完|免费次数用完|免费额度用完|免费额度已用完|近 ?7 ?天[^。\n]{0,16}用完|今日[^。\n]{0,14}免费[^。\n]{0,8}用完/.test(mainCheckText)
      || Boolean(snapshot.latestText && /免费数量用完|免费次数用完|免费额度用完/.test(snapshot.latestText));
    if (dolaDailyVideoQuotaHit) {
      const periodHint = /近 ?7 ?天/.test(mainCheckText) ? "近 7 天免费视频额度已用完" : "今日免费视频生成数量已用完";
      throw Object.assign(
        new Error(`Dola ${periodHint}（官方提示「免费额度已用完/今日视频生成免费数量用完了」，需开通 Dola 会员或待官方免费额度周期重置后重试）`),
        { code: "DOUBAO_DOLA_VIDEO_DAILY_QUOTA" },
      );
    }
    if ((snapshot.latestText && quotaTextPattern.test(snapshot.latestText)) || quotaTextPattern.test(mainCheckText)) {
      const qm = (snapshot.latestText || mainCheckText).match(/[^。\n]{0,20}(?:免费数量用完|免费次数用完|免费额度用完|配额已?用完|额度不足|已用完|out of credits|daily limit)[^。\n]{0,20}/i)?.[0];
      throw Object.assign(new Error(`Dola 视频额度不足：${qm || "免费视频额度已用完"}`), { code: "DOUBAO_DOLA_VIDEO_DAILY_QUOTA" });
    }
    if (/肖像保护|暂不支持上传真实人脸/.test(mainCheckText)) {
      throw new Error("Dola 参考图触发官方肖像保护限制：Dreamina Seedance 2.0 暂不支持上传真实人脸素材作为参考");
    }
    if (snapshot.latestText && rateLimitTextPattern.test(snapshot.latestText) && !snapshot.hasVideo) {
      throw new Error("Dola 提示访问频繁，请稍后再试");
    }
    if (!autoConfirmed && snapshot.latestText && confirmAskPattern.test(snapshot.latestText) && !snapshot.hasVideo) {
      autoConfirmed = true;
      params.onProgress?.({ stage: "queued", percent: 32, message: "已自动确认参数，等待开始渲染…" });
      await typeAndSendInComposer(page, "Confirm, start generating the video directly.", params.signal).catch(() => {});
      continue;
    }

    const latestShared = await page.js<SharedDoubaoVideo | null>(captureLatestDoubaoVideoScript).catch(() => null);
    const hasSharedVid = Boolean(latestShared && (latestShared.model?.fallback_api || latestShared.model?.video_list || latestShared.directUrls?.length));
    const capturedVideos = await page.js<string[]>("window.__DOLA_VIDEOS__ || []").catch(() => []);

    const mainTextNow = await page.js<string>("((document.querySelector('main') || document.body).innerText || '').slice(-2000)").catch(() => "");
    const dolaCompletedByText = Date.now() - dolaSubmittedAt > 40_000 && isVideoCompletedText(mainTextNow);
    if (/当前权益不可使用/.test(mainTextNow) && !dolaCompletedByText) {
      throw new Error("Dola 视频当前权益受限：当前权益不可使用");
    }
    if (snapshot.hasVideo || hasSharedVid || capturedVideos.length > 0 || dolaCompletedByText) {
      params.onProgress?.({ stage: "downloading", percent: 95, exact: true, message: "正在解析 Dola 无水印原画视频…" });
      // Dola 完成卡片默认只渲染海报 img，必须先可信点击海报挂载 <video>
      if (!snapshot.hasVideo) {
        await clickCompletedVideoCard(page, params.signal).catch(() => false);
      }
      const asset = await extractVideoFromCurrentPage(page, account, baselineVideos, "", params.signal, downloadDir).catch(() => null);
      if (asset) return asset;
      const capVids = extractVidsFromText(capturedVideos.join("\n"));
      if (capVids.length) {
        const clean = await fetchOfficialWithoutWatermark(page, { vids: capVids }, params.signal).catch(() => ({ withoutWatermark: false, imageUrls: [] as string[], videos: [] as Array<{ vid: string; downloadUrl?: string; videoModel?: unknown }> }));
        const cleanUrl = clean.withoutWatermark ? clean.videos.find(v => v.downloadUrl)?.downloadUrl : undefined;
        if (cleanUrl) {
          try {
            const dl = await downloadMediaBytes(page, cleanUrl, account, "video", params.signal);
            return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
          } catch {}
        }
      }
      for (const vidUrl of [...capturedVideos].reverse()) {
        try {
          const dl = await downloadMediaBytes(page, vidUrl, account, "video", params.signal);
          return { mediaType: "video", type: "binary", data: dl.data, mimeType: dl.mimeType };
        } catch {
          // 尝试下一个候选流
        }
      }
    } else if (snapshot.queuedHint || /预计等待|本次使用/.test(mainTextNow)) {
      params.onProgress?.({ stage: "queued", message: "Dola 正在排队中…" });
    } else if (snapshot.domPercent !== null) {
      params.onProgress?.({ stage: "generating", percent: Math.min(95, snapshot.domPercent), exact: true, message: "Dola 视频生成中" });
    } else {
      params.onProgress?.({ stage: "generating", message: "Dola 视频生成中" });
    }
  }

  throw doubaoPendingError("DOUBAO_STILL_GENERATING", "Dola 视频仍在官方队列或生成中（官方预计等待约 5 分钟），暂未返回失败提示，稍后重新生成即可。");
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
    let label = getSubscriptionTierLabel("dola_free");
    try {
      if (hasEssentialDoubaoCookie("dola", account.cookies)) {
        const resp = await fetchWithProxy(
          "https://www.dola.com/alice/commerce/sale/subscription/quota/summary/?version_code=20800&language=zh&device_platform=web&aid=495671",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/plain, */*",
              Referer: "https://www.dola.com/chat/",
              Origin: "https://www.dola.com",
              "User-Agent": defaultUserAgent,
              Cookie: buildCookieHeader(account.cookies),
            },
            body: "{}",
            signal: AbortSignal.timeout(8000),
          },
          account.proxy,
        );
        const j = resp.ok ? (await resp.json().catch(() => null)) as { code?: number; data?: { member_info?: { hasActiveSubscription?: boolean }; current_subscription?: { display?: { short_name?: string; product_name?: string } } } } | null : null;
        const sub = j?.data?.current_subscription;
        const display = sub?.display?.short_name || sub?.display?.product_name;
        if (j?.code === 0 && j?.data?.member_info?.hasActiveSubscription && display && !/免费/.test(String(display))) {
          label = String(display).slice(0, 40);
        } else if (j?.code === 0) {
          label = "Dola 免费版";
        }
      }
    } catch {}
    return {
      subscriptionTier: "dola_free",
      subscriptionSku: "dola_free",
      subscriptionLabel: label,
      officialQuotaRemaining: null,
      officialQuotaTotal: null,
      subscriptionQuotaRemaining: null,
      subscriptionQuotaTotal: null,
      giftQuotaRemaining: null,
      giftQuotaTotal: null,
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
        current_subscription?: { sku_key?: string; name?: string; status?: number };
        sku_key?: string;
        quota_remaining_amount?: number | string | null;
        quota_total_amount?: number | string | null;
        remaining_amount?: number | string | null;
        total_amount?: number | string | null;
        quota_blance_usage?: Array<{ category?: number; title?: string; feature_group?: string; total_amount?: number | string | null; used_amount?: number | string | null; used_percent?: number }>;
        window_limit_section?: { usage_exhausted?: boolean; window_limit_groups?: Array<{ window_limits?: Array<{ total_amount?: number | string | null; used_amount?: number | string | null; used_percent?: number }> }> };
        incentive_quota_section?: { usage_exhausted?: boolean; window_limit_groups?: Array<{ feature_group?: string; window_limits?: Array<{ total_amount?: number | string | null; used_amount?: number | string | null; used_percent?: number }> }> };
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
    let officialQuotaRemaining = parsedRem;
    let officialQuotaTotal = parseQuotaNum(data.quota_total_amount ?? data.total_amount);

    let subscriptionQuotaRemaining: number | null = null;
    let subscriptionQuotaTotal: number | null = null;
    let giftQuotaRemaining: number | null = null;
    let giftQuotaTotal: number | null = null;

    if (Array.isArray(data.quota_blance_usage) && data.quota_blance_usage.length > 0) {
      let sumTotal = 0;
      let sumRem = 0;
      let anyRem = false;
      for (const entry of data.quota_blance_usage) {
        const tot = parseQuotaNum(entry?.total_amount);
        const used = parseQuotaNum(entry?.used_amount);
        const rem = tot !== null && used !== null ? Math.max(0, Math.round((tot - used) * 100) / 100) : null;
        if (tot !== null) sumTotal += tot;
        if (rem !== null) { sumRem += rem; anyRem = true; }
        const isSub = entry?.category === 1 || /套餐/.test(String(entry?.title ?? "")) || /monthly_quota|personal_vip_quota/i.test(String(entry?.feature_group ?? ""));
        if (isSub) {
          if (rem !== null) subscriptionQuotaRemaining = rem;
          if (tot !== null) subscriptionQuotaTotal = tot;
        } else {
          if (rem !== null) giftQuotaRemaining = rem;
          if (tot !== null) giftQuotaTotal = tot;
        }
      }
      if (officialQuotaTotal === null && sumTotal > 0) officialQuotaTotal = sumTotal;
      if (officialQuotaRemaining === null && anyRem) officialQuotaRemaining = Math.round(sumRem * 100) / 100;
    }
    if (giftQuotaRemaining === null) {
      const groups = data.incentive_quota_section?.window_limit_groups ?? [];
      for (const g of groups) {
        if (g.feature_group && g.feature_group !== "doubao_activity_reward_quota") continue;
        for (const w of g.window_limits ?? []) {
          const tot = parseQuotaNum(w?.total_amount);
          const used = parseQuotaNum(w?.used_amount);
          if (tot !== null) giftQuotaTotal = tot;
          if (tot !== null && used !== null) giftQuotaRemaining = Math.max(0, Math.round((tot - used) * 100) / 100);
        }
      }
    }

    if (officialQuotaRemaining === null) {
      const groups = [
        ...(data.window_limit_section?.window_limit_groups ?? []),
        ...(data.incentive_quota_section?.window_limit_groups ?? []),
      ];
      let totalKnown = 0;
      let remKnown = 0;
      let anyKnown = false;
      for (const group of groups) {
        for (const win of group?.window_limits ?? []) {
          const tot = parseQuotaNum(win?.total_amount);
          if (tot === null || tot <= 0) continue;
          anyKnown = true;
          totalKnown += tot;
          const used = parseQuotaNum(win?.used_amount);
          if (used !== null) remKnown += Math.max(0, tot - used);
          else if (typeof win?.used_percent === "number") remKnown += tot * Math.max(0, 100 - win.used_percent) / 100;
        }
      }
      if (anyKnown) {
        officialQuotaRemaining = Math.round(remKnown * 100) / 100;
        if (officialQuotaTotal === null) officialQuotaTotal = totalKnown;
      } else if (data.window_limit_section?.usage_exhausted === true && data.incentive_quota_section?.usage_exhausted !== false) {
        officialQuotaRemaining = 0;
      }
    }

    return {
      subscriptionTier: mapped.tier,
      subscriptionSku: skuKey || "doubao_free",
      subscriptionLabel: mapped.label,
      officialQuotaRemaining,
      officialQuotaTotal,
      subscriptionQuotaRemaining,
      subscriptionQuotaTotal,
      giftQuotaRemaining,
      giftQuotaTotal,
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

/**
 * 生成成功后用官方余额前后差值优先记录实际点数。
 *
 * 豆包的历史页和余额接口会随账号套餐变化，接口不可用时使用本地同模型
 * 同参数的历史平均值，再退回静态估算。所有记录只写入本地账号数据，不
 * 读取聊天内容或凭证。
 */
async function recordSuccessfulDoubaoUsage(options: {
  account: DoubaoAccountRecord;
  kind: "image" | "video";
  model: string | undefined;
  durationSec?: number;
  resolution?: string;
  ratio?: string;
  fallbackPoints: number;
  beforeOfficialQuota?: number | null;
}): Promise<number> {
  const before = options.beforeOfficialQuota !== undefined ? options.beforeOfficialQuota : options.account.officialQuotaRemaining;
  const accountId = options.account.id;

  // 素材生成完成即刻回传给调用方；官方点数扣减通常比素材返回晚数秒到十几秒才入账，
  // 因此在后台非阻塞轮询官方余额（最多约 24 秒），优先拿到真实的「生成前后官方余额差值」。
  const delaysMs = [0, 6000, 8000, 10000];
  void (async () => {
    let after: number | null = null;
    let officialDelta: number | null = null;
    for (let i = 0; i < delaysMs.length; i++) {
      if (delaysMs[i] > 0) await sleep(delaysMs[i], undefined);
      const refreshed = await refreshDoubaoAccountEntitlement(accountId).catch(() => null);
      after = refreshed?.officialQuotaRemaining ?? null;
      if (before !== null && before !== undefined && after !== null && before > after) {
        officialDelta = Math.round((before - after) * 100) / 100;
        break;
      }
      // 无官方点数接口的平台（如 Dola 免费次数制）第一次确认后直接走本地历史均值/估算。
      if (options.account.platform !== "doubao" && i === 0) break;
    }

    let points = officialDelta;
    let source: "official_balance_delta" | "history_average" | "estimated" = "official_balance_delta";
    if (points === null) {
      const historical = await doubaoStore.getObservedPointCost(accountId, options.kind, options.model, options.durationSec, options.resolution);
      if (historical !== null) {
        points = historical;
        source = "history_average";
      } else {
        points = options.fallbackPoints;
        source = "estimated";
      }
    }

    await doubaoStore.recordPoolUsage(accountId, options.kind, points);
    await doubaoStore.recordPointCostObservation(accountId, {
      platform: options.account.platform,
      accountId,
      kind: options.kind,
      model: options.model || "unknown",
      ...(options.durationSec !== undefined ? { durationSec: options.durationSec } : {}),
      ...(options.resolution ? { resolution: options.resolution } : {}),
      ...(options.ratio ? { ratio: options.ratio } : {}),
      ...(before !== null && before !== undefined ? { balanceBefore: before } : {}),
      ...(after !== null && after !== undefined ? { balanceAfter: after } : {}),
      points,
      source,
    });
  })().catch(() => {});

  // 生图 / 生视频 / 生成音乐完成后执行与「重新识别」相同的整套识别，后台异步不阻塞素材回传。
  void recheckDoubaoAccountFull(accountId);
  return options.fallbackPoints;
}

let startupEntitlementRefreshStarted = false;
let entitlementRefreshTimer: ReturnType<typeof setInterval> | undefined;
let scheduledCheckRunning = false;

async function recheckDoubaoAccountFull(id: string): Promise<void> {
  try {
    await probeDoubaoAccount(id);
  } catch (error) {
    console.warn("[豆包 Dola 整套复查]", error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120));
  }
}

async function refreshDueEntitlements() {
  try {
    const ids = await doubaoStore.listAccountIdsNeedingEntitlementRefresh();
    for (const id of ids) await refreshDoubaoAccountEntitlement(id).catch(() => null);
  } catch {
    // 后台复查失败不影响主服务与生成任务。
  }
}

/** 每五小时对启用且非忙碌账号执行与手动「重新识别」相同的整套识别。 */
async function runScheduledAccountChecks(): Promise<void> {
  if (scheduledCheckRunning) return;
  scheduledCheckRunning = true;
  try {
    await refreshDueEntitlements();
    const nowSec = Date.now() / 1000;
    const publicRows = await doubaoStore.listPublicAccounts().catch(() => []);
    for (const row of publicRows) {
      if (!row.enabled || !row.hasEssential || row.busy) continue;
      const lastFull = row.profileCheckedAt ?? 0;
      if (lastFull > 0 && nowSec - lastFull < 5 * 60 * 60) continue;
      // 串行执行，避免同时拉起多个浏览器窗口；probeDoubaoAccount 内部有 in-flight 去重。
      await recheckDoubaoAccountFull(row.id);
    }
  } finally {
    scheduledCheckRunning = false;
  }
}

/** 服务启动时对尚未识别过档位/资料的账号进行后台非阻塞识别，并每十分钟检查五小时整套复查到期项。 */
export function scheduleStartupEntitlementRefresh(): void {
  if (startupEntitlementRefreshStarted) return;
  startupEntitlementRefreshStarted = true;
  void runScheduledAccountChecks();
  // 十分钟巡检一次：轻量官方点数接口按自身周期刷新，整套资料严格按五小时周期整套重读。
  entitlementRefreshTimer = setInterval(() => { void runScheduledAccountChecks(); }, 10 * 60 * 1000);
  (entitlementRefreshTimer as unknown as { unref?: () => void }).unref?.();
}

export function stopDoubaoEntitlementRefresh() {
  if (entitlementRefreshTimer) clearInterval(entitlementRefreshTimer);
  entitlementRefreshTimer = undefined;
  startupEntitlementRefreshStarted = false;
}

// ========================= Public Probe & Generation APIs =========================

const probeInFlight = new Map<string, Promise<Awaited<ReturnType<typeof runProbeDoubaoAccount>>>>();

export function probeDoubaoAccount(id: string): ReturnType<typeof runProbeDoubaoAccount> {
  const existing = probeInFlight.get(id);
  if (existing) return existing;
  const task = runProbeDoubaoAccount(id).finally(() => probeInFlight.delete(id));
  probeInFlight.set(id, task);
  return task;
}

async function runProbeDoubaoAccount(id: string) {
  const account = await doubaoStore.getAccount(id);
  if (!account) throw Object.assign(new Error("未找到指定豆包/Dola 账号"), { status: 404 });

  if (!hasEssentialDoubaoCookie(account.platform, account.cookies)) {
    await doubaoStore.updateAccount(id, {
      profileStatus: "reauth",
      profileNotice: accountReadNotice("reauth"),
    });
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
    let profileStatus: AccountReadStatus = "unavailable";
    let profileNotice = accountReadNotice("unavailable");
    let entitlement = await fetchDoubaoAccountEntitlement(account);
    let unlockedModels: string[] | undefined;
    let modelSummary = "";

    const result = await withDoubaoAccountPage(account, async ({ page }) => {
      await waitForPlatformReady(page, account.platform, account.platform === "doubao", 35000);
      const harvested = await harvestPageSession(page, account.platform);
      if (!hasEssentialDoubaoCookie(account.platform, harvested.cookies)) {
        throw new Error(`${meta.label} 登录态已失效，请重新登录`);
      }

      const panel = await readAccountPanel(page, account.platform === "dola" ? "dola.com" : "doubao.com", true, false).catch(() => null);
      profileStatus = panel ? panel.status : "unavailable";
      profileNotice = panel ? panel.notice : accountReadNotice("unavailable");
      if (panel) {
        const avatar = await cacheAvatar(panel.avatar, { avatar: account.avatar, avatarSource: account.avatarSource });
        const panelNick = cleanNickname(panel.nickname);
        const identityPatch = {
          ...(panel.identity ? { loginAccount: panel.identity } : {}),
          ...(panelNick ? { nickname: panelNick } : {}),
          ...(avatar.avatar ? { avatar: avatar.avatar } : {}),
          ...(avatar.avatarSource ? { avatarSource: avatar.avatarSource } : {}),
        };
        await doubaoStore.updateAccount(id, {
          ...identityPatch,
          profileStatus,
          profileNotice,
        });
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
    return {
      ok: true,
      message: `${meta.label} 校验通过（${result.cookieCount} 项 Cookie）${tierPart}${balPart}${modelSummary}`,
      account: pub,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const kind = classifyDoubaoFailure(msg);
    const readStatus: AccountReadStatus = classifyAccountError(error);
    const noticeText = accountErrorNotice(error, meta.label);
    // 识别失败只更新状态说明，绝不清空此前已识别的头像、名称与邮箱/手机号
    await doubaoStore.updateAccount(id, { profileStatus: readStatus, profileNotice: noticeText });
    // 只有登录失效或人机验证才改变后端会话健康状态；网络读不到不冷却/不降级账号池，也不清空已识别资料。
    if (readStatus === "reauth" || kind === "captcha" || kind === "logged_out") {
      await doubaoStore.markFailure(id, kind === "captcha" ? "captcha" : "logged_out", msg);
    }
    const updated = await doubaoStore.getAccount(id);
    const showNotice = kind === "logged_out" || kind === "transient";
    return {
      ok: false,
      message: showNotice ? noticeText : msg,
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

const defaultImageAttemptRunner: ImageAttemptRunner = async (account, params, timeoutMs, attemptState) =>
  withDoubaoAccountPage(
    account,
    async ({ page, downloadDir }) => {
      const refs = await materializeReferenceImages(params.images, downloadDir, account.proxy, params.signal);
      return account.platform === "dola"
        ? runDolaImageOnPage(page, account, params, refs, timeoutMs)
        : runDoubaoImageOnPage(page, account, params, refs, timeoutMs, attemptState);
    },
    params.signal,
  );

const defaultVideoAttemptRunner: VideoAttemptRunner = async (account, params, timeoutMs, attemptState) =>
  withDoubaoAccountPage(
    account,
    async ({ page, downloadDir }) => {
      const refs = await materializeReferenceImages(params.images, downloadDir, account.proxy, params.signal);
      if (account.platform === "dola") {
        try {
          return await runDoubaoVideoApiFallback(page, account, { ...params, attemptState }, timeoutMs, refs, "dola", downloadDir);
        } catch (err) {
          if (params.signal?.aborted || attemptState.sent) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          if (/生成签名失败|页面未返回可用签名|bdms|HTTP 502|HTTP 504/.test(msg)) {
            return await runDolaVideoOnPage(page, account, { ...params, attemptState }, refs, timeoutMs, downloadDir);
          }
          throw err;
        }
      }
      try {
        return await runDoubaoVideoApiFallback(page, account, { ...params, attemptState }, timeoutMs, refs, "doubao", downloadDir);
      } catch (err) {
        if (params.signal?.aborted || attemptState.sent) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        // 仅在签名通道尚未发出请求（如页面 bdms 未就绪）时回退页面 UI 通道，绝不因权益拒绝重复提交
        if (/生成签名失败|页面未返回可用签名|bdms|HTTP 502|HTTP 504|接口流式响应超时/.test(msg)) {
          console.warn(`[Doubao:${account.label}] 签名接口通道未就绪，回退页面通道: ${msg.slice(0, 120)}`);
          return await runDoubaoVideoOnPage(page, account, { ...params, attemptState }, refs, timeoutMs, downloadDir);
        }
        throw err;
      }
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
  if (kind === "quota") return cleaned.slice(0, 60) || "额度不足";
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
  const platformName = account.platform === "dola" ? "Dola" : "豆包";
  const reasonLabel = kind === "quota"
    ? (account.platform === "doubao" ? "官方点数不足" : "免费额度已用完")
    : shortReason;
  const message = `${platformName}账号「${account.label}」${reasonLabel}，正在使用可用${platformName}账号继续生成${poolLabel}…`;
  params.onProgress?.({
    stage: "queued",
    percent: 10,
    message,
  });
}

function buildExhaustedError(pool: DoubaoPoolKind, attemptErrors: string[], acquireErr?: unknown): Error {
  const poolLabel = pool === "image" ? "图片" : "视频";
  const detail = attemptErrors.length ? `已尝试账号均失败：${attemptErrors.join("；")}。` : "";
  const extra = acquireErr instanceof Error ? acquireErr.message : "";
  const msg = `${detail}${extra || `当前所有可用账号${poolLabel}额度点数不足或暂不可用，请在设置中检查账号状态或充值点数。`}`;
  return new Error(msg);
}


// ========================= Doubao Music (SeedMusic skill_id 9 / ability_type 2005) =========================

async function installDoubaoMusicCapture(page: MuseCdpClient): Promise<void> {
  await page.js(`(() => {
    if (window.__DB_MUS_CAP_PATCHED__) return true;
    window.__DB_MUS_CAP_PATCHED__ = true;
    window.__DB_MUS_FETCH_URLS__ = [];
    window.__DB_MUS_JSON_URLS__ = [];
    const pushUnique = (arr, u) => { if (typeof u === 'string' && /^https?:\\/\\//i.test(u) && arr.indexOf(u) < 0) arr.push(u); };
    const isStreamUrl = (u) => typeof u === 'string' && (/videoweb|video\/tos\/|mime_type=video_mp4|\\.mp3(\\?|$)|\\.m4a(\\?|$)|\\.aac(\\?|$)|bigmusic.*play/i.test(u)) && !/\\.(js|css|png|jpg|webp|svg)(\\?|$)/i.test(u);
    const extractFromObj = (obj, depth) => {
      if (depth > 8 || obj == null) return;
      if (typeof obj === 'string') {
        const s = obj.trim();
        if (/^https?:\\/\\//i.test(s)) { if (isStreamUrl(s)) pushUnique(window.__DB_MUS_JSON_URLS__, s); return; }
        if (s.length > 60 && s.length < 3000 && /^[A-Za-z0-9+/=]+$/.test(s) && s.startsWith('aHR0')) {
          try { const dec = atob(s); if (/^https?:\\/\\//i.test(dec)) pushUnique(window.__DB_MUS_JSON_URLS__, dec); } catch {}
        }
        if (s.startsWith('{') || s.startsWith('[')) { try { extractFromObj(JSON.parse(s), depth + 1); } catch {} }
        return;
      }
      if (typeof obj === 'object') {
        for (const k of Object.keys(obj)) {
          if (/url|play|main|backup|src|video_model|model|list|addr|uri/i.test(k) || typeof obj[k] === 'object') {
            try { extractFromObj(obj[k], depth + 1); } catch {}
          }
        }
      }
    };
    const of = window.fetch;
    window.fetch = function(input, init) {
      const u = typeof input === 'string' ? input : (input && input.url) || '';
      if (isStreamUrl(u)) pushUnique(window.__DB_MUS_FETCH_URLS__, u);
      const p = of.apply(this, arguments);
      if (/bigmusic/i.test(u)) {
        p.then(res => {
          try { res.clone().text().then(txt => { try { extractFromObj(JSON.parse(txt), 0); } catch {} }).catch(() => {}); } catch {}
          return res;
        }).catch(() => {});
      }
      return p;
    };
    const oo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(m, url) { this.__musUrl = String(url || ''); return oo.apply(this, arguments); };
    const os = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function() {
      const xhr = this;
      if (/bigmusic/i.test(xhr.__musUrl || '')) {
        xhr.addEventListener('load', function() {
          try { extractFromObj(JSON.parse(xhr.responseText || '{}'), 0); } catch {}
        });
      }
      return os.apply(this, arguments);
    };
    return true;
  })()`).catch(() => {});
}

async function runDoubaoMusicOnPage(
  page: MuseCdpClient,
  account: DoubaoAccountRecord,
  params: DoubaoGenerateMusicParams,
  timeoutMs: number,
): Promise<DoubaoGeneratedAsset> {
  const prompt = await ensureEnglishPrompt(params.prompt, params.signal);
  const musicMark = "MB" + randomHex(4).toUpperCase();

  // 使用官方「音乐生成」技能（skill_id 9, ability_type 2005, text_to_multi_music）签名提交，
  // 每次生成独立新会话，避免技能栏点击失败或同会话并发卡片串扰。
  const gender = /男声|男歌手|\bmale\b|\bman\b|\bboy\b/i.test(prompt) ? "Male" : /女声|女歌手|\bfemale\b|\bwoman\b|\bgirl\b/i.test(prompt) ? "Female" : "Female";
  const mood = /悲伤|忧郁|伤感|抒情|sad|melancholy|emotional|ballad/i.test(prompt) ? "Sad" : /舒缓|安静|治愈|温柔|放松|calm|relaxed|soothing|ambient|gentle/i.test(prompt) ? "Relaxed" : "Happy";
  const musicVars = {
    theme: `${prompt} (Ref ${musicMark})`.slice(0, 380),
    generation_type: "AI_lyric",
    mood,
    genre: "Pop",
    gender,
    lyric: "",
  };
  const abilityParam = { key: "", instruction_type: 1, instruction: JSON.stringify(musicVars) };
  const msgText = `Create a song. ${prompt} (Theme mood: ${mood}, vocal: ${gender}, genre: Pop).` ;
  const nowMs = Date.now();
  const payload = {
    client_meta: {
      local_conversation_id: `local_${randomHex(10)}`,
      conversation_id: "",
      bot_id: doubaoDefaultBotId,
      last_section_id: "",
      last_message_index: null,
      local_permissions: [{ permission_name: "ACCESS_COARSE_LOCATION", status: 3 }],
    },
    messages: [
      {
        local_message_id: randomUUID(),
        content_block: [
          {
            block_type: 10000,
            content: { text_block: { text: msgText, icon_url: "", icon_url_dark: "", summary: "" }, pc_event_block: "" },
            block_id: randomUUID(),
            parent_id: "",
            meta_info: [],
            extra_info: {},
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
      unique_key: randomUUID(),
      start_seq: 0,
      need_create_conversation: true,
      conversation_init_option: { need_ack_conversation: true },
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: "",
      no_replace_for_regen: false,
      message_from: 0,
      shared_app_name: "",
      shared_app_id: "",
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_ai_playground: false,
      is_old_user: true,
      message_storage_type: 0,
      model_config: { model_item_key: "", model_extra_params: {} },
      aggregate_params: {
        mention_skill_list: "[]",
        mention_plugin_list: "[]",
        mention_ext: "[{}]",
        conversation_mode: "",
        mode_id: "",
        model_item_key: "",
        agent_mode: "",
        reasoning_effort: "",
        provider_id: "",
      },
    },
    chat_ability: { ability_type: 2005, ability_param: JSON.stringify(abilityParam) },
    user_context: [],
    ext: {
      answer_with_suggest: "0",
      input_skill: JSON.stringify({ skill_id: "9", skill_type: 9, variables: musicVars }),
      brief: msgText,
      collection_id: "",
      is_finish: "1",
      conversation_init_option: JSON.stringify({ need_ack_conversation: true }),
      commerce_credit_config_enable: "0",
    },
  };

  // 从 SSE 事件、消息链或页面 props 中解析歌词音乐卡片的 video_model / fplay 音轨地址（自动解码 base64/AES URL）
  const extractMusicUrlsFromRaw = (rawText: string): string[] => {
    const found = new Map<string, number>();
    const addUrl = (u: string, score: number) => {
      if (!/^https?:\/\//i.test(u)) return;
      if (/\.json(\?|$)/i.test(u)) return;
      // v11-videoweb-download 在部分网络不可达，排序降权（仍保留为兜底）
      const hostPenalty = /v11-videoweb-download/i.test(u) ? -100000 : 0;
      const prev = found.get(u) ?? -1e9;
      found.set(u, Math.max(prev, score + hostPenalty));
    };
    const decodeAnyUrl = (raw: unknown): string | null => {
      if (typeof raw !== "string" || !raw) return null;
      const t = raw.trim();
      if (/^https?:\/\//i.test(t)) return t.replace(/^http:\/\//i, "https://");
      if (t.startsWith("aHR0")) {
        try { const dec = Buffer.from(t, "base64").toString("utf8").replace(/[\x00-\x20]+$/g, "").trim(); return /^https?:\/\//i.test(dec) ? dec : null; } catch { return null; }
      }
      if (t.startsWith("qAAB") || /^[A-Za-z0-9+/]{80,}={0,2}$/.test(t)) {
        try { const dec = decodeDoubaoPlaybackUrl(t); return /^https?:\/\//i.test(dec) ? dec : null; } catch { return null; }
      }
      return null;
    };
    const visitVideoModel = (vm: unknown) => {
      try {
        const obj = typeof vm === "string" ? JSON.parse(vm) : vm;
        if (!obj || typeof obj !== "object") return;
        const o = obj as Record<string, any>;
        const keySeed = typeof o.key_seed === "string" ? o.key_seed : undefined;
        if (o.video_list && typeof o.video_list === "object") {
          for (const v of Object.values(o.video_list) as any[]) {
            if (!v || typeof v !== "object") continue;
            const br = Number(v.real_bitrate || v.bitrate || 0);
            for (const k of ["main_url", "backup_url_1", "backup_url", "backup_url_2", "backup_url_3"]) {
              const rawU = v[k];
              if (typeof rawU !== "string") continue;
              let u = decodeAnyUrl(rawU);
              if (!u && keySeed) {
                try { u = decodeDoubaoPlaybackUrl(rawU, keySeed); } catch {}
              }
              if (u) addUrl(u, br + (k === "main_url" ? 5000 : 0));
            }
          }
        }
        for (const k of ["main_url", "play_url", "download_url"]) {
          if (typeof o[k] === "string") { const u = decodeAnyUrl(o[k]); if (u) addUrl(u, 1000); }
        }
      } catch {}
    };
    const visitAny = (node: unknown, depth: number) => {
      if (depth > 16 || node == null) return;
      if (typeof node === "string") {
        const trimmed = node.trim();
        if (/^https?:\/\//i.test(trimmed)) {
          if (/videoweb|video\/fplay|bigmusic|\.mp3(\?|$)|\.m4a(\?|$)|\/video\/tos\//i.test(trimmed)) {
            addUrl(trimmed, /\/video\/fplay\//.test(trimmed) ? 15000 : 20000);
          }
          return;
        }
        if (trimmed.startsWith("aHR0")) {
          const u = decodeAnyUrl(trimmed);
          if (u && /videoweb|video\/tos\//i.test(u)) addUrl(u, 12000);
          return;
        }
        if (trimmed.startsWith("{") || trimmed.startsWith("[") || node.includes("video_model") || node.includes("lyrics_to_songs_music")) {
          try { visitAny(JSON.parse(trimmed), depth + 1); } catch {}
          for (const m of node.matchAll(/"video_model"\s*:\s*"((?:\\.|[^"\\])*)"/g)) {
            try { visitVideoModel(JSON.parse('"' + m[1] + '"')); } catch {}
          }
        }
        return;
      }
      if (Array.isArray(node)) { for (const it of node) visitAny(it, depth + 1); return; }
      if (typeof node === "object") {
        const rec = node as Record<string, unknown>;
        if (rec.video_model) visitVideoModel(rec.video_model);
        if (rec.video_list) visitVideoModel(rec);
        for (const [k, v] of Object.entries(rec)) {
          if (k === "fallback_api") continue;
          visitAny(v, depth + 1);
        }
      }
    };
    for (const line of rawText.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      const jsonStr = t.startsWith("data:") ? t.slice(5).trim() : t;
      if (!jsonStr || jsonStr === "{}") continue;
      try { visitAny(JSON.parse(jsonStr), 0); } catch {}
    }
    if (!found.size && rawText.includes("video_model")) visitAny(rawText, 0);
    return [...found.entries()].sort((a, b) => b[1] - a[1]).map(x => x[0]);
  };

  const downloadMusicBytes = async (streamUrl: string): Promise<Uint8Array | null> => {
    // 1) 并发 IPv4 Node https（多 IP 竞速，22s 上限）+ 页面内 fetch 并行兜底
    const nodeDl = new Promise<Uint8Array>((resolve, reject) => {
      const { lookup: dnsLookupP } = require("node:dns/promises") as typeof import("node:dns/promises");
      let u: URL;
      try { u = new URL(streamUrl); } catch { reject(new Error("Invalid URL")); return; }
      dnsLookupP(u.hostname, { family: 4, all: true }).then(async (addrs) => {
        const ips = [...new Set(addrs.map(a => a.address))].slice(0, 6);
        const list = ips.length ? ips : [u.hostname];
        Promise.any(list.map((ip) => new Promise<Uint8Array>((res, rej) => {
          let req: import("node:http").ClientRequest;
          const timer = setTimeout(() => req.destroy(new Error("timeout")), 22000);
          req = https.get(u, {
            agent: false,
            headers: { "User-Agent": defaultUserAgent, Referer: "https://www.doubao.com/" },
            lookup: ((_h: string, o: { all?: boolean } | number | undefined, cb: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void) => {
              const wantAll = Boolean(typeof o === "object" && o && o.all);
              if (wantAll) cb(null, [{ address: ip, family: 4 }]);
              else cb(null, ip, 4);
            }) as never,
          }, (resp) => {
            if ((resp.statusCode || 0) !== 200) { clearTimeout(timer); resp.resume(); rej(new Error("HTTP " + resp.statusCode)); return; }
            const chunks: Buffer[] = [];
            resp.on("data", (c: Buffer) => chunks.push(c));
            resp.on("end", () => { clearTimeout(timer); res(new Uint8Array(Buffer.concat(chunks))); });
            resp.on("error", (e) => { clearTimeout(timer); rej(e); });
          });
          req.on("error", (e) => { clearTimeout(timer); rej(e); });
        }))).then(resolve, reject);
      }).catch(reject);
    });

    const pageDl = page.js<{ ok: boolean; b64?: string }>(
      `(async () => {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 25000);
          const r = await fetch(${JSON.stringify(streamUrl)}, { signal: ctrl.signal });
          clearTimeout(t);
          if (!r.ok) return { ok: false };
          const b = new Uint8Array(await r.arrayBuffer());
          let bin = '';
          for (let i = 0; i < b.length; i += 32768) bin += String.fromCharCode.apply(null, Array.from(b.subarray(i, i + 32768)));
          return { ok: true, b64: btoa(bin) };
        } catch { return { ok: false }; }
      })()`,
      { awaitPromise: true, timeoutMs: 30_000 },
    ).then((r) => {
      if (!r?.ok || !r.b64) throw new Error("page fetch failed");
      return new Uint8Array(Buffer.from(r.b64, "base64"));
    });

    try {
      const bytes = await Promise.any([nodeDl, pageDl]);
      return bytes.byteLength >= 50_000 ? bytes : null;
    } catch {
      return null;
    }
  };

  const saveMusicFromUrl = async (streamUrl: string): Promise<DoubaoGeneratedAsset | null> => {
    try {
      if (/\/video\/fplay\//i.test(streamUrl)) {
        const fr = await fetchWithProxy(streamUrl, {
          method: "GET",
          headers: { "User-Agent": defaultUserAgent, Referer: "https://www.doubao.com/" },
          signal: AbortSignal.timeout(15000),
        }, account.proxy).catch(() => null);
        if (fr?.ok) {
          const fj = await fr.json().catch(() => null) as any;
          const data = fj?.video_info?.data || fj?.data || fj;
          const subUrls = extractMusicUrlsFromRaw(JSON.stringify(data || {}));
          const directSubs = subUrls.filter(u => !/\/video\/fplay\//i.test(u)).slice(0, 6);
          const subsResults = await Promise.all(directSubs.map(u => saveMusicFromUrl(u).catch(() => null)));
          const hit = subsResults.find(Boolean);
          if (hit) return hit;
        }
        return null;
      }

      const audioBytes = await downloadMusicBytes(streamUrl);
      if (!audioBytes || audioBytes.byteLength < 50_000) return null;
      const isFtyp = audioBytes[4] === 0x66 && audioBytes[5] === 0x74 && audioBytes[6] === 0x79 && audioBytes[7] === 0x70;
      const isMp3 = (audioBytes[0] === 0x49 && audioBytes[1] === 0x44) || (audioBytes[0] === 0xff && (audioBytes[1]! & 0xe0) === 0xe0);
      if (!isFtyp && !isMp3) return null;

      const { mkdtempSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const tmpDir = mkdtempSync(join(tmpdir(), "dbmus_"));
      try {
        const inPath = join(tmpDir, isMp3 && !isFtyp ? "src.mp3" : "src.m4a");
        const outPath = join(tmpDir, "out.mp3");
        await writeFile(inPath, audioBytes);
        const proc = Bun.spawn(["ffmpeg", "-y", "-v", "error", "-i", inPath, "-vn", "-c:a", "libmp3lame", "-b:a", "192k", outPath], { stdout: "pipe", stderr: "pipe" });
        const [stderrText] = await Promise.all([Bun.readableStreamToText(proc.stderr), proc.exited]);
        if (stderrText !== undefined && (await proc.exited) === 0 && existsSync(outPath)) {
          const mp3Data = new Uint8Array(await Bun.file(outPath).arrayBuffer());
          if (mp3Data.byteLength >= 30_000) return { mediaType: "audio", type: "binary", data: mp3Data, mimeType: "audio/mpeg" };
        }
        if (isMp3) return { mediaType: "audio", type: "binary", data: audioBytes, mimeType: "audio/mpeg" };
        throw new Error(`豆包音乐转码 MP3 失败：${String(stderrText).slice(0, 120)}`);
      } finally {
        try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    } catch (e) {
      console.warn(`[Doubao:${account.label}] 音乐流下载尝试失败(${new URL(streamUrl).hostname}): ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  };

  const tryMusicUrlsBatch = async (candidates: string[]): Promise<DoubaoGeneratedAsset | null> => {
    const unique = [...new Set(candidates)];
    const preferred = unique.filter(u => !u.startsWith("https://v11-"));
    const batch = (preferred.length ? preferred : unique).slice(0, 6);
    if (!batch.length) return null;
    const results = await Promise.all(batch.map((u) => saveMusicFromUrl(u).catch(() => null)));
    return results.find((r): r is DoubaoGeneratedAsset => Boolean(r)) || null;
  };

  params.onProgress?.({ stage: "submitting", percent: 20, message: "正在向豆包官方音乐技能提交生成请求…" });
  await waitForPlatformReady(page, "doubao", false, 45000, params.signal).catch(() => false);
  await ensureDoubaoPageBootedWithBdms(page, "doubao", params.signal, 140_000);
  await waitForDoubaoSessionWarm(page, params.signal, 20000).catch(() => {});
  await installDoubaoMusicCapture(page);

  const events = await runDoubaoSignedStream(page, payload, doubaoCompletionPath, 180000, params.signal);
  let convId = "";
  let allText = "";
  for (const raw of events) {
    if (!convId) {
      try {
        const ev = JSON.parse(raw.replace(/^data:\s*/, ""));
        const cid = ev.ack_client_meta?.conversation_id || ev.msg_finish_attr?.conversation_id;
        if (cid) convId = String(cid);
      } catch {}
      if (!convId) {
        const m = raw.match(/"conversation_id"\s*:\s*"(\d{6,32})"/);
        if (m) convId = m[1]!;
      }
    }
    try {
      const ev = JSON.parse(raw.replace(/^data:\s*/, ""));
      const data = typeof ev.event_data === "string" ? JSON.parse(ev.event_data) : (ev.event_data || ev);
      const msg = data?.message || data;
      if (typeof msg?.content === "string" && !/"thinking_block"|"file_operation_block"/.test(msg.content)) {
        try { const c = JSON.parse(msg.content); if (c?.text) allText += c.text; } catch {}
      }
    } catch {}
  }
  const rawMusicSse = events.join("\n");
  if (convId) trackDoubaoConversation(page, convId);
  if ((/cta_limit/.test(rawMusicSse) && /music|song|audio/i.test(rawMusicSse)) || /本月额度已用完|额度已用完/.test(rawMusicSse)) {
    throw Object.assign(
      new Error("豆包音乐生成点数不足（官方提示：本月额度已用完）。请在豆包官网充值点数或购买额度包后重试。"),
      { code: "DOUBAO_VIDEO_QUOTA_LIMIT" },
    );
  }
  if (quotaTextPattern.test(allText) && allText.length < 300) {
    throw Object.assign(new Error("豆包音乐生成点数不足：" + allText.slice(0, 80)), { code: "DOUBAO_VIDEO_QUOTA_LIMIT" });
  }
  if (captchaTextPattern.test(allText) && allText.length < 300) throw new Error("豆包要求完成人机验证：" + allText.slice(0, 80));

  // 路径 1（最快最稳）：提交 SSE 流里已直接携带 10075 lyrics_to_songs_music_block -> video_model -> main_url
  const directUrlsFromSse = extractMusicUrlsFromRaw(rawMusicSse);
  if (directUrlsFromSse.length) {
    params.onProgress?.({ stage: "downloading", percent: 88, message: "正在通过官方通道取回豆包音乐音轨…" });
    const asset = await tryMusicUrlsBatch(directUrlsFromSse);
    if (asset) return asset;
  }

  if (!convId) throw new Error("豆包音乐技能提交未返回会话 ID：" + allText.slice(0, 100));
  trackDoubaoConversation(page, convId);

  params.onProgress?.({ stage: "generating", percent: 40, message: "豆包音乐生成中，正在进行编曲与混音…" });
  await navigateWithRetry(page, `https://www.doubao.com/chat/${convId}`, params.signal);
  await sleep(4000, params.signal);
  await installDoubaoMusicCapture(page);

  const musicDeadline = Date.now() + Math.max(timeoutMs, 10 * 60 * 1000);
  let playClicked = false;
  let lastClickAt = 0;

  while (Date.now() < musicDeadline) {
    params.signal?.throwIfAborted();
    await sleep(4000, params.signal);

    // 路径 2：直接读取当前会话页 DOM / script / React fiber props 中的 video_model.main_url（不依赖点击播放或网络嗅探）
    const pageRawJson = await page.js<string>(`(() => {
      const out = [];
      // 1) script / 初始状态
      for (const sc of document.querySelectorAll('script')) {
        const tx = sc.textContent || '';
        if (tx.includes('video_model') || tx.includes('lyrics_to_songs_music')) out.push(tx.slice(0, 400000));
      }
      // 2) 卡片元素 React fiber props（向上遍历 25 层父节点，JSON 序列化非函数字段）
      const cards = [...document.querySelectorAll('div[class*="music-"], [class*="card-title"]')].slice(0, 10);
      const seen = new Set();
      for (const c of cards) {
        let cur = c;
        for (let up = 0; up < 4 && cur; up++, cur = cur.parentElement) {
          if (seen.has(cur)) continue;
          seen.add(cur);
          const k = Object.keys(cur).find(key => key.startsWith('__reactProps$') || key.startsWith('__reactFiber$'));
          if (!k) continue;
          let f = cur[k];
          for (let d = 0; d < 20 && f; d++, f = f.return) {
            try {
              const mp = f.memoizedProps || f.props;
              if (mp) {
                const s = JSON.stringify(mp, (key, val) => typeof val === 'function' || key === 'children' ? undefined : val);
                if (s && (s.includes('video_model') || s.includes('main_url'))) out.push(s.slice(0, 200000));
              }
            } catch {}
          }
        }
      }
      const tailText = ((document.querySelector('main') || document.body).innerText || '').slice(-1000);
      return JSON.stringify({ raw: out.join('\\n'), tailText });
    })()`).then(s => JSON.parse(s || "{}") as { raw?: string; tailText?: string }).catch(() => ({ raw: "", tailText: "" }));

    const chainRaw = await page.js<string>(`(async () => {
      try {
        const r = await fetch('/im/chain/single?version_code=20800&language=zh&device_platform=web&aid=497858', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json; encoding=utf-8', 'Agw-Js-Conv': 'str' },
          body: JSON.stringify({ cmd: 3100, uplink_body: { pull_singe_chain_uplink_body: { conversation_id: ${JSON.stringify(convId)}, anchor_index: 9007199254740991, conversation_type: 3, direction: 1, limit: 30, ext: {}, filter: { index_list: [] }, option: { lazy_load_strategy: 0 } } }, sequence_id: crypto.randomUUID(), channel: 2, version: '1' })
        });
        return await r.text();
      } catch { return ''; }
    })()`, { awaitPromise: true, timeoutMs: 15000 }).catch(() => "");
    const urls = [...new Set([
      ...extractMusicUrlsFromRaw(pageRawJson.raw || ""),
      ...(chainRaw ? extractMusicUrlsFromRaw(chainRaw) : []),
    ])];
    if (urls.length) {
      params.onProgress?.({ stage: "downloading", percent: 88, message: "正在通过官方通道取回豆包音乐音轨…" });
      const asset = await tryMusicUrlsBatch(urls);
      if (asset) return asset;
    }

    const tailText = pageRawJson.tailText || "";
    if (/未通过版权|版权相似度检查/.test(tailText) && !(pageRawJson.raw || "").includes("video_model")) {
      throw new Error("豆包音乐未通过版权审核：请更换更原创的主题或风格描述");
    }

    // 路径 3（兜底）：可信点击播放按钮 + CDP 网络层捕获（覆盖 videoweb / snssdk fplay / mp3 / m4a）
    const hasReadyCard = await page.js<boolean>(`(() => {
      const durs = [...document.querySelectorAll('[class*="duration"]')].map(e => (e.textContent || '').trim());
      return durs.some(d => /^\\d{1,2}:\\d{2}$/.test(d) && d !== '00:00');
    })()`).catch(() => false);

    if (hasReadyCard && (!playClicked || Date.now() - lastClickAt > 15000)) {
      playClicked = true;
      lastClickAt = Date.now();
      const pt = await page.js<{ x: number; y: number } | null>(`(() => {
        const btns = [...document.querySelectorAll('div[class*="play-button-wrapper"]')].filter(b => b.getBoundingClientRect().width > 0);
        if (!btns.length) return null;
        const pb = btns[0];
        pb.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = pb.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`).catch(() => null);
      if (pt) {
        const cdpUrls: string[] = [];
        const off = page.onNetworkEvent((method, evParams) => {
          if (method === "Network.requestWillBeSent") {
            const u = (evParams as any)?.request?.url || "";
            if (/videoweb|video\/fplay|video\/tos\/|mime_type=video_mp4|\.mp3(\?|$)|\.m4a(\?|$)/i.test(u) && !/\.js(\?|$)/i.test(u)) cdpUrls.push(u);
          }
        });
        await page.send("Network.enable", {}, 3000).catch(() => {});
        await clickCdpPoint(page, pt, params.signal).catch(() => {});
        await sleep(6000, params.signal);
        off();
        const cdpAsset = await tryMusicUrlsBatch(cdpUrls);
        if (cdpAsset) return cdpAsset;
      }
    }

    params.onProgress?.({ stage: "generating", percent: 50, message: "豆包音乐生成中，正在完成编曲与混音…" });
  }

  throw new Error("等待豆包音乐生成完成超时（10 分钟内未获取到音轨）");
}

function doubaoQuotaCodeFor(targetPlatform: DoubaoPlatform, mediaKind: "image" | "video" | "music"): string {
  if (targetPlatform === "dola") return mediaKind === "image" ? "DOUBAO_DOLA_IMAGE_DAILY_QUOTA" : "DOUBAO_DOLA_VIDEO_DAILY_QUOTA";
  return "DOUBAO_VIDEO_QUOTA_LIMIT";
}

async function acquireDoubaoRotatedLease(
  pool: "image" | "video",
  targetPlatform: DoubaoPlatform,
  requireVip: boolean,
  modelKey: string,
  excludeIds: Set<string>,
  attempt: number,
  signal?: AbortSignal,
): Promise<{ account: DoubaoAccountRecord; release: () => void }> {
  const enabledCount = Math.max(1, await doubaoStore.getEnabledCount(targetPlatform).catch(() => 1));
  for (;;) {
    signal?.throwIfAborted();
    try {
      const lease = await doubaoStore.acquireForTask(excludeIds, signal, { pool, platform: targetPlatform, requireVip, model: modelKey });
      if (!signal) return lease;
      const unbind = bindDoubaoTask(lease.account, signal);
      return { account: lease.account, release() { unbind(); lease.release(); } };
    } catch (error) {
      signal?.throwIfAborted();
      const msg = error instanceof Error ? error.message : String(error);
      const coolingOrBusy = /冷却|占用|busy|cooling/i.test(msg);
      const allExcluded = excludeIds.size >= enabledCount || (!coolingOrBusy && !/额度|点数|次数|免费/.test(msg));
      // 账号被全部排除一轮后清空重来（轮询其它账号）；全部额度耗尽时定期唤醒重查官方余额，等待充值/周期恢复后自动继续。
      excludeIds.clear();
      const delayMs = coolingOrBusy ? 6000 : allExcluded && /点数|额度|次数|免费/.test(msg) ? Math.min(90_000, 45_000 + (attempt % 3) * 15_000) : 10_000;
      await sleep(delayMs, signal);
    }
  }
}

export async function generateDoubaoMusic(params: DoubaoGenerateMusicParams): Promise<DoubaoGeneratedAsset[]> {
  const prompt = params.prompt.trim();
  if (!prompt) throw new Error("音乐生成提示词不能为空");
  if (params.platform === "dola") throw new Error("Dola 网页暂无音乐生成技能");

  const timeoutMs = Number.POSITIVE_INFINITY; // 音乐生成与取回无时长上限
  const excludeIds = new Set<string>();
  let attempt = 0;
  while (true) {
    params.signal?.throwIfAborted();
    const currentAttempt = attempt++;
    params.onProgress?.({
      stage: "queued",
      percent: 8,
      message: currentAttempt > 0 ? "正在自动切换账号/重试豆包音乐生成…" : "正在排队分配可用豆包生音乐账号…",
    });
    const lease = await acquireDoubaoRotatedLease("image", "doubao", false, params.modelId || "doubao-music", excludeIds, currentAttempt, params.signal);
    const { account, release } = lease;
    try {
      const beforeOfficialQuota = (await refreshDoubaoAccountEntitlement(account.id).catch(() => null))?.officialQuotaRemaining ?? account.officialQuotaRemaining;
      const asset = await withDoubaoAccountPage(account, ({ page }) => runDoubaoMusicOnPage(page, account, params, timeoutMs), params.signal);
      await recordSuccessfulDoubaoUsage({
        account,
        kind: "image",
        model: params.modelId || "doubao-music",
        fallbackPoints: calcImageQuotaPoints(account.platform, params.modelId || "doubao-music"),
        beforeOfficialQuota,
      }).catch(() => 0);
      return [asset];
    } catch (error) {
      if (params.signal?.aborted) throw error;
      const err = error instanceof Error ? error : new Error(String(error));
      if (isNonAccountInputError(err.message)) throw err;
      const kind = classifyDoubaoFailure(err.message);
      excludeIds.add(account.id);
      if (kind === "quota" || (err as { code?: string })?.code === "DOUBAO_VIDEO_QUOTA_LIMIT") {
        await doubaoStore.markFailure(account.id, "quota", err.message, { pool: "image", model: params.modelId || "doubao-music" }).catch(() => {});
      } else if (kind === "captcha" || kind === "logged_out") {
        await doubaoStore.markFailure(account.id, kind, err.message, { pool: "image", model: params.modelId || "doubao-music" }).catch(() => {});
      }
      console.warn(`[Doubao:${account.label}] 音乐第 ${currentAttempt + 1} 次尝试未完成，自动换号/重试:`, err.message.slice(0, 160));
      await sleep(4000, params.signal);
    } finally {
      release();
    }
  }
}

export async function generateDoubaoImage(params: DoubaoGenerateImageParams): Promise<DoubaoGeneratedAsset[]> {
  const prompt = params.prompt.trim();
  if (!prompt) throw new Error("生图提示词不能为空");

  const timeoutMs = Number.POSITIVE_INFINITY; // 生图生成与取回无时长上限
  const modelKey = params.modelId || params.model;
  const req = resolveModelPlatformRequirement(modelKey);
  // 豆包与 Dola 严格分池：同平台内自动切换所有可用账号
  const targetPlatform: DoubaoPlatform = params.platform ?? req.platform ?? "doubao";
  const requireVip = targetPlatform === "dola" ? false : req.requireVip;
  const platformName = targetPlatform === "dola" ? "Dola" : "豆包";

  const excludeIds = new Set<string>();
  let attempt = 0;
  while (true) {
    params.signal?.throwIfAborted();
    const currentAttempt = attempt++;
    const sendAttempt = { sent: false };
    params.onProgress?.({
      stage: "queued",
      percent: 8,
      message: currentAttempt > 0 ? `正在自动切换账号/重试 ${platformName} 生图…` : `正在排队分配可用${platformName}生图账号…`,
    });

    const lease = await acquireDoubaoRotatedLease("image", targetPlatform, requireVip, modelKey, excludeIds, currentAttempt, params.signal);
    const { account, release } = lease;
    try {
      const beforeOfficialQuota = account.platform === "doubao"
        ? ((await refreshDoubaoAccountEntitlement(account.id).catch(() => null))?.officialQuotaRemaining ?? account.officialQuotaRemaining)
        : account.officialQuotaRemaining;
      const assets = await activeImageAttemptRunner(account, params, timeoutMs, sendAttempt);
      const points = calcImageQuotaPoints(account.platform, modelKey);
      await recordSuccessfulDoubaoUsage({ account, kind: "image", model: modelKey, fallbackPoints: points, beforeOfficialQuota, ratio: params.ratio }).catch(() => 0);
      return assets;
    } catch (error) {
      if (params.signal?.aborted) throw error;
      const err = error instanceof Error ? error : new Error(String(error));
      if (isNonAccountInputError(err.message)) throw err;
      const kind = classifyDoubaoFailure(err.message);
      const shortReason = summarizeFailureReason(err.message, kind);

      // 请求发出后只允许在原会话取回。即使回执丢失，也不能凭网络错误推断平台没有受理。
      if (targetPlatform === "doubao" && sendAttempt.sent) throw err;
      if (kind === "quota" || (err as { code?: string })?.code === "DOUBAO_QUOTA_LIMIT" || (err as { code?: string })?.code === "DOUBAO_DOLA_IMAGE_DAILY_QUOTA") {
        excludeIds.add(account.id);
        if (targetPlatform === "dola") {
          await doubaoStore.markPoolExhausted(account.id, "image", err.message, modelKey).catch(() => {});
        } else {
          await doubaoStore.markPoolExhausted(account.id, "image", err.message, modelKey).catch(() => {});
        }
        emitFailoverNotice(params, account, "image", kind, shortReason);
      } else if (kind === "captcha" || kind === "logged_out") {
        excludeIds.add(account.id);
        await doubaoStore.markFailure(account.id, kind, err.message, { pool: "image", model: modelKey }).catch(() => {});
        emitFailoverNotice(params, account, "image", kind, shortReason);
      } else {
        // 国内豆包只有提交前的准备错误能进入此处。
        excludeIds.add(account.id);
        const enabledCount = await doubaoStore.getEnabledCount(targetPlatform).catch(() => 1);
        if (excludeIds.size >= enabledCount) excludeIds.clear();
      }
      console.warn(`[Doubao:${account.label}] 生图第 ${currentAttempt + 1} 次未完成，自动切号/重试:`, err.message.slice(0, 160));
      await sleep(3500, params.signal);
    } finally {
      release();
    }
  }
}

export async function generateDoubaoVideo(params: DoubaoGenerateVideoParams): Promise<DoubaoGeneratedAsset> {
  const prompt = params.prompt.trim();
  if (!prompt) throw new Error("生视频提示词不能为空");

  const timeoutMs = Number.POSITIVE_INFINITY; // 生视频生成与取回无时长上限
  const modelKey = params.modelId || params.model;
  const req = resolveModelPlatformRequirement(modelKey, params.duration);
  const targetPlatform: DoubaoPlatform = params.platform ?? req.platform ?? "doubao";
  const requireVip = targetPlatform === "dola" ? false : req.requireVip;
  const platformName = targetPlatform === "dola" ? "Dola" : "豆包";

  const excludeIds = new Set<string>();
  let attempt = 0;
  while (true) {
    params.signal?.throwIfAborted();
    const currentAttempt = attempt++;
    const sendAttempt = { sent: false };
    params.onProgress?.({
      stage: "queued",
      percent: 8,
      message: currentAttempt > 0 ? `正在自动切换账号/重试 ${platformName} 视频…` : `正在排队分配可用${platformName}视频账号…`,
    });

    const lease = await acquireDoubaoRotatedLease("video", targetPlatform, requireVip, modelKey, excludeIds, currentAttempt, params.signal);
    const { account, release } = lease;
    try {
      const beforeOfficialQuota = account.platform === "doubao"
        ? ((await refreshDoubaoAccountEntitlement(account.id).catch(() => null))?.officialQuotaRemaining ?? account.officialQuotaRemaining)
        : account.officialQuotaRemaining;
      const asset = await activeVideoAttemptRunner(account, params, timeoutMs, sendAttempt);
      const points = calcVideoQuotaPoints(account.platform, modelKey, params.duration ?? 5, params.resolution ?? "720p");
      await recordSuccessfulDoubaoUsage({
        account,
        kind: "video",
        model: modelKey,
        durationSec: params.duration ?? 5,
        resolution: params.resolution ?? "720p",
        fallbackPoints: points,
        beforeOfficialQuota,
        ratio: params.ratio,
      }).catch(() => 0);
      return asset;
    } catch (error) {
      if (params.signal?.aborted) throw error;
      const err = error instanceof Error ? error : new Error(String(error));
      if (isNonAccountInputError(err.message)) throw err;

      if ((err as { code?: string })?.code === "DOUBAO_DOLA_VIDEO_DAILY_QUOTA") {
        excludeIds.add(account.id);
        await doubaoStore.markPoolExhausted(account.id, "video", err.message, modelKey).catch(() => {});
      } else if ((err as { code?: string })?.code === "DOUBAO_VIDEO_QUOTA_LIMIT" || (err as { code?: string })?.code === "DOUBAO_ENTITLEMENT_ROUTE" || /当前权益不可使用/.test(err.message)) {
        // 权益或点数限制：加入排除集切换到其它具备权益/点数的账号；全部受限时由 acquire 轮询等待恢复。
        excludeIds.add(account.id);
        await doubaoStore.markFailure(account.id, "quota", err.message, { pool: "video", model: modelKey }).catch(() => {});
      } else {
        const kind = classifyDoubaoFailure(err.message);
        const shortReason = summarizeFailureReason(err.message, kind);
        if (kind === "quota" || kind === "captcha" || kind === "logged_out") {
          excludeIds.add(account.id);
          await doubaoStore.markFailure(account.id, kind, err.message, { pool: "video", model: modelKey }).catch(() => {});
          emitFailoverNotice(params, account, "video", kind, shortReason);
        } else {
          // 超时、页面未确认、无水印下载失败等：本轮优先换号重试（若本轮其它号已试过则下一轮全部重开）。
          excludeIds.add(account.id);
          const enabledCount = await doubaoStore.getEnabledCount(targetPlatform).catch(() => 1);
          if (excludeIds.size >= enabledCount) excludeIds.clear();
        }
      }
      console.warn(`[Doubao:${account.label}] 视频第 ${currentAttempt + 1} 次未完成，自动切号/重试:`, err.message.slice(0, 160));
      await sleep(4000, params.signal);
    } finally {
      release();
    }
  }
}
