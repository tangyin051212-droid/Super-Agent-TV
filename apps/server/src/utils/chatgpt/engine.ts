import crypto from "node:crypto";
import { spawn } from "node:child_process";
import {
  account,
  accounts,
  createAccount,
  dropAccountRecord,
  publicAccount,
  removeAccount,
  saveAccount,
  type ChatGptAccount,
  type ChatGptIdentity,
  type ChatGptPublicAccount,
} from "./accountStore";
import {
  apiFetch,
  chatGptBaseUrl,
  decodeJwtExp,
  defaultUserAgent,
  ensureAccessToken,
  fetchSessionByCookie,
  headersForAccount,
  type SessionJson,
} from "./apiClient";
import { closeBrowser, closeBrowsers, getAccountSession, getOpenSession, hasSessionCookie } from "./browser";
import {
  accountErrorNotice,
  accountReadNotice,
  classifyAccountError,
  type AccountReadStatus,
} from "@/utils/media/errorNotice";
import {
  classifyPlan,
  consumeFreeDaily,
  createFreeDaily,
  deriveCooldown,
  formatDurationFromMs,
  FREE_COOLDOWN_MS,
  isFiveHourQuotaExhausted,
  isFreePlan,
  isFreeQuotaExhausted,
  isWeekQuotaExhausted,
  normalizeFreeDaily,
  quotaNeedsRefresh,
  setFreeDailyUsed,
  type ChatGptPlanKind,
  type ChatGptQuota,
  type ChatGptQuotaWindow,
} from "./quota";

const quotaRefreshes = new Map<string, Promise<ChatGptQuota | undefined>>();
const quotaAttempts = new Map<string, number>();

/** 资料读取结果随身份一并保存，前端可区分“登录已过期”与“网络连接异常”。 */
function identityWithRead(
  identity: ChatGptIdentity | undefined,
  status: AccountReadStatus,
): ChatGptIdentity | undefined {
  if (!identity) return identity;
  return { ...identity, profileStatus: status, profileNotice: accountReadNotice(status) };
}
let quotaTimer: ReturnType<typeof setInterval> | undefined;

interface RemoteIdentityResult {
  identity: ChatGptIdentity;
  accountRemoteId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeRawCookie(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        const pairs = parsed
          .filter(item => isRecord(item) && typeof item.name === "string" && typeof item.value === "string")
          .map(item => `${String((item as Record<string, unknown>).name)}=${String((item as Record<string, unknown>).value)}`);
        if (pairs.length) return pairs.join("; ");
      } else if (isRecord(parsed)) {
        const pairs = Object.entries(parsed).filter(([, value]) => typeof value === "string").map(([name, value]) => `${name}=${String(value)}`);
        if (pairs.length) return pairs.join("; ");
      }
    } catch {
      // 继续按普通文本解析。
    }
  }
  const cleaned = trimmed.replace(/^cookie\s*:\s*/i, "");
  const lines = cleaned.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.flatMap(line => line.split(";").map(part => part.trim()).filter(Boolean)).join("; ");
}

function openExternalUrl(url: string) {
  if (process.platform === "win32") {
    const child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    return;
  }
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(command, [url], { detached: true, stdio: "ignore" });
  child.unref();
}

