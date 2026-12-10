import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { existsSync, mkdir, readFile, rm, writeAtomic } from "@toonflow/file";
import conf from "@/utils/conf";
import { parseBatchCookieLines, parseCookieInput } from "@/utils/muse/accountStore";
import { normalizeProxy, publicProxy } from "@/utils/muse/proxyRelay";
import type { MuseProxyConfig } from "@/utils/muse/types";
import type {
  DoubaoAccountEntitlement,
  DoubaoAccountHealth,
  DoubaoAccountRecord,
  DoubaoConfig,
  DoubaoFailureKind,
  DoubaoPlatform,
  DoubaoPoolKind,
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
    /6110601(?:1[6-9]|2\d|3[0-3])|免费次数已?用完|今日.{0,12}次数已?用完|额度不足|额度用完|额度已用完?|创作额度|每日上限|配额已?用完|免费体验套餐不可用于创作|out of credits|usage limit|daily limit/i.test(
      message,
    )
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
  private activeSlots = 0;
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

    const validTiers: DoubaoSubscriptionTier[] = ["free", "exp_work", "std", "plus", "pro", "dola_free"];
    let subscriptionTier: DoubaoSubscriptionTier;
    if (platform === "dola") {
      subscriptionTier = "dola_free";
    } else if (validTiers.includes(raw.subscriptionTier as DoubaoSubscriptionTier) && raw.subscriptionTier !== "dola_free") {
      subscriptionTier = raw.subscriptionTier as DoubaoSubscriptionTier;
    } else {
      subscriptionTier = raw.subscription === "vip" ? "std" : "free";
    }

    const lastError = typeof raw.lastError === "string" ? raw.lastError : "";
    const hasPersistedPools = Boolean(raw.imagePool || raw.videoPool);
    const imagePool = hydrateQuotaPool(raw.imagePool);
    const videoPool = hydrateQuotaPool(raw.videoPool);

    let health = rawHealth;
    if (rawHealth === "quota_exhausted") {
      health = hasEssentialDoubaoCookie(platform, cookies) ? "healthy" : "logged_out";
      if (!hasPersistedPools) {
        imagePool.tier = "C";
        imagePool.exhaustedAt = nowMs;
        imagePool.exhaustedReason = lastError || "历史额度耗尽状态迁移";
        videoPool.tier = "C";
        videoPool.exhaustedAt = nowMs;
        videoPool.exhaustedReason = lastError || "历史额度耗尽状态迁移";
      }
    }

    const officialQuotaRemaining =
      raw.officialQuotaRemaining !== null && raw.officialQuotaRemaining !== undefined && Number.isFinite(Number(raw.officialQuotaRemaining))
        ? Number(raw.officialQuotaRemaining)
        : null;
    const officialQuotaTotal =
      raw.officialQuotaTotal !== null && raw.officialQuotaTotal !== undefined && Number.isFinite(Number(raw.officialQuotaTotal))
        ? Number(raw.officialQuotaTotal)
        : null;

    const unlockedModels = Array.isArray(raw.unlockedModels)
      ? raw.unlockedModels.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    const lockedModels = Array.isArray(raw.lockedModels)
      ? raw.lockedModels.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];

    const record: DoubaoAccountRecord = {
      id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : createAccountId(platform),
      label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : `${platformMeta(platform).label}账号`,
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
      unlockedModels,
      lockedModels,
      subscription: isCreativeVipTier(subscriptionTier) ? "vip" : "free",
      subscriptionDetectedAt: Number(raw.subscriptionDetectedAt) || 0,
    };

    this.recomputePoolTier(record, "image");
    this.recomputePoolTier(record, "video");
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

  private recomputePoolTier(account: DoubaoAccountRecord, kind: DoubaoPoolKind): boolean {
    const pool = kind === "image" ? account.imagePool : account.videoPool;
    // C 级只能等待次日北京时间 00:00 自动重置或人工手动恢复，绝不因重新计算抬回 A/B
    if (pool.tier === "C") return false;
    const thresholds = getTierThresholds(account.subscriptionTier);
    const limit = kind === "image" ? thresholds.image : thresholds.video;
    const lowBalanceTriggered =
      isCreativeVipTier(account.subscriptionTier)
      && thresholds.lowBalance !== null
      && account.officialQuotaRemaining !== null
      && account.officialQuotaRemaining < thresholds.lowBalance;
    const nextTier: DoubaoQuotaTier =
      pool.usedPoints >= limit.points || pool.usedCount >= limit.count || lowBalanceTriggered ? "B" : "A";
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
      account.imagePool = createEmptyQuotaPool();
      account.videoPool = createEmptyQuotaPool();
      account.lockedModels = [];
      if (account.health === "quota_exhausted") {
        account.health = "healthy";
        account.consecutiveFailures = 0;
        account.lastError = "";
      }
      changed = true;
    }
    if (this.recomputePoolTier(account, "image")) changed = true;
    if (this.recomputePoolTier(account, "video")) changed = true;

    if (account.health === "cooling" && account.cooldownUntil !== null && nowMs >= account.cooldownUntil) {
      account.health = "healthy";
      account.cooldownUntil = null;
      account.lastError = "";
      changed = true;
    }
    if (account.health === "captcha") {
      if (account.cooldownUntil === null) {
        account.cooldownUntil = nowMs + captchaRearmMs;
        changed = true;
      } else if (nowMs >= account.cooldownUntil) {
        account.health = "healthy";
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
    if (this.busyIds.has(account.id)) return false;
    return account.health === "healthy" || account.health === "unknown";
  }

  private isAvailableForPool(account: DoubaoAccountRecord, pool: DoubaoPoolKind): boolean {
    if (!this.isAvailableInternal(account)) return false;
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
      unlockedModels: [...account.unlockedModels],
      subscription: isCreativeVipTier(account.subscriptionTier) ? "vip" : "free",
      subscriptionDetectedAt: account.subscriptionDetectedAt,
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
      if (account.imagePool.tier === "C" || account.videoPool.tier === "C" || account.health === "quota_exhausted") {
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
        unlockedModels: [],
        lockedModels: [],
        subscription: isCreativeVipTier(subscriptionTier) ? "vip" : "free",
        subscriptionDetectedAt: params.platform === "dola" ? nowMs / 1000 : 0,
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
      enabled?: boolean;
      notes?: string;
      weight?: number;
      rawCookies?: string;
      localStorage?: Record<string, string>;
      proxy?: unknown;
      clearProxy?: boolean;
      keepProxyPassword?: boolean;
      subscription?: DoubaoSubscription;
    },
  ): Promise<DoubaoPublicAccount> {
    await this.ensureLoaded();
    return this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) throw Object.assign(new Error("未找到指定豆包/Dola 账号"), { status: 404 });

      if (typeof patch.label === "string" && patch.label.trim()) account.label = patch.label.trim();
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
        account.health = "healthy";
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
      account.health = "healthy";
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
      account.health = "healthy";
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
      account.health = "healthy";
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

  /** 强制将指定池子（imagePool 或 videoPool）降为 C 级，不影响另一池子，不计入连续故障，不触发全局失效。 */
  async markPoolExhausted(id: string, kind: DoubaoPoolKind, reason: string, model?: string): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      this.refreshAccountState(account);
      const nowMs = Date.now();
      const pool = kind === "image" ? account.imagePool : account.videoPool;
      pool.tier = "C";
      pool.exhaustedAt = nowMs;
      pool.exhaustedReason = reason.slice(0, 300);
      pool.exhaustedModel = model ?? "";
      account.lastCheckedAt = nowMs / 1000;
      account.lastError = reason.slice(0, 500);
      if (account.health === "quota_exhausted") {
        account.health = "healthy";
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
      if (kind === "image" || kind === "all") {
        account.imagePool = createEmptyQuotaPool();
      }
      if (kind === "video" || kind === "all") {
        account.videoPool = createEmptyQuotaPool();
      }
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
      account.officialQuotaRemaining = info.officialQuotaRemaining;
      account.officialQuotaTotal = info.officialQuotaTotal;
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
    if (account.health !== "healthy" && account.health !== "unknown") return false;
    const state = pool === "image" ? account.imagePool : account.videoPool;
    return state.tier !== "C";
  }

  /**
   * 严格按分级梯队挑号：
   * - VIP 专属模型：付费号 A → 付费号 B
   * - 免费可用模型：免费号 A → 免费号 B → 付费号 A → 付费号 B
   * - 若最高可用梯队有账号但全部忙碌，返回 null 由调用方排队等待，不向低梯队或付费号降级。
   * - 任何 C 级池子账号当日彻底跳过，绝不考虑。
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

    let chosenGroup = topGroup.filter(item => !this.busyIds.has(item.id));
    if (!chosenGroup.length) return null;

    if (opts.preferredPlatform) {
      const preferred = chosenGroup.filter(item => item.platform === opts.preferredPlatform);
      if (preferred.length) chosenGroup = preferred;
    }

    const scored = chosenGroup.map(item => {
      const thresholds = getTierThresholds(item.subscriptionTier);
      const limit = opts.pool === "image" ? thresholds.image : thresholds.video;
      const poolState = getPool(item);
      const pointRatio = limit.points > 0 ? poolState.usedPoints / limit.points : 0;
      const countRatio = limit.count > 0 ? poolState.usedCount / limit.count : 0;
      const usageRatio = Math.max(pointRatio, countRatio);
      const baseScore = Math.max(1, item.weight) / (1 + usageRatio * 2);
      const jitter = 0.9 + Math.random() * 0.2;
      return {
        account: item,
        baseScore,
        score: baseScore * jitter,
        remaining: item.officialQuotaRemaining ?? -1,
      };
    });

    scored.sort((a, b) => {
      // 同梯队付费账号在基础分接近时优先消耗官方剩余额度更充裕的账号
      if (
        isCreativeVipTier(a.account.subscriptionTier)
        && isCreativeVipTier(b.account.subscriptionTier)
        && Math.abs(a.baseScore - b.baseScore) < 0.05
        && a.remaining !== b.remaining
      ) {
        return b.remaining - a.remaining;
      }
      return b.score - a.score;
    });

    return scored[0]?.account ?? null;
  }

  async acquireForTask(
    excludeIds: Set<string>,
    signal?: AbortSignal,
    options: {
      pool?: DoubaoPoolKind;
      platform?: DoubaoPlatform;
      requireVip?: boolean;
      model?: string;
    } = {},
  ): Promise<{ account: DoubaoAccountRecord; release: () => void }> {
    await this.ensureLoaded();
    const pool: DoubaoPoolKind = options.pool ?? "video";
    const platform = options.platform;
    const requireVip = Boolean(options.requireVip);
    const model = options.model;
    const poolName = pool === "image" ? "图片" : "视频";

    const enabledAccounts = this.accounts.filter(item =>
      item.enabled
      && hasEssentialDoubaoCookie(item.platform, item.cookies)
      && (!platform || item.platform === platform)
      && (!requireVip || isCreativeVipTier(item.subscriptionTier)),
    );
    if (!enabledAccounts.length) {
      if (requireVip) {
        throw new Error(
          "该模型需要已开通豆包付费订阅（标准/加强/高级套餐）的账号，当前账号池里没有可用的付费订阅账号。请在「设置 → 豆包 / Dola 账号」登录付费豆包账号并点击「重新校验」识别档位后重试。",
        );
      }
      if (platform === "dola") {
        throw new Error("没有可用的 Dola 账号。请在「设置 → 豆包 / Dola 账号」登录或导入 Dola 账号后重试。");
      }
      throw new Error(
        platform === "doubao"
          ? "没有可用的豆包账号。请在「设置 → 豆包 / Dola 账号」登录豆包账号后重试。"
          : "未配置可用的豆包 / Dola 账号。请打开「设置 → 豆包 / Dola 账号」完成浏览器登录或导入 Cookie。",
      );
    }

    const preferredPlatform: DoubaoPlatform | undefined = platform
      ?? (this.config.preferPlatform === "doubao" || this.config.preferPlatform === "dola"
        ? this.config.preferPlatform
        : undefined);

    while (true) {
      signal?.throwIfAborted();
      const maxSlots = Math.max(1, this.config.concurrency);
      if (this.activeSlots < maxSlots) {
        const picked = this.pickCandidate(excludeIds, {
          pool,
          platform,
          preferredPlatform,
          requireVip,
          model,
        });
        if (picked) {
          this.busyIds.add(picked.id);
          this.activeSlots += 1;
          const snapshot = structuredClone(picked);
          let released = false;
          return {
            account: snapshot,
            release: () => {
              if (released) return;
              released = true;
              this.busyIds.delete(snapshot.id);
              this.activeSlots = Math.max(0, this.activeSlots - 1);
              this.notifyWaiters();
            },
          };
        }

        // 检查是否还有未被排除且可能即将就绪（仅忙碌且当前池子未降为 C 级）的账号
        const anyBusyWaiting = this.accounts.some(item => {
          return (
            this.isEligibleForPoolIgnoringBusy(item, pool)
            && (!platform || item.platform === platform)
            && (!requireVip || isCreativeVipTier(item.subscriptionTier))
            && !this.isModelLockedOnAccount(item, model)
            && !excludeIds.has(item.id)
            && this.busyIds.has(item.id)
          );
        });
        if (!anyBusyWaiting) {
          const candidates = this.accounts.filter(item => {
            this.refreshAccountState(item);
            return (
              item.enabled
              && (!platform || item.platform === platform)
              && (!requireVip || isCreativeVipTier(item.subscriptionTier))
            );
          });
          const allTierC =
            candidates.length > 0
            && candidates.every(item => (pool === "image" ? item.imagePool : item.videoPool).tier === "C");
          const summary = candidates
            .map(item => {
              const pState = pool === "image" ? item.imagePool : item.videoPool;
              const tierLabel = pState.tier === "C" ? `${poolName}池C级(耗尽)` : `${poolName}池${pState.tier}级`;
              return `${item.label}[${item.subscriptionLabel}/${item.health}/${tierLabel}]`;
            })
            .join("、");
          if (allTierC) {
            throw new Error(
              `所有可用账号的今日${poolName}额度均已耗尽（已降为 C 级），将于次日北京时间 00:00 自动重置回 A 级。当前状态：${summary}`,
            );
          }
          throw new Error(
            `当前没有可用的豆包 / Dola 账号可执行${poolName}任务（${summary || "全部不可用"}），请在「设置 → 豆包 / Dola 账号」检查状态、点击「重新校验」或次日北京时间 00:00 后重试。`,
          );
        }
      }

      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.waiters.indexOf(onWake);
          if (idx !== -1) this.waiters.splice(idx, 1);
          reject(signal?.reason ?? new Error("操作已取消"));
        };
        const onWake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        this.waiters.push(onWake);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}

export const doubaoStore = new DoubaoAccountStore();
