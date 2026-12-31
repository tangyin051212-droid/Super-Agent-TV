import type { Browser, Page } from "puppeteer-core";
import { rm } from "node:fs/promises";
import { account, accounts, ensureProfile, newAccount, profilePath, publicAccount, saveAccount, removeAccount, type GeminiAccount, type GeminiCapabilities, type GeminiIdentity, type GeminiStoredCookie } from "./accountStore";
import { quotaNeedsRefresh, parseGeminiQuotaText, type GeminiQuotaSnapshot } from "./quota";
import {
  closeBrowser, closeBrowserForce, waitForProfileChromeExit, clearStaleProfileLocks, killStaleProfileChrome,
  registerExternalBrowser, unregisterExternalBrowser, isProfileBrowserBusy,
  withBrowser, navigate, readAccount, prepareHeadlessPage, geminiOrigin, injectCookiesToPage, harvestGoogleCookies,
  launchVisibleGeminiBrowser, bringPageWindowToFront, mergeGeminiCookies, geminiError,
} from "./browser";
import { cacheAvatar } from "@/utils/media/loginIdentity";
import { accountErrorNotice, accountReadNotice, classifyAccountError, type AccountReadStatus } from "@/utils/media/errorNotice";

const loginPages = new Map<string, Page>();
const recognizingLogins = new Set<string>();

type InteractiveLoginEntry = {
  accountId: string;
  profileKey: string;
  browser: Browser;
  profileDir: string;
  page: Page | null;
  isPlaceholder: boolean;
  closeWhenReady: boolean;
  closedByUs: boolean;
  closing: boolean;
  finalizing: boolean;
  watcherTimer: ReturnType<typeof setInterval> | null;
  capturedCookies: GeminiStoredCookie[];
  lastSeenEmail?: string;
  firstSeenEmailAt?: number;
  lastQuickSyncAt?: number;
};

const interactiveLogins = new Map<string, InteractiveLoginEntry>();
const quotaRefreshes = new Map<string, Promise<GeminiQuotaSnapshot>>();
const lastQuotaAttemptAt = new Map<string, number>();
let quotaTimer: ReturnType<typeof setInterval> | undefined;

function capabilityFor(row: GeminiAccount): GeminiCapabilities {
  return row.capabilities ?? {
    imageReferenceCount: 10, imageReferenceTypes: ["image"], videoReferenceImageCount: 5,
    videoReferenceVideoCount: 1, videoReferenceTypes: ["image", "video", "text"], videoMinSeconds: 3,
    videoMaxSeconds: row.identity?.plan?.toLowerCase().includes("ultra") ? 15 : 10,
    videoAudio: true, aspectRatios: ["16:9", "9:16"], checkedAt: Date.now(), source: "official-help",
  };
}

export const pageCapabilities = capabilityFor;

function visibleText(page: Page) { return page.evaluate(() => document.body?.innerText ?? ""); }

function identityFromRead(identity: Awaited<ReturnType<typeof readAccount>>): GeminiIdentity {
  return { name: identity.name, email: identity.email, avatar: identity.avatar, avatarSource: identity.avatar, plan: identity.plan, checkedAt: identity.checkedAt };
}

/**
 * 只合并本次真正读到的字段，绝不用空值覆盖上一次成功识别的头像、名称、邮箱与订阅。
 */
async function mergeIdentity(previous: GeminiIdentity | undefined, next: GeminiIdentity): Promise<GeminiIdentity> {
  const value = (candidate: string | undefined, fallback: string | undefined) => {
    const text = candidate?.trim();
    return text || fallback;
  };
  const avatar = await cacheAvatar(next.avatarSource || next.avatar, previous);
  return {
    name: value(next.name, previous?.name),
    email: value(next.email, previous?.email),
    avatar: avatar.avatar || value(next.avatar, previous?.avatar),
    avatarSource: avatar.avatarSource || previous?.avatarSource || next.avatarSource,
    plan: value(next.plan, previous?.plan),
    checkedAt: next.checkedAt || previous?.checkedAt || Date.now(),
  };
}

function identityWithRead(
  identity: GeminiIdentity | undefined,
  status: AccountReadStatus,
  noticeOverride?: string,
): GeminiIdentity | undefined {
  if (!identity) return identity;
  return { ...identity, profileStatus: status, profileNotice: noticeOverride !== undefined ? noticeOverride : accountReadNotice(status) };
}

