import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { existsSync, mkdir, readFile, rm, writeAtomic } from "@super-agent-tv/file";
import conf from "@/utils/conf";
import { parseBatchCookieLines, parseCookieInput, publicLoginAccount } from "@/utils/muse/accountStore";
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
const maxCooldownMs = 10 * 60 * 1000;

const failureMessages = {
  rate_limit: "平台限流，账号正在冷却，请稍后重试。",
  transient: "生成任务暂时无法完成，请稍后重试。",
  quota: "今日额度已耗尽，请明天再试。",
  captcha: "安全验证失败，请在平台完成人机验证后重试。",
  logged_out: "登录失效，请在设置中重新登录。",
  subscription_required: "当前账号没有该模型的使用权限，请检查订阅或选择其他模型。",
  cooling: "服务暂时不可用，账号正在临时冷却，请稍后重试。",
  noAccount: "没有可用于目标平台的账号，请在设置中添加账号。",
  disabled: "目标平台的账号均已停用，请在设置中启用账号。",
} satisfies Record<DoubaoFailureKind | "cooling" | "noAccount" | "disabled", string>;

export class DoubaoAccountError extends Error {
  readonly code = "MEDIA_TASK_FAILED";

  constructor(readonly step: keyof typeof failureMessages, pool: DoubaoPoolKind) {
    super(step === "quota" ? `今日${pool === "image" ? "图片" : "视频"}额度已耗尽，请明天再试。` : failureMessages[step]);
  }
}

const defaultConfig: DoubaoConfig = {
  chromiumPath: "",
  concurrency: 6,
  perAccount: 3,
  dolaConcurrency: 2,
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
    exhaustedReason: tier === "C" ? failureMessages.quota : "",
    exhaustedModel: typeof obj.exhaustedModel === "string" ? obj.exhaustedModel : "",
  };
}

function createAccountId(platform: DoubaoPlatform): string {
  return `${platform}_${randomBytes(5).toString("hex")}`;
}

function sanitizeNickname(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/\s+/g, " ").trim().slice(0, 64);
  return cleaned || undefined;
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
  // 本地浏览器和参考图下载的 HTTP 状态不能证明平台账号已失效。
  if (/^(?:CDP HTTP|下载参考图失败 \(HTTP) \d{3}\)?$/i.test(message)) return "transient";
  if (/710022002|710022004|人机验证|安全验证|请完成验证|滑块|captcha|security verification/i.test(message)) return "captcha";
  if (
    /6110601(?:1[6-9]|2\d|3[0-3])|免费(?:次数|数量|额度|体验).{0,8}(?:已)?(?:用完|耗尽|用尽)|今日.{0,12}(?:免费|视频).{0,12}(?:数量|次数|额度).{0,6}(?:用完|耗尽|用尽)|额度不足|额度用完|额度已用完|(?:达到|超过|已达)每日上限|配额已?用完|免费体验套餐不可用于创作|out of credits|(?:usage|daily) limit (?:reached|exceeded)|(?:reached|exceeded) (?:your )?(?:usage|daily) limit/i.test(
      message,
    )
  ) {
    return "quota";
  }
  if (/当前权益不可使用|权益不可使用|开通订阅|订阅畅享|升级套餐|仅限订阅|需要已开通订阅|会员专属|需要开通.{0,8}会员|need_upgrade/i.test(message)) {
    return "subscription_required";
  }
  if (/未登录|(?:登录态?|会话)已?(?:过期|失效)|请先登录|请重新登录|跳转到登录页|\bHTTP 40[13]\b/i.test(message)) return "logged_out";
  if (/访问频繁|请求过于频繁|限流|\bHTTP 429\b|rate\s*limit|too many requests/i.test(message)) return "rate_limit";
  return "transient";
}

class DoubaoAccountStore {
  private loaded = false;
  private accounts: DoubaoAccountRecord[] = [];
  private config: DoubaoConfig = { ...defaultConfig };
  private busyIds = new Map<string, number>();

