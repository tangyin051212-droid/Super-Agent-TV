import { basename, dirname, join } from "node:path";
import { lstatSync, mkdirSync, readFileSync, rm, writeAtomicSync } from "@super-agent-tv/file";
import { z } from "zod";
import conf from "@/utils/conf";
import type { AccountReadStatus } from "@/utils/media/errorNotice";
import {
  classifyPlan,
  formatDurationFromMs,
  normalizeFreeDaily,
  type ChatGptCooldown,
  type ChatGptPlanKind,
  type ChatGptQuota,
} from "./quota";

export type ChatGptHealth = "waiting" | "ready" | "expired" | "unknown";

export interface ChatGptIdentity {
  name?: string;
  email?: string;
  avatar?: string;
  plan?: string;
  planKind?: ChatGptPlanKind;
  checkedAt: number;
  /** 最近一次整套识别的结果：资料读不到时仅记录状态，不清空已识别字段。 */
  profileStatus?: AccountReadStatus;
  profileNotice?: string;
}

export interface ChatGptAccount {
  id: string;
  label: string;
  profile: string | null;
  enabled: boolean;
  health: ChatGptHealth;
  cookie?: string;
  accessToken?: string;
  tokenExpiresAt?: number;
  proxy?: string;
  deviceId?: string;
  userAgent?: string;
  accountRemoteId?: string;
  identity?: ChatGptIdentity;
  quota?: ChatGptQuota;
  cooldown?: ChatGptCooldown;
  checkedAt: number;
  createdAt: number;
  lastUsedAt: number;
  message: string;
}

export interface ChatGptPublicAccount {
  id: string;
  label: string;
  profile: string | null;
  enabled: boolean;
  health: ChatGptHealth;
  identity?: ChatGptIdentity;
  quota?: ChatGptQuota;
  cooldown?: ChatGptCooldown;
  cooldownRemainingText?: string;
  inCooldown: boolean;
  cookieSaved: boolean;
  cookieCount: number;
  hasAccessToken: boolean;
  proxy?: string;
  checkedAt: number;
  createdAt: number;
  lastUsedAt: number;
  message: string;
}

const quotaWindowSchema = z.object({
  remainingPercent: z.number().optional(),
  usedPercent: z.number().optional(),
  resetsIn: z.string().optional(),
  resetAt: z.number().optional(),
  sourceText: z.string().optional(),
}).passthrough();

const freeDailySchema = z.object({
  limit: z.number(),
  used: z.number(),
  remaining: z.number(),
  dateKey: z.string(),
  resetAt: z.number(),
  timestamps: z.array(z.number()).optional(),
});

const cooldownSchema = z.object({
  until: z.number(),
  kind: z.enum(["free", "fiveHours", "week", "rateLimit"]),
  reason: z.string().max(500),
  setAt: z.number(),
});

const quotaSchema = z.object({
  fiveHours: quotaWindowSchema.optional(),
  week: quotaWindowSchema.optional(),
  imageCredits: z.number().optional(),
  freeDaily: freeDailySchema.optional(),
  readAt: z.number(),
  source: z.enum(["page", "api", "local", "page-and-api"]).optional(),
  note: z.string().max(500).optional(),
}).passthrough();

const identitySchema = z.object({
  name: z.string().max(200).optional(),
  email: z.string().max(320).optional(),
  avatar: z.string().max(4096).optional(),
  plan: z.string().max(80).optional(),
  planKind: z.enum(["free", "plus", "pro", "team", "enterprise", "edu", "unknown"]).optional(),
  checkedAt: z.number(),
  profileStatus: z.enum(["ok", "unavailable", "reauth", "empty"]).optional(),
  profileNotice: z.string().max(300).optional(),
}).passthrough();

const accountSchema = z.object({
  id: z.uuid(),
  label: z.string().min(1).max(80).catch("ChatGPT 账号"),
  profile: z.string().nullable().optional(),
  enabled: z.boolean().catch(true),
  health: z.enum(["waiting", "ready", "expired", "unknown"]).catch("unknown"),
  cookie: z.string().max(200000).optional(),
  accessToken: z.string().max(20000).optional(),
  tokenExpiresAt: z.number().optional(),
  proxy: z.string().max(512).optional(),
  deviceId: z.string().max(80).optional(),
  userAgent: z.string().max(512).optional(),
  accountRemoteId: z.string().max(80).optional(),
  identity: identitySchema.optional(),
  quota: quotaSchema.optional(),
  cooldown: cooldownSchema.optional(),
  checkedAt: z.number().optional(),
  createdAt: z.number().optional(),
  lastUsedAt: z.number().optional(),
  message: z.string().max(500).optional(),
}).passthrough();

const registrySchema = z.array(accountSchema);

const root = join(dirname(conf.path), "chatgpt");
const profilesDirectory = join(root, "profiles");
const indexPath = join(root, "accounts.json");

function ensureDirectory(path: string) {
  mkdirSync(path, { mode: 0o700, recursive: true });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("ChatGPT 账号目录不安全，请检查数据目录。");
  return path;
}

export function normalizeProfileId(profile: string | null | undefined): string | null {
  if (!profile) return null;
  const raw = basename(profile.replace(/[\\/]+$/, ""));
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(raw)) return null;
  return raw;
}

export function profilePath(profile: string) {
  const id = normalizeProfileId(profile);
  if (!id) throw new Error("ChatGPT 账号 Profile 标识无效。");
  return join(ensureDirectory(profilesDirectory), id);
}

export function ensureProfile(profile: string) {
  return ensureDirectory(profilePath(profile));
}