async function readJsonSafe(response: Response): Promise<Record<string, unknown> | undefined> {
  const text = await response.text().catch(() => "");
  if (!response.ok) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function fetchRemoteIdentity(row: ChatGptAccount, sessionHint?: SessionJson): Promise<RemoteIdentityResult> {
  const now = Date.now();
  let working = row;
  let meRes = await apiFetch(`${chatGptBaseUrl}/backend-api/me`, { headers: headersForAccount(working), proxy: working.proxy }).catch(() => undefined);
  if (meRes && meRes.status === 401 && working.cookie) {
    const session = await fetchSessionByCookie(working.cookie, working.proxy).catch(() => undefined);
    if (session?.accessToken) {
      working = {
        ...working,
        accessToken: session.accessToken,
        tokenExpiresAt: decodeJwtExp(session.accessToken),
      };
      saveAccount(working);
      meRes = await apiFetch(`${chatGptBaseUrl}/backend-api/me`, { headers: headersForAccount(working), proxy: working.proxy }).catch(() => undefined);
    }
  }
  if (!meRes) throw Object.assign(new Error("无法连接 ChatGPT 后端接口，请检查网络或代理。"), { status: 503 });
  const me = await readJsonSafe(meRes);
  if (!me) {
    throw Object.assign(new Error("ChatGPT 登录凭据无效或已过期，请重新导入会话 JSON 或 Cookie。"), { status: meRes.status === 401 || meRes.status === 403 ? 401 : 502 });
  }

  const checkRes = await apiFetch(`${chatGptBaseUrl}/backend-api/accounts/check/v4-2023-04-27`, { headers: headersForAccount(working), proxy: working.proxy }).catch(() => undefined);
  const check = checkRes ? await readJsonSafe(checkRes) : undefined;
  let accountRemoteId = working.accountRemoteId ?? sessionHint?.account?.id;
  let planCandidates: string[] = [];

  if (sessionHint?.account?.planType) planCandidates.push(sessionHint.account.planType);
  if (sessionHint?.planType) planCandidates.push(sessionHint.planType);

  const checkAccounts = check && isRecord(check.accounts) ? check.accounts : undefined;
  if (checkAccounts) {
    const entries = Object.entries(checkAccounts);
    const defaultEntry = entries.find(([key]) => key === "default") ?? entries[0];
    if (defaultEntry) {
      const [key, value] = defaultEntry;
      if (!accountRemoteId && key !== "default") accountRemoteId = key;
      if (isRecord(value)) {
        if (isRecord(value.account)) {
          const pt = asString(value.account.plan_type) ?? asString(value.account.planType);
          if (pt) planCandidates.push(pt);
        }
        if (isRecord(value.entitlement)) {
          const sp = asString(value.entitlement.subscription_plan);
          if (sp) planCandidates.push(sp);
          if (value.entitlement.has_active_subscription === false) planCandidates.push("free");
        }
        const pt = asString(value.plan_type);
        if (pt) planCandidates.push(pt);
      }
    }
  }

  if (!planCandidates.length && accountRemoteId) {
    const subRes = await apiFetch(`${chatGptBaseUrl}/backend-api/subscriptions?account_id=${encodeURIComponent(accountRemoteId)}`, {
      headers: headersForAccount(working),
      proxy: working.proxy,
    }).catch(() => undefined);
    const sub = subRes ? await readJsonSafe(subRes) : undefined;
    if (sub) {
      const ent = isRecord(sub.entitlement) ? sub.entitlement : sub;
      if (isRecord(ent)) {
        const sp = asString(ent.subscription_plan);
        if (sp) planCandidates.push(sp);
        if (ent.has_active_subscription === false) planCandidates.push("free");
      }
    }
  }

  let plan: string | undefined;
  let planKind: ChatGptPlanKind = "unknown";
  for (const candidate of planCandidates) {
    const classified = classifyPlan(candidate);
    if (classified.planKind !== "unknown") {
      plan = classified.plan;
      planKind = classified.planKind;
      break;
    }
  }

  const sessionUser = sessionHint?.user;
  return {
    accountRemoteId,
    identity: {
      name: asString(me.name) || sessionUser?.name || row.identity?.name,
      email: (asString(me.email) || sessionUser?.email || row.identity?.email)?.toLowerCase(),
      avatar: asString(me.picture) || asString(me.image) || sessionUser?.picture || sessionUser?.image || row.identity?.avatar,
      plan: plan || row.identity?.plan,
      planKind: planKind !== "unknown" ? planKind : (row.identity?.planKind ?? "unknown"),
      checkedAt: now,
    },
  };
}

function parseWhamWindow(value: unknown, now: number): ChatGptQuotaWindow | undefined {
  if (!isRecord(value)) return undefined;
  const usedRaw = typeof value.used_percent === "number" ? value.used_percent : Number(value.used_percent);
  const usedPercent = Number.isFinite(usedRaw) ? Math.min(100, Math.max(0, Math.round(usedRaw * 10) / 10)) : undefined;
  const remainingPercent = usedPercent !== undefined ? Math.round((100 - usedPercent) * 10) / 10 : undefined;
  const resetAfterSeconds = typeof value.reset_after_seconds === "number" ? value.reset_after_seconds : undefined;
  const resetAtRaw = typeof value.reset_at === "number" ? value.reset_at : undefined;
  const resetAt = resetAtRaw !== undefined
    ? (resetAtRaw > 1e12 ? resetAtRaw : resetAtRaw * 1000)
    : (resetAfterSeconds !== undefined ? now + resetAfterSeconds * 1000 : undefined);
  const result: ChatGptQuotaWindow = {};
  if (usedPercent !== undefined) result.usedPercent = usedPercent;
  if (remainingPercent !== undefined) result.remainingPercent = remainingPercent;
  if (resetAt !== undefined) {
    result.resetAt = resetAt;
    result.resetsIn = formatDurationFromMs(resetAt - now);
  }
  return Object.keys(result).length ? result : undefined;
}

function findImageGenLimit(initJson?: Record<string, unknown>) {
  const result: { remaining?: number; resetAt?: number; blocked: boolean } = { blocked: false };
  if (!initJson) return result;
  if (Array.isArray(initJson.limits_progress)) {
    for (const item of initJson.limits_progress) {
      if (!isRecord(item)) continue;
      if (item.feature_name === "image_gen" || item.feature_name === "image_generation") {
        if (typeof item.remaining === "number" && Number.isFinite(item.remaining)) result.remaining = item.remaining;
        if (typeof item.reset_after === "string") {
          const parsed = Date.parse(item.reset_after);
          if (Number.isFinite(parsed)) result.resetAt = parsed;
        }
      }
    }
  }
  if (Array.isArray(initJson.blocked_features)) {
    for (const item of initJson.blocked_features) {
      if (!isRecord(item)) continue;
      if (item.name === "image_gen" || item.name === "image_generation") {
        result.blocked = true;
        if (typeof item.resets_after === "string") {
          const parsed = Date.parse(item.resets_after);
          if (Number.isFinite(parsed)) result.resetAt = parsed;
        }
      }
    }
  }
  return result;
}

async function refreshQuotaViaApi(row: ChatGptAccount, interactive = false): Promise<ChatGptQuota> {
  const now = Date.now();
  const { accessToken } = await ensureAccessToken(row.id);
  const current = account(row.id);
  const headers = headersForAccount(current, { authorization: `Bearer ${accessToken}` });

  const [whamRes, initRes] = await Promise.all([
    apiFetch(`${chatGptBaseUrl}/backend-api/wham/usage`, { headers, proxy: current.proxy, timeoutMs: 25000 }).catch(() => undefined),
    apiFetch(`${chatGptBaseUrl}/backend-api/conversation/init`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "{}",
      proxy: current.proxy,
      timeoutMs: 25000,
    }).catch(() => undefined),
  ]);

  const wham = whamRes?.ok ? await readJsonSafe(whamRes) : undefined;
  const initJson = initRes?.ok ? await readJsonSafe(initRes) : undefined;

  if (!wham && !initJson) {
    if (whamRes?.status === 401 || initRes?.status === 401) {
      saveAccount({
        ...current,
        identity: identityWithRead(current.identity, "reauth"),
        health: "expired",
        checkedAt: now,
        message: accountErrorNotice(new Error("登录已过期"), "ChatGPT"),
      });
      throw Object.assign(new Error("ChatGPT 会话已过期，请重新导入会话 JSON 或 Cookie。"), { status: 401 });
    }
    const netMessage = `网络连接异常：无法连接 ChatGPT 额度接口（HTTP ${whamRes?.status ?? "网络失败"}/${initRes?.status ?? "网络失败"}），请确认代理软件已开启或检查网络后重试。`;
    // 额度接口网络失败不改写本轮已读到的身份 profileStatus，避免刚识别成功的资料被误判为“读不到”。
    saveAccount({
      ...account(row.id),
      checkedAt: now,
      message: netMessage,
    });
    throw Object.assign(new Error(netMessage), { status: 503 });
  }

  let identity = current.identity;
  const planTypeRaw = (wham && asString(wham.plan_type)) || undefined;
  if (planTypeRaw) {
    const classified = classifyPlan(planTypeRaw);
    if (classified.planKind !== "unknown") {
      identity = {
        ...(identity ?? { checkedAt: now }),
        plan: classified.plan,
        planKind: classified.planKind,
        checkedAt: identity?.checkedAt || now,
      };
    }
  }

  const planKind = identity?.planKind;
  const quota: ChatGptQuota = { readAt: now, source: "api" };
  const rateLimit = wham && isRecord(wham.rate_limit) ? wham.rate_limit : undefined;
  if (rateLimit) {
    const fiveHours = parseWhamWindow(rateLimit.primary_window, now);
    const week = parseWhamWindow(rateLimit.secondary_window, now);
    if (fiveHours) quota.fiveHours = fiveHours;
    if (week) quota.week = week;
  }
  if (wham && isRecord(wham.credits)) {
    const balance = Number(wham.credits.balance);
    if (Number.isFinite(balance)) quota.imageCredits = balance;
  }

  if (wham && isRecord(wham.rate_limit)) {
    quota.rateLimitReached = wham.rate_limit.limit_reached === true || wham.rate_limit.allowed === false;
  }

  const imageGen = findImageGenLimit(initJson);
  quota.imageBlocked = imageGen.blocked || imageGen.remaining === 0;
  if (imageGen.resetAt !== undefined) quota.imageResetAt = imageGen.resetAt;
  if (imageGen.remaining !== undefined) quota.imageRemaining = imageGen.remaining;

  const freeAccount = isFreePlan(planKind, identity?.plan) || (planKind === "unknown" && Boolean(current.quota?.freeDaily));
  if (freeAccount) {
    const base = normalizeFreeDaily(current.quota?.freeDaily, now);
    if (imageGen.blocked || imageGen.remaining === 0) {
      const officialReset = imageGen.resetAt && imageGen.resetAt > now ? imageGen.resetAt : undefined;
      const resetAt = officialReset ?? (base.remaining <= 0 ? base.resetAt : now + FREE_COOLDOWN_MS);
      quota.freeDaily = setFreeDailyUsed(base, base.limit, resetAt, now);
    } else if (imageGen.remaining !== undefined && imageGen.remaining < base.limit) {
      const used = Math.max(base.used, base.limit - Math.max(0, Math.floor(imageGen.remaining)));
      quota.freeDaily = setFreeDailyUsed(base, used, used >= base.limit ? (imageGen.resetAt && imageGen.resetAt > now ? imageGen.resetAt : undefined) : undefined, now);
    } else {
      quota.freeDaily = base;
    }
  } else {
    quota.freeDaily = undefined;
  }

  const hasWindow = Boolean(quota.fiveHours || quota.week || quota.imageCredits !== undefined);
  if (!hasWindow && !quota.freeDaily) {
    quota.note = "未从接口读取到窗口限额，可能当前套餐暂无 5 小时/周窗口限制。";
  }

  const cooldown = deriveCooldown(identity, quota, { now, previous: current.cooldown, keepPrevious: !interactive });
  const message = cooldown
    ? `额度冷却中：${cooldown.reason}（约 ${formatDurationFromMs(cooldown.until - now)}恢复）`
    : quota.note ?? "ChatGPT 账号信息与额度已更新。";

  const saved = saveAccount({
    ...account(row.id),
    identity: identityWithRead(identity, "ok"),
    quota,
    cooldown,
    health: "ready",
    checkedAt: now,
    message,
  }).find(item => item.id === row.id)!;
  return saved.quota ?? quota;
}

