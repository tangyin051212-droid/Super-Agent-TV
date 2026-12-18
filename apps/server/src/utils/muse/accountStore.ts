import { randomBytes } from "node:crypto";
import { maskedLogin } from "@super-agent-tv/providers/loginAccount";
import { dirname, join } from "node:path";
import { existsSync, mkdir, readFile, writeAtomic } from "@super-agent-tv/file";
import conf from "@/utils/conf";
import { normalizeProxy, publicProxy } from "./proxyRelay";
import type {
  MuseAccountRecord,
  MuseConfig,
  MuseExpirySource,
  MusePoolStats,
  MuseProxyConfig,
  MusePublicAccount,
  MuseQuotaInfo,
} from "./types";

export const museEssentialCookie = "hatch_sess";
export const museVmlCookie = "hatch_vml";
export const museVmlTtlSeconds = 2 * 86400;

const defaultConfig: MuseConfig = {
  chromiumPath: "",
  concurrency: 2,
  perAccount: 2,
};

export function publicLoginAccount(account: { loginAccount?: string; label: string }): string | undefined {
  const direct = maskedLogin(account.loginAccount ?? "") || maskedLogin(account.label);
  if (direct) return direct;
  // \u517C\u5BB9\u65E7\u6807\u7B7E\u4E2D\u7684\u72EC\u7ACB\u8D26\u53F7\uFF0C\u5907\u6CE8\u548C\u5E73\u53F0\u7F16\u53F7\u4E0D\u4F5C\u4E3A\u8EAB\u4EFD\u3002
  const legacy = account.label.match(/(?:^|[\s\uFF08(\uFF1A:])([\p{L}\p{N}.+_*\u2022\u2026-]+@[\w-]+(?:\.[\w-]+)+|\+?\d[\d*\u2026\u2022]{5,20}\d)(?:$|[\s\uFF09)])/u);
  return maskedLogin(legacy?.[1] ?? "") || undefined;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

export function getMuseDataDir(): string {
  return join(dirname(conf.path), "muse");
}

function getAccountsPath(): string {
  return join(getMuseDataDir(), "accounts.json");
}

function getConfigPath(): string {
  return join(getMuseDataDir(), "config.json");
}

function appendCookiePairs(text: string, cookies: Record<string, string>): void {
  const cleaned = text.replace(/^cookie\s*:\s*/i, "").trim();
  for (const part of cleaned.split(";")) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (name && value) cookies[name] = value;
  }
}

function extractCookiesFromCurl(text: string): string[] {
  const normalized = text
    .replace(/\^\r?\n/g, " ")
    .replace(/\\\r?\n/g, " ")
    .replace(/\^"/g, '"')
    .replace(/\^\^/g, "^");
  const results: string[] = [];

  for (const match of normalized.matchAll(/(?:^|\s)(?:-b|--cookie)\s+(?:'([^']*)'|"([^"]*)")/g)) {
    const val = (match[1] ?? match[2] ?? "").trim();
    if (val) results.push(val);
  }
  for (const match of normalized.matchAll(/(?:^|\s)(?:-H|--header)\s+(?:'([^']*)'|"([^"]*)")/g)) {
    const header = (match[1] ?? match[2] ?? "").trim();
    const m = /^cookie\s*:\s*(.+)$/i.exec(header);
    if (m?.[1]) results.push(m[1].trim());
  }
  return results;
}

function parseTsvOrNetscapeCookies(
  text: string,
  cookies: Record<string, string>,
  cookiesExp: Record<string, number>,
): boolean {
  let matched = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("\t")) continue;
    const cols = rawLine.split("\t");
    if (cols.length >= 7 && cols[0]?.includes(".") && /^(?:TRUE|FALSE)$/i.test(cols[1]?.trim() ?? "")) {
      const name = cols[5]?.trim() ?? "";
      const value = cols[6]?.trim() ?? "";
      if (!name || !value) continue;
      cookies[name] = value;
      const exp = Number(cols[4]?.trim() ?? 0);
      if (Number.isFinite(exp) && exp > 0) cookiesExp[name] = exp;
      matched = true;
      continue;
    }
    if (cols.length >= 3) {
      const name = cols[0]?.trim() ?? "";
      const value = cols[1]?.trim() ?? "";
      const domain = cols[2]?.trim() ?? "";
      if (!name || !value || /[\s=]/.test(name) || !domain.includes(".")) continue;
      cookies[name] = value;
      const expText = cols[4]?.trim() ?? "";
      if (expText && !/^(?:session|会话|-1)$/i.test(expText)) {
        const ts = Date.parse(expText);
        if (Number.isFinite(ts) && ts > 0) cookiesExp[name] = ts / 1000;
      }
      matched = true;
    }
  }
  return matched;
}