function applyReadFailure(id: string, cause: unknown): never {
  const status = classifyAccountError(cause);
  const text = accountErrorNotice(cause, "Gemini");
  const current = account(id);
  saveAccount({
    ...current,
    identity: identityWithRead(current.identity, status),
    checkedAt: Date.now(),
    // 网络问题不是登录失效：保持上一次的会话可用状态，只更新提示文案，绝不清空已识别资料。
    health: status === "reauth" ? "expired" : current.health,
    message: text,
  });
  throw Object.assign(new Error(text), { status: status === "reauth" ? 401 : 503 });
}

/**
 * 额度页读取失败：绝不清空资料、绝不把已识别资料改成 unavailable、绝不因额度页失败把会话标成 expired。
 * 会话是否过期只由 /app 身份页判定（inspectLogin）。
 */
function applyQuotaFailure(row: GeminiAccount, cause: unknown): never {
  const status = classifyAccountError(cause);
  const text = accountErrorNotice(cause, "Gemini 额度");
  const current = account(row.id);
  saveAccount({
    ...current,
    identity: current.identity,
    checkedAt: Date.now(),
    health: current.health,
    message: text,
  });
  throw Object.assign(new Error(text), { status: status === "reauth" ? 401 : 503 });
}

export async function inspectLogin(id: string, options: { closeWhenReady?: boolean; headless?: boolean } = {}) {
  try {
    return await inspectLoginInner(id, options);
  } catch (cause) {
    if ((cause as { status?: unknown } | null)?.status === 404) throw cause;
    return applyReadFailure(id, cause);
  }
}

async function inspectLoginInner(id: string, options: { closeWhenReady?: boolean; headless?: boolean }) {
  // 若该账号的可见登录窗口正开着，直接在可见窗口上读取身份，绝不另开无头实例与可见窗口争用同一 profile。
  const openEntry = interactiveLogins.get(id);
  if (openEntry && openEntry.browser.connected && openEntry.page && !openEntry.page.isClosed()) {
    return inspectVisibleEntry(openEntry);
  }

  const wantHeadless = options.headless !== false;
  const row = account(id);
  return withBrowser(row, async browser => {
    const page = await browser.newPage();
    try {
      if (wantHeadless) await prepareHeadlessPage(page);
      await navigate(page, "/app").catch(() => {});
      const currentUrl = page.url();
      const current = account(id);
      const wasLoggedIn = Boolean(current.identity?.email || current.health === "ready" || current.health === "expired");
      if (currentUrl && new URL(currentUrl).origin === "https://accounts.google.com") {
        const saved = saveAccount({
          ...current,
          health: wasLoggedIn ? "expired" : "waiting",
          ...(wasLoggedIn ? { identity: identityWithRead(current.identity, "reauth") ?? current.identity } : {}),
          checkedAt: Date.now(),
          message: wasLoggedIn ? `Gemini：${accountReadNotice("reauth")}` : "等待在独立浏览器窗口完成 Google / Gemini 登录。",
        }).find(item => item.id === id)!;
        return { account: publicAccount(saved), ready: false, url: currentUrl };
      }
      const identity = await readAccount(page, undefined).catch(error => {
        if ((error as { status?: unknown } | null)?.status === 401) return undefined;
        throw error;
      });
      if (!identity) {
        const latest = account(id);
        const nextHealth = wasLoggedIn ? "expired" : "waiting";
        const nextMessage = wasLoggedIn ? `Gemini：${accountReadNotice("reauth")}` : "等待在独立浏览器窗口完成 Google / Gemini 登录。";
        const nextIdentity = wasLoggedIn ? identityWithRead(latest.identity, "reauth") : latest.identity;
        const saved = saveAccount({ ...latest, ...(nextIdentity ? { identity: nextIdentity } : {}), health: nextHealth, checkedAt: Date.now(), message: nextMessage }).find(item => item.id === id)!;
        return { account: publicAccount(saved), ready: false, url: page.url() };
      }
      const harvested = await harvestGoogleCookies(page).catch(() => [] as GeminiStoredCookie[]);
      const text = await visibleText(page).catch(() => "");
      const ready = /为 Gemini 输入提示|问问 Gemini|描述你的图片|发起新对话|Ask Gemini|Describe your image|Start a new chat/i.test(text) || identity.email.length > 0;
      const latest = account(id);
      const mergedIdentity = await mergeIdentity(latest.identity, identityFromRead(identity));
      const profileRead: AccountReadStatus = mergedIdentity.email || mergedIdentity.name ? "ok" : "empty";
      const saved = saveAccount({
        ...latest,
        ...(harvested.length ? { cookies: mergeGeminiCookies(latest.cookies, harvested) } : {}),
        identity: identityWithRead(mergedIdentity, profileRead),
        capabilities: capabilityFor({ ...latest, identity: mergedIdentity }),
        health: ready ? "ready" : "waiting",
        checkedAt: Date.now(),
        message: ready ? "Gemini 已登录，账号资料已自动识别。" : "等待在独立浏览器窗口完成 Gemini 登录。",
      }).find(item => item.id === id)!;
      return { account: publicAccount(saved), ready, url: geminiOrigin };
    } finally {
      await page.close().catch(() => {});
    }
  }, { headless: wantHeadless, keepAlive: false });
}