export async function refreshQuota(id: string, force = false, interactive = false): Promise<ChatGptQuota | undefined> {
  const row = account(id);
  if (!force && !quotaNeedsRefresh(row.quota)) return row.quota;
  const existing = quotaRefreshes.get(id);
  if (existing) return existing;
  quotaAttempts.set(id, Date.now());
  const task = refreshQuotaViaApi(row, interactive).finally(() => quotaRefreshes.delete(id));
  quotaRefreshes.set(id, task);
  return task;
}

export async function inspectLogin(id: string, _options?: { visible?: boolean }): Promise<{ account: ChatGptPublicAccount; ready: boolean; url: string }> {
  const row = account(id);
  await ensureAccessToken(id).catch(() => undefined);
  let remote: RemoteIdentityResult;
  try {
    remote = await fetchRemoteIdentity(account(id));
  } catch (error) {
    const status = classifyAccountError(error);
    const text = accountErrorNotice(error, "ChatGPT");
    const latest = account(id);
    saveAccount({
      ...latest,
      identity: identityWithRead(latest.identity, status),
      checkedAt: Date.now(),
      // 网络打不开不能当成退登：只有认证失败才标为过期。
      health: status === "reauth" ? "expired" : (latest.identity?.email && latest.health === "ready" ? "ready" : latest.health),
      message: text,
    });
    throw Object.assign(new Error(text), { status: (error as { status?: unknown } | null)?.status ?? (status === "reauth" ? 401 : 503) });
  }
  const refreshed = account(id);
  saveAccount({
    ...refreshed,
    accountRemoteId: remote.accountRemoteId ?? refreshed.accountRemoteId,
    identity: identityWithRead(remote.identity, remote.identity.email || remote.identity.name ? "ok" : "empty"),
    health: "ready",
    checkedAt: Date.now(),
    message: remote.identity.email || remote.identity.name
      ? "ChatGPT 账号信息已重新识别。"
      : `${"ChatGPT"}：${accountReadNotice("empty")}`,
  });
  await refreshQuota(id, true).catch(() => undefined);
  const latest = account(row.id);
  return { account: publicAccount(latest), ready: latest.health === "ready", url: `${chatGptBaseUrl}/` };
}

