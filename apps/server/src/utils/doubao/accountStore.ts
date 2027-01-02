import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { existsSync, mkdir, readFile, rm, writeAtomic } from "@super-agent-tv/file";
import conf from "@/utils/conf";
import { parseBatchCookieLines, parseCookieInput } from "@/utils/muse/accountStore";
import { normalizeProxy, publicProxy } from "@/utils/muse/proxyRelay";
import type { MuseProxyConfig } from "@/utils/muse/types";
import type { AccountReadStatus } from "@/utils/media/errorNotice";
import { cleanNickname } from "@/utils/media/loginIdentity";
import type {
  DoubaoAccountEntitlement,
  DoubaoAccountHealth,
  DoubaoAccountRecord,
  DoubaoConfig,
  DoubaoFailureKind,
  DoubaoPlatform,
  DoubaoPoolKind,
  DoubaoPointCostObservation,
  DoubaoPoolStats,
  DoubaoPublicAccount,
  DoubaoQuotaPoolState,
  DoubaoQuotaTier,
  DoubaoSubscription,
  DoubaoSubscriptionTier,
} from "./types";
import {
  getSubscriptionTierLabel,
  getTierThresholds,
  isCreativeVipTier,
  isFreeTier,
  nextBeijingMidnight,
  doubaoPointCostKey,
  normalizeDoubaoModelKey,
} from "./types";

const baseCooldownMs = 30_000;
const captchaRearmMs = 5 * 60 * 1000;
const maxCooldownMs = 10 * 60 * 1000;

const defaultConfig: DoubaoConfig = {
  chromiumPath: "",
  concurrency: 2,
  imageTimeoutSec: 240,
  videoTimeoutSec: 600,
  preferPlatform: "auto",
};

export function platformMeta(platform: DoubaoPlatform) {
  return platform === "dola"
    ? {
        label: "Dola",
        origin: "https://www.dola.com",
        chatUrl: "https://www.dola.com/chat/",
        cookieDomain: ".dola.com",
        essentialKeys: ["sessionid", "sid_guard", "sessionid_ss", "uid_tt", "sid_tt"],
      }
    : {
        label: "豆包",
        origin: "https://www.doubao.com",
        chatUrl: "https://www.doubao.com/chat/",
        cookieDomain: ".doubao.com",
        essentialKeys: ["sessionid", "sid_guard", "sessionid_ss"],
      };
}

export function hasEssentialDoubaoCookie(platform: DoubaoPlatform, cookies: Record<string, string>): boolean {
  const { essentialKeys } = platformMeta(platform);
  return essentialKeys.some(key => Boolean(cookies[key]?.trim()));
}

export function getDoubaoDataDir(): string {
  return join(dirname(conf.path), "doubao");
}

export function getDoubaoProfileDir(accountId: string): string {
  return join(getDoubaoDataDir(), "profiles", accountId);
}

function getAccountsPath(): string {
  return join(getDoubaoDataDir(), "accounts.json");
}

function getConfigPath(): string {
  return join(getDoubaoDataDir(), "config.json");
}

function createEmptyQuotaPool(): DoubaoQuotaPoolState {
  return {
    tier: "A",
    usedPoints: 0,
    usedCount: 0,
    exhaustedAt: 0,
    exhaustedReason: "",
    exhaustedModel: "",
  };
}

function hydrateQuotaPool(raw: unknown): DoubaoQuotaPoolState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return createEmptyQuotaPool();
  const obj = raw as Record<string, unknown>;
  const tier: DoubaoQuotaTier = obj.tier === "B" || obj.tier === "C" ? obj.tier : "A";
  const usedPoints = Math.max(0, Math.round((Number(obj.usedPoints) || 0) * 100) / 100);
  const usedCount = Math.max(0, Math.floor(Number(obj.usedCount) || 0));
  return {
    tier,
    usedPoints,
    usedCount,
    exhaustedAt: Number(obj.exhaustedAt) > 0 ? Number(obj.exhaustedAt) : 0,
    exhaustedReason: typeof obj.exhaustedReason === "string" ? obj.exhaustedReason : "",
    exhaustedModel: typeof obj.exhaustedModel === "string" ? obj.exhaustedModel : "",
  };
}

function hydratePointCostHistory(raw: unknown): DoubaoPointCostObservation[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    .map(item => {
      const kind: DoubaoPoolKind = item.kind === "video" ? "video" : "image";
      const points = Number(item.points);
      const durationSec = Number(item.durationSec);
      const source = item.source === "official_balance_delta" || item.source === "history_average" ? item.source : "estimated";
      return {
        kind,
        model: typeof item.model === "string" ? item.model.slice(0, 160) : "unknown",
        ...(kind === "video" && Number.isFinite(durationSec) ? { durationSec: Math.max(1, durationSec) } : {}),
        ...(kind === "video" && typeof item.resolution === "string" ? { resolution: item.resolution.slice(0, 32) } : {}),
        ...(typeof item.ratio === "string" && item.ratio.trim() ? { ratio: item.ratio.trim().slice(0, 16) } : {}),
        ...(item.platform === "dola" || item.platform === "doubao" ? { platform: item.platform } : {}),
        ...(typeof item.accountId === "string" && item.accountId ? { accountId: item.accountId.slice(0, 80) } : {}),
        ...(typeof item.balanceBefore === "number" && Number.isFinite(item.balanceBefore) ? { balanceBefore: item.balanceBefore } : {}),
        ...(typeof item.balanceAfter === "number" && Number.isFinite(item.balanceAfter) ? { balanceAfter: item.balanceAfter } : {}),
        points: Number.isFinite(points) ? Math.max(0, Math.round(points * 100) / 100) : 0,
        source,
        observedAt: Number(item.observedAt) > 0 ? Number(item.observedAt) : Date.now(),
      } satisfies DoubaoPointCostObservation;
    })
    .filter(item => item.points > 0)
    .slice(-100);
}

function createAccountId(platform: DoubaoPlatform): string {
  return `${platform}_${randomBytes(5).toString("hex")}`;
}

function buildCookiePreview(platform: DoubaoPlatform, cookies: Record<string, string>): string {
  const { essentialKeys } = platformMeta(platform);
  const foundKey = essentialKeys.find(k => Boolean(cookies[k]));
  if (!foundKey) return "缺少会话 Cookie";
  const value = cookies[foundKey]!;
  if (value.length <= 14) return `${foundKey}=${value.slice(0, 4)}…`;
  return `${foundKey}=${value.slice(0, 6)}…${value.slice(-4)}`;
}

export function classifyDoubaoFailure(message: string): DoubaoFailureKind {
  if (/710022002|710022004|人机验证|安全验证|滑块|captcha|security verification/i.test(message)) return "captcha";
  if (
    /6110601(?:1[6-9]|2\d|3[0-3])|免费次数已?用完|免费数量已?用完|免费额度.{0,4}(?:用完|耗尽)|近\s*7\s*天的免费额度|本月额度已用完|额度已用完|今日.{0,8}(?:次数|数量)已?(?:用完|耗尽)|配额已?(?:用完|耗尽)|点数不足|额度点不足|剩余点数不足|insufficient (?:points|credits)|out of credits|daily limit/i.test(message)
  ) {
    return "quota";
  }
  if (/开通订阅|订阅畅享|升级套餐|仅限订阅|需要已开通订阅|会员专属|需要开通.{0,8}会员|need_upgrade/i.test(message)) {
    return "subscription_required";
  }
  if (/未登录|登录已过期|会话失效|登录态已失效|登录态失效|请先登录|请重新登录|跳转到登录页|\bHTTP 40[13]\b/i.test(message)) return "logged_out";
  if (/访问频繁|请求过于频繁|稍后重试|rate\s*limit|too many requests/i.test(message)) return "rate_limit";
  return "transient";
}

