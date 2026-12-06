import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { existsSync, mkdir, readFile, rm, writeAtomic } from "@toonflow/file";
import conf from "@/utils/conf";
import { parseBatchCookieLines, parseCookieInput } from "@/utils/muse/accountStore";
import { normalizeProxy, publicProxy } from "@/utils/muse/proxyRelay";
import type { MuseProxyConfig } from "@/utils/muse/types";
import type {
  DoubaoAccountHealth,
  DoubaoAccountRecord,
  DoubaoConfig,
  DoubaoFailureKind,
  DoubaoPlatform,
  DoubaoPoolStats,
  DoubaoPublicAccount,
  DoubaoSubscription,
} from "./types";
import { isDoubaoVipModel } from "./types";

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

function nextLocalMidnight(nowMs: number): number {
  const date = new Date(nowMs);
  date.setHours(24, 0, 0, 0);
  return date.getTime();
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
  if (/免费次数已?用完|免费体验套餐|不可用于创作|开通订阅|订阅畅享|额度不足|额度用完|创作额度|额度已用|上限|配额|out of credits|usage limit/i.test(message)) return "quota";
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
    const health: DoubaoAccountHealth = validHealth.includes(raw.health as DoubaoAccountHealth)
      ? (raw.health as DoubaoAccountHealth)
      : hasEssentialDoubaoCookie(platform, cookies)
        ? "healthy"
        : "logged_out";

    return {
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
      dailyResetAt: Number(raw.dailyResetAt) > 0 ? Number(raw.dailyResetAt) : nextLocalMidnight(nowMs),
      consecutiveFailures: Math.max(0, Number(raw.consecutiveFailures) || 0),
      totalCalls: Math.max(0, Number(raw.totalCalls) || 0),
      lastOkAt: Number(raw.lastOkAt) || 0,
      lastCheckedAt: Number(raw.lastCheckedAt) || 0,
      lastError: typeof raw.lastError === "string" ? raw.lastError : "",
      createdAt: Number(raw.createdAt) > 0 ? Number(raw.createdAt) : nowMs / 1000,
      notes: typeof raw.notes === "string" ? raw.notes : "",
      proxy,
      subscription: raw.subscription === "vip" ? "vip" : "free",
      subscriptionDetectedAt: Number(raw.subscriptionDetectedAt) || 0,
    };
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

  private refreshAccountState(account: DoubaoAccountRecord): boolean {
    const nowMs = Date.now();
    let changed = false;
    if (nowMs >= account.dailyResetAt) {
      account.dailyUsed = 0;
      account.dailyResetAt = nextLocalMidnight(nowMs);
      if (account.health === "quota_exhausted") {
        account.health = "healthy";
        account.consecutiveFailures = 0;
        account.lastError = "";
      }
      changed = true;
    }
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

  toPublic(account: DoubaoAccountRecord): DoubaoPublicAccount {
    this.refreshAccountState(account);
    const nowMs = Date.now();
    const cooldownRemainingMs = account.cooldownUntil !== null ? Math.max(0, account.cooldownUntil - nowMs) : 0;
    return {
      id: account.id,
      label: account.label,
      platform: account.platform,
      enabled: account.enabled,
      health: account.health,
      available: this.isAvailableInternal(account),
      busy: this.busyIds.has(account.id),
      weight: account.weight,
      cooldownRemainingMs,
      dailyUsed: account.dailyUsed,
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
      subscription: account.subscription,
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
    return found ? structuredClone(found) : null;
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
    for (const account of this.accounts) {
      this.refreshAccountState(account);
      if (account.platform === "dola") dolaCount++;
      else doubaoCount++;
      if (account.enabled) enabled++;
      if (account.health === "healthy" || account.health === "unknown") healthy++;
      else if (account.health === "cooling") cooling++;
      else if (account.health === "quota_exhausted") quotaExhausted++;
      else if (account.health === "captcha") captcha++;
      else if (account.health === "logged_out") loggedOut++;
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
        dailyResetAt: nextLocalMidnight(nowMs),
        consecutiveFailures: 0,
        totalCalls: 0,
        lastOkAt: params.health === "healthy" ? nowMs / 1000 : 0,
        lastCheckedAt: nowMs / 1000,
        lastError: "",
        createdAt: nowMs / 1000,
        notes: params.notes?.trim() ?? "",
        proxy,
        subscription: params.subscription ?? "free",
        subscriptionDetectedAt: params.subscription === "vip" ? nowMs / 1000 : 0,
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
        account.subscription = patch.subscription;
        account.subscriptionDetectedAt = Date.now() / 1000;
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

  async markOk(id: string, options: { incrementCalls?: boolean } = {}): Promise<void> {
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
    });
  }

  async markFailure(id: string, kind: DoubaoFailureKind, message: string): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      const nowMs = Date.now();
      account.lastError = message.slice(0, 500);
      account.lastCheckedAt = nowMs / 1000;
      account.consecutiveFailures += 1;
      switch (kind) {
        case "quota":
          account.health = "quota_exhausted";
          account.cooldownUntil = null;
          break;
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
    });
  }

  async clearCooldown(id: string): Promise<DoubaoPublicAccount> {
    await this.ensureLoaded();
    return this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) throw Object.assign(new Error("未找到指定豆包/Dola 账号"), { status: 404 });
      account.health = hasEssentialDoubaoCookie(account.platform, account.cookies) ? "healthy" : "logged_out";
      account.cooldownUntil = null;
      account.consecutiveFailures = 0;
      account.lastError = "";
      await this.saveAccountsLocked();
      this.notifyWaiters();
      return this.toPublic(account);
    });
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

  /** 由引擎在页面上识别到订阅信息后回写；auto 标记为自动识别，保留识别时间。 */
  async markSubscription(id: string, subscription: DoubaoSubscription, source: "auto" | "manual" = "auto"): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      if (source === "manual" || account.subscription !== subscription) {
        account.subscription = subscription;
        account.subscriptionDetectedAt = Date.now() / 1000;
        await this.saveAccountsLocked();
      }
    });
  }

  private pickCandidate(excludeIds: Set<string>, preferredPlatform?: DoubaoPlatform, requireVip = false): DoubaoAccountRecord | null {
    const allAvailable = this.accounts.filter(account => !excludeIds.has(account.id)
      && this.isAvailableInternal(account)
      && (!requireVip || account.subscription === "vip"));
    if (!allAvailable.length) return null;

    let pool = allAvailable;
    if (preferredPlatform) {
      const matching = allAvailable.filter(item => item.platform === preferredPlatform);
      if (matching.length) pool = matching;
    }

    const totalWeight = pool.reduce((sum, item) => sum + Math.max(1, item.weight), 0);
    let ticket = Math.floor(Math.random() * totalWeight);
    for (const candidate of pool) {
      ticket -= Math.max(1, candidate.weight);
      if (ticket < 0) return candidate;
    }
    return pool[pool.length - 1] ?? null;
  }

  async acquireForTask(
    excludeIds: Set<string>,
    signal?: AbortSignal,
    platform?: DoubaoPlatform,
    requireVip = false,
  ): Promise<{ account: DoubaoAccountRecord; release: () => void }> {
    await this.ensureLoaded();
    const enabledAccounts = this.accounts.filter(item =>
      item.enabled
      && hasEssentialDoubaoCookie(item.platform, item.cookies)
      && (!platform || item.platform === platform)
      && (!requireVip || item.subscription === "vip"),
    );
    if (!enabledAccounts.length) {
      if (requireVip) {
        throw new Error("该模型需要已开通订阅的豆包账号（如「帅人」），当前账号池里没有可用的订阅账号。请在「设置 → 豆包 / Dola 账号」为订阅账号开启 VIP 标记后重试。");
      }
      throw new Error(platform === "doubao"
        ? "没有可用的豆包账号。请在「设置 → 豆包 / Dola 账号」登录豆包账号；Dola 仅支持聊天。"
        : "未配置可用的豆包 / Dola 账号。请打开「设置 → 豆包 / Dola 账号」完成浏览器登录或导入 Cookie。");
    }

    const preferredPlatform: DoubaoPlatform | undefined = platform
      ?? (this.config.preferPlatform === "doubao" || this.config.preferPlatform === "dola"
        ? this.config.preferPlatform
        : undefined);

    while (true) {
      signal?.throwIfAborted();
      const maxSlots = Math.max(1, this.config.concurrency);
      if (this.activeSlots < maxSlots) {
        const picked = this.pickCandidate(excludeIds, preferredPlatform, requireVip);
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

        // 检查是否还有未被排除且可能即将就绪（仅忙碌）的账号
        const anyBusyWaiting = this.accounts.some(
          item =>
            item.enabled
            && hasEssentialDoubaoCookie(item.platform, item.cookies)
            && (!platform || item.platform === platform)
            && (!requireVip || item.subscription === "vip")
            && !excludeIds.has(item.id)
            && this.busyIds.has(item.id),
        );
        if (!anyBusyWaiting) {
          const candidates = this.accounts.filter(item => item.enabled && (!platform || item.platform === platform) && (!requireVip || item.subscription === "vip"));
          const summary = candidates.map(item => `${item.label}:${item.health}${item.subscription === "vip" ? "(VIP)" : ""}`).join("、");
          const reason = requireVip && !this.accounts.some(item => item.enabled && item.subscription === "vip")
            ? "没有已标记为 VIP 的订阅账号"
            : summary || "全部不可用";
          throw new Error(`当前没有可用的豆包 / Dola 账号（${reason}），请在「设置 → 豆包 / Dola 账号」检查状态或重新登录。`);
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