export async function addByCookie(input: { cookie: string; label?: string; proxy?: string; accountId?: string }) {
  const raw = input.cookie.trim();
  if (!raw) throw Object.assign(new Error("请粘贴会话 JSON、accessToken 或 Cookie。"), { status: 400 });

  let accessToken: string | undefined;
  let cookie: string | undefined;
  let sessionHint: SessionJson | undefined;
  const proxy = input.proxy?.trim() || undefined;

  if (raw.startsWith("{")) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw Object.assign(new Error("会话 JSON 格式不正确，请完整复制页面上的 JSON。"), { status: 400 }); }
    if (isRecord(parsed)) {
      if (typeof parsed.accessToken === "string" && parsed.accessToken.trim()) {
        accessToken = parsed.accessToken.trim();
        sessionHint = parsed as SessionJson;
      } else if (typeof parsed.cookie === "string") {
        cookie = normalizeRawCookie(parsed.cookie);
      }
    }
  } else if (raw.startsWith("eyJ") && !/\s|;|=/.test(raw)) {
    accessToken = raw;
  } else {
    cookie = normalizeRawCookie(raw);
    if (!cookie) throw Object.assign(new Error("Cookie 内容为空或格式不正确。"), { status: 400 });
  }

  if (!accessToken && cookie) {
    const session = await fetchSessionByCookie(cookie, proxy).catch(() => undefined);
    if (!session?.accessToken) {
      throw Object.assign(new Error("Cookie 无效或已过期，无法换取会话。请在已登录的浏览器重新复制 Cookie 或会话 JSON。"), { status: 400 });
    }
    accessToken = session.accessToken;
    sessionHint = session;
  }
  if (!accessToken) {
    throw Object.assign(new Error("未识别到 accessToken 或有效 session-token Cookie，请粘贴完整的会话 JSON 或 Cookie。"), { status: 400 });
  }

  const deviceId = crypto.randomUUID();
  const tempBase: ChatGptAccount = {
    ...createAccount(input.label),
    profile: crypto.randomUUID().replaceAll("-", ""),
    cookie,
    accessToken,
    tokenExpiresAt: decodeJwtExp(accessToken),
    deviceId,
    userAgent: defaultUserAgent,
    proxy,
    health: "waiting",
  };

  const remote = await fetchRemoteIdentity(tempBase, sessionHint).catch(cause => {
    throw Object.assign(cause instanceof Error ? cause : new Error("识别 ChatGPT 账号失败"), { status: (cause as { status?: number })?.status || 502 });
  });

  // 按邮箱去重，避免同一账号重复记录。
  const emailKey = remote.identity.email?.toLowerCase();
  const existing = input.accountId
    ? accounts().find(item => item.id === input.accountId)
    : emailKey
      ? accounts().find(item => item.identity?.email?.toLowerCase() === emailKey)
      : undefined;

  const now = Date.now();
  const target: ChatGptAccount = existing
    ? {
        ...existing,
        profile: existing.profile || tempBase.profile,
        cookie: cookie ?? existing.cookie,
        accessToken,
        tokenExpiresAt: decodeJwtExp(accessToken),
        deviceId: existing.deviceId || deviceId,
        userAgent: existing.userAgent || defaultUserAgent,
        proxy: proxy ?? existing.proxy,
        accountRemoteId: remote.accountRemoteId ?? existing.accountRemoteId,
        identity: identityWithRead(remote.identity, remote.identity.email || remote.identity.name ? "ok" : "empty"),
        health: "ready",
        checkedAt: now,
        message: "ChatGPT 会话凭据已更新并识别成功。",
      }
    : {
        ...tempBase,
        label: input.label?.trim() || (remote.identity.name ? `${remote.identity.name}` : "ChatGPT 账号"),
        accountRemoteId: remote.accountRemoteId,
        identity: identityWithRead(remote.identity, remote.identity.email || remote.identity.name ? "ok" : "empty"),
        health: "ready",
        checkedAt: now,
        message: "ChatGPT 账号已识别并保存。",
      };

  saveAccount(target);
  await refreshQuota(target.id, true).catch(() => undefined);
  return publicAccount(account(target.id));
}