export function parseCookieInput(raw: unknown): { cookies: Record<string, string>; cookiesExp: Record<string, number> } {
  const cookies: Record<string, string> = {};
  const cookiesExp: Record<string, number> = {};

  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const name = key.trim();
      const text = String(value ?? "").trim();
      if (name && text) cookies[name] = text;
    }
    return { cookies, cookiesExp };
  }

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const name = String(record.name ?? "").trim();
      const value = String(record.value ?? "").trim();
      if (!name || !value) continue;
      cookies[name] = value;
      const exp = Number(record.expirationDate ?? record.expires ?? 0);
      if (Number.isFinite(exp) && exp > 0) cookiesExp[name] = exp;
    }
    return { cookies, cookiesExp };
  }

  const text = String(raw ?? "").trim();
  if (!text) return { cookies, cookiesExp };

  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      return parseCookieInput(parsed);
    } catch {
      // 回退到文本格式解析
    }
  }

  // 1. 支持直接粘贴浏览器 Copy as cURL (bash / cmd)
  if (/^\s*curl\b/i.test(text) || /(?:^|\s)(?:-b|--cookie|-H|--header)\s/.test(text)) {
    const extracted = extractCookiesFromCurl(text);
    if (extracted.length > 0) {
      for (const item of extracted) appendCookiePairs(item, cookies);
      if (Object.keys(cookies).length > 0) return { cookies, cookiesExp };
    }
  }

  // 2. 支持直接粘贴浏览器 Copy as fetch 中的 "cookie": "..."
  const fetchMatch = /["'`]cookie["'`]\s*:\s*(?:"([^"]+)"|'([^']+)'|`([^`]+)`)/i.exec(text);
  const fetchCookie = (fetchMatch?.[1] ?? fetchMatch?.[2] ?? fetchMatch?.[3] ?? "").trim();
  if (fetchCookie) {
    appendCookiePairs(fetchCookie, cookies);
    if (Object.keys(cookies).length > 0) return { cookies, cookiesExp };
  }

  // 3. 支持粘贴多行 HTTP 请求头（提取其中的 Cookie: 行，排除 Set-Cookie:）
  if (text.includes("\n")) {
    const headerLines: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*cookie\s*:\s*(.+)$/i.exec(line);
      if (m?.[1] && !/^\s*set-cookie\s*:/i.test(line)) {
        headerLines.push(m[1].trim());
      }
    }
    if (headerLines.length > 0) {
      for (const item of headerLines) appendCookiePairs(item, cookies);
      if (Object.keys(cookies).length > 0) return { cookies, cookiesExp };
    }
  }

  // 4. 支持 DevTools Application -> Cookies 表格 Ctrl+C 整行复制或 Netscape cookies.txt
  if (text.includes("\t") && parseTsvOrNetscapeCookies(text, cookies, cookiesExp)) {
    return { cookies, cookiesExp };
  }

  // 5. 常规 Cookie header 字符串
  appendCookiePairs(text, cookies);
  return { cookies, cookiesExp };
}

export function parseBatchCookieLines(text: string): Array<{ label: string; cookies: Record<string, string>; cookiesExp: Record<string, number> }> {
  const trimmed = text.trim();
  if (!trimmed) return [];
  // 如果整体是一个 JSON（Cookie-Editor 导出数组或单对象），作为单条解析
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === "object" && parsed[0] && "name" in parsed[0]) {
        const single = parseCookieInput(parsed);
        return Object.keys(single.cookies).length ? [{ label: "", ...single }] : [];
      }
    } catch {
      // 按行继续
    }
  }

  const results: Array<{ label: string; cookies: Record<string, string>; cookiesExp: Record<string, number> }> = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    let label = "";
    let cookiePart = line;
    const pipeIdx = line.indexOf("|");
    if (pipeIdx > 0 && pipeIdx < 80) {
      const left = line.slice(0, pipeIdx).trim();
      const right = line.slice(pipeIdx + 1).trim();
      if (right.includes("=") || right.startsWith("[") || right.startsWith("{")) {
        label = left;
        cookiePart = right;
      }
    }
    const parsed = parseCookieInput(cookiePart);
    if (Object.keys(parsed.cookies).length > 0) {
      results.push({ label, ...parsed });
    }
  }
  return results;
}

export function computeAccountExpiry(account: MuseAccountRecord): { expiresAt: number | null; expiresSource: MuseExpirySource } {
  const expMap = account.cookiesExp ?? {};
  const vmlExp = Number(expMap[museVmlCookie] ?? 0);
  if (Number.isFinite(vmlExp) && vmlExp > 0) {
    return { expiresAt: vmlExp, expiresSource: "real" };
  }
  const anchor = Number(account.expiryAnchor || account.createdAt || 0);
  if (anchor > 0 && Boolean(account.cookies[museEssentialCookie])) {
    return { expiresAt: anchor + museVmlTtlSeconds, expiresSource: "estimated" };
  }
  const positives = Object.values(expMap).filter(value => Number.isFinite(value) && value > 0);
  if (positives.length > 0) {
    return { expiresAt: Math.min(...positives), expiresSource: "real" };
  }
  return { expiresAt: null, expiresSource: "none" };
}

function buildCookiePreview(cookies: Record<string, string>): string {
  const essential = cookies[museEssentialCookie];
  if (!essential) return "缺少 hatch_sess";
  if (essential.length <= 14) return `hatch_sess=${essential.slice(0, 4)}…`;
  return `hatch_sess=${essential.slice(0, 6)}…${essential.slice(-4)}`;
}

function createAccountId(): string {
  return `muse_${randomBytes(5).toString("hex")}`;
}

class MuseAccountStore {
  private loaded = false;
  private accounts: MuseAccountRecord[] = [];
  private config: MuseConfig = { ...defaultConfig };
  private busyIds = new Map<string, number>();

  private limit(account: MuseAccountRecord) {
    return Math.min(this.config.concurrency, this.config.perAccount);
  }

  private hasRoom(account: MuseAccountRecord) {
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
      const dir = getMuseDataDir();
      await mkdir(dir, { recursive: true });

      const accountsPath = getAccountsPath();
      if (existsSync(accountsPath)) {
        try {
          const text = await readFile(accountsPath, "utf8");
          const parsed = JSON.parse(text) as { accounts?: unknown[] } | unknown[];
          const list = Array.isArray(parsed) ? parsed : parsed?.accounts;
          if (!Array.isArray(list)) throw new Error("账号列表格式错误");
          this.accounts = list.map(item => {
            if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("账号记录格式错误");
            return this.hydrateAccount(item as Record<string, unknown>);
          });
        } catch {
          throw new Error("Muse 账号配置读取失败，请检查配置文件。");
        }
      }

      const configPath = getConfigPath();
      if (existsSync(configPath)) {
        try {
          const text = await readFile(configPath, "utf8");
          const parsed = JSON.parse(text) as Partial<MuseConfig>;
          this.config = this.sanitizeConfig(parsed);
        } catch (error) {
          console.warn("[Muse] 读取 config.json 失败，使用默认配置：", error);
          this.config = { ...defaultConfig };
        }
      }

      this.loaded = true;
    });
  }

  private hydrateAccount(raw: Record<string, unknown>): MuseAccountRecord {
    const now = Date.now() / 1000;
    const cookies: Record<string, string> = {};
    if (raw.cookies && typeof raw.cookies === "object" && !Array.isArray(raw.cookies)) {
      for (const [k, v] of Object.entries(raw.cookies as Record<string, unknown>)) {
        if (k && v != null && String(v).trim()) cookies[k] = String(v).trim();
      }
    }
    const cookiesExp: Record<string, number> = {};
    if (raw.cookiesExp && typeof raw.cookiesExp === "object" && !Array.isArray(raw.cookiesExp)) {
      for (const [k, v] of Object.entries(raw.cookiesExp as Record<string, unknown>)) {
        const num = Number(v);
        if (k && Number.isFinite(num) && num > 0) cookiesExp[k] = num;
      }
    }
    let proxy: MuseProxyConfig | null = null;
    try {
      proxy = normalizeProxy(raw.proxy);
    } catch {
      proxy = null;
    }
    const status = raw.status === "ok" || raw.status === "error" || raw.status === "unknown" ? raw.status : "unknown";
    const createdAt = Number(raw.createdAt) > 0 ? Number(raw.createdAt) : now;
    const expiryAnchor = Number(raw.expiryAnchor) > 0 ? Number(raw.expiryAnchor) : createdAt;
    const rawQuota = raw.quota && typeof raw.quota === "object" && !Array.isArray(raw.quota) ? raw.quota as Record<string, unknown> : null;
    const quota: MuseQuotaInfo | null = rawQuota
      ? {
          tokenRemaining: tokenCount(rawQuota.tokenRemaining),
          tokenTotal: tokenCount(rawQuota.tokenTotal),
          plan: String(rawQuota.plan ?? ""),
          weeklyReset: String(rawQuota.weeklyReset ?? ""),
          weeklyUsedPct: rawQuota.weeklyUsedPct == null ? null : Number(rawQuota.weeklyUsedPct),
          extraUsedPct: rawQuota.extraUsedPct == null ? null : Number(rawQuota.extraUsedPct),
          extraLeft: rawQuota.extraLeft == null ? null : Number(rawQuota.extraLeft),
          extraExpires: String(rawQuota.extraExpires ?? ""),
          checkedAt: Number(rawQuota.checkedAt ?? 0),
        }
      : null;

    return {
      id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : createAccountId(),
      label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : "Muse 账号",
      loginAccount: typeof raw.loginAccount === "string" ? raw.loginAccount.trim() || undefined : undefined,
      cookies,
      cookiesExp,
      expiryAnchor,
      enabled: raw.enabled !== false,
      status,
      lastError: typeof raw.lastError === "string" ? raw.lastError : "",
      lastUsedAt: Number(raw.lastUsedAt) || 0,
      lastCheckedAt: Number(raw.lastCheckedAt) || 0,
      createdAt,
      failCount: Math.max(0, Number(raw.failCount) || 0),
      totalCalls: Math.max(0, Number(raw.totalCalls) || 0),
      notes: typeof raw.notes === "string" ? raw.notes : "",
      proxy,
      quota,
    };
  }

  private sanitizeConfig(raw: Partial<MuseConfig>): MuseConfig {
    const clamp = (value: unknown, min: number, max: number, fallback: number) => {
      const num = Number(value);
      return Number.isFinite(num) ? Math.min(max, Math.max(min, Math.round(num))) : fallback;
    };
    return {
      chromiumPath: typeof raw.chromiumPath === "string" ? raw.chromiumPath.trim() : defaultConfig.chromiumPath,
      perAccount: clamp(raw.perAccount, 1, 4, defaultConfig.perAccount),
      concurrency: clamp(raw.concurrency, 1, 16, defaultConfig.concurrency),
    };
  }

  private async saveAccountsLocked(): Promise<void> {
    await mkdir(getMuseDataDir(), { recursive: true });
    const payload = JSON.stringify({ accounts: this.accounts }, null, 2);
    await writeAtomic(getAccountsPath(), payload, { mode: 0o600 });
  }

  private async saveConfigLocked(): Promise<void> {
    await mkdir(getMuseDataDir(), { recursive: true });
    await writeAtomic(getConfigPath(), JSON.stringify(this.config, null, 2), { mode: 0o600 });
  }

  private notifyWaiters(): void {
    const list = this.waiters.splice(0, this.waiters.length);
    for (const wake of list) wake();
  }

  toPublic(account: MuseAccountRecord): MusePublicAccount {
    const { expiresAt, expiresSource } = computeAccountExpiry(account);
    const cookieKeys = Object.keys(account.cookies);
    return {
      id: account.id,
      label: account.label,
      loginAccount: publicLoginAccount(account),
      enabled: account.enabled,
      status: account.status,
      lastError: account.lastError,
      lastUsedAt: account.lastUsedAt,
      lastCheckedAt: account.lastCheckedAt,
      createdAt: account.createdAt,
      failCount: account.failCount,
      totalCalls: account.totalCalls,
      notes: account.notes,
      cookieCount: cookieKeys.length,
      cookieKeys,
      hasEssential: Boolean(account.cookies[museEssentialCookie]),
      cookiesPreview: buildCookiePreview(account.cookies),
      expiresAt,
      expiresSource,
      proxy: publicProxy(account.proxy),
      tokenRemaining: account.quota?.tokenRemaining,
      tokenTotal: account.quota?.tokenTotal,
      quota: account.quota,
      busy: this.busyIds.has(account.id),
      activeTasks: this.busyIds.get(account.id) ?? 0,
      taskLimit: this.limit(account),
    };
  }

  async getConfig(): Promise<MuseConfig> {
    await this.ensureLoaded();
    return { ...this.config };
  }

  async saveConfig(patch: Partial<MuseConfig>): Promise<MuseConfig> {
    await this.ensureLoaded();
    return this.serialize(async () => {
      this.config = this.sanitizeConfig({ ...this.config, ...patch });
      await this.saveConfigLocked();
      this.notifyWaiters();
      return { ...this.config };
    });
  }

  async listAccounts(): Promise<MuseAccountRecord[]> {
    await this.ensureLoaded();
    return this.accounts.map(account => structuredClone(account));
  }

  async listPublicAccounts(): Promise<MusePublicAccount[]> {
    await this.ensureLoaded();
    return this.accounts.map(account => this.toPublic(account));
  }

  async getAccount(id: string): Promise<MuseAccountRecord | null> {
    await this.ensureLoaded();
    const found = this.accounts.find(item => item.id === id);
    return found ? structuredClone(found) : null;
  }

  async getStats(): Promise<MusePoolStats> {
    await this.ensureLoaded();
    const now = Date.now() / 1000;
    let enabled = 0;
    let ok = 0;
    let error = 0;
    let unknown = 0;
    let expiringSoon = 0;
    let expired = 0;
    for (const account of this.accounts) {
      if (account.enabled) enabled++;
      if (account.status === "ok") ok++;
      else if (account.status === "error") error++;
      else unknown++;
      const { expiresAt } = computeAccountExpiry(account);
      if (expiresAt != null) {
        if (expiresAt <= now) expired++;
        else if (expiresAt - now < 12 * 3600) expiringSoon++;
      }
    }
    return {
      total: this.accounts.length,
      enabled,
      ok,
      error,
      unknown,
      expiringSoon,
      expired,
      busy: this.busyIds.size,
    };
  }

  isBusy(id: string): boolean {
    return this.busyIds.has(id);
  }

  async addAccount(params: {
    label?: string;
    loginAccount?: string;
    cookies: Record<string, string>;
    cookiesExp?: Record<string, number>;
    notes?: string;
    proxy?: unknown;
    enabled?: boolean;
    status?: "unknown" | "ok" | "error";
  }): Promise<MusePublicAccount> {
    await this.ensureLoaded();
    if (!params.cookies[museEssentialCookie]) {
      throw Object.assign(new Error(`Cookie 中缺少核心字段 "${museEssentialCookie}"，请先登录 muse.ai 后重新获取`), { status: 400 });
    }
    const proxy = normalizeProxy(params.proxy);
    return this.serialize(async () => {
      const now = Date.now() / 1000;
      const defaultLabel = `Muse 账号 #${this.accounts.length + 1}`;
      const record: MuseAccountRecord = {
        id: createAccountId(),
        label: params.label?.trim() || defaultLabel,
        loginAccount: params.loginAccount?.trim() || undefined,
        cookies: { ...params.cookies },
        cookiesExp: { ...(params.cookiesExp ?? {}) },
        expiryAnchor: now,
        enabled: params.enabled !== false,
        status: params.status ?? "unknown",
        lastError: "",
        lastUsedAt: 0,
        lastCheckedAt: params.status === "ok" ? now : 0,
        createdAt: now,
        failCount: 0,
        totalCalls: 0,
        notes: params.notes?.trim() ?? "",
        proxy,
        quota: null,
      };
      this.accounts.push(record);
      await this.saveAccountsLocked();
      this.notifyWaiters();
      return this.toPublic(record);
    });
  }

  async updateAccount(
    id: string,
    patch: {
      label?: string;
      loginAccount?: string;
      enabled?: boolean;
      notes?: string;
      cookies?: Record<string, string>;
      cookiesExp?: Record<string, number>;
      proxy?: unknown;
      clearProxy?: boolean;
      keepProxyPassword?: boolean;
    },
  ): Promise<MusePublicAccount> {
    await this.ensureLoaded();
    return this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) throw Object.assign(new Error("未找到指定 Muse 账号"), { status: 404 });

      if (typeof patch.label === "string" && patch.label.trim()) account.label = patch.label.trim();
      if (typeof patch.enabled === "boolean") account.enabled = patch.enabled;
      if (typeof patch.notes === "string") account.notes = patch.notes.trim();

      if (patch.clearProxy) {
        account.proxy = null;
      } else if (patch.proxy !== undefined) {
        const nextProxy = normalizeProxy(patch.proxy);
        if (nextProxy && patch.keepProxyPassword && !nextProxy.password && account.proxy?.password) {
          nextProxy.password = account.proxy.password;
        }
        account.proxy = nextProxy;
      }

      if (patch.cookies && Object.keys(patch.cookies).length > 0) {
        if (!patch.cookies[museEssentialCookie]) {
          throw Object.assign(new Error(`更新的 Cookie 缺少核心字段 "${museEssentialCookie}"`), { status: 400 });
        }
        account.cookies = { ...patch.cookies };
        account.cookiesExp = { ...(patch.cookiesExp ?? {}) };
        account.expiryAnchor = Date.now() / 1000;
        account.status = "unknown";
        account.lastError = "";
        account.failCount = 0;
      }

      if (typeof patch.loginAccount === "string" && patch.loginAccount.trim() !== publicLoginAccount(account)) {
        account.loginAccount = patch.loginAccount.trim() || undefined;
      }
      await this.saveAccountsLocked();
      this.notifyWaiters();
      return this.toPublic(account);
    });
  }

  async mergeCookies(
    id: string,
    cookies: Record<string, string>,
    cookiesExp: Record<string, number> = {},
    options: { replaceAll?: boolean; resetAnchor?: boolean; markOk?: boolean } = {},
  ): Promise<MusePublicAccount | null> {
    await this.ensureLoaded();
    return this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return null;
      const prevVml = account.cookies[museVmlCookie];
      const prevSess = account.cookies[museEssentialCookie];
      if (options.replaceAll && cookies[museEssentialCookie]) {
        account.cookies = { ...cookies };
      } else {
        Object.assign(account.cookies, cookies);
      }
      for (const [key, exp] of Object.entries(cookiesExp)) {
        if (Number.isFinite(exp) && exp > 0) account.cookiesExp[key] = exp;
      }
      const nextVml = account.cookies[museVmlCookie];
      const nextSess = account.cookies[museEssentialCookie];
      if (options.resetAnchor || (nextVml && nextVml !== prevVml) || (nextSess && nextSess !== prevSess)) {
        account.expiryAnchor = Date.now() / 1000;
      }
      if (options.markOk) {
        account.status = "ok";
        account.lastError = "";
        account.failCount = 0;
        account.lastCheckedAt = Date.now() / 1000;
      }
      await this.saveAccountsLocked();
      return this.toPublic(account);
    });
  }

  async markOk(id: string, options: { incrementCalls?: boolean } = {}): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      const now = Date.now() / 1000;
      account.status = "ok";
      account.lastError = "";
      account.failCount = 0;
      account.lastCheckedAt = now;
      if (options.incrementCalls) {
        account.lastUsedAt = now;
        account.totalCalls += 1;
      }
      await this.saveAccountsLocked();
    });
  }

  async markError(id: string, reason: string, options: { permanentAuth?: boolean } = {}): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      const now = Date.now() / 1000;
      account.lastError = reason.slice(0, 500);
      account.lastCheckedAt = now;
      account.failCount += 1;
      if (options.permanentAuth || account.failCount >= 2) {
        account.status = "error";
      }
      await this.saveAccountsLocked();
    });
  }

  async saveQuota(id: string, quota: MuseQuotaInfo): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      account.quota = quota;
      await this.saveAccountsLocked();
    });
  }

  async deleteAccount(id: string): Promise<boolean> {
    await this.ensureLoaded();
    return this.serialize(async () => {
      if (this.busyIds.has(id)) {
        throw Object.assign(new Error("该账号当前正在执行生成任务，请稍后再删除"), { status: 409 });
      }
      const index = this.accounts.findIndex(item => item.id === id);
      if (index === -1) return false;
      this.accounts.splice(index, 1);
      await this.saveAccountsLocked();
      this.notifyWaiters();
      return true;
    });
  }

  private pickCandidate(excludeIds: Set<string>, accountId?: string): MuseAccountRecord | null {
    const candidates = this.accounts.filter(
      account =>
        account.enabled
        && Boolean(account.cookies[museEssentialCookie])
        && (!accountId || account.id === accountId)
        && !excludeIds.has(account.id)
        && this.hasRoom(account),
    );
    if (!candidates.length) return null;
    candidates.sort((left, right) => {
      const statusRank = (s: string) => (s === "ok" ? 0 : s === "unknown" ? 1 : 2);
      const diffStatus = statusRank(left.status) - statusRank(right.status);
      if (diffStatus !== 0) return diffStatus;
      const load = (this.busyIds.get(left.id) ?? 0) - (this.busyIds.get(right.id) ?? 0);
      if (load) return load;
      if (left.failCount !== right.failCount) return left.failCount - right.failCount;
      return left.lastUsedAt - right.lastUsedAt;
    });
    return candidates[0] ?? null;
  }

  async acquireForTask(excludeIds: Set<string>, signal?: AbortSignal, accountId?: string): Promise<{ account: MuseAccountRecord; release: () => void }> {
    await this.ensureLoaded();
    const enabledCount = this.accounts.filter(item => item.enabled && Boolean(item.cookies[museEssentialCookie])).length;
    if (enabledCount === 0) {
      throw new Error("未配置可用的 Muse 账号。请打开「设置 → Muse 账号」完成登录或导入 Cookie。");
    }

    while (true) {
      signal?.throwIfAborted();
      const maxSlots = Math.max(1, this.config.concurrency);
      if (this.activeSlots < maxSlots) {
        const picked = this.pickCandidate(excludeIds, accountId);
        if (picked) {
          this.busyIds.set(picked.id, (this.busyIds.get(picked.id) ?? 0) + 1);
          this.activeSlots += 1;
          const snapshot = structuredClone(picked);
          let released = false;
          return {
            account: snapshot,
            release: () => {
              if (released) return;
              released = true;
              const remaining = (this.busyIds.get(snapshot.id) ?? 1) - 1;
              if (remaining > 0) this.busyIds.set(snapshot.id, remaining);
              else this.busyIds.delete(snapshot.id);
              this.activeSlots = Math.max(0, this.activeSlots - 1);
              this.notifyWaiters();
            },
          };
        }
        // 所有剩余非排除账号都不可用且没有其他正在跑的任务
        const remainingPotential = this.accounts.some(
          item => item.enabled && Boolean(item.cookies[museEssentialCookie]) && (!accountId || item.id === accountId) && !excludeIds.has(item.id),
        );
        if (!remainingPotential) {
          throw new Error("所有已启用的 Muse 账号均已尝试失败，请在「设置 → Muse 账号」检查账号状态或重新登录。");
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

export const museStore = new MuseAccountStore();