type AccountRowInput = {
  id: string;
  label: string;
  profile?: string | null;
  enabled: boolean;
  health: ChatGptHealth;
  cookie?: string;
  accessToken?: string;
  tokenExpiresAt?: number;
  proxy?: string;
  deviceId?: string;
  userAgent?: string;
  accountRemoteId?: string;
  identity?: ChatGptIdentity;
  quota?: ChatGptQuota;
  cooldown?: ChatGptCooldown;
  checkedAt?: number;
  createdAt?: number;
  lastUsedAt?: number;
  message?: string;
};

function normalizeRow(input: AccountRowInput): ChatGptAccount {
  const now = Date.now();
  const profile = normalizeProfileId(input.profile ?? null);
  let identity: ChatGptIdentity | undefined;
  if (input.identity) {
    const classified = classifyPlan(input.identity.plan);
    const plan = input.identity.plan || classified.plan || undefined;
    const planKind = input.identity.planKind && input.identity.planKind !== "unknown"
      ? input.identity.planKind
      : classified.planKind;
    identity = {
      name: input.identity.name || undefined,
      email: input.identity.email || undefined,
      avatar: input.identity.avatar || undefined,
      plan,
      planKind,
      checkedAt: input.identity.checkedAt || input.checkedAt || now,
      profileStatus: input.identity.profileStatus,
      profileNotice: input.identity.profileNotice,
    };
  }
  let quota = input.quota;
  if (quota?.freeDaily) {
    quota = { ...quota, freeDaily: normalizeFreeDaily(quota.freeDaily, now) };
  }
  return {
    id: input.id,
    label: input.label.trim() || "ChatGPT 账号",
    profile,
    enabled: input.enabled ?? true,
    health: input.health ?? "unknown",
    cookie: input.cookie,
    accessToken: input.accessToken,
    tokenExpiresAt: input.tokenExpiresAt,
    proxy: input.proxy,
    deviceId: input.deviceId,
    userAgent: input.userAgent,
    accountRemoteId: input.accountRemoteId,
    identity,
    quota,
    cooldown: input.cooldown && Number.isFinite(input.cooldown.until) ? input.cooldown : undefined,
    checkedAt: input.checkedAt ?? 0,
    createdAt: input.createdAt ?? now,
    lastUsedAt: input.lastUsedAt ?? 0,
    message: input.message ?? "",
  };
}

function commit(rows: ChatGptAccount[]) {
  ensureDirectory(root);
  writeAtomicSync(indexPath, JSON.stringify(rows), { mode: 0o600 });
  return rows;
}

export function accounts(): readonly ChatGptAccount[] {
  ensureDirectory(root);
  try {
    const info = lstatSync(indexPath, { throwIfNoEntry: false });
    if (!info) return [];
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("ChatGPT 账号索引不是普通文件。");
    const parsed = registrySchema.parse(JSON.parse(readFileSync(indexPath, "utf8")));
    return parsed.map(item => normalizeRow(item as unknown as AccountRowInput));
  } catch (cause) {
    if (cause instanceof SyntaxError || cause instanceof z.ZodError) throw new Error("ChatGPT 账号索引损坏，请检查数据目录。");
    throw cause;
  }
}

export function account(id: string) {
  const row = accounts().find(item => item.id === id);
  if (!row) throw Object.assign(new Error("ChatGPT 账号不存在，请刷新列表。"), { status: 404 });
  return row;
}

export function createAccount(label?: string): ChatGptAccount {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    label: label?.trim().slice(0, 80) || "ChatGPT 账号",
    profile: null,
    enabled: true,
    health: "waiting",
    checkedAt: 0,
    createdAt: now,
    lastUsedAt: 0,
    message: "请在独立浏览器窗口中完成 ChatGPT 登录。",
  };
}

export function saveAccount(row: ChatGptAccount) {
  const rows = [...accounts()];
  const index = rows.findIndex(item => item.id === row.id);
  if (index < 0) rows.push(row);
  else rows[index] = row;
  return commit(rows);
}

export function dropAccountRecord(id: string) {
  return commit(accounts().filter(item => item.id !== id));
}

export async function removeAccount(id: string) {
  const row = account(id);
  const profile = normalizeProfileId(row.profile);
  if (profile) await rm(profilePath(profile), { recursive: true, force: true }).catch(() => {});
  return commit(accounts().filter(item => item.id !== id));
}

export function countCookies(cookie?: string) {
  if (!cookie) return 0;
  return cookie.split(";").map(item => item.trim()).filter(Boolean).length;
}

export function publicAccount(row: ChatGptAccount): ChatGptPublicAccount {
  const normalized = normalizeRow(row);
  const inCooldown = Boolean(normalized.cooldown && normalized.cooldown.until > Date.now());
  return {
    id: normalized.id,
    label: normalized.label,
    profile: normalized.profile ? "saved" : null,
    enabled: normalized.enabled,
    health: normalized.health,
    identity: normalized.identity,
    quota: normalized.quota,
    cooldown: normalized.cooldown,
    cooldownRemainingText: inCooldown && normalized.cooldown ? formatDurationFromMs(normalized.cooldown.until - Date.now()) : undefined,
    inCooldown,
    cookieSaved: Boolean(normalized.cookie),
    cookieCount: countCookies(normalized.cookie),
    hasAccessToken: Boolean(normalized.accessToken),
    proxy: normalized.proxy,
    checkedAt: normalized.checkedAt,
    createdAt: normalized.createdAt,
    lastUsedAt: normalized.lastUsedAt,
    message: normalized.message,
  };
}