const windowLoginTargets = new Set<string>();
let lastWindowLoginPollAt = 0;
let windowLoginPollRunning = false;

let windowLoginTimer: ReturnType<typeof setInterval> | undefined;

const windowLoginRecognizing = new Set<string>();

function recognizeAfterWindowLogin(id: string) {
  if (windowLoginRecognizing.has(id)) return;
  windowLoginRecognizing.add(id);
  void (async () => {
    try {
      const retryDelays = [0, 4000, 10000, 20000, 40000, 60000];
      for (const delay of retryDelays) {
        if (delay > 0) await Bun.sleep(delay);
        const row = accounts().find(item => item.id === id);
        if (!row) return;
        try {
          const result = await inspectLogin(id);
          if (result.ready && (result.account.identity?.email || result.account.identity?.name)) return;
          if (result.account.health === "expired" || result.account.identity?.profileStatus === "reauth") return;
        } catch (cause) {
          if (classifyAccountError(cause) === "reauth") return;
        }
      }
    } finally {
      windowLoginRecognizing.delete(id);
    }
  })();
}

async function captureWindowSession(id: string, closeAfter: boolean): Promise<boolean> {
  const row = account(id);
  const session = getOpenSession(row);
  if (!session || !session.alive) return false;

  // 每次轮询都先同步一次含 session-token 的 Cookie，即使用户随后手动关掉窗口也不会丢失登录态。
  const cookie = await session.getCookieHeader().catch(() => "");
  if (cookie && hasSessionCookie(cookie) && cookie !== account(id).cookie) {
    saveAccount({ ...account(id), cookie });
  }

  const state = await session.eval<{ ok: boolean; accessToken?: string }>(`(async () => {
    if (location.origin !== 'https://chatgpt.com') return { ok: false };
    if (/请稍候|just a moment/i.test(document.title || '')) return { ok: false };
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const r = await fetch('/api/auth/session', { credentials: 'include', signal: ctrl.signal });
        if (!r.ok) return { ok: false };
        const j = await r.json();
        if (j && typeof j.accessToken === 'string' && j.accessToken) return { ok: true, accessToken: j.accessToken };
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {}
    return { ok: false };
  })()`, 15000).catch(() => undefined);

  if (!state?.ok || !state.accessToken) return false;
  const freshCookie = await session.getCookieHeader().catch(() => "");
  const nextCookie = freshCookie && hasSessionCookie(freshCookie)
    ? freshCookie
    : (cookie && hasSessionCookie(cookie) ? cookie : account(id).cookie);
  saveAccount({
    ...account(id),
    ...(nextCookie ? { cookie: nextCookie } : {}),
    accessToken: state.accessToken,
    tokenExpiresAt: decodeJwtExp(state.accessToken),
    health: "ready",
    message: "已捕获 ChatGPT 登录凭据，正在自动识别头像、名称、邮箱、套餐与额度…",
  });

  // 凭据落盘后立即移出轮询队列并关闭登录窗口，不让已登录页面继续留在桌面；资料与额度识别在后台自动完成并重试。
  windowLoginTargets.delete(id);
  ensureWindowLoginTimer();
  if (closeAfter) {
    await closeBrowser(row).catch(() => undefined);
  }
  recognizeAfterWindowLogin(id);
  return true;
}