async function inspectVisibleEntry(entry: InteractiveLoginEntry) {
  const id = entry.accountId;
  const page = entry.page!;
  if (page.url() && new URL(page.url()).origin !== "https://gemini.google.com") {
    const cur = account(id);
    return { account: publicAccount(cur), ready: false, url: page.url() };
  }
  const identity = await readAccount(page, undefined).catch(() => undefined);
  if (!identity) {
    const cur = account(id);
    return { account: publicAccount(cur), ready: cur.health === "ready" && Boolean(cur.identity?.email), url: page.url() };
  }
  const harvested = await harvestGoogleCookies(page).catch(() => [] as GeminiStoredCookie[]);
  const cur = account(id);
  const mergedIdentity = await mergeIdentity(cur.identity, identityFromRead(identity));
  const saved = saveAccount({
    ...cur,
    ...(harvested.length ? { cookies: mergeGeminiCookies(cur.cookies, harvested) } : {}),
    identity: identityWithRead(mergedIdentity, mergedIdentity.email || mergedIdentity.name ? "ok" : "empty"),
    health: "ready",
    checkedAt: Date.now(),
    message: "Gemini 已登录，账号资料已自动识别。",
  }).find(item => item.id === id)!;
  return { account: publicAccount(saved), ready: true, url: page.url() };
}

function parseCookieInput(raw: string): Array<{ name: string; value: string; domain?: string; path?: string }> {
  const text = raw.trim();
  try {
    const parsed = JSON.parse(text) as unknown;
    const rows = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === "object" && Array.isArray((parsed as { cookies?: unknown }).cookies) ? (parsed as { cookies: unknown[] }).cookies : []);
    const cookies = rows.flatMap(item => {
      if (!item || typeof item !== "object") return [];
      const row = item as { name?: unknown; value?: unknown; domain?: unknown; path?: unknown };
      return typeof row.name === "string" && typeof row.value === "string" ? [{ name: row.name.trim(), value: row.value, ...(typeof row.domain === "string" ? { domain: row.domain } : {}), ...(typeof row.path === "string" ? { path: row.path } : {}) }] : [];
    }).filter(item => item.name);
    if (cookies.length) return cookies.map(c => ({ ...c, domain: c.domain || ".google.com", path: c.path || "/" })) as Array<{ name: string; value: string; domain: string; path: string }>;
  } catch { /* fall through to a Cookie header */ }
  return text.split(/;\s*/).flatMap(part => {
    const index = part.indexOf("=");
    if (index <= 0) return [];
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    return name ? [{ name, value, domain: ".google.com", path: "/" }] : [];
  });
}

/**
 * Cookie 导入专用：把 Cookie 一次性写入账号自己的主 profile（先清理旧会话残留再注入），
 * 访问一次 /app 让 Chrome 原生完成 SSO 与 RotateCookies，随后正常关闭浏览器刷盘到 Cookie DB。
 * 之后所有识别与生成都直接使用主 profile 原生 Cookie，绝不重复注入旧快照。
 */
async function importCookiesToMainProfile(rowId: string, cookies: GeminiStoredCookie[]) {
  const row = account(rowId);
  if (!row.profile || !cookies.length) return;
  await closeBrowser(row, true).catch(() => {});
  const profileDir = ensureProfile(row.profile);
  if (!(await isProfileChromeAlive(profileDir))) await clearStaleProfileLocks(profileDir);
  await withBrowser(row, async browser => {
    const page = await browser.newPage();
    try {
      await prepareHeadlessPage(page);
      await page.goto("https://gemini.google.com/robots.txt", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      const client = await page.createCDPSession();
      try {
        await client.send("Network.clearBrowserCookies").catch(() => {});
        await client.send("Storage.clearDataForOrigin", { origin: geminiOrigin, storageTypes: "all" } as never).catch(() => {});
      } finally {
        await client.detach().catch(() => {});
      }
      await injectCookiesToPage(page, cookies);
      await page.goto(`${geminiOrigin}/app`, { waitUntil: "domcontentloaded", timeout: 55000 }).catch(() => {});
      await new Promise(r => setTimeout(r, 5000));
    } finally {
      await page.close().catch(() => {});
    }
  }, { headless: true, keepAlive: false });
  await waitForProfileChromeExit(profileDir, 12000);
}

async function isProfileChromeAlive(userDataDir: string): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const escaped = userDataDir.replace(/'/g, "''");
  const script = `(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${escaped}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -notmatch '--type=' } | Measure-Object).Count`;
  try {
    const proc = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { stdout: "pipe", stderr: "ignore", windowsHide: true });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return Number(out.trim() || "0") > 0;
  } catch {
    return false;
  }
}