class DoubaoAccountStore {
  private loaded = false;
  private accounts: DoubaoAccountRecord[] = [];
  private config: DoubaoConfig = { ...defaultConfig };
  private busyIds = new Set<string>();
  private activeSlotsByPlatform: Record<DoubaoPlatform, number> = { doubao: 0, dola: 0 };
  private waiters: Array<() => void> = [];
  private ioQueue: Promise<unknown> = Promise.resolve();

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.ioQueue.then(fn, fn);
    this.ioQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    await this.serialize(async () => {
      if (this.loaded) return;
      await mkdir(getDoubaoDataDir(), { recursive: true });

      const accountsPath = getAccountsPath();
      if (existsSync(accountsPath)) {
        try {
          const text = await readFile(accountsPath, "utf8");
          const parsed = JSON.parse(text) as { accounts?: unknown[] } | unknown[];
          const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.accounts) ? parsed.accounts : [];
          this.accounts = list
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
            .map(item => this.hydrateAccount(item));
        } catch (error) {
          console.warn("[Doubao] 读取 accounts.json 失败，使用空列表：", error);
          this.accounts = [];
        }
      }

      const configPath = getConfigPath();
      if (existsSync(configPath)) {
        try {
          const text = await readFile(configPath, "utf8");
          this.config = this.sanitizeConfig(JSON.parse(text) as Partial<DoubaoConfig>);
        } catch (error) {
          console.warn("[Doubao] 读取 config.json 失败，使用默认配置：", error);
          this.config = { ...defaultConfig };
        }
      }

      this.loaded = true;
    });
  }

  private hydrateAccount(raw: Record<string, unknown>): DoubaoAccountRecord {
    const nowMs = Date.now();
    const platform: DoubaoPlatform = raw.platform === "dola" ? "dola" : "doubao";
    const cookies: Record<string, string> = {};
    if (raw.cookies && typeof raw.cookies === "object" && !Array.isArray(raw.cookies)) {
      for (const [k, v] of Object.entries(raw.cookies as Record<string, unknown>)) {
        if (k && v != null && String(v).trim()) cookies[k] = String(v).trim();
      }
    }
    const cookiesExp: Record<string, number> = {};
    if (raw.cookiesExp && typeof raw.cookiesExp === "object" && !Array.isArray(raw.cookiesExp)) {
      for (const [k, v] of Object.entries(raw.cookiesExp as Record<string, unknown>)) {
        const n = Number(v);
        if (k && Number.isFinite(n) && n > 0) cookiesExp[k] = n;
      }
    }
    const localStorage: Record<string, string> = {};
    if (raw.localStorage && typeof raw.localStorage === "object" && !Array.isArray(raw.localStorage)) {
      for (const [k, v] of Object.entries(raw.localStorage as Record<string, unknown>)) {
        if (k && typeof v === "string" && v) localStorage[k] = v;
      }
    }
    let proxy: MuseProxyConfig | null = null;
    try {
      proxy = normalizeProxy(raw.proxy);
    } catch {
      proxy = null;
    }
    const validHealth: DoubaoAccountHealth[] = ["unknown", "healthy", "cooling", "quota_exhausted", "captcha", "logged_out"];
    const rawHealth: DoubaoAccountHealth = validHealth.includes(raw.health as DoubaoAccountHealth)
      ? (raw.health as DoubaoAccountHealth)
      : hasEssentialDoubaoCookie(platform, cookies)
        ? "healthy"
        : "logged_out";

    const officialQuotaRemaining =
      raw.officialQuotaRemaining !== null && raw.officialQuotaRemaining !== undefined && Number.isFinite(Number(raw.officialQuotaRemaining))
        ? Number(raw.officialQuotaRemaining)
        : null;
    const officialQuotaTotal =
      raw.officialQuotaTotal !== null && raw.officialQuotaTotal !== undefined && Number.isFinite(Number(raw.officialQuotaTotal))
        ? Number(raw.officialQuotaTotal)
        : null;
    const subBreakdown = raw as { subscriptionQuotaRemaining?: unknown; subscriptionQuotaTotal?: unknown; giftQuotaRemaining?: unknown; giftQuotaTotal?: unknown };
    const numOrNull = (v: unknown) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);
    const subscriptionQuotaRemaining = numOrNull(subBreakdown.subscriptionQuotaRemaining);
    const subscriptionQuotaTotal = numOrNull(subBreakdown.subscriptionQuotaTotal);
    const giftQuotaRemaining = numOrNull(subBreakdown.giftQuotaRemaining);
    const giftQuotaTotal = numOrNull(subBreakdown.giftQuotaTotal);

    const lastError = typeof raw.lastError === "string" ? raw.lastError : "";
    const imagePool = hydrateQuotaPool(raw.imagePool);
    const videoPool = hydrateQuotaPool(raw.videoPool);
    const validTiers: DoubaoSubscriptionTier[] = ["free", "exp_work", "std", "plus", "pro", "dola_free"];
    const subscriptionTier: DoubaoSubscriptionTier =
      platform === "dola"
        ? "dola_free"
        : validTiers.includes(raw.subscriptionTier as DoubaoSubscriptionTier) && raw.subscriptionTier !== "dola_free"
          ? (raw.subscriptionTier as DoubaoSubscriptionTier)
          : raw.subscription === "vip" ? "std" : "free";

    let health = rawHealth;
    if (platform === "doubao") {
      if (officialQuotaRemaining !== null && officialQuotaRemaining <= 0 && (rawHealth === "healthy" || rawHealth === "unknown" || rawHealth === "quota_exhausted")) {
        health = "quota_exhausted";
      } else if (officialQuotaRemaining !== null && officialQuotaRemaining > 0 && rawHealth === "quota_exhausted" && hasEssentialDoubaoCookie(platform, cookies)) {
        health = "healthy";
      } else if (rawHealth === "quota_exhausted" && officialQuotaRemaining === null) {
        health = hasEssentialDoubaoCookie(platform, cookies) ? "healthy" : "logged_out";
      }
    }

    const unlockedModels = Array.isArray(raw.unlockedModels)
      ? raw.unlockedModels.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    const lockedModels = Array.isArray(raw.lockedModels)
      ? raw.lockedModels.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    const pointCostHistory = hydratePointCostHistory(raw.pointCostHistory);

    const record: DoubaoAccountRecord = {
      id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : createAccountId(platform),
      label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : `${platformMeta(platform).label}账号`,
      loginAccount: typeof raw.loginAccount === "string" ? raw.loginAccount.trim() || undefined : undefined,
      nickname: cleanNickname(typeof raw.nickname === "string" ? raw.nickname : undefined) || undefined,
      avatar: typeof raw.avatar === "string" && (/^https:\/\//i.test(raw.avatar) || /^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(raw.avatar)) ? raw.avatar.trim().slice(0, 1_500_000) : undefined,
      avatarSource: typeof raw.avatarSource === "string" && /^https:\/\//i.test(raw.avatarSource) ? raw.avatarSource.trim().slice(0, 2048) : undefined,
      platform,
      cookies,
      cookiesExp,
      localStorage,
      enabled: raw.enabled !== false,
      health,
      weight: Number.isFinite(Number(raw.weight)) && Number(raw.weight) > 0 ? Math.min(20, Math.floor(Number(raw.weight))) : 1,
      cooldownUntil: Number.isFinite(Number(raw.cooldownUntil)) && Number(raw.cooldownUntil) > 0 ? Number(raw.cooldownUntil) : null,
      dailyUsed: Math.max(0, Number(raw.dailyUsed) || 0),
      dailyResetAt: Number(raw.dailyResetAt) > 0 ? Number(raw.dailyResetAt) : nextBeijingMidnight(nowMs),
      consecutiveFailures: Math.max(0, Number(raw.consecutiveFailures) || 0),
      totalCalls: Math.max(0, Number(raw.totalCalls) || 0),
      lastOkAt: Number(raw.lastOkAt) || 0,
      lastCheckedAt: Number(raw.lastCheckedAt) || 0,
      lastError,
      createdAt: Number(raw.createdAt) > 0 ? Number(raw.createdAt) : nowMs / 1000,
      notes: typeof raw.notes === "string" ? raw.notes : "",
      proxy,
      imagePool,
      videoPool,
      subscriptionTier,
      subscriptionSku: typeof raw.subscriptionSku === "string" ? raw.subscriptionSku : "",
      subscriptionLabel:
        typeof raw.subscriptionLabel === "string" && raw.subscriptionLabel.trim()
          ? raw.subscriptionLabel.trim()
          : getSubscriptionTierLabel(subscriptionTier),
      officialQuotaRemaining,
      officialQuotaTotal,
      subscriptionQuotaRemaining,
      subscriptionQuotaTotal,
      giftQuotaRemaining,
      giftQuotaTotal,
      unlockedModels,
      lockedModels,
      subscription: isCreativeVipTier(subscriptionTier) ? "vip" : "free",
      subscriptionDetectedAt: Number(raw.subscriptionDetectedAt) || 0,
      pointCostHistory,
      profileStatus:
        raw.profileStatus === "ok" ||
        raw.profileStatus === "unavailable" ||
        raw.profileStatus === "reauth" ||
        raw.profileStatus === "empty"
          ? (raw.profileStatus as AccountReadStatus)
          : undefined,
      profileNotice:
        typeof raw.profileNotice === "string" ? raw.profileNotice.trim().slice(0, 300) || undefined : undefined,
      profileCheckedAt: Number(raw.profileCheckedAt) > 0 ? Number(raw.profileCheckedAt) : undefined,
    };

    this.recomputePoolTier(record, "image");
    this.recomputePoolTier(record, "video");
    if (platform === "doubao") {
      record.imagePool.tier = "A";
      record.videoPool.tier = "A";
    }
    return record;
  }

  private sanitizeConfig(raw: Partial<DoubaoConfig>): DoubaoConfig {
    const clamp = (val: unknown, min: number, max: number, fallback: number) => {
      const n = Number(val);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
    };
    const preferPlatform = raw.preferPlatform === "doubao" || raw.preferPlatform === "dola" ? raw.preferPlatform : "auto";
    return {
      chromiumPath: typeof raw.chromiumPath === "string" ? raw.chromiumPath.trim() : defaultConfig.chromiumPath,
      concurrency: clamp(raw.concurrency, 1, 16, defaultConfig.concurrency),
      imageTimeoutSec: clamp(raw.imageTimeoutSec, 60, 1200, defaultConfig.imageTimeoutSec),
      videoTimeoutSec: clamp(raw.videoTimeoutSec, 120, 1800, defaultConfig.videoTimeoutSec),
      preferPlatform,
    };
  }

  private async saveAccountsLocked(): Promise<void> {
    await mkdir(getDoubaoDataDir(), { recursive: true });
    await writeAtomic(getAccountsPath(), JSON.stringify({ accounts: this.accounts }, null, 2), { mode: 0o600 });
  }

  private async saveConfigLocked(): Promise<void> {
    await mkdir(getDoubaoDataDir(), { recursive: true });
    await writeAtomic(getConfigPath(), JSON.stringify(this.config, null, 2), { mode: 0o600 });
  }

  private notifyWaiters(): void {
    const list = this.waiters.splice(0, this.waiters.length);
    for (const wake of list) wake();
  }

  /**
   * 等待账号或并发槽位释放。注册唤醒器后再次检查 AbortSignal，避免取消
   * 恰好发生在注册前时留下永远不会被唤醒的 waiter。
   */
  private waitForWake(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const index = this.waiters.indexOf(onWake);
        if (index !== -1) this.waiters.splice(index, 1);
        cleanup();
        reject(signal?.reason ?? new DOMException("任务已取消", "AbortError"));
      };
      const onWake = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      this.waiters.push(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private recomputePoolTier(account: DoubaoAccountRecord, kind: DoubaoPoolKind): boolean {
    const pool = kind === "image" ? account.imagePool : account.videoPool;
    // 豆包已取消每日免费额度：图片与视频统一消耗官方点数余额，不做 A/B/C 日限降级。
    if (account.platform === "doubao") {
      if (pool.tier !== "A") {
        pool.tier = "A";
        pool.exhaustedAt = 0;
        return true;
      }
      return false;
    }
    if (pool.tier === "C") return false;
    const thresholds = getTierThresholds(account.subscriptionTier);
    const limit = kind === "image" ? thresholds.image : thresholds.video;
    const nextTier: DoubaoQuotaTier =
      pool.usedPoints >= limit.points || pool.usedCount >= limit.count ? "B" : "A";
    if (pool.tier !== nextTier) {
      pool.tier = nextTier;
      return true;
    }
    return false;
  }

  refreshAccountState(account: DoubaoAccountRecord, nowMs: number = Date.now()): boolean {
    let changed = false;
    if (nowMs >= account.dailyResetAt) {
      account.dailyUsed = 0;
      account.dailyResetAt = nextBeijingMidnight(nowMs);
      if (account.platform === "dola") {
        account.imagePool = createEmptyQuotaPool();
        account.videoPool = createEmptyQuotaPool();
        account.lockedModels = [];
        if (account.health === "quota_exhausted") {
          account.health = "healthy";
          account.consecutiveFailures = 0;
          account.lastError = "";
        }
      }
      changed = true;
    }
    if (account.platform === "doubao") {
      // 豆包点数耗尽后不按天自动恢复；仅当官方接口重新读到点数余额 > 0（充值/购买额度包/官方发放）时自动恢复可用。
      if (account.health === "quota_exhausted" && account.officialQuotaRemaining !== null && account.officialQuotaRemaining > 0) {
        account.health = account.platform === "doubao" && account.officialQuotaRemaining !== null && account.officialQuotaRemaining <= 0 ? "quota_exhausted" : "healthy";
        account.consecutiveFailures = 0;
        account.lastError = "";
        account.imagePool.exhaustedAt = 0;
        account.videoPool.exhaustedAt = 0;
        changed = true;
      }
    }
    if (this.recomputePoolTier(account, "image")) changed = true;
    if (this.recomputePoolTier(account, "video")) changed = true;

    if (account.health === "cooling" && account.cooldownUntil !== null && nowMs >= account.cooldownUntil) {
      account.health = account.platform === "doubao" && account.officialQuotaRemaining !== null && account.officialQuotaRemaining <= 0 ? "quota_exhausted" : "healthy";
      account.cooldownUntil = null;
      account.lastError = "";
      changed = true;
    }
    if (account.health === "captcha") {
      if (account.cooldownUntil === null) {
        account.cooldownUntil = nowMs + captchaRearmMs;
        changed = true;
      } else if (nowMs >= account.cooldownUntil) {
        account.health = account.platform === "doubao" && account.officialQuotaRemaining !== null && account.officialQuotaRemaining <= 0 ? "quota_exhausted" : "healthy";
        account.consecutiveFailures = 0;
        account.lastError = "";
        account.cooldownUntil = null;
        changed = true;
      }
    }
    return changed;
  }

  private isAvailableInternal(account: DoubaoAccountRecord): boolean {
    this.refreshAccountState(account);
    if (!account.enabled) return false;
    if (!hasEssentialDoubaoCookie(account.platform, account.cookies)) return false;
    if (account.platform === "doubao" && account.officialQuotaRemaining !== null && account.officialQuotaRemaining <= 0) return false;
    if (this.busyIds.has(account.id)) return false;
    return account.health === "healthy" || account.health === "unknown";
  }

  private isAvailableForPool(account: DoubaoAccountRecord, pool: DoubaoPoolKind): boolean {
    if (!this.isAvailableInternal(account)) return false;
    if (account.platform === "doubao") return true;
    const state = pool === "image" ? account.imagePool : account.videoPool;
    return state.tier !== "C";
  }

  toPublic(account: DoubaoAccountRecord): DoubaoPublicAccount {
    this.refreshAccountState(account);
    const nowMs = Date.now();
    const cooldownRemainingMs = account.cooldownUntil !== null ? Math.max(0, account.cooldownUntil - nowMs) : 0;
    const thresholds = getTierThresholds(account.subscriptionTier);
    const anyPoolUsable = account.imagePool.tier !== "C" || account.videoPool.tier !== "C";
    return {
      id: account.id,
      label: account.label,
      loginAccount: account.loginAccount,
      nickname: account.nickname,
      avatar: account.avatar,
      avatarSource: account.avatarSource,
      platform: account.platform,
      enabled: account.enabled,
      health: account.health,
      available: this.isAvailableInternal(account) && anyPoolUsable,
      busy: this.busyIds.has(account.id),
      weight: account.weight,
      cooldownRemainingMs,
      dailyUsed: account.dailyUsed,
      dailyResetAt: account.dailyResetAt,
      totalCalls: account.totalCalls,
      consecutiveFailures: account.consecutiveFailures,
      lastOkAt: account.lastOkAt,
      lastCheckedAt: account.lastCheckedAt,
      lastError: account.lastError,
      createdAt: account.createdAt,
      notes: account.notes,
      cookieCount: Object.keys(account.cookies).length,
      hasEssential: hasEssentialDoubaoCookie(account.platform, account.cookies),
      cookiesPreview: buildCookiePreview(account.platform, account.cookies),
      proxy: publicProxy(account.proxy),
      imagePool: {
        ...account.imagePool,
        bPointThreshold: thresholds.image.points,
        bCountThreshold: thresholds.image.count,
      },
      videoPool: {
        ...account.videoPool,
        bPointThreshold: thresholds.video.points,
        bCountThreshold: thresholds.video.count,
      },
      subscriptionTier: account.subscriptionTier,
      subscriptionSku: account.subscriptionSku,
      subscriptionLabel: account.subscriptionLabel || getSubscriptionTierLabel(account.subscriptionTier),
      officialQuotaRemaining: account.officialQuotaRemaining,
      officialQuotaTotal: account.officialQuotaTotal,
      subscriptionQuotaRemaining: account.subscriptionQuotaRemaining,
      subscriptionQuotaTotal: account.subscriptionQuotaTotal,
      giftQuotaRemaining: account.giftQuotaRemaining,
      giftQuotaTotal: account.giftQuotaTotal,
      unlockedModels: [...account.unlockedModels],
      subscription: isCreativeVipTier(account.subscriptionTier) ? "vip" : "free",
      subscriptionDetectedAt: account.subscriptionDetectedAt,
      pointCostHistory: account.pointCostHistory.slice(-20).map(item => ({ ...item })),
      profileStatus: account.profileStatus,
      profileNotice: account.profileNotice,
      profileCheckedAt: account.profileCheckedAt,
    };
  }

  async getConfig(): Promise<DoubaoConfig> {
    await this.ensureLoaded();
    return { ...this.config };
  }

  async saveConfig(patch: Partial<DoubaoConfig>): Promise<DoubaoConfig> {
    await this.ensureLoaded();
    return this.serialize(async () => {
      this.config = this.sanitizeConfig({ ...this.config, ...patch });
      await this.saveConfigLocked();
      this.notifyWaiters();
      return { ...this.config };
    });
  }

  async listPublicAccounts(): Promise<DoubaoPublicAccount[]> {
    await this.ensureLoaded();
    return this.accounts.map(account => this.toPublic(account));
  }

  async listRecords(): Promise<DoubaoAccountRecord[]> {
    await this.ensureLoaded();
    return this.accounts.map(account => structuredClone(account));
  }

  async getAccount(id: string): Promise<DoubaoAccountRecord | null> {
    await this.ensureLoaded();
    const found = this.accounts.find(item => item.id === id);
    if (!found) return null;
    this.refreshAccountState(found);
    return structuredClone(found);
  }

  async listAccountIdsNeedingEntitlementRefresh(): Promise<string[]> {
    await this.ensureLoaded();
    const nowSec = Date.now() / 1000;
    return this.accounts
      .filter(
        item =>
          item.enabled
          && hasEssentialDoubaoCookie(item.platform, item.cookies)
          && (
            item.subscriptionDetectedAt === 0
            || !item.subscriptionSku
            || nowSec - item.subscriptionDetectedAt > 1800
            || (item.subscriptionTier !== "free" && item.subscriptionTier !== "dola_free" && item.officialQuotaRemaining === null)
            || (item.subscriptionTier === "free" && item.officialQuotaRemaining === 0)
          ),
      )
      .map(item => item.id);
  }

  async getEnabledCount(platform?: DoubaoPlatform): Promise<number> {
    await this.ensureLoaded();
    return this.accounts.filter(
      item =>
        item.enabled
        && hasEssentialDoubaoCookie(item.platform, item.cookies)
        && (!platform || item.platform === platform),
    ).length;
  }

  async getStats(): Promise<DoubaoPoolStats> {
    await this.ensureLoaded();
    let doubaoCount = 0;
    let dolaCount = 0;
    let enabled = 0;
    let healthy = 0;
    let cooling = 0;
    let quotaExhausted = 0;
    let captcha = 0;
    let loggedOut = 0;
    let vipCount = 0;
    let imageTierA = 0;
    let imageTierB = 0;
    let imageTierC = 0;
    let videoTierA = 0;
    let videoTierB = 0;
    let videoTierC = 0;
    for (const account of this.accounts) {
      this.refreshAccountState(account);
      if (account.platform === "dola") dolaCount++;
      else doubaoCount++;
      if (account.enabled) enabled++;
      if (isCreativeVipTier(account.subscriptionTier)) vipCount++;
      if (account.health === "healthy" || account.health === "unknown") healthy++;
      else if (account.health === "cooling") cooling++;
      else if (account.health === "captcha") captcha++;
      else if (account.health === "logged_out") loggedOut++;
      if (account.platform === "dola" && (account.imagePool.tier === "C" || account.videoPool.tier === "C")) {
        quotaExhausted++;
      }
      if (account.imagePool.tier === "A") imageTierA++;
      else if (account.imagePool.tier === "B") imageTierB++;
      else imageTierC++;
      if (account.videoPool.tier === "A") videoTierA++;
      else if (account.videoPool.tier === "B") videoTierB++;
      else videoTierC++;
    }
    return {
      total: this.accounts.length,
      doubaoCount,
      dolaCount,
      enabled,
      healthy,
      cooling,
      quotaExhausted,
      captcha,
      loggedOut,
      busy: this.busyIds.size,
      vipCount,
      imageTierA,
      imageTierB,
      imageTierC,
      videoTierA,
      videoTierB,
      videoTierC,
    };
  }

  async addAccount(params: {
    label?: string;
    loginAccount?: string;
    nickname?: string;
    avatar?: string;
    avatarSource?: string;
    platform: DoubaoPlatform;
    cookies: Record<string, string>;
    cookiesExp?: Record<string, number>;
    localStorage?: Record<string, string>;
    notes?: string;
    proxy?: unknown;
    weight?: number;
    health?: DoubaoAccountHealth;
    subscription?: DoubaoSubscription;
    subscriptionTier?: DoubaoSubscriptionTier;
  }): Promise<DoubaoPublicAccount> {
    await this.ensureLoaded();
    if (!hasEssentialDoubaoCookie(params.platform, params.cookies)) {
      const meta = platformMeta(params.platform);
      throw Object.assign(
        new Error(`${meta.label} Cookie 中缺少核心登录字段（${meta.essentialKeys.slice(0, 2).join(" / ")}），请登录后重试`),
        { status: 400 },
      );
    }
    const proxy = normalizeProxy(params.proxy);
    return this.serialize(async () => {
      const nowMs = Date.now();
      const samePlatformCount = this.accounts.filter(item => item.platform === params.platform).length;
      const defaultLabel = `${platformMeta(params.platform).label}账号 #${samePlatformCount + 1}`;
      const subscriptionTier: DoubaoSubscriptionTier =
        params.platform === "dola"
          ? "dola_free"
          : params.subscriptionTier && params.subscriptionTier !== "dola_free"
            ? params.subscriptionTier
            : params.subscription === "vip"
              ? "std"
              : "free";
      const record: DoubaoAccountRecord = {
        id: createAccountId(params.platform),
        label: params.label?.trim() || defaultLabel,
        loginAccount: params.loginAccount?.trim() || undefined,
        nickname: params.nickname?.trim().slice(0, 64) || undefined,
        avatar: params.avatar && (/^https:\/\//i.test(params.avatar) || /^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(params.avatar)) ? params.avatar.trim().slice(0, 1_500_000) : undefined,
        avatarSource: params.avatarSource && /^https:\/\//i.test(params.avatarSource) ? params.avatarSource.trim().slice(0, 2048) : undefined,
        platform: params.platform,
        cookies: { ...params.cookies },
        cookiesExp: { ...(params.cookiesExp ?? {}) },
        localStorage: { ...(params.localStorage ?? {}) },
        enabled: true,
        health: params.health ?? "healthy",
        weight: params.weight && params.weight > 0 ? Math.min(20, Math.floor(params.weight)) : 1,
        cooldownUntil: null,
        dailyUsed: 0,
        dailyResetAt: nextBeijingMidnight(nowMs),
        consecutiveFailures: 0,
        totalCalls: 0,
        lastOkAt: params.health === "healthy" ? nowMs / 1000 : 0,
        lastCheckedAt: nowMs / 1000,
        lastError: "",
        createdAt: nowMs / 1000,
        notes: params.notes?.trim() ?? "",
        proxy,
        imagePool: createEmptyQuotaPool(),
        videoPool: createEmptyQuotaPool(),
        subscriptionTier,
        subscriptionSku: "",
        subscriptionLabel: getSubscriptionTierLabel(subscriptionTier),
        officialQuotaRemaining: null,
        officialQuotaTotal: null,
        subscriptionQuotaRemaining: null,
        subscriptionQuotaTotal: null,
        giftQuotaRemaining: null,
        giftQuotaTotal: null,
        unlockedModels: [],
        lockedModels: [],
        subscription: isCreativeVipTier(subscriptionTier) ? "vip" : "free",
        subscriptionDetectedAt: params.platform === "dola" ? nowMs / 1000 : 0,
        pointCostHistory: [],
      };
      this.accounts.push(record);
      await this.saveAccountsLocked();
      this.notifyWaiters();
      return this.toPublic(record);
    });
  }

  async addAccountsFromRaw(params: {
    platform: DoubaoPlatform;
    rawCookies: string;
    label?: string;
    notes?: string;
    proxy?: unknown;
    batch?: boolean;
    localStorage?: Record<string, string>;
  }) {
    const raw = params.rawCookies.trim();
    if (!raw) throw Object.assign(new Error("请输入 Cookie 内容"), { status: 400 });
    const proxy = normalizeProxy(params.proxy);

    if (params.batch) {
      const rows = parseBatchCookieLines(raw);
      if (!rows.length) throw Object.assign(new Error("未解析出有效的 Cookie 行，请检查格式"), { status: 400 });
      const added: DoubaoPublicAccount[] = [];
      const failed: Array<{ line: number; reason: string }> = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        if (!hasEssentialDoubaoCookie(params.platform, row.cookies)) {
          failed.push({ line: i + 1, reason: "缺少 sessionid / sid_guard 会话字段" });
          continue;
        }
        const created = await this.addAccount({
          platform: params.platform,
          label: row.label || (params.label ? `${params.label} #${i + 1}` : undefined),
          cookies: row.cookies,
          cookiesExp: row.cookiesExp,
          notes: params.notes,
          proxy,
          health: "unknown",
        });
        added.push(created);
      }
      return { added, failed };
    }

    const sanitizedStorage: Record<string, string> = {};
    if (params.localStorage && typeof params.localStorage === "object") {
      for (const [k, v] of Object.entries(params.localStorage)) {
        if (k && typeof v === "string" && v) sanitizedStorage[k] = v;
      }
    }

    const parsed = parseCookieInput(raw);
    const created = await this.addAccount({
      platform: params.platform,
      label: params.label,
      cookies: parsed.cookies,
      cookiesExp: parsed.cookiesExp,
      localStorage: sanitizedStorage,
      notes: params.notes,
      proxy,
      health: "unknown",
    });
    return { added: [created], failed: [] };
  }

  async updateAccount(
    id: string,
    patch: {
      label?: string;
      loginAccount?: string;
      nickname?: string;
      avatar?: string;
      avatarSource?: string;
      enabled?: boolean;
      notes?: string;
      weight?: number;
      rawCookies?: string;
      localStorage?: Record<string, string>;
      proxy?: unknown;
      clearProxy?: boolean;
      keepProxyPassword?: boolean;
      subscription?: DoubaoSubscription;
      profileStatus?: AccountReadStatus;
      profileNotice?: string;
    },
  ): Promise<DoubaoPublicAccount> {
    await this.ensureLoaded();
    return this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) throw Object.assign(new Error("未找到指定豆包/Dola 账号"), { status: 404 });

      if (typeof patch.label === "string" && patch.label.trim()) account.label = patch.label.trim();
      if (typeof patch.loginAccount === "string" && patch.loginAccount.trim()) account.loginAccount = patch.loginAccount.trim();
      if (typeof patch.nickname === "string") {
        const nextNick = cleanNickname(patch.nickname);
        if (nextNick) account.nickname = nextNick;
      }
      if (patch.profileStatus !== undefined) {
        account.profileStatus = patch.profileStatus;
        account.profileCheckedAt = Date.now() / 1000;
        account.lastCheckedAt = account.profileCheckedAt;
      }
      if (typeof patch.profileNotice === "string") {
        account.profileNotice = patch.profileNotice.trim().slice(0, 300) || undefined;
      }
      if (typeof patch.avatar === "string") {
        const nextAvatar = patch.avatar.trim();
        if (/^https:\/\//i.test(nextAvatar) || /^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(nextAvatar)) {
          account.avatar = nextAvatar.slice(0, 1_500_000);
        }
      }
      if (typeof patch.avatarSource === "string" && /^https:\/\//i.test(patch.avatarSource.trim())) {
        account.avatarSource = patch.avatarSource.trim().slice(0, 2048);
      }
      if (typeof patch.enabled === "boolean") account.enabled = patch.enabled;
      if (typeof patch.notes === "string") account.notes = patch.notes.trim();
      if (patch.subscription === "free" || patch.subscription === "vip") {
        if (account.platform === "dola") {
          account.subscriptionTier = "dola_free";
          account.subscription = "free";
          account.subscriptionLabel = getSubscriptionTierLabel("dola_free");
        } else {
          account.subscriptionTier = patch.subscription === "vip" ? (isCreativeVipTier(account.subscriptionTier) ? account.subscriptionTier : "std") : "free";
          account.subscription = isCreativeVipTier(account.subscriptionTier) ? "vip" : "free";
          account.subscriptionLabel = getSubscriptionTierLabel(account.subscriptionTier);
        }
        account.subscriptionDetectedAt = Date.now() / 1000;
        this.recomputePoolTier(account, "image");
        this.recomputePoolTier(account, "video");
      }
      if (typeof patch.weight === "number" && Number.isFinite(patch.weight) && patch.weight > 0) {
        account.weight = Math.min(20, Math.floor(patch.weight));
      }

      if (patch.clearProxy) {
        account.proxy = null;
      } else if (patch.proxy !== undefined) {
        const nextProxy = normalizeProxy(patch.proxy);
        if (nextProxy && patch.keepProxyPassword && !nextProxy.password && account.proxy?.password) {
          nextProxy.password = account.proxy.password;
        }
        account.proxy = nextProxy;
      }

      if (patch.localStorage && typeof patch.localStorage === "object") {
        for (const [k, v] of Object.entries(patch.localStorage)) {
          if (k && typeof v === "string" && v) account.localStorage[k] = v;
        }
      }

      if (typeof patch.rawCookies === "string" && patch.rawCookies.trim()) {
        const parsed = parseCookieInput(patch.rawCookies);
        if (!hasEssentialDoubaoCookie(account.platform, parsed.cookies)) {
          throw Object.assign(new Error("更新的 Cookie 缺少核心会话字段（sessionid / sid_guard）"), { status: 400 });
        }
        account.cookies = parsed.cookies;
        account.cookiesExp = parsed.cookiesExp;
        account.health = "unknown";
        account.cooldownUntil = null;
        account.consecutiveFailures = 0;
        account.lastError = "";
      }

      await this.saveAccountsLocked();
      this.notifyWaiters();
      return this.toPublic(account);
    });
  }

  async syncSessionData(
    id: string,
    data: {
      cookies?: Record<string, string>;
      cookiesExp?: Record<string, number>;
      localStorage?: Record<string, string>;
      replaceAll?: boolean;
      markHealthy?: boolean;
    },
  ): Promise<DoubaoPublicAccount | null> {
    await this.ensureLoaded();
    return this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return null;
      if (data.cookies && Object.keys(data.cookies).length > 0) {
        if (data.replaceAll) account.cookies = { ...data.cookies };
        else Object.assign(account.cookies, data.cookies);
      }
      if (data.cookiesExp) {
        for (const [k, v] of Object.entries(data.cookiesExp)) {
          if (Number.isFinite(v) && v > 0) account.cookiesExp[k] = v;
        }
      }
      if (data.localStorage) {
        for (const [k, v] of Object.entries(data.localStorage)) {
          if (k && typeof v === "string" && v) account.localStorage[k] = v;
        }
      }
      if (data.markHealthy) {
        account.health = account.platform === "doubao" && account.officialQuotaRemaining !== null && account.officialQuotaRemaining <= 0 ? "quota_exhausted" : "healthy";
        account.cooldownUntil = null;
        account.consecutiveFailures = 0;
        account.lastError = "";
        account.lastCheckedAt = Date.now() / 1000;
        account.lastOkAt = Date.now() / 1000;
      }
      await this.saveAccountsLocked();
      this.notifyWaiters();
      return this.toPublic(account);
    });
  }

  /** 仅标记账号会话健康（用于「重新校验」/ 登录检测），绝不洗白 imagePool / videoPool 的 B/C 等级。 */
  async markSessionHealthy(id: string): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      this.refreshAccountState(account);
      const nowSec = Date.now() / 1000;
      account.health = account.platform === "doubao" && account.officialQuotaRemaining !== null && account.officialQuotaRemaining <= 0 ? "quota_exhausted" : "healthy";
      account.cooldownUntil = null;
      account.consecutiveFailures = 0;
      account.lastError = "";
      account.lastCheckedAt = nowSec;
      account.lastOkAt = nowSec;
      await this.saveAccountsLocked();
      this.notifyWaiters();
    });
  }

  async markOk(id: string, options: { incrementCalls?: boolean; poolKind?: DoubaoPoolKind; points?: number } = {}): Promise<void> {
    if (options.poolKind) {
      await this.recordPoolUsage(id, options.poolKind, options.points ?? 1);
      return;
    }
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      this.refreshAccountState(account);
      const nowSec = Date.now() / 1000;
      account.health = account.platform === "doubao" && account.officialQuotaRemaining !== null && account.officialQuotaRemaining <= 0 ? "quota_exhausted" : "healthy";
      account.cooldownUntil = null;
      account.consecutiveFailures = 0;
      account.lastError = "";
      account.lastCheckedAt = nowSec;
      account.lastOkAt = nowSec;
      if (options.incrementCalls) {
        account.dailyUsed += 1;
        account.totalCalls += 1;
      }
      await this.saveAccountsLocked();
      this.notifyWaiters();
    });
  }

  /** 记录一次成功生图/生视频消耗点数，并按对应池子阈值动态计算 A → B。 */
  async recordPoolUsage(id: string, kind: DoubaoPoolKind, points: number): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      this.refreshAccountState(account);
      const nowSec = Date.now() / 1000;
      account.health = account.platform === "doubao" && account.officialQuotaRemaining !== null && account.officialQuotaRemaining <= 0 ? "quota_exhausted" : "healthy";
      account.cooldownUntil = null;
      account.consecutiveFailures = 0;
      account.lastError = "";
      account.lastCheckedAt = nowSec;
      account.lastOkAt = nowSec;

      const pool = kind === "image" ? account.imagePool : account.videoPool;
      pool.usedCount += 1;
      pool.usedPoints = Math.round((pool.usedPoints + Math.max(0, points)) * 100) / 100;
      account.dailyUsed += 1;
      account.totalCalls += 1;
      this.recomputePoolTier(account, kind);

      await this.saveAccountsLocked();
      this.notifyWaiters();
    });
  }

  /** 返回同一模型和参数最近的官方观察平均值，供无法读取官方余额时估算。 */
  async getObservedPointCost(
    id: string,
    kind: DoubaoPoolKind,
    model: string | undefined,
    durationSec?: number,
    resolution?: string,
  ): Promise<number | null> {
    await this.ensureLoaded();
    const account = this.accounts.find(item => item.id === id);
    if (!account) return null;
    const key = doubaoPointCostKey(kind, model, durationSec, resolution);
    const samples = account.pointCostHistory
      .filter(item => item.source === "official_balance_delta")
      .filter(item => doubaoPointCostKey(item.kind, item.model, item.durationSec, item.resolution) === key)
      .slice(-8);
    if (!samples.length) return null;
    const average = samples.reduce((sum, item) => sum + item.points, 0) / samples.length;
    return Number.isFinite(average) && average > 0 ? Math.round(average * 100) / 100 : null;
  }

  /** 保存一次真实余额差值或估算值，作为后续同模型同参数的本地历史。 */
  async recordPointCostObservation(
    id: string,
    observation: Omit<DoubaoPointCostObservation, "observedAt"> & { observedAt?: number },
  ): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      const points = Number(observation.points);
      if (!Number.isFinite(points) || points <= 0) return;
      account.pointCostHistory.push({
        kind: observation.kind,
        model: observation.model.slice(0, 160),
        ...(observation.durationSec !== undefined ? { durationSec: Math.max(1, Number(observation.durationSec)) } : {}),
        ...(observation.resolution ? { resolution: observation.resolution.slice(0, 32) } : {}),
        ...(observation.ratio ? { ratio: observation.ratio.slice(0, 16) } : {}),
        ...(observation.platform ? { platform: observation.platform } : {}),
        ...(observation.accountId ? { accountId: observation.accountId } : {}),
        ...(observation.balanceBefore !== undefined && observation.balanceBefore !== null ? { balanceBefore: observation.balanceBefore } : {}),
        ...(observation.balanceAfter !== undefined && observation.balanceAfter !== null ? { balanceAfter: observation.balanceAfter } : {}),
        points: Math.round(points * 100) / 100,
        source: observation.source,
        observedAt: observation.observedAt ?? Date.now(),
      });
      if (account.pointCostHistory.length > 100) account.pointCostHistory.splice(0, account.pointCostHistory.length - 100);
      await this.saveAccountsLocked();
      this.notifyWaiters();
    });
  }

  /** 强制标记指定池子额度耗尽：豆包进入 quota_exhausted（不按日恢复，复查官方余额后自愈），Dola 保持 C 级周期冷却。 */
  async markPoolExhausted(id: string, kind: DoubaoPoolKind, reason: string, model?: string): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      this.refreshAccountState(account);
      const nowMs = Date.now();
      const pool = kind === "image" ? account.imagePool : account.videoPool;
      pool.exhaustedAt = nowMs;
      pool.exhaustedReason = reason.slice(0, 300);
      pool.exhaustedModel = model ?? "";
      account.lastCheckedAt = nowMs / 1000;
      account.lastError = reason.slice(0, 500);
      if (account.platform === "doubao") {
        account.health = "quota_exhausted";
      } else {
        pool.tier = "C";
        if (account.health === "quota_exhausted") account.health = "healthy";
      }
      await this.saveAccountsLocked();
      this.notifyWaiters();
    });
  }

  /** 记录某个模型在该账号上被官方锁定（需要开通订阅），仅排除该模型，不降为 C 级。 */
  async markModelLocked(id: string, model: string): Promise<void> {
    const key = normalizeDoubaoModelKey(model);
    if (!key) return;
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      if (!account.lockedModels.includes(key)) {
        account.lockedModels.push(key);
        await this.saveAccountsLocked();
        this.notifyWaiters();
      }
    });
  }

  async markFailure(
    id: string,
    kind: DoubaoFailureKind,
    message: string,
    options: { pool?: DoubaoPoolKind; model?: string } = {},
  ): Promise<void> {
    if (kind === "quota") {
      await this.markPoolExhausted(id, options.pool ?? "video", message, options.model);
      return;
    }
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      const nowMs = Date.now();
      account.lastError = message.slice(0, 500);
      account.lastCheckedAt = nowMs / 1000;

      if (kind === "subscription_required") {
        const key = normalizeDoubaoModelKey(options.model);
        if (key && !account.lockedModels.includes(key)) {
          account.lockedModels.push(key);
        }
        await this.saveAccountsLocked();
        this.notifyWaiters();
        return;
      }

      account.consecutiveFailures += 1;
      switch (kind) {
        case "captcha":
          account.health = "captcha";
          account.cooldownUntil = nowMs + captchaRearmMs;
          break;
        case "logged_out":
          account.health = "logged_out";
          account.cooldownUntil = null;
          break;
        default: {
          const backoff = Math.min(maxCooldownMs, baseCooldownMs * 2 ** (account.consecutiveFailures - 1));
          account.health = "cooling";
          account.cooldownUntil = nowMs + backoff;
          break;
        }
      }
      await this.saveAccountsLocked();
      this.notifyWaiters();
    });
  }

  /** 人工重置冷却与异常状态，并将指定池子（或全部池子）恢复至 A 级。 */
  async resetAccountQuotaAndCooldown(id: string, kind: "image" | "video" | "all" = "all"): Promise<DoubaoPublicAccount> {
    await this.ensureLoaded();
    return this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) throw Object.assign(new Error("未找到指定豆包/Dola 账号"), { status: 404 });
      account.health = hasEssentialDoubaoCookie(account.platform, account.cookies) ? "healthy" : "logged_out";
      account.cooldownUntil = null;
      account.consecutiveFailures = 0;
      account.lastError = "";
      account.lockedModels = [];
      account.imagePool = createEmptyQuotaPool();
      account.videoPool = createEmptyQuotaPool();
      account.officialQuotaRemaining = null;
      await this.saveAccountsLocked();
      this.notifyWaiters();
      return this.toPublic(account);
    });
  }

  async clearCooldown(id: string, kind: "image" | "video" | "all" = "all"): Promise<DoubaoPublicAccount> {
    return this.resetAccountQuotaAndCooldown(id, kind);
  }

  async deleteAccount(id: string): Promise<boolean> {
    await this.ensureLoaded();
    if (this.busyIds.has(id)) {
      throw Object.assign(new Error("该账号当前正在执行生成任务，请稍后再删除"), { status: 409 });
    }
    return this.serialize(async () => {
      const idx = this.accounts.findIndex(item => item.id === id);
      if (idx === -1) return false;
      this.accounts.splice(idx, 1);
      await this.saveAccountsLocked();
      await rm(getDoubaoProfileDir(id), { recursive: true, force: true }).catch(() => {});
      this.notifyWaiters();
      return true;
    });
  }

  /** 自动回写探测到的订阅档位与官方实时额度，并重新评估 A/B 等级（绝不洗白 C 级）。 */
  async updateEntitlement(id: string, info: DoubaoAccountEntitlement): Promise<DoubaoPublicAccount | null> {
    await this.ensureLoaded();
    return this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return null;
      this.refreshAccountState(account);

      const tier: DoubaoSubscriptionTier = account.platform === "dola" ? "dola_free" : info.subscriptionTier;
      account.subscriptionTier = tier;
      account.subscriptionSku = account.platform === "dola" ? "dola_free" : info.subscriptionSku;
      account.subscriptionLabel = info.subscriptionLabel || getSubscriptionTierLabel(tier);
      account.subscription = isCreativeVipTier(tier) ? "vip" : "free";
      account.officialQuotaRemaining = info.officialQuotaRemaining !== null ? info.officialQuotaRemaining : account.officialQuotaRemaining;
      account.officialQuotaTotal = info.officialQuotaTotal !== null ? info.officialQuotaTotal : account.officialQuotaTotal;
      if (info.subscriptionQuotaRemaining !== undefined) account.subscriptionQuotaRemaining = info.subscriptionQuotaRemaining;
      if (info.subscriptionQuotaTotal !== undefined) account.subscriptionQuotaTotal = info.subscriptionQuotaTotal;
      if (info.giftQuotaRemaining !== undefined) account.giftQuotaRemaining = info.giftQuotaRemaining;
      if (info.giftQuotaTotal !== undefined) account.giftQuotaTotal = info.giftQuotaTotal;
      if (account.platform === "doubao") {
        if (account.officialQuotaRemaining !== null && account.officialQuotaRemaining <= 0) {
          if (account.health === "healthy" || account.health === "unknown") account.health = "quota_exhausted";
        } else if (account.officialQuotaRemaining !== null && account.officialQuotaRemaining > 0 && account.health === "quota_exhausted") {
          account.health = "healthy";
          account.lastError = "";
        }
      }
      if (Array.isArray(info.unlockedModels)) {
        account.unlockedModels = [...new Set(info.unlockedModels.filter(Boolean))];
      }
      if (isCreativeVipTier(tier)) {
        account.lockedModels = [];
      }
      account.subscriptionDetectedAt = info.detectedAt ?? Date.now() / 1000;

      // 重新按新档位计算 A/B，但严格保留已处于 C 级的池子
      this.recomputePoolTier(account, "image");
      this.recomputePoolTier(account, "video");

      await this.saveAccountsLocked();
      this.notifyWaiters();
      return this.toPublic(account);
    });
  }

  /** 兼容旧调用：由引擎在页面上识别到订阅信息后回写；保留 C 级不洗白。 */
  async markSubscription(id: string, subscription: DoubaoSubscription, source: "auto" | "manual" = "auto"): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      if (account.platform === "dola") {
        account.subscriptionTier = "dola_free";
        account.subscription = "free";
        account.subscriptionLabel = getSubscriptionTierLabel("dola_free");
        account.subscriptionDetectedAt = Date.now() / 1000;
        await this.saveAccountsLocked();
        return;
      }
      const nextIsVip = subscription === "vip";
      const curIsVip = isCreativeVipTier(account.subscriptionTier);
      if (source === "manual" || curIsVip !== nextIsVip) {
        if (nextIsVip) {
          if (!isCreativeVipTier(account.subscriptionTier)) {
            account.subscriptionTier = "std";
            account.subscriptionLabel = getSubscriptionTierLabel("std");
          }
        } else if (account.subscriptionTier !== "exp_work") {
          account.subscriptionTier = "free";
          account.subscriptionLabel = getSubscriptionTierLabel("free");
        }
        account.subscription = isCreativeVipTier(account.subscriptionTier) ? "vip" : "free";
        account.subscriptionDetectedAt = Date.now() / 1000;
        this.recomputePoolTier(account, "image");
        this.recomputePoolTier(account, "video");
        await this.saveAccountsLocked();
        this.notifyWaiters();
      }
    });
  }

  private isModelLockedOnAccount(account: DoubaoAccountRecord, model?: string): boolean {
    const key = normalizeDoubaoModelKey(model);
    if (!key || !account.lockedModels.length) return false;
    return account.lockedModels.includes(key);
  }

  private isEligibleForPoolIgnoringBusy(account: DoubaoAccountRecord, pool: DoubaoPoolKind): boolean {
    this.refreshAccountState(account);
    if (!account.enabled) return false;
    if (!hasEssentialDoubaoCookie(account.platform, account.cookies)) return false;
    if (account.platform === "doubao" && account.officialQuotaRemaining !== null && account.officialQuotaRemaining <= 0) return false;
    if (account.health !== "healthy" && account.health !== "unknown") return false;
    if (account.platform === "doubao") return true;
    const state = pool === "image" ? account.imagePool : account.videoPool;
    return state.tier !== "C";
  }

  /** 同平台同模型历史官方点数均值，供节点点数估算展示。 */
  async getObservedPointCostForPlatform(
    platform: DoubaoPlatform,
    kind: DoubaoPoolKind,
    model: string | undefined,
    durationSec?: number,
    resolution?: string,
  ): Promise<number | null> {
    await this.ensureLoaded();
    const key = doubaoPointCostKey(kind, model, durationSec, resolution);
    const samples = this.accounts
      .filter(item => item.platform === platform)
      .flatMap(item => item.pointCostHistory)
      .filter(item => item.source === "official_balance_delta")
      .filter(item => doubaoPointCostKey(item.kind, item.model, item.durationSec, item.resolution) === key)
      .slice(-12);
    if (!samples.length) return null;
    const avg = samples.reduce((sum, item) => sum + item.points, 0) / samples.length;
    return Number.isFinite(avg) && avg > 0 ? Math.round(avg * 100) / 100 : null;
  }

  /**
   * 按平台隔离挑号：
   * - 豆包：只从豆包池挑，不按每日免费额度 A/B/C 分级、不优先耗“免费池”，按剩余点数充足度与权重均衡调度。
   * - Dola：保留官方每日/周期免费次数 A/B/C 分级规则。
   */
  pickCandidate(
    excludeIds: Set<string>,
    opts: {
      pool: DoubaoPoolKind;
      platform?: DoubaoPlatform;
      preferredPlatform?: DoubaoPlatform;
      requireVip?: boolean;
      model?: string;
    },
  ): DoubaoAccountRecord | null {
    const eligible = this.accounts.filter(account => {
      if (excludeIds.has(account.id)) return false;
      if (!this.isEligibleForPoolIgnoringBusy(account, opts.pool)) return false;
      if (opts.platform && account.platform !== opts.platform) return false;
      if (opts.requireVip && !isCreativeVipTier(account.subscriptionTier)) return false;
      if (this.isModelLockedOnAccount(account, opts.model)) return false;
      return true;
    });
    if (!eligible.length) return null;

    let chosenGroup = eligible.filter(item => !this.busyIds.has(item.id));
    if (!chosenGroup.length) return null;
    if (opts.platform === "doubao") {
      const scored = chosenGroup.map(item => {
        const remainingFactor = item.officialQuotaRemaining !== null ? 1 + Math.min(1, item.officialQuotaRemaining / 2000) * 0.5 : 1;
        const baseScore = item.weight * remainingFactor;
        return { item, score: baseScore * (0.92 + Math.random() * 0.16) };
      });
      scored.sort((a, b) => b.score - a.score);
      return scored[0]?.item ?? null;
    }

    const getPool = (acc: DoubaoAccountRecord) => (opts.pool === "image" ? acc.imagePool : acc.videoPool);
    const groups: DoubaoAccountRecord[][] = opts.requireVip
      ? [
          eligible.filter(acc => isCreativeVipTier(acc.subscriptionTier) && getPool(acc).tier === "A"),
          eligible.filter(acc => isCreativeVipTier(acc.subscriptionTier) && getPool(acc).tier === "B"),
        ]
      : [
          eligible.filter(acc => isFreeTier(acc.subscriptionTier) && getPool(acc).tier === "A"),
          eligible.filter(acc => isFreeTier(acc.subscriptionTier) && getPool(acc).tier === "B"),
          eligible.filter(acc => isCreativeVipTier(acc.subscriptionTier) && getPool(acc).tier === "A"),
          eligible.filter(acc => isCreativeVipTier(acc.subscriptionTier) && getPool(acc).tier === "B"),
        ];
    const topGroup = groups.find(group => group.length > 0);
    if (!topGroup || !topGroup.length) return null;
    chosenGroup = topGroup.filter(item => !this.busyIds.has(item.id));
    if (!chosenGroup.length) return null;

    const scored = chosenGroup.map(item => {
      const thresholds = getTierThresholds(item.subscriptionTier);
      const limit = opts.pool === "image" ? thresholds.image : thresholds.video;
      const poolState = getPool(item);
      const usageRatio = Math.max(
        limit.points > 0 ? poolState.usedPoints / limit.points : 0,
        limit.count > 0 ? poolState.usedCount / limit.count : 0,
      );
      return { item, score: (Math.max(1, item.weight) / (1 + usageRatio * 2)) * (0.9 + Math.random() * 0.2) };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored[0]?.item ?? null;
  }

  async acquireForTask(
    excludeIds: Set<string>,
    signal?: AbortSignal,
    options: {
      pool?: DoubaoPoolKind;
      platform?: DoubaoPlatform;
      requireVip?: boolean;
      model?: string;
      // 续取已生成结果时只占用原账号，不检查剩余生图点数。
      resultAccountId?: string;
    } = {},
  ): Promise<{ account: DoubaoAccountRecord; release: () => void }> {
    await this.ensureLoaded();
    const pool: DoubaoPoolKind = options.pool ?? "video";
    // 豆包与 Dola 严格隔离：调用方必须指定平台（默认豆包），绝不跨池借号。
    const platform: DoubaoPlatform = options.platform ?? "doubao";
    const requireVip = Boolean(options.requireVip);
    const model = options.model;
    const platformName = platform === "dola" ? "Dola" : "豆包";
    const poolName = pool === "image" ? "图片" : "视频";
    const settingsMenuLabel = platform === "dola" ? "Dola 账号" : "豆包账号";

    const enabledAccounts = this.accounts.filter(item =>
      item.enabled
      && hasEssentialDoubaoCookie(item.platform, item.cookies)
      && item.platform === platform
      && (!requireVip || isCreativeVipTier(item.subscriptionTier)),
    );
    if (!enabledAccounts.length) {
      if (requireVip) {
        throw new Error(
          `该模型需要已开通豆包付费订阅（标准/加强/高级套餐）的账号，当前没有可用的付费豆包账号。请在「设置 → ${settingsMenuLabel}」登录付费豆包账号并点击「重新识别」后重试。`,
        );
      }
      throw new Error(`没有可用的${platformName}账号。请在「设置 → ${settingsMenuLabel}」登录或导入${platformName}账号后重试。`);
    }

    while (true) {
      signal?.throwIfAborted();
      const maxSlots = Math.max(1, this.config.concurrency);
      if ((this.activeSlotsByPlatform[platform] ?? 0) < maxSlots) {
        const original = options.resultAccountId
          ? this.accounts.find(item => item.id === options.resultAccountId && item.platform === platform)
          : undefined;
        if (options.resultAccountId && (!original?.enabled || !hasEssentialDoubaoCookie(platform, original.cookies))) {
          throw new Error("原生成账号已停用或登录失效，请恢复原账号后查看图片，未重复提交");
        }
        if (original && this.busyIds.has(original.id)) {
          await this.waitForWake(signal);
          continue;
        }
        const picked = original ?? this.pickCandidate(excludeIds, {
          pool,
          platform,
          requireVip,
          model,
        });
        if (picked) {
          this.busyIds.add(picked.id);
          this.activeSlotsByPlatform[platform] = (this.activeSlotsByPlatform[platform] ?? 0) + 1;
          const snapshot = structuredClone(picked);
          let released = false;
          return {
            account: snapshot,
            release: () => {
              if (released) return;
              released = true;
              this.busyIds.delete(snapshot.id);
              this.activeSlotsByPlatform[platform] = Math.max(0, (this.activeSlotsByPlatform[platform] ?? 1) - 1);
              this.notifyWaiters();
            },
          };
        }

        const anyBusyMatching = this.accounts.some(item =>
          item.enabled
          && hasEssentialDoubaoCookie(item.platform, item.cookies)
          && item.platform === platform
          && (!requireVip || isCreativeVipTier(item.subscriptionTier))
          && this.busyIds.has(item.id),
        );
        if (anyBusyMatching) {
          await this.waitForWake(signal);
          continue;
        }

        const candidates = this.accounts.filter(item =>
          item.enabled
          && item.platform === platform
          && (!requireVip || isCreativeVipTier(item.subscriptionTier)),
        );
        const summary = candidates
          .map(item => {
            const stateLabel = item.platform === "doubao"
              ? (item.health === "quota_exhausted" || (item.officialQuotaRemaining !== null && item.officialQuotaRemaining <= 0)
                  ? `官方点数不足（剩余 ${item.officialQuotaRemaining ?? 0} 点）`
                  : item.health === "logged_out" ? "登录已失效" : item.health === "captcha" ? "需安全验证" : item.health === "cooling" ? "短暂冷却中" : "可继续使用")
              : (((pool === "image" ? item.imagePool.tier : item.videoPool.tier) === "C") ? (pool === "image" ? "图片免费额度已用完" : "视频免费额度已用完") : item.health === "healthy" ? "可继续使用" : "暂不可用");
            return `${item.label}（${stateLabel}）`;
          })
          .join("、");

        // 无账号正被忙碌占用但暂时都不可选：若为冷却状态短暂退避后重试，若为点数耗尽/全部额度用尽则明确报错（豆包绝不提示次日免费恢复）。
        const anyCooling = candidates.some(item => item.health === "cooling" && !excludeIds.has(item.id));
        if (anyCooling) {
          await this.waitForWake(signal);
          await new Promise(resolve => setTimeout(resolve, 2000));
          continue;
        }
        if (excludeIds.size > 0 && excludeIds.size < candidates.length) {
          excludeIds.clear();
          await new Promise(resolve => setTimeout(resolve, 2000));
          continue;
        }
        if (platform === "doubao") {
          throw new Error(
            `豆包${poolName}点数不足（${summary || "无可用豆包账号"}）。豆包生图/生视频/音乐均消耗官方额度点数，请前往豆包官网充值点数或购买创作额度包后重试。`,
          );
        }
        const dolaAllLoggedOut = candidates.length > 0 && candidates.every((item) => item.health === "logged_out");
        const dolaAllCaptcha = candidates.length > 0 && candidates.every((item) => item.health === "captcha");
        if (dolaAllLoggedOut) {
          throw new Error(`Dola 登录已失效，无法执行${poolName}任务，请在「设置 → Dola 账号」重新登录后重试。`);
        }
        if (dolaAllCaptcha) {
          throw new Error(`Dola 账号需要安全验证，无法执行${poolName}任务，请在「设置 → Dola 账号」完成安全验证后重试。`);
        }
        throw new Error(
          `Dola ${poolName}免费次数已用完（今日免费次数或近 7 天免费额度已耗尽）。`,
        );
      }

      await this.waitForWake(signal);
    }
  }
}

export const doubaoStore = new DoubaoAccountStore();