function ensureWindowLoginTimer() {
  if (windowLoginTimer) return;
  windowLoginTimer = setInterval(() => { scheduleWindowLoginCapture(); }, 4000);
  (windowLoginTimer as unknown as { unref?: () => void }).unref?.();
}

function scheduleWindowLoginCapture() {
  if (!windowLoginTargets.size) {
    if (windowLoginTimer) { clearInterval(windowLoginTimer); windowLoginTimer = undefined; }
    return;
  }
  ensureWindowLoginTimer();
  if (windowLoginPollRunning) return;
  if (Date.now() - lastWindowLoginPollAt < 3500) return;
  lastWindowLoginPollAt = Date.now();
  windowLoginPollRunning = true;
  void (async () => {
    try {
      for (const id of [...windowLoginTargets]) {
        const row = accounts().find(item => item.id === id);
        if (!row) { windowLoginTargets.delete(id); continue; }
        const openSession = getOpenSession(row);
        if (!openSession || !openSession.alive) {
          // 用户手动关闭了登录窗口：若已同步 Cookie/token 则立即做一次整套识别，未登录成功的空占位卡则清理。
          windowLoginTargets.delete(id);
          ensureWindowLoginTimer();
          if (row.cookie || row.accessToken) {
            recognizeAfterWindowLogin(id);
          } else if (row.health === "waiting" && !row.identity) {
            dropAccountRecord(row.id);
          }
          continue;
        }
        try { await captureWindowSession(id, true); } catch { /* 登录尚未完成或网络抖动时下一轮继续 */ }
      }
    } finally {
      windowLoginPollRunning = false;
    }
  })();
}