  private limit(account: DoubaoAccountRecord) {
    return Math.min(this.config.concurrency, account.platform === "dola" ? this.config.dolaConcurrency : this.config.perAccount);
  }

  private hasRoom(account: DoubaoAccountRecord) {
    return (this.busyIds.get(account.id) ?? 0) < this.limit(account);
  }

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
        } catch {
          throw new Error("豆包 / Dola 账号配置读取失败，请检查配置文件。");
        }
      }

      const configPath = getConfigPath();
      if (existsSync(configPath)) {
        try {
          const text = await readFile(configPath, "utf8");
          this.config = this.sanitizeConfig(JSON.parse(text) as Partial<DoubaoConfig>);
        } catch {
          console.warn("[Doubao] 运行配置读取失败，使用默认配置");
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

    // 旧记录可能保存过平台原文，恢复时只保留固定分类。
    let lastError = "";
    if (rawHealth === "logged_out" || rawHealth === "captcha") lastError = failureMessages[rawHealth];
    else if (rawHealth === "quota_exhausted") lastError = failureMessages.quota;
    else if (typeof raw.lastError === "string" && raw.lastError) {
      lastError = Object.values(failureMessages).find(text => text === raw.lastError) ?? failureMessages[classifyDoubaoFailure(raw.lastError)];
    }
    const hasPersistedPools = Boolean(raw.imagePool || raw.videoPool);
    const imagePool = hydrateQuotaPool(raw.imagePool);
    const videoPool = hydrateQuotaPool(raw.videoPool);

    let health = rawHealth;
    if (rawHealth === "quota_exhausted") {
      health = hasEssentialDoubaoCookie(platform, cookies) ? "healthy" : "logged_out";
      if (!hasPersistedPools) {
        imagePool.tier = "C";
        imagePool.exhaustedAt = nowMs;
        imagePool.exhaustedReason = failureMessages.quota;
        videoPool.tier = "C";
        videoPool.exhaustedAt = nowMs;
        videoPool.exhaustedReason = failureMessages.quota;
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
      loginAccount: typeof raw.loginAccount === "string" ? raw.loginAccount.trim() || undefined : undefined,
      nickname: sanitizeNickname(raw.nickname),
      platform,
      cookies,
      cookiesExp,
      localStorage,
      enabled: raw.enabled !== false,
      health,
      weight: Number.isFinite(Number(raw.weight)) && Number(raw.weight) > 0 ? Math.min(20, Math.floor(Number(raw.weight))) : 1,
      cooldownUntil: Number.isFinite(Number(raw.cooldownUntil)) && Number(raw.cooldownUntil) > 0 ? Number(raw.cooldownUntil) : null,
      dailyUsed: Math.max(0, Number(raw.dailyUsed) || 0),
      usageIds: Array.isArray(raw.usageIds) ? raw.usageIds.filter(id => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id)) : [],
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
      subscriptionLabel: getSubscriptionTierLabel(subscriptionTier),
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
      perAccount: clamp(raw.perAccount, 1, 4, defaultConfig.perAccount),
      dolaConcurrency: clamp(raw.dolaConcurrency, 1, 4, defaultConfig.dolaConcurrency),
      concurrency: clamp(raw.concurrency, 1, 16, defaultConfig.concurrency),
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
      account.usageIds = [];
      account.dailyResetAt = nextBeijingMidnight(nowMs);
      account.imagePool = createEmptyQuotaPool();
      account.videoPool = createEmptyQuotaPool();
      account.lockedModels = [];
      if (account.lastError === failureMessages.quota || account.lastError === failureMessages.subscription_required) {
        account.lastError = "";
      }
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
    // 需要平台验证的账号只在实际验证成功后恢复。
    return changed;
  }

  private isAvailableInternal(account: DoubaoAccountRecord): boolean {
    this.refreshAccountState(account);
    if (!account.enabled) return false;
    if (!hasEssentialDoubaoCookie(account.platform, account.cookies)) return false;
    if (!this.hasRoom(account)) return false;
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
      loginAccount: publicLoginAccount(account),
      nickname: account.nickname,
      platform: account.platform,
      enabled: account.enabled,
      health: account.health,
      available: this.isAvailableInternal(account) && anyPoolUsable,
      busy: this.busyIds.has(account.id),
      activeTasks: this.busyIds.get(account.id) ?? 0,
      taskLimit: this.limit(account),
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
      subscriptionLabel: getSubscriptionTierLabel(account.subscriptionTier),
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
            || !publicLoginAccount(item)
            || !item.nickname
            || (item.platform === "doubao" && (
              !item.subscriptionSku
              || item.subscriptionTier === "exp_work"
              || nowSec - item.subscriptionDetectedAt > 1800
              || item.officialQuotaRemaining === null
            ))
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
    loginAccount?: string;
    nickname?: string;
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
        nickname: sanitizeNickname(params.nickname),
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
    loginAccount?: string;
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
      loginAccount: params.loginAccount,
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

      if (typeof patch.loginAccount === "string" && patch.loginAccount.trim() !== publicLoginAccount(account)) {
        account.loginAccount = patch.loginAccount.trim() || undefined;
      }
      if (typeof patch.nickname === "string") {
        account.nickname = sanitizeNickname(patch.nickname);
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

  private recordSuccess(account: DoubaoAccountRecord): void {
    this.refreshAccountState(account);
    const nowSec = Date.now() / 1000;
    account.lastCheckedAt = nowSec;
    account.lastOkAt = nowSec;
    // 较早提交的任务完成时，只计用量，不覆盖并发任务刚写入的限制。
    if (account.health !== "unknown" && account.health !== "healthy") return;
    account.health = "healthy";
    account.consecutiveFailures = 0;
    if (account.imagePool.tier !== "C" && account.videoPool.tier !== "C" && !account.lockedModels.length) {
      account.lastError = "";
    }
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
      this.recordSuccess(account);
      if (options.incrementCalls) {
        account.dailyUsed += 1;
        account.totalCalls += 1;
      }
      await this.saveAccountsLocked();
      this.notifyWaiters();
    });
  }

  /** 记录一次成功生图/生视频消耗点数，并按对应池子阈值动态计算 A → B。 */
  async recordPoolUsage(id: string, kind: DoubaoPoolKind, points: number, usage?: { id: string; createdAt: number }): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      // 回执复查只补记本日有唯一编号的消耗，旧任务不能挤占今天的额度。
      this.refreshAccountState(account);
      if (usage && (nextBeijingMidnight(usage.createdAt) !== account.dailyResetAt || account.usageIds?.includes(usage.id))) return;
      const previous = structuredClone(account);
      if (usage) (account.usageIds ??= []).push(usage.id);
      this.recordSuccess(account);

      const pool = kind === "image" ? account.imagePool : account.videoPool;
      pool.usedCount += 1;
      pool.usedPoints = Math.round((pool.usedPoints + Math.max(0, points)) * 100) / 100;
      account.dailyUsed += 1;
      account.totalCalls += 1;
      this.recomputePoolTier(account, kind);
      try { await this.saveAccountsLocked(); }
      catch (error) { Object.assign(account, previous); throw error; }
      this.notifyWaiters();
    });
  }

  /** 强制将指定池子（imagePool 或 videoPool）降为 C 级，不影响另一池子，不计入连续故障，不触发全局失效。 */
  async markPoolExhausted(id: string, kind: DoubaoPoolKind, _reason: string, model?: string): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      this.refreshAccountState(account);
      const nowMs = Date.now();
      const pool = kind === "image" ? account.imagePool : account.videoPool;
      pool.tier = "C";
      pool.exhaustedAt = nowMs;
      pool.exhaustedReason = failureMessages.quota;
      pool.exhaustedModel = model ?? "";
      account.lastCheckedAt = nowMs / 1000;
      if (account.health === "unknown" || account.health === "healthy") account.lastError = failureMessages.quota;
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
      this.refreshAccountState(account);
      if (account.lockedModels.includes(key)) return;
      account.lockedModels.push(key);
      account.lastCheckedAt = Date.now() / 1000;
      if (account.health === "unknown" || account.health === "healthy") account.lastError = failureMessages.subscription_required;
      await this.saveAccountsLocked();
      this.notifyWaiters();
    });
  }

  async markFailure(
    id: string,
    kind: DoubaoFailureKind,
    _message: string,
    options: { pool?: DoubaoPoolKind; model?: string } = {},
  ): Promise<void> {
    if (kind === "quota") {
      if (options.pool) await this.markPoolExhausted(id, options.pool, failureMessages.quota, options.model);
      return;
    }
    if (kind === "subscription_required") return this.markModelLocked(id, options.model ?? "");
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      const nowMs = Date.now();
      this.refreshAccountState(account, nowMs);
      // 并发回报按限制强度合并，不能把失效或验证降为一次临时冷却。
      if (account.health === "logged_out") return;
      if (account.health === "captcha" && kind !== "logged_out" && kind !== "captcha") return;
      if (account.health === "cooling" && kind === "transient") return;
      account.lastError = failureMessages[kind];
      account.lastCheckedAt = nowMs / 1000;
      account.consecutiveFailures += 1;
      switch (kind) {
        case "captcha":
          account.health = "captcha";
          account.cooldownUntil = null;
          break;
        case "logged_out":
          account.health = "logged_out";
          account.cooldownUntil = null;
          break;
        default: {
          const backoff = Math.min(maxCooldownMs, baseCooldownMs * 2 ** (account.consecutiveFailures - 1));
          account.health = "cooling";
          account.cooldownUntil = Math.max(account.cooldownUntil ?? 0, nowMs + backoff);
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
    return this.serialize(async () => {
      if (this.busyIds.has(id)) {
        throw Object.assign(new Error("该账号当前正在执行生成任务，请稍后再删除"), { status: 409 });
      }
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

      if (info.detectedAt !== undefined && info.detectedAt < account.subscriptionDetectedAt) return this.toPublic(account);
      const tier: DoubaoSubscriptionTier = account.platform === "dola" ? "dola_free" : info.subscriptionTier;
      account.subscriptionTier = tier;
      account.subscriptionSku = account.platform === "dola" ? "dola_free" : info.subscriptionSku;
      account.subscriptionLabel = getSubscriptionTierLabel(tier);
      account.subscription = isCreativeVipTier(tier) ? "vip" : "free";
      account.officialQuotaRemaining = info.officialQuotaRemaining;
      account.officialQuotaTotal = info.officialQuotaTotal;
      if (Array.isArray(info.unlockedModels)) {
        account.unlockedModels = [...new Set(info.unlockedModels.filter(Boolean))];
        // 并发任务刷新余额不代表模型已解锁，只采信明确探测到的模型。
        if (isCreativeVipTier(tier)) {
          const unlocked = new Set(account.unlockedModels.map(normalizeDoubaoModelKey));
          account.lockedModels = account.lockedModels.filter(key => !unlocked.has(key));
        }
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

  /**
   * 严格按分级梯队挑号：
   * - VIP 专属模型：付费号 A → 付费号 B
   * - 免费可用模型：免费号 A → 免费号 B → 付费号 A → 付费号 B
   * - 优先级高的组已满时检查同一权限范围的下一组，免费组均忙时等待，不切换到付费组。
   * - 任何 C 级池子账号当日彻底跳过，绝不考虑。
   */
  pickCandidate(
    excludeIds: Set<string>,
    opts: {
      pool: DoubaoPoolKind;
      platform?: DoubaoPlatform;
      accountId?: string;
      preferredPlatform?: DoubaoPlatform;
      requireVip?: boolean;
      model?: string;
    },
  ): DoubaoAccountRecord | null {
    const { pool, platform, requireVip, model } = opts;
    const getPool = (acc: DoubaoAccountRecord) => (pool === "image" ? acc.imagePool : acc.videoPool);
    const matching = this.accounts.filter(item => (!platform || item.platform === platform) && (!opts.accountId || item.id === opts.accountId));
    if (!matching.length) throw new DoubaoAccountError("noAccount", pool);
    const remaining = matching.filter(item => !excludeIds.has(item.id));
    if (!remaining.length) throw new DoubaoAccountError("transient", pool);
    const enabled = remaining.filter(item => item.enabled);
    if (!enabled.length) throw new DoubaoAccountError("disabled", pool);

    const nowMs = Date.now();
    for (const item of enabled) this.refreshAccountState(item, nowMs);
    const allowed = enabled.filter(item => (!requireVip || isCreativeVipTier(item.subscriptionTier)) && !this.isModelLockedOnAccount(item, model));
    if (!allowed.length) throw new DoubaoAccountError("subscription_required", pool);
    const signedIn = allowed.filter(item => item.health !== "logged_out" && hasEssentialDoubaoCookie(item.platform, item.cookies));
    if (!signedIn.length) throw new DoubaoAccountError("logged_out", pool);
    const verified = signedIn.filter(item => item.health !== "captcha");
    if (!verified.length) throw new DoubaoAccountError("captcha", pool);
    const funded = opts.accountId ? verified : verified.filter(item => item.health !== "quota_exhausted" && getPool(item).tier !== "C");
    if (!funded.length) throw new DoubaoAccountError("quota", pool);
    const ready = funded.filter(item => item.health === "healthy" || item.health === "unknown" || (opts.accountId && item.health === "quota_exhausted"));
    if (!ready.length) {
      const rateLimited = funded.every(item => item.lastError === failureMessages.rate_limit);
      throw new DoubaoAccountError(rateLimited ? "rate_limit" : "cooling", pool);
    }
    const eligible = ready;
    // 只有全局或账号并发已满才进入等待，其他限制无需等待无关任务释放。
    if (this.activeSlots >= this.config.concurrency) return null;

    if (opts.accountId) return eligible.find(item => this.hasRoom(item)) ?? null;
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

    // 同一权限范围优先使用有空位的 A/B 组。免费账号繁忙不能隐式升级到付费账号。
    const start = groups.findIndex(group => group.length > 0);
    if (start < 0) throw new DoubaoAccountError("subscription_required", pool);
    let chosenGroup = groups.slice(start, start < 2 ? 2 : 4).map(group => group.filter(item => this.hasRoom(item))).find(group => group.length);
    if (!chosenGroup) return null;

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
      const load = (this.busyIds.get(a.account.id) ?? 0) - (this.busyIds.get(b.account.id) ?? 0);
      if (load) return load;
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
      accountId?: string;
      onWait?: (used: number, limit: number) => void;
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

    while (true) {
      signal?.throwIfAborted();
      const preferredPlatform = platform ?? (this.config.preferPlatform === "auto" ? undefined : this.config.preferPlatform);
      const picked = this.pickCandidate(excludeIds, { pool, platform, preferredPlatform, requireVip, model, accountId: options.accountId });
      if (picked) {
        const snapshot = structuredClone(picked);
        const id = picked.id;
        this.busyIds.set(id, (this.busyIds.get(id) ?? 0) + 1);
        this.activeSlots += 1;
        let released = false;
        return {
          account: snapshot,
          release: () => {
            if (released) return;
            released = true;
            const remaining = (this.busyIds.get(id) ?? 1) - 1;
            if (remaining > 0) this.busyIds.set(id, remaining);
            else this.busyIds.delete(id);
            this.activeSlots = Math.max(0, this.activeSlots - 1);
            this.notifyWaiters();
          },
        };
      }

      const busy = this.accounts.find(item => (!platform || item.platform === platform) && !excludeIds.has(item.id) && !this.hasRoom(item));
      if (busy) options.onWait?.(this.busyIds.get(busy.id) ?? 0, this.limit(busy));
      else options.onWait?.(this.activeSlots, this.config.concurrency);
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
