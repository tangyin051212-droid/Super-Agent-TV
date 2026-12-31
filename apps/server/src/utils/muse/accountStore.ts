import { randomBytes } from "node:crypto";
import { maskedLogin } from "@super-agent-tv/providers/loginAccount";
import type { AccountReadStatus } from "@/utils/media/errorNotice";
import { cleanNickname, cleanSubscriptionLabel, hasMojibakeText, repairMojibakeText } from "@/utils/media/loginIdentity";
import { dirname, join } from "node:path";
import { existsSync, mkdir, readFile, writeAtomic } from "@super-agent-tv/file";
import conf from "@/utils/conf";
import { normalizeProxy, publicProxy } from "./proxyRelay";
import { MuseQuotaError, quotaState, weeklyResetAt } from "./quota";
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
  // hatch_vml 是工作区的短期 Cookie。只有主会话有明确有效期时才判断登录过期。
  const expiresAt = account.cookiesExp[museEssentialCookie];
  if (!expiresAt || !Number.isFinite(expiresAt) || expiresAt <= 0
    || (account.status === "ok" && !account.lastError && account.lastCheckedAt >= expiresAt)) {
    return { expiresAt: null, expiresSource: "none" };
  }
  return { expiresAt, expiresSource: "real" };
}

function loginStatus(account: MuseAccountRecord, now: number) {
  const { expiresAt } = computeAccountExpiry(account);
  if (!account.cookies[museEssentialCookie] || (expiresAt != null && expiresAt <= now)) return "expired";
  return account.status;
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
    const lastError = typeof raw.lastError === "string" ? raw.lastError : "";
    // 旧版曾把额度失败记成永久登录异常。旧记录没有媒体类型，保留查到的实际额度。
    const legacyQuotaError = lastError === "Muse 账号额度不足";
    const legacyAuthError = raw.status === "error" && /^(?:Muse 登录已失效|页面已跳转至登录页，Cookie 已失效|会话已失效 \(HTTP 401\))/.test(lastError);
    const status = legacyQuotaError ? "unknown" : legacyAuthError ? "expired"
      : raw.status === "ok" || raw.status === "error" || raw.status === "expired" ? raw.status : "unknown";
    const createdAt = Number(raw.createdAt) > 0 ? Number(raw.createdAt) : now;
    const limitedUntil: MuseAccountRecord["limitedUntil"] = {};
    if (raw.limitedUntil && typeof raw.limitedUntil === "object") {
      for (const key of ["image", "video", "weeklyVideo"] as const) {
        const until = Number((raw.limitedUntil as Record<string, unknown>)[key]);
        if (Number.isFinite(until) && until > now) limitedUntil[key] = until;
      }
    }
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
      nickname: cleanNickname(typeof raw.nickname === "string" ? raw.nickname : undefined) || undefined,
      avatar: typeof raw.avatar === "string" && (/^https:\/\//i.test(raw.avatar) || /^data:image\/(?:jpeg|png|webp|gif);base64,/i.test(raw.avatar)) ? raw.avatar.trim().slice(0, 1_500_000) : undefined,
      avatarSource: typeof raw.avatarSource === "string" && /^https:\/\//i.test(raw.avatarSource) ? raw.avatarSource.trim().slice(0, 2048) : undefined,
      subscriptionLabel: typeof raw.subscriptionLabel === "string" ? raw.subscriptionLabel.trim().slice(0, 80) || undefined : undefined,
      profileStatus:
        raw.profileStatus === "ok" || raw.profileStatus === "unavailable" || raw.profileStatus === "reauth" || raw.profileStatus === "empty"
          ? (raw.profileStatus as AccountReadStatus)
          : undefined,
      profileNotice: typeof raw.profileNotice === "string" ? raw.profileNotice.trim().slice(0, 300) || undefined : undefined,
      cookies,
      cookiesExp,
      enabled: raw.enabled !== false,
      status,
      lastError: legacyQuotaError ? "" : lastError,
      lastUsedAt: Number(raw.lastUsedAt) || 0,
      lastCheckedAt: Number(raw.lastCheckedAt) || 0,
      createdAt,
      limitedUntil,
      failCount: legacyQuotaError ? 0 : Math.max(0, Number(raw.failCount) || 0),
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

  toPublic(account: MuseAccountRecord, now = Date.now() / 1000): MusePublicAccount {
    const { expiresAt, expiresSource } = computeAccountExpiry(account);
    const { quota, videoLimit, imageLimited } = quotaState(account, now);
    const cookieKeys = Object.keys(account.cookies);
    return {
      id: account.id,
      label: account.label,
      loginAccount: publicLoginAccount(account),
      nickname: account.nickname,
      avatar: account.avatar,
      subscriptionLabel: account.subscriptionLabel || account.quota?.plan || undefined,
      profileStatus: account.profileStatus,
      profileNotice: account.profileNotice,
      enabled: account.enabled,
      status: loginStatus(account, now),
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
      tokenRemaining: quota?.tokenRemaining,
      tokenTotal: quota?.tokenTotal,
      quota,
      videoLimit,
      imageLimited,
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

  private orderedAccounts(kind: "image" | "video") {
    const now = Date.now() / 1000;
    return this.accounts.map(account => {
      const info = this.toPublic(account, now);
      const limited = kind === "video" ? !!info.videoLimit : info.imageLimited;
      const rank = !info.enabled ? 5 : info.status === "expired" ? 4 : limited ? 3
        : info.status === "error" ? 2 : info.status === "unknown" ? 1 : 0;
      return { account, info, limited, rank };
    }).sort((a, b) => {
      const left = a.info;
      const right = b.info;
      // 同状态先分散并发。视频优先本周用量低的账号，图片只比较词元。未知额度保留作候选。
      return a.rank - b.rank
        || left.activeTasks - right.activeTasks
        || left.failCount - right.failCount
        || (kind === "video" ? (left.quota?.weeklyUsedPct ?? 101) - (right.quota?.weeklyUsedPct ?? 101) : 0)
        || (right.tokenRemaining ?? -1) - (left.tokenRemaining ?? -1)
        || left.lastUsedAt - right.lastUsedAt;
    });
  }

  async listPublicAccounts(): Promise<MusePublicAccount[]> {
    await this.ensureLoaded();
    return this.orderedAccounts("video").map(item => item.info);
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
      const status = loginStatus(account, now);
      if (status === "ok") ok++;
      else if (status === "unknown") unknown++;
      else error++;
      const { expiresAt } = computeAccountExpiry(account);
      if (status === "expired") expired++;
      else if (expiresAt != null && expiresAt - now < 12 * 3600) expiringSoon++;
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
    nickname?: string;
    avatar?: string;
    subscriptionLabel?: string;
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
        nickname: params.nickname?.trim().slice(0, 64) || undefined,
        avatar: params.avatar && (/^https:\/\//i.test(params.avatar) || /^data:image\/(?:jpeg|png|webp|gif);base64,/i.test(params.avatar)) ? params.avatar.trim().slice(0, 1_500_000) : undefined,
        subscriptionLabel: params.subscriptionLabel?.trim().slice(0, 80) || undefined,
        cookies: { ...params.cookies },
        cookiesExp: { ...(params.cookiesExp ?? {}) },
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
      nickname?: string;
      avatar?: string;
      avatarSource?: string;
      subscriptionLabel?: string;
      profileStatus?: AccountReadStatus;
      profileNotice?: string;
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
        if (patch.cookies[museEssentialCookie] !== account.cookies[museEssentialCookie]) {
          account.quota = null;
          account.limitedUntil = undefined;
        }
        account.cookies = { ...patch.cookies };
        account.cookiesExp = { ...(patch.cookiesExp ?? {}) };
        account.lastCheckedAt = 0;
        account.status = "unknown";
        account.lastError = "";
        account.failCount = 0;
      }

      if (typeof patch.loginAccount === "string" && patch.loginAccount.trim()) {
        const nextLogin = patch.loginAccount.trim();
        if (nextLogin !== publicLoginAccount(account)) account.loginAccount = nextLogin;
      }
      if (typeof patch.nickname === "string") {
        const nextNick = cleanNickname(patch.nickname);
        if (nextNick) account.nickname = nextNick;
      }
      if (typeof patch.avatar === "string") {
        const nextAvatar = patch.avatar.trim();
        if (/^https:\/\//i.test(nextAvatar) || /^data:image\/(?:jpeg|png|webp|gif);base64,/i.test(nextAvatar)) {
          account.avatar = nextAvatar.slice(0, 1_500_000);
        }
      }
      if (typeof patch.avatarSource === "string" && /^https:\/\//i.test(patch.avatarSource.trim())) {
        account.avatarSource = patch.avatarSource.trim().slice(0, 2048);
      }
      if (typeof patch.subscriptionLabel === "string" && patch.subscriptionLabel.trim()) {
        const nextSub = cleanSubscriptionLabel(repairMojibakeText(patch.subscriptionLabel));
        if (nextSub && !hasMojibakeText(nextSub)) account.subscriptionLabel = nextSub.slice(0, 80);
      }
      if (patch.profileStatus) account.profileStatus = patch.profileStatus;
      if (typeof patch.profileNotice === "string") account.profileNotice = patch.profileNotice.trim().slice(0, 300) || undefined;
      await this.saveAccountsLocked();
      this.notifyWaiters();
      return this.toPublic(account);
    });
  }

  async mergeCookies(
    id: string,
    cookies: Record<string, string>,
    cookiesExp: Record<string, number> = {},
    options: { replaceAll?: boolean; markOk?: boolean } = {},
  ): Promise<MusePublicAccount | null> {
    await this.ensureLoaded();
    return this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return null;
      if (options.replaceAll && cookies[museEssentialCookie]) {
        if (account.cookies[museEssentialCookie] !== cookies[museEssentialCookie]) {
          account.quota = null;
          account.limitedUntil = undefined;
        }
        account.cookies = {};
        account.cookiesExp = {};
        account.status = "unknown";
        account.lastCheckedAt = 0;
        account.lastError = "";
        account.failCount = 0;
      }
      if (cookies[museEssentialCookie] && cookies[museEssentialCookie] !== account.cookies[museEssentialCookie] && account.status === "expired") {
        account.status = "unknown";
        account.lastError = "";
        account.failCount = 0;
        account.lastCheckedAt = 0;
      }
      for (const [key, value] of Object.entries(cookies)) {
        const exp = cookiesExp[key];
        if (exp && Number.isFinite(exp) && exp > 0) account.cookiesExp[key] = exp;
        else if (value !== account.cookies[key]) delete account.cookiesExp[key];
        account.cookies[key] = value;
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

  async recordProfileCheck(id: string, profileStatus: AccountReadStatus, profileNotice?: string): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      account.profileStatus = profileStatus;
      account.profileNotice = profileStatus === "ok" ? undefined : (profileNotice || undefined);
      account.lastCheckedAt = Date.now() / 1000;
      await this.saveAccountsLocked();
      this.notifyWaiters();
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
      if (options.permanentAuth) account.status = "expired";
      else if (account.failCount >= 2 && account.status !== "expired") account.status = "error";
      await this.saveAccountsLocked();
      this.notifyWaiters();
    });
  }

  async saveQuota(id: string, quota: MuseQuotaInfo): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      const limits = account.limitedUntil;
      if (limits) {
        // 只查到词元余额时，不能据此解除视频次数限制。
        if (quota.weeklyUsedPct != null && quota.weeklyUsedPct < 100) delete limits.weeklyVideo;
        if (quota.tokenRemaining != null && quota.tokenRemaining > 0) {
          delete limits.image;
          delete limits.video;
        }
      }
      const prevPlan = cleanSubscriptionLabel(account.quota?.plan) || cleanSubscriptionLabel(account.subscriptionLabel);
      const safePlan = cleanSubscriptionLabel(quota.plan) || prevPlan || "免费版";
      account.quota = { ...quota, plan: safePlan };
      await this.saveAccountsLocked();
      this.notifyWaiters();
    });
  }

  async markLimited(id: string, kind: "image" | "video" | "weeklyVideo"): Promise<void> {
    await this.ensureLoaded();
    await this.serialize(async () => {
      const account = this.accounts.find(item => item.id === id);
      if (!account) return;
      const now = Date.now() / 1000;
      const resetAt = weeklyResetAt(account.quota);
      // ACT: 无明确重置日时，周限额最多保留七天，普通额度拒绝短暂降级至下次查额度或一小时后。
      const limits = account.limitedUntil ??= {};
      limits[kind] = kind === "weeklyVideo" ? (resetAt > now ? resetAt : now + 7 * 86400) : now + 3600;
      await this.saveAccountsLocked();
      this.notifyWaiters();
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

  private pickCandidate(kind: "image" | "video", resumeId?: string, excludeIds?: ReadonlySet<string>): MuseAccountRecord | null {
    const enabled = this.orderedAccounts(kind).filter(({ info }) => info.enabled && (!resumeId || info.id === resumeId) && !excludeIds?.has(info.id));
    if (!enabled.length) throw new Error("未配置可用的 Muse 账号。请打开「设置 → Muse 账号」完成登录或导入 Cookie。");
    const signedIn = enabled.filter(({ info }) => info.status !== "expired");
    if (!signedIn.length) {
      throw Object.assign(new Error("Muse 登录已失效，请在设置中重新登录"), { status: 422, code: "MEDIA_TASK_FAILED" });
    }
    // 复查只在原账号取回已提交的结果，不消耗新的生成次数。
    const eligible = resumeId ? signedIn : signedIn.filter(item => !item.limited);
    if (!eligible.length) throw new MuseQuotaError(kind === "video" && signedIn.every(item => item.info.videoLimit === "weekly"));
    if (this.activeSlots >= this.config.concurrency) return null;
    return eligible.find(({ account }) => this.hasRoom(account))?.account ?? null;
  }

  async acquireForTask(kind: "image" | "video", signal?: AbortSignal, resumeId?: string, options?: { excludeIds?: ReadonlySet<string>; nonBlocking?: false }): Promise<{ account: MuseAccountRecord; release: () => void }>;
  async acquireForTask(kind: "image" | "video", signal: AbortSignal | undefined, resumeId: string | undefined, options: { excludeIds?: ReadonlySet<string>; nonBlocking: true }): Promise<{ account: MuseAccountRecord; release: () => void } | null>;
  async acquireForTask(kind: "image" | "video", signal?: AbortSignal, resumeId?: string, options?: { excludeIds?: ReadonlySet<string>; nonBlocking?: boolean }): Promise<{ account: MuseAccountRecord; release: () => void } | null> {
    await this.ensureLoaded();
    while (true) {
      signal?.throwIfAborted();
      let picked: MuseAccountRecord | null = null;
      try {
        picked = this.pickCandidate(kind, resumeId, options?.excludeIds);
      } catch (error) {
        if (options?.nonBlocking) return null;
        throw error;
      }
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
      if (options?.nonBlocking) return null;

      await new Promise<void>((resolve, reject) => {
        const onWake = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          const idx = this.waiters.indexOf(onWake);
          if (idx !== -1) this.waiters.splice(idx, 1);
          resolve();
        };
        const onAbort = () => {
          clearTimeout(timer);
          const idx = this.waiters.indexOf(onWake);
          if (idx !== -1) this.waiters.splice(idx, 1);
          reject(signal?.reason ?? new Error("操作已取消"));
        };
        const timer = setTimeout(onWake, 5000);
        this.waiters.push(onWake);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}

export const museStore = new MuseAccountStore();