/**
 * 正常关闭交互窗口并等待 Chrome 进程完全退出（确保 Cookie SQLite 已刷盘）。
 * 这里只关闭浏览器，绝不删除账号的持久 profile 目录。
 */
async function closeInteractiveEntry(entry: InteractiveLoginEntry) {
  if (entry.closing) {
    await waitForProfileChromeExit(entry.profileDir, 15000);
    return;
  }
  entry.closing = true;
  entry.closedByUs = true;
  if (entry.watcherTimer) { clearInterval(entry.watcherTimer); entry.watcherTimer = null; }
  if (interactiveLogins.get(entry.accountId) === entry) interactiveLogins.delete(entry.accountId);
  if (loginPages.get(entry.accountId) === entry.page) loginPages.delete(entry.accountId);
  if (entry.browser.connected) await entry.browser.close().catch(() => {});
  unregisterExternalBrowser(entry.profileKey, entry.browser);
  await closeBrowserForce(entry.profileKey).catch(() => {});
  await waitForProfileChromeExit(entry.profileDir, 15000);
}

function quickReadIdentityOnPage(page: Page) {
  return page.evaluate(() => {
    if (location.origin !== "https://gemini.google.com") return null;
    const accountEl = Array.from(document.querySelectorAll<HTMLElement>('a[href*="accounts.google.com/SignOutOptions"],[aria-label^="Google 账号"],[aria-label^="Google Account"],[aria-label^="Google 帳戶"]'))
      .find(item => /@/.test([item.getAttribute("aria-label"), item.textContent].join(" ")));
    const label = [accountEl?.getAttribute("aria-label"), accountEl?.innerText, accountEl?.textContent].filter(Boolean).join("\n");
    const avatar = Array.from(accountEl?.querySelectorAll("img") ?? []).map(img => img.currentSrc || img.src)
      .find(src => /^https:\/\/lh\d+\.googleusercontent\.com\//i.test(src));
    const normalizedLabel = String(label || "").replace(/\s+/g, " ").trim();
    const match = /Google\s*(?:账号|帐号|帳戶|帳號|Account)\s*[:：]?\s*([^()（）]*?)\s*[(（]\s*([^()（）\s]+@[^()（）\s]+)\s*[)）]/i.exec(normalizedLabel);
    if (!match) return null;
    const plan = /(?:^|\s|\))(Google AI\s+)?(Pro|Ultra|Plus|Free)\b/i.exec(normalizedLabel.replace(/Google One 会员/g, "Pro"))?.[2];
    return { email: match[2]!, name: match[1]!.trim() || undefined, avatar, plan, checkedAt: Date.now() };
  }).catch(() => null);
}

async function mergePlaceholderIntoExistingIfNeeded(placeholderId: string, initialEmail?: string): Promise<string> {
  const recognized = account(placeholderId);
  const email = recognized.identity?.email || initialEmail;
  if (!email) return placeholderId;
  const existing = accounts().find(item => item.id !== placeholderId && item.identity?.email?.toLowerCase() === email.toLowerCase());
  if (!existing) return placeholderId;

  const placeholder = account(placeholderId);
  const oldExistingProfile = existing.profile;
  saveAccount({
    ...existing,
    profile: placeholder.profile,
    ...(placeholder.identity ? { identity: placeholder.identity } : {}),
    ...(placeholder.quota ? { quota: placeholder.quota } : {}),
    ...(placeholder.capabilities ? { capabilities: placeholder.capabilities } : {}),
    health: placeholder.health,
    checkedAt: Date.now(),
    message: placeholder.message,
    ...(placeholder.cookies?.length ? { cookies: mergeGeminiCookies(existing.cookies, placeholder.cookies) } : {}),
  });
  await removeAccount(placeholderId, { deleteProfile: false }).catch(() => {});
  if (oldExistingProfile && placeholder.profile && oldExistingProfile !== placeholder.profile) {
    await rm(profilePath(oldExistingProfile), { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }).catch(() => {});
  }
  return existing.id;
}

