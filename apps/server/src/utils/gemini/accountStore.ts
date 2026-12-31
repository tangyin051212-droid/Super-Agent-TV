import { dirname, join } from "node:path";
import { lstatSync, mkdirSync, readFileSync, rm, writeAtomicSync } from "@super-agent-tv/file";
import conf from "@/utils/conf";
import { z } from "zod";
import type { AccountReadStatus } from "@/utils/media/errorNotice";
import type { GeminiQuotaSnapshot } from "./quota";

export type GeminiHealth = "unlinked" | "waiting" | "ready" | "unknown" | "expired" | "challenge";

export interface GeminiIdentity {
  name?: string;
  email?: string;
  avatar?: string;
  avatarSource?: string;
  plan?: string;
  checkedAt: number;
  /** 最近一次整套资料识别的结果状态，用于区分“登录已过期”与“网络连接异常”。 */
  profileStatus?: AccountReadStatus;
  profileNotice?: string;
}

export interface GeminiCapabilities {
  imageReferenceCount?: number;
  imageReferenceTypes?: string[];
  videoReferenceImageCount?: number;
  videoReferenceVideoCount?: number;
  videoReferenceTypes?: string[];
  videoMinSeconds?: number;
  videoMaxSeconds?: number;
  videoAudio?: boolean;
  aspectRatios?: string[];
  checkedAt: number;
  source: "page" | "official-help" | "page-and-help";
}

export interface GeminiStoredCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

export interface GeminiAccount {
  id: string;
  label: string;
  profile: string | null;
  enabled: boolean;
  identity?: GeminiIdentity;
  quota?: GeminiQuotaSnapshot;
  capabilities?: GeminiCapabilities;
  health: GeminiHealth;
  checkedAt: number;
  message: string;
  createdAt: number;
  lastUsedAt: number;
  cookies?: GeminiStoredCookie[];
}

const accountSchema = z.object({
  id: z.uuid(), label: z.string().min(1).max(80), profile: z.string().nullable(), enabled: z.boolean(),
  identity: z.object({ name: z.string().optional(), email: z.string().optional(), avatar: z.string().max(1_500_000).optional(), avatarSource: z.string().url().optional(), plan: z.string().optional(), checkedAt: z.number(), profileStatus: z.enum(["ok", "unavailable", "reauth", "empty"]).optional(), profileNotice: z.string().max(300).optional() }).optional(),
  quota: z.unknown().optional(), capabilities: z.unknown().optional(),
  health: z.enum(["unlinked", "waiting", "ready", "unknown", "expired", "challenge"]),
  checkedAt: z.number(), message: z.string().max(500), createdAt: z.number(), lastUsedAt: z.number(),
  cookies: z.array(z.object({ name: z.string(), value: z.string(), domain: z.string().optional(), path: z.string().optional(), expires: z.number().optional(), httpOnly: z.boolean().optional(), secure: z.boolean().optional(), sameSite: z.string().optional() })).max(600).optional(),
});
const registrySchema = z.array(accountSchema).transform(rows => rows as GeminiAccount[]);

const root = join(dirname(conf.path), "gemini");
const indexPath = join(root, "accounts.json");

function ensureDirectory(path: string) {
  mkdirSync(path, { mode: 0o700, recursive: true });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Gemini 账号目录不安全，请检查数据目录。");
  return path;
}

export function profilePath(id: string) {
  return join(ensureDirectory(join(ensureDirectory(root), "profiles")), z.uuid().parse(id));
}

export function ensureProfile(id: string) {
  return ensureDirectory(profilePath(id));
}

function commit(rows: GeminiAccount[]) {
  const next = registrySchema.parse(rows);
  ensureDirectory(root);
  writeAtomicSync(indexPath, JSON.stringify(next), { mode: 0o600 });
  current = next;
  return next;
}

let current: GeminiAccount[] | undefined;
export function accounts(): readonly GeminiAccount[] {
  if (current) return current;
  ensureDirectory(root);
  try {
    const info = lstatSync(indexPath, { throwIfNoEntry: false });
    if (!info) return current = [];
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Gemini 账号索引不是普通文件。");
    return current = registrySchema.parse(JSON.parse(readFileSync(indexPath, "utf8")));
  } catch (cause) {
    if (cause instanceof SyntaxError || cause instanceof z.ZodError) throw new Error("Gemini 账号索引损坏，请检查数据目录。");
    throw cause;
  }
}

export function account(id: string) {
  const row = accounts().find(item => item.id === id);
  if (!row) throw Object.assign(new Error("Gemini 账号不存在，请刷新列表。"), { status: 404 });
  return row;
}

export function newAccount(label?: string): GeminiAccount {
  const now = Date.now();
  return { id: crypto.randomUUID(), label: label?.trim() || "Gemini 账号", profile: null, enabled: true,
    health: "unlinked", checkedAt: 0, message: "请在独立浏览器窗口登录 Gemini。", createdAt: now, lastUsedAt: 0 };
}

export function saveAccount(row: GeminiAccount) {
  const rows = [...accounts()];
  const index = rows.findIndex(item => item.id === row.id);
  if (index < 0) rows.push(row); else rows[index] = row;
  return commit(rows);
}

/**
 * 账号卡片的统一操作入口：启用 / 停用、改名。停用的账号不参与调度，
 * 但已识别的资料与额度全部保留，重新启用后立即恢复展示。
 */
export function updateAccount(input: { accountId: string; label?: string; enabled?: boolean }) {
  const row = account(input.accountId);
  const label = input.label?.trim();
  const next = saveAccount({
    ...row,
    ...(label ? { label: label.slice(0, 80) } : {}),
    ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
  }).find(item => item.id === row.id)!;
  return publicAccount(next);
}

export async function removeAccount(id: string, options: { deleteProfile?: boolean } = {}) {
  const row = account(id);
  if (row.profile && options.deleteProfile !== false) {
    await rm(profilePath(row.profile), { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }).catch(() => undefined);
  }
  return commit(accounts().filter(item => item.id !== id));
}

export function publicAccount(row: GeminiAccount) {
  const { cookies: _cookies, ...rest } = row;
  return { ...rest, profile: Boolean(row.profile) ? "saved" : null };
}

export function resetStore() {
  current = undefined;
}