export async function startLogin(input: { accountId?: string; label?: string; proxy?: string; mode?: "login" | "session" | "window" | "account" } = {}) {
  const mode = input.mode ?? "window";
  if (mode === "account") {
    if (!input.accountId) throw Object.assign(new Error("打开账号需要指定 ChatGPT 账号。"), { status: 400 });
    const row = account(input.accountId);
    const session = await getAccountSession(row, { injectCookie: true, headless: false });
    await session.navigate(`${chatGptBaseUrl}/`);
    await session.show(true);
    return {
      opened: true,
      mode: "account",
      accountId: row.id,
      url: `${chatGptBaseUrl}/`,
      message: "已打开当前 ChatGPT 账号窗口。",
    };
  }
  if (mode === "window") {
    let row: ChatGptAccount;
    if (input.accountId) {
      row = account(input.accountId);
      if (input.proxy?.trim()) {
        row = saveAccount({ ...row, proxy: input.proxy.trim() }).find(item => item.id === row.id) ?? row;
      }
    } else {
      const now = Date.now();
      row = {
        ...createAccount(input.label?.trim() || "网页登录账号"),
        profile: crypto.randomUUID().replaceAll("-", ""),
        proxy: input.proxy?.trim() || undefined,
        health: "waiting",
        checkedAt: now,
        message: "请在打开的 ChatGPT 窗口中完成登录，识别成功后将自动保存账号信息。",
      };
      saveAccount(row);
    }

    const session = await getAccountSession(row, { injectCookie: Boolean(input.accountId), headless: false });
    await session.navigate(`${chatGptBaseUrl}/`);
    await session.show(true);
    windowLoginTargets.add(row.id);
    scheduleWindowLoginCapture();
    return {
      opened: true,
      mode: "window",
      accountId: row.id,
      url: `${chatGptBaseUrl}/`,
      message: "已打开 ChatGPT 网页登录窗口，请在窗口内完成登录（如遇人机验证也请在该窗口内完成）；登录成功后系统会自动识别账号信息。",
    };
  }

  const url = mode === "session" ? `${chatGptBaseUrl}/api/auth/session` : `${chatGptBaseUrl}/`;
  openExternalUrl(url);
  return {
    opened: true,
    mode,
    accountId: undefined,
    url,
    message: mode === "session"
      ? "已在本机默认浏览器打开会话 JSON 页面，请全选复制页面内容后粘贴到设置页导入。"
      : "已在本机默认浏览器打开 ChatGPT，登录后可复制会话 JSON 或 Cookie 导入。",
  };
}

export async function captureLogin(id: string) {
  const row = account(id);
  const session = getOpenSession(row);
  if (session) {
    const captured = await captureWindowSession(id, false).catch(() => false);
    if (captured) {
      const latest = account(id);
      return { account: publicAccount(latest), ready: latest.health === "ready", url: `${chatGptBaseUrl}/` };
    }
    return { account: publicAccount(account(id)), ready: account(id).health === "ready", url: `${chatGptBaseUrl}/` };
  }
  return inspectLogin(id);
}

export async function closeLogin(id?: string) {
  if (id) {
    windowLoginTargets.delete(id);
    const row = accounts().find(item => item.id === id);
    if (row) {
      await closeBrowser(row).catch(() => undefined);
      if (row.health === "waiting" && !row.cookie && !row.accessToken && !row.identity) {
        dropAccountRecord(row.id);
      }
    }
  } else {
    windowLoginTargets.clear();
    clearInterval(windowLoginTimer);
    windowLoginTimer = undefined;
    await closeBrowsers().catch(() => undefined);
  }
  return loginStatus();
}

export async function focusLogin(id?: string) {
  let targetSession = id ? getOpenSession(account(id)) : undefined;
  if (!targetSession) {
    for (const row of accounts()) {
      const found = getOpenSession(row);
      if (found) { targetSession = found; break; }
    }
  }
  if (targetSession) {
    await targetSession.show(true).catch(() => undefined);
    return { focused: true, ...loginStatus() };
  }
  return { focused: false, ...loginStatus() };
}

export async function updateAccount(input: { accountId: string; label?: string; enabled?: boolean; proxy?: string | null }) {
  const row = account(input.accountId);
  const label = input.label?.trim();
  const nextProxy = typeof input.proxy === "string" ? input.proxy.trim() || undefined : input.proxy === null ? undefined : row.proxy;
  if (nextProxy !== row.proxy) await closeBrowser(row).catch(() => undefined);
  const next = saveAccount({
    ...row,
    ...(label ? { label: label.slice(0, 80) } : {}),
    ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
    proxy: nextProxy,
  }).find(item => item.id === row.id)!;
  return publicAccount(next);
}

export async function deleteAccount(id: string) {
  const row = account(id);
  await closeBrowser(row).catch(() => undefined);
  await removeAccount(id);
  return { id };
}

export async function recordGeneratedImage(accountId?: string, count = 1) {
  const targetCount = Math.max(0, Math.floor(count));
  if (accountId) return recordImageGenerated(accountId, targetCount);
  const ready = accounts().filter(row => row.enabled && row.health === "ready" && (row.accessToken || row.cookie));
  if (ready.length === 1 && ready[0]) {
    return recordImageGenerated(ready[0].id, targetCount);
  }
  return undefined;
}