async function runFullRecognitionAfterLogin(entry: InteractiveLoginEntry, initialEmail?: string) {
  let targetId = entry.accountId;
  recognizingLogins.add(targetId);
  try {
    // 登录直接发生在该账号自己的原生 Chrome profile 中，无需任何 Cookie 跨目录注入，
    // 直接在主 profile 上执行与「重新识别」一致的整套识别（头像、名称、邮箱、订阅、额度）。
    await refreshAccount(targetId).catch(() => undefined);

    if (entry.isPlaceholder) {
      targetId = await mergePlaceholderIntoExistingIfNeeded(targetId, initialEmail).catch(() => targetId);
      recognizingLogins.delete(entry.accountId);
      recognizingLogins.add(targetId);
    }

    // 若新卡片登录未成功且没有任何已识别资料，自动清理空占位卡。
    const finalRow = accounts().find(r => r.id === targetId);
    const placeholderStillExists = finalRow && finalRow.id === entry.accountId;
    if (entry.isPlaceholder && placeholderStillExists && !finalRow!.identity?.email && finalRow!.health !== "ready") {
      await removeAccount(targetId, { deleteProfile: true }).catch(() => {});
    }
  } finally {
    recognizingLogins.delete(entry.accountId);
    recognizingLogins.delete(targetId);
  }
}

function startLoginWatcher(entry: InteractiveLoginEntry) {
  let ticking = false;
  const tick = async () => {
    if (entry.closing || entry.closedByUs || entry.finalizing || ticking) return;
    ticking = true;
    try {
      const windowGone = !entry.browser.connected || !entry.page || entry.page.isClosed();
      if (windowGone) {
        entry.finalizing = true;
        recognizingLogins.add(entry.accountId);
        try {
          await closeInteractiveEntry(entry);
          if (!entry.closeWhenReady) {
            // 「打开账号」窗口被用户关闭：若已有资料则顺带在后台复查一次，不改动可用状态。
            if (account(entry.accountId).identity?.email) await refreshAccount(entry.accountId).catch(() => undefined);
            return;
          }
          // 登录窗口被用户手动关闭：Chrome 已正常退出并刷盘，直接在原生 profile 上复查登录结果。
          await runFullRecognitionAfterLogin(entry);
        } finally {
          recognizingLogins.delete(entry.accountId);
        }
        return;
      }

      const livePage = entry.page;
      if (!livePage) { ticking = false; return; }
      const harvested = await harvestGoogleCookies(livePage).catch(() => [] as GeminiStoredCookie[]);
      if (harvested.length) {
        entry.capturedCookies = mergeGeminiCookies(entry.capturedCookies, harvested);
        const cur = account(entry.accountId);
        saveAccount({ ...cur, cookies: entry.capturedCookies });
      }

      const quick = await quickReadIdentityOnPage(livePage).catch(() => null);
      if (!quick?.email) {
        entry.firstSeenEmailAt = undefined;
        entry.lastSeenEmail = undefined;
        return;
      }

      // 必须连续稳定在 gemini.google.com 域下读到同一账号邮箱 4.5 秒，确保登录后 SSO 与 Cookie 轮换全部落盘后再关窗。
      if (entry.lastSeenEmail?.toLowerCase() !== quick.email.toLowerCase()) {
        entry.lastSeenEmail = quick.email;
        entry.firstSeenEmailAt = Date.now();
      }
      const stableForMs = Date.now() - (entry.firstSeenEmailAt ?? Date.now());
      const onGeminiOrigin = (() => { try { return new URL(livePage.url()).origin === geminiOrigin; } catch { return false; } })();

      if (!entry.closeWhenReady) {
        // 「打开账号」窗口保持打开：顺带把读到的最新资料合并到卡片（不清空其它字段），30 秒节流一次。
        if (Date.now() - (entry.lastQuickSyncAt ?? 0) >= 30_000) {
          entry.lastQuickSyncAt = Date.now();
          const cur = account(entry.accountId);
          saveAccount({
            ...cur,
            identity: {
              ...cur.identity,
              email: quick.email,
              ...(quick.name ? { name: quick.name } : {}),
              ...(quick.avatar ? { avatar: quick.avatar } : {}),
              ...(quick.plan ? { plan: quick.plan } : {}),
              profileStatus: "ok",
              profileNotice: "",
              checkedAt: Date.now(),
            },
          });
        }
        return;
      }

      if (!onGeminiOrigin || stableForMs < 4500) {
        saveAccount({ ...account(entry.accountId), message: "已检测到 Google 登录，正在等待会话稳定后自动识别账号资料与额度…" });
        return;
      }

      // 先标记 recognizingLogins 再关窗，保证前端轮询期间一直看到 loginActive=true，识别完成后一次性看到结果。
      entry.finalizing = true;
      recognizingLogins.add(entry.accountId);
      try {
        saveAccount({ ...account(entry.accountId), message: "已捕获登录会话，正在自动识别账号资料、订阅与额度…" });
        await closeInteractiveEntry(entry);
        await runFullRecognitionAfterLogin(entry, quick.email);
      } finally {
        recognizingLogins.delete(entry.accountId);
      }
    } finally {
      ticking = false;
    }
  };

  entry.watcherTimer = setInterval(() => { void tick(); }, 2000);
  (entry.watcherTimer as unknown as { unref?: () => void }).unref?.();
  entry.browser.on("disconnected", () => {
    if (entry.closedByUs || entry.closing) return;
    void tick();
  });
}