export async function recordImageGenerated(id: string, count = 1) {
  const row = account(id);
  const now = Date.now();
  const next: ChatGptAccount = { ...row, lastUsedAt: now };
  const freeAccount = isFreePlan(row.identity?.planKind, row.identity?.plan)
    || (row.identity?.planKind === "unknown" && Boolean(row.quota?.freeDaily));
  if (freeAccount) {
    const previous = row.quota ?? { readAt: now };
    const freeDaily = consumeFreeDaily(previous.freeDaily, count, now);
    next.quota = {
      ...previous,
      freeDaily,
      readAt: now,
      source: "local",
    };
    const cooldown = deriveCooldown(row.identity, next.quota, { now, previous: row.cooldown, keepPrevious: true });
    next.cooldown = cooldown;
    if (cooldown) next.message = `免费额度已用完（24 小时滚动窗口），冷却约 ${formatDurationFromMs(cooldown.until - now)}恢复。`;
  }
  saveAccount(next);
  // 生图任务完成后复查整套资料（头像、名称、邮箱、订阅、登录状态与额度），与手动“重新识别”一致。
  void inspectLogin(id).catch(() => refreshQuota(id, true).catch(() => undefined));
  return publicAccount(account(id));
}

export function selectAccountForImage(preferredId?: string): ChatGptAccount {
  const hasCredential = (row: ChatGptAccount) => Boolean(row.accessToken || row.cookie);
  const isAvailable = (row: ChatGptAccount) => {
    const cooldown = deriveCooldown(row.identity, row.quota, { previous: row.cooldown, keepPrevious: true });
    return !cooldown && !isFreeQuotaExhausted(row.quota) && !isFiveHourQuotaExhausted(row.quota) && !isWeekQuotaExhausted(row.quota);
  };
  if (preferredId) {
    const row = account(preferredId);
    if (!row.enabled) throw Object.assign(new Error("该 ChatGPT 账号已停用。"), { status: 403 });
    if (row.health !== "ready" || !hasCredential(row)) throw Object.assign(new Error("该 ChatGPT 账号尚未登录或已失效，请先在设置中导入有效会话。"), { status: 401 });
    if (!isAvailable(row)) {
      throw Object.assign(new Error("该 ChatGPT 账号当前额度已达上限，正在冷却。"), { status: 429, code: "CHATGPT_QUOTA_LIMIT" });
    }
    return row;
  }
  const ready = accounts().filter(row => row.enabled && row.health === "ready" && hasCredential(row));
  if (!ready.length) throw Object.assign(new Error("没有可用的 ChatGPT 网页账号，请先在设置中导入会话。"), { status: 404 });
  const available = ready.filter(isAvailable).sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
  if (!available) {
    throw Object.assign(new Error("所有 ChatGPT 账号的当前额度均已用完，请等待重置或添加新账号。"), { status: 429, code: "CHATGPT_ALL_LIMIT" });
  }
  return available;
}

export function loginStatus() {
  scheduleWindowLoginCapture();
  const rows = accounts().map(publicAccount);
  const aliveLogins = [...windowLoginTargets]
    .filter(accountId => { const r = accounts().find(item => item.id === accountId); return r ? Boolean(getOpenSession(r)) : false; })
    .map(accountId => ({ accountId, active: true }));
  return { accounts: rows, login: aliveLogins };
}

export function status() {
  return loginStatus();
}

export function startChatGptQuotaTimer() {
  if (quotaTimer) return;
  const tick = () => {
    const now = Date.now();
    for (const row of accounts()) {
      if (!row.enabled) continue;
      if (!row.accessToken && !row.cookie) continue;
      // 每五小时重新读取一次身份、订阅与会话状态；已标过期的账号到期也允许复查恢复（如用户已在窗口重新登录）。
      if (!row.checkedAt || now - row.checkedAt >= 5 * 60 * 60 * 1000) {
        void inspectLogin(row.id).catch(() => undefined);
        continue;
      }
      if (row.health !== "ready") continue;
      if (!quotaNeedsRefresh(row.quota, now)) continue;
      if (now - (quotaAttempts.get(row.id) ?? 0) < 10 * 60 * 1000) continue;
      void refreshQuota(row.id).catch(() => undefined);
    }
  };
  quotaTimer = setInterval(tick, 60_000);
  (quotaTimer as unknown as { unref?: () => void }).unref?.();
  const timer = quotaTimer;
  const initial = setTimeout(() => { if (quotaTimer === timer) tick(); }, 3000);
  (initial as unknown as { unref?: () => void }).unref?.();
}

export function stopChatGptQuotaTimer() {
  if (quotaTimer) clearInterval(quotaTimer);
  quotaTimer = undefined;
}

export { closeBrowser, closeBrowsers } from "./browser";