export async function startLogin(input: { accountId?: string; label?: string; openOnly?: boolean; cookie?: string; forceNew?: boolean }) {
  let row = input.accountId ? account(input.accountId) : newAccount(input.label);
  if (!row.profile) {
    row = saveAccount({ ...row, profile: crypto.randomUUID(), health: row.health === "ready" ? "ready" : "waiting", message: "正在准备 Gemini 独立窗口。" }).find(item => item.id === row.id)!;
  }
  const profileKey = row.profile!;
  const profileDir = ensureProfile(profileKey);

  // Cookie 导入优先在主 profile 无头直接识别（清理旧 Cookie 后一次性导入），识别成功则不弹多余登录窗口。
  let cookieFallbackToWindow: GeminiStoredCookie[] | undefined;
  if (input.cookie && !input.openOnly) {
    const parsed = parseCookieInput(input.cookie) as GeminiStoredCookie[];
    if (!parsed.length) throw Object.assign(new Error("Cookie 内容为空或格式不正确"), { status: 400 });
    row = saveAccount({ ...row, cookies: parsed, message: "已导入 Cookie，正在自动识别账号资料与额度…" }).find(item => item.id === row.id)!;
    await importCookiesToMainProfile(row.id, parsed).catch(() => undefined);
    let refreshed = await refreshAccount(row.id).then(() => account(row.id)).catch(() => account(row.id));
    if (refreshed.health === "ready" && refreshed.identity?.email) {
      if (!input.accountId) {
        const mergedId = await mergePlaceholderIntoExistingIfNeeded(row.id, refreshed.identity.email).catch(() => row.id);
        refreshed = account(mergedId);
      }
      return { account: publicAccount(refreshed), ready: true, url: `${geminiOrigin}/app` };
    }
    cookieFallbackToWindow = parsed;
    row = account(row.id);
  }

  // 已有活跃登录窗口时聚焦已有窗口（除非明确要求强制新建），不反复开关窗口。
  const existingEntry = interactiveLogins.get(row.id);
  if (existingEntry && !input.forceNew && existingEntry.browser.connected && existingEntry.page && !existingEntry.page.isClosed()) {
    await bringPageWindowToFront(existingEntry.page);
    return { account: publicAccount(account(row.id)), ready: Boolean(input.openOnly), url: `${geminiOrigin}/app` };
  }
  if (existingEntry) await closeInteractiveEntry(existingEntry);

  // 关闭该 profile 上可能残留的 headless Chrome 并清理单例锁，然后直接在该账号自己的持久 profile 上启动可见 Chrome。
  // 好处：登录、识别、额度读取、后续生成全部使用同一个原生 Cookie 存储，不做跨 profile Cookie 复制，避免 Google 会话防重放注销。
  await closeBrowser(profileKey, true).catch(() => {});
  await waitForProfileChromeExit(profileDir, 10000);
  if (await isProfileChromeAlive(profileDir)) await killStaleProfileChrome(profileDir);
  await clearStaleProfileLocks(profileDir);

  let browser: Browser;
  try {
    browser = await launchVisibleGeminiBrowser(profileDir);
  } catch (error) {
    throw Object.assign(new Error(`无法打开独立的 Gemini 登录窗口：${error instanceof Error ? error.message : String(error)}`), { status: 500 });
  }

  registerExternalBrowser(profileKey, browser);
  const pages = await browser.pages().catch(() => []);
  const page = pages[0] ?? await browser.newPage();
  const isPlaceholder = !input.accountId;
  const entry: InteractiveLoginEntry = {
    accountId: row.id,
    profileKey,
    browser,
    profileDir,
    page,
    isPlaceholder,
    closeWhenReady: !input.openOnly,
    closedByUs: false,
    closing: false,
    finalizing: false,
    watcherTimer: null,
    capturedCookies: [],
  };

  try {
    if (cookieFallbackToWindow?.length) {
      await page.goto("https://gemini.google.com/robots.txt", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      await injectCookiesToPage(page, cookieFallbackToWindow).catch(() => {});
      entry.capturedCookies = cookieFallbackToWindow;
    }
    await bringPageWindowToFront(page);
    void page.goto(`${geminiOrigin}/app`, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    await new Promise(r => setTimeout(r, 300));
    loginPages.set(row.id, page);
    interactiveLogins.set(row.id, entry);
    await bringPageWindowToFront(page);
    for (const delayMs of [1500, 4000, 8000]) {
      const t = setTimeout(() => {
        if (!entry.closing && entry.browser.connected && entry.page && !entry.page.isClosed()) void bringPageWindowToFront(entry.page);
      }, delayMs);
      (t as unknown as { unref?: () => void }).unref?.();
    }
    const cur = account(row.id);
    saveAccount({
      ...cur,
      health: cur.health === "ready" ? "ready" : "waiting",
      message: input.openOnly
        ? "已打开 Gemini 官方账号页面窗口。"
        : "已在独立浏览器窗口打开 Gemini 登录页，完成登录后将自动识别账号资料、订阅与额度。",
    });
  } catch (error) {
    await closeInteractiveEntry(entry).catch(() => {});
    throw error;
  }

  startLoginWatcher(entry);
  return {
    account: publicAccount(account(row.id)),
    ready: Boolean(input.openOnly),
    url: `${geminiOrigin}/app`,
  };
}

export async function captureLogin(id: string) {
  const row = account(id);
  const entry = interactiveLogins.get(id);
  if (entry && entry.browser.connected) {
    return { account: publicAccount(row), ready: false, url: entry.page && !entry.page.isClosed() ? entry.page.url() : `${geminiOrigin}/app` };
  }
  const ready = row.health === "ready" && Boolean(row.identity?.email || row.identity?.name);
  return { account: publicAccount(row), ready, url: `${geminiOrigin}/app` };
}

export function loginStatus() {
  // 纯读取：不在状态轮询里触发后台无头 Chrome 启动，避免 /status 轮询打挂额度页或干扰会话。
  const rows = accounts().map(item => publicAccount(item));
  const login: Array<{ accountId: string; active: boolean }> = [];
  for (const [accountId, entry] of interactiveLogins) {
    if (entry.browser.connected && entry.page && !entry.page.isClosed()) login.push({ accountId, active: true });
  }
  for (const accountId of recognizingLogins) {
    if (!login.some(item => item.accountId === accountId)) login.push({ accountId, active: true });
  }
  return { accounts: rows, login };
}

export async function closeLogin(id?: string) {
  const ids = id ? [id] : [...new Set([...interactiveLogins.keys(), ...loginPages.keys()])];
  for (const accountId of ids) {
    recognizingLogins.add(accountId);
    try {
      const entry = interactiveLogins.get(accountId);
      if (entry) await closeInteractiveEntry(entry);
      const legacyPage = loginPages.get(accountId);
      loginPages.delete(accountId);
      if (legacyPage && !legacyPage.isClosed()) await legacyPage.close().catch(() => {});
    } finally {
      recognizingLogins.delete(accountId);
    }
  }
  return loginStatus();
}

async function refreshQuotaInternal(row: GeminiAccount): Promise<GeminiQuotaSnapshot> {
  lastQuotaAttemptAt.set(row.id, Date.now());
  // 若可见窗口正开着，直接在可见窗口开新标签读 /usage，避免与无头争用 profile。
  const openEntry = interactiveLogins.get(row.id);
  if (openEntry && openEntry.browser.connected) {
    return readQuotaOnBrowser(openEntry.browser, row, false);
  }
  return withBrowser(row, async browser => readQuotaOnBrowser(browser, row, true), { headless: true, keepAlive: false });
}

async function readQuotaOnBrowser(browser: Browser, row: GeminiAccount, headless: boolean): Promise<GeminiQuotaSnapshot> {
  const page = await browser.newPage();
  try {
    if (headless) await prepareHeadlessPage(page);
    await navigate(page, "/usage");
    await page.waitForFunction(() => /用量限额|usage limits|当前用量|每周限额|weekly limit|current usage/i.test(document.body?.innerText ?? ""), { timeout: 30000 }).catch(() => {});
    const snapshot = parseGeminiQuotaText(await visibleText(page));
    if (snapshot.fiveHours || snapshot.week) {
      const current = account(row.id);
      const pageText = await visibleText(page).catch(() => "");
      const subEnded = /你的\s*Google\s*AI\s*(?:Pro|Ultra)\s*订阅已到期|Your\s+Google\s+AI\s+(?:Pro|Ultra)\s+subscription\s+(?:has\s+)?ended/i.test(pageText);
      const prevIdentity = current.identity;
      const nextIdentity = prevIdentity ? {
        ...prevIdentity,
        ...(subEnded ? { plan: "Free" } : {}),
        ...(prevIdentity.profileStatus === "unavailable" && prevIdentity.email ? { profileStatus: "ok" as const, profileNotice: "" } : {}),
      } : prevIdentity;
      saveAccount({
        ...current,
        ...(nextIdentity ? { identity: nextIdentity } : {}),
        quota: snapshot,
        health: "ready",
        checkedAt: Date.now(),
        message: subEnded ? "Gemini 已登录（页面提示 Google AI 订阅已到期，按当前可用额度使用）。" : "Gemini 已登录，账号资料与额度已自动识别。",
      });
      return snapshot;
    }

    // 额度文本为空：区分“确实被退出登录（跳登录域或 /usage 弹回未登录 /app）”与“页面已打开但暂时未渲染”。
    const urlNow = page.url();
    let originNow = "";
    let pathNow = "";
    try { const u = new URL(urlNow); originNow = u.origin; pathNow = u.pathname; } catch { /* ignore */ }
    if (originNow === "https://accounts.google.com") {
      throw geminiError("Gemini 登录已失效，请重新登录。", 401);
    }
    if (pathNow !== "/usage") {
      const stillLoggedIn = await quickReadIdentityOnPage(page);
      if (!stillLoggedIn) {
        // /usage 未登录时会重定向回 /app 游客态；再确认一次，避免误判加载中的 SPA。
        await new Promise(r => setTimeout(r, 2500));
        const recheck = await quickReadIdentityOnPage(page);
        if (!recheck) throw geminiError("Gemini 当前未登录，请在独立窗口完成登录。", 401);
      }
    }
    throw geminiError("Gemini 用量页面暂未返回可读额度，请稍后重试或检查网络连接。", 503);
  } finally {
    await page.close().catch(() => {});
  }
}

export async function refreshQuota(id: string, force = false) {
  const row = account(id);
  if (!force && !quotaNeedsRefresh(row.quota)) return row.quota;
  const existing = quotaRefreshes.get(id);
  if (existing) return existing;
  const task = refreshQuotaInternal(row)
    .catch((cause) => applyQuotaFailure(row, cause))
    .finally(() => quotaRefreshes.delete(id));
  quotaRefreshes.set(id, task);
  return task;
}

/**
 * 卡片上的“重新识别”与登录后自动识别：一次刷新整套账号资料（头像、名称、邮箱、订阅）与额度。
 */
export async function refreshAccount(id: string) {
  const inspected = await inspectLogin(id, { closeWhenReady: true, headless: true });
  if (inspected.ready || account(id).health === "ready") {
    await refreshQuota(id, true).catch(() => undefined);
  }
  return publicAccount(account(id));
}

export function startGeminiQuotaTimer() {
  if (quotaTimer) return;
  quotaTimer = setInterval(() => {
    const now = Date.now();
    for (const row of accounts()) {
      if (!row.enabled) continue;
      if (interactiveLogins.has(row.id) || recognizingLogins.has(row.id) || isProfileBrowserBusy(row.profile)) continue;
      if (!row.checkedAt || now - row.checkedAt >= 5 * 60 * 60 * 1000) {
        void refreshAccount(row.id).catch(() => undefined);
      } else if (row.health === "ready" && quotaNeedsRefresh(row.quota, now) && now - (lastQuotaAttemptAt.get(row.id) ?? 0) >= 10 * 60 * 1000) {
        void refreshQuota(row.id).catch(() => {});
      }
    }
  }, 60_000);
  (quotaTimer as unknown as { unref?: () => void }).unref?.();
}

export function stopGeminiQuotaTimer() {
  if (quotaTimer) clearInterval(quotaTimer);
  quotaTimer = undefined;
}

export { account, accounts, publicAccount };
export { generateImage, generateVideo, generateAudio } from "./generate";
