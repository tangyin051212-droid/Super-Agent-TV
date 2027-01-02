import { createHash, randomUUID } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { lstat, mkdir, readFile, realpath, writeAtomic } from "@super-agent-tv/file";
import type { ProviderProgress, ProviderTaskData } from "@super-agent-tv/providers";
import type { GeneratedMedia, MediaGenerationRequest } from "@super-agent-tv/tools-scaffold/runtime";
import type { AuthIdentity } from "@super-agent-tv/multi-tenant-auth";
import type { ModelOutcome } from "@super-agent-tv/multi-tenant-gateway/types";
import { audioGenerationSchema, imageGenerationSchema, videoGenerationSchema } from "@/utils/media/schemas";
import { z } from "zod";
import { error, errorFromCause, success } from "@/lib/responseFormat";
import conf from "@/utils/conf";
import { generateMedia, isMediaNotSubmitted, type MediaGenerationCheckpoint } from "@/utils/media/generation";
import { lockWorkspaceFiles, resolveWorkspacePath } from "@/utils/workspace/files";
import { modelGateway } from "@/utils/multiTenant/gateway";
import { readPriceReference } from "@/utils/media/priceReference";
import { closeTaskAccountWindows, openTaskAccount, trackTaskAccount } from "@/utils/media/taskAccount";
import { threadPath } from "@/utils/muse/reply";

const maxRecordSize = 16 * 1024 * 1024;
const maxBlobSize = 140 * 1024 * 1024;
const mediaTypeSchema = z.enum(["image", "video", "audio"]);
const relativePathSchema = z.string().min(1).max(4096).refine(value => !/^[\\/]|[:\u0000-\u001f]/.test(value)
  && value.split(/[\\/]/).every(part => part && part !== "." && part !== ".."));
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const mediaSchema = z.strictObject({ path: relativePathSchema, mimeType: z.string().min(1).max(256), mediaType: mediaTypeSchema });
const checkpointSchema = z.strictObject({
  providerData: z.record(z.string(), z.json()).optional(),
  assets: z.array(z.strictObject({
    type: z.literal("url"), mediaType: mediaTypeSchema, url: z.string().regex(/^https?:\/\//i),
    mimeType: z.string().optional(), name: z.string().optional(),
  })).optional(),
  assetCount: z.number().int().positive().optional(),
  files: z.array(mediaSchema.extend({ index: z.number().int().nonnegative(), hash: hashSchema })).optional(),
});
const blobSchema = z.strictObject({
  path: z.array(z.union([z.string(), z.number().int().nonnegative()])).min(1).max(32),
  hash: hashSchema, size: z.number().int().positive().max(maxBlobSize),
});
const requestSchemas = { image: imageGenerationSchema, video: videoGenerationSchema, audio: audioGenerationSchema };
const recordSchema = z.strictObject({
  version: z.literal(1), taskId: z.uuid(), cwd: z.string().min(1).max(4096),
  mediaType: mediaTypeSchema.optional(),
  request: z.union([imageGenerationSchema, videoGenerationSchema, audioGenerationSchema]).optional(),
  nodeId: z.string().min(1).max(512).optional(), canvasPath: relativePathSchema.optional(),
  ownerUserId: z.uuid().optional(), modelRouteCipher: z.string().min(1).max(8 * 1024 * 1024).optional(),
  chargeId: z.string().min(1).max(128).optional(),
  chargeStatus: z.enum(["settled", "released", "pendingReview"]).optional(),
  state: z.enum(["running", "interrupted", "succeeded", "failed", "cancelled"]),
  replyText: z.string().optional(),
  createdAt: z.number().finite().nonnegative(), updatedAt: z.number().finite().nonnegative(),
  checkpoint: checkpointSchema,
  blobs: z.array(blobSchema).optional(),
  result: z.strictObject({ code: z.number().int(), data: z.array(mediaSchema).nullable(), message: z.string() }).optional(),
}).superRefine((record, context) => {
  const issue = (message: string) => context.addIssue({ code: "custom", message });
  if (!record.request || !record.mediaType) {
    if (record.state !== "cancelled" || record.request || record.mediaType) issue("任务缺少生成请求");
  } else if (!requestSchemas[record.mediaType].safeParse(record.request).success) issue("任务生成请求无效");
  if (record.state === "running" ? record.result !== undefined : record.result === undefined) issue("任务状态与结果不一致");
  if (record.state === "succeeded" && (record.result?.code !== 200 || !record.result.data?.length)) issue("任务成功结果无效");
  if (record.result && record.state !== "succeeded" && (record.result.code === 200 || record.result.data !== null)) issue("任务错误结果无效");
  const { assetCount, assets, files } = record.checkpoint;
  if (assets && (assetCount !== assets.length || assets.some(asset => asset.mediaType !== record.mediaType))) issue("任务媒体结果无效");
  if (files?.length && (assetCount === undefined || new Set(files.map(file => file.index)).size !== files.length
    || files.some(file => file.index >= assetCount || file.mediaType !== record.mediaType))) issue("任务文件索引无效");
  if (record.result?.data?.some(file => file.mediaType !== record.mediaType)) issue("任务结果类型无效");
  if (record.blobs?.length && (!record.checkpoint.providerData || new Set(record.blobs.map(blob => JSON.stringify(blob.path))).size !== record.blobs.length)) issue("任务媒体引用无效");
});

type TaskRecord = Omit<z.infer<typeof recordSchema>, "blobs" | "checkpoint"> & { checkpoint: MediaGenerationCheckpoint };
const accountWindowSchema = z.strictObject({
  id: z.uuid(), accountId: z.string().min(1).max(256), taskId: z.uuid(), providerId: z.string(), createdAt: z.number(),
});
type BlobReference = z.infer<typeof blobSchema>;
export type MediaTaskProgress = ProviderProgress & {
  updatedAt: number;
  stageStartedAt: number;
};
export type MediaTaskNotice = {
  id: string;
  type: "warning" | "info";
  title?: string;
  message: string;
  createdAt: number;
};
type MediaTask = {
  key: string;
  record: TaskRecord;
  accountWindow?: { id: string; accountId: string };
  blobs: BlobReference[];
  prepared?: { source: ProviderTaskData; data: ProviderTaskData; blobs: BlobReference[] };
  active: boolean;
  progress?: MediaTaskProgress;
  notices?: MediaTaskNotice[];
  controller?: AbortController;
  settledAt?: number;
  persistenceError?: unknown;
  completion?: Promise<void>;
  chargeFinalized?: boolean;
};
type TaskOwner = { nodeId?: string; canvasPath?: string };

// ACT: 单进程最多 1000 个执行中任务；磁盘记录保留，结束后只释放五分钟未用的内存缓存。
const tasks = new Map<string, MediaTask>();
const operations = new Map<string, Promise<void>>();
let activeCount = 0;
let suspending = false;

// 退出只停止本进程的轮询和重试。保留磁盘上的运行记录及原回执，供下次打开画布恢复。
export async function suspendMediaTasks() {
  suspending = true;
  clearInterval(cleanupTimer);
  const active = [...tasks.values()].filter(task => task.active);
  for (const task of active) task.controller?.abort(new Error("应用正在退出"));
  await Promise.allSettled([closeTaskAccountWindows(), ...active.map(task => task.completion)]);
}

function invalid(message: string, status = 400): never { throw Object.assign(new Error(message), { status }); }
function requireOwner(owner?: AuthIdentity | null) {
  if (modelGateway.enabled() && !owner) invalid("请先登录 Toonflow", 401);
}
function assertOwner(task: MediaTask, owner?: AuthIdentity | null) {
  if (owner?.role === "admin") return;
  if (task.record.ownerUserId ? owner?.role !== "user" || task.record.ownerUserId !== owner.id : owner?.role === "user") {
    invalid("只能访问当前账号的媒体任务", 403);
  }
}
function identity(value: string) { return process.platform === "win32" ? value.toLowerCase() : value; }
function taskPath(cwd: string, taskId: string) {
  z.uuid().parse(taskId);
  return join(dirname(conf.path), "mediaTasks", `workspace${createHash("sha256").update(identity(cwd)).digest("hex")}`, `task${taskId.replaceAll("-", "").toLowerCase()}.json`);
}
function serialize(value: unknown) {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item);
}
async function locked<T>(key: string, action: () => Promise<T>): Promise<T> {
  const next = (operations.get(key) ?? Promise.resolve()).then(action);
  // 队列只释放前一操作的占位；其错误仍由对应调用方接收。
  const tail = next.then(() => {}, () => {});
  operations.set(key, tail);
  try { return await next; }
  finally { if (operations.get(key) === tail) operations.delete(key); }
}
async function privateDirectory(path: string, create: boolean) {
  for (const folder of [dirname(path), path]) {
    let info = await lstat(folder).catch((cause: NodeJS.ErrnoException) => { if (cause.code === "ENOENT") return null; throw cause; });
    if (!info && create) {
      await mkdir(folder, { mode: 0o700 }).catch((cause: NodeJS.ErrnoException) => { if (cause.code !== "EEXIST") throw cause; });
      info = await lstat(folder);
    }
    if (!info) return false;
    if (!info.isDirectory() || info.isSymbolicLink()) invalid("任务数据目录不能是文件或符号链接", 403);
  }
  return true;
}
async function readPrivateFile(path: string, maxSize: number) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxSize) invalid("任务记录或媒体文件无效");
  const bytes = await readFile(path);
  if (bytes.length > maxSize) invalid("任务记录或媒体文件过大");
  return bytes;
}

async function prepareBlobs(task: MediaTask) {
  const data = task.record.checkpoint.providerData;
  if (!data) { task.prepared = undefined; task.blobs = []; return { data, blobs: [] as BlobReference[] }; }
  if (task.blobs.length) return { data, blobs: task.blobs };
  if (task.prepared?.source === data) return task.prepared;
  const blobs: BlobReference[] = [];
  async function copy(value: ProviderTaskData[string], path: BlobReference["path"]): Promise<ProviderTaskData[string]> {
    if (typeof value === "string" && value.length > 4096 && /^data:(?:image|audio|video)\/[^,]*;base64,/i.test(value)) {
      const size = Buffer.byteLength(value, "utf8");
      if (size > maxBlobSize) invalid("任务参考媒体超过大小限制");
      const hash = createHash("sha256").update(value).digest("hex");
      const file = join(dirname(task.key), `media${hash}.bin`);
      const known = task.prepared?.blobs.some(blob => blob.hash === hash && blob.size === size);
      const info = known ? await lstat(file).catch((cause: NodeJS.ErrnoException) => { if (cause.code === "ENOENT") return null; throw cause; }) : undefined;
      // 同一任务推进阶段时复用已写入的素材，避免每次保存凭据都重写大文件；恢复时仍验证完整哈希。
      if (!info?.isFile() || info.isSymbolicLink() || info.size !== size) {
        try { await writeAtomic(file, value, { exclusive: true, mode: 0o600 }); }
        catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
          const bytes = await readPrivateFile(file, maxBlobSize);
          if (bytes.length !== size || createHash("sha256").update(bytes).digest("hex") !== hash) invalid("任务参考媒体校验失败");
        }
      }
      blobs.push({ path, hash, size });
      return "";
    }
    if (Array.isArray(value)) {
      const result: ProviderTaskData[string][] = [];
      for (const [index, child] of value.entries()) result.push(await copy(child, [...path, index]));
      return result;
    }
    if (value && typeof value === "object") {
      const entries: [string, ProviderTaskData[string]][] = [];
      for (const [key, child] of Object.entries(value)) entries.push([key, await copy(child, [...path, key])]);
      return Object.fromEntries(entries);
    }
    return value;
  }
  task.prepared = { source: data, data: await copy(data, []) as ProviderTaskData, blobs };
  return task.prepared;
}

async function restoreBlobs(task: MediaTask) {
  if (!task.blobs.length) return;
  const source = task.record.checkpoint.providerData;
  if (!source) invalid("任务缺少媒体恢复数据");
  const data = structuredClone(source);
  for (const blob of task.blobs) {
    let parent: ProviderTaskData[string] = data;
    for (const key of blob.path.slice(0, -1)) {
      if (!parent || typeof parent !== "object" || !Object.hasOwn(parent, key)) invalid("任务媒体引用路径无效");
      parent = (parent as Record<string | number, ProviderTaskData[string]>)[key];
    }
    const key = blob.path.at(-1)!;
    if (!parent || typeof parent !== "object" || !Object.hasOwn(parent, key)
      || (parent as Record<string | number, unknown>)[key] !== "") invalid("任务媒体引用位置无效");
    const bytes = await readPrivateFile(join(dirname(task.key), `media${blob.hash}.bin`), maxBlobSize);
    if (bytes.length !== blob.size || createHash("sha256").update(bytes).digest("hex") !== blob.hash) invalid("任务参考媒体校验失败");
    const value = bytes.toString("utf8");
    if (!/^data:(?:image|audio|video)\/[^,]*;base64,/i.test(value)) invalid("任务参考媒体内容无效");
    Object.defineProperty(parent, key, { value, enumerable: true, configurable: true, writable: true });
  }
  task.prepared = { source: data, data: source, blobs: task.blobs };
  task.record.checkpoint.providerData = data;
  task.blobs = [];
}

async function persist(task: MediaTask, exclusive = false) {
  try {
    await privateDirectory(dirname(task.key), true);
    const prepared = await prepareBlobs(task);
    task.record.updatedAt = Date.now();
    const stored = recordSchema.parse({ ...task.record, checkpoint: { ...task.record.checkpoint, providerData: prepared.data }, blobs: prepared.blobs });
    const content = JSON.stringify(stored);
    if (Buffer.byteLength(content, "utf8") > maxRecordSize) invalid("任务元数据不能超过 16 MB");
    await writeAtomic(task.key, content, { exclusive, mode: 0o600 });
    task.persistenceError = undefined;
    if (task.record.state === "cancelled") task.controller?.abort(new Error("生成已取消"));
  } catch (cause) { task.persistenceError = cause; throw cause; }
}

async function load(cwd: string, taskId: string, key: string, owner?: AuthIdentity | null) {
  const cached = tasks.get(key);
  if (cached) { assertOwner(cached, owner); cached.settledAt = cached.active ? undefined : Date.now(); return cached; }
  if (!await privateDirectory(dirname(key), false)) return undefined;
  let bytes: Buffer;
  try { bytes = await readPrivateFile(key, maxRecordSize); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw cause; }
  const stored = recordSchema.parse(JSON.parse(bytes.toString("utf8")));
  const { blobs, ...record } = stored;
  const task: MediaTask = { key, record, blobs: blobs ?? [], active: false, settledAt: Date.now() };
  assertOwner(task, owner);
  if (identity(stored.cwd) !== identity(cwd) || stored.taskId.toLowerCase() !== taskId.toLowerCase()) invalid("任务不属于当前工作区", 403);
  if (stored.canvasPath) await resolveWorkspacePath(cwd, stored.canvasPath, true);
  if (supportsTaskAccount(record)) await restoreTaskAccount(task);
  tasks.set(key, task);
  return task;
}

async function resumable(task: MediaTask) {
  const { checkpoint, state } = task.record;
  if (state !== "running" && state !== "interrupted") return false;
  if (checkpoint.providerData || checkpoint.assets?.length) return true;
  if (!checkpoint.assetCount || checkpoint.files?.length !== checkpoint.assetCount) return false;
  for (const file of checkpoint.files) {
    const { path } = await resolveWorkspacePath(task.record.cwd, file.path, true);
    const info = await lstat(path).catch((cause: NodeJS.ErrnoException) => { if (cause.code === "ENOENT") return null; throw cause; });
    if (!info?.isFile() || info.isSymbolicLink()) return false;
  }
  return true;
}

function publicData(task: MediaTask) {
  const data = task.record.checkpoint.providerData;
  if (!data || data.browserResult === "doubaoImage" || task.blobs.length || task.prepared?.blobs.length) return undefined;
  const pending: unknown[] = [data];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") {
      if (/^data:/i.test(value)) return undefined;
      if (/^https?:\/\//i.test(value)) {
        try { const url = new URL(value); if (url.search || url.username || url.password) return undefined; }
        catch { return undefined; }
      }
    } else if (value && typeof value === "object") for (const child of Object.values(value)) pending.push(child);
  }
  return data;
}

const stageRank: Record<ProviderProgress["stage"], number> = {
  preparing: 0,
  submitting: 1,
  queued: 2,
  generating: 3,
  downloading: 4,
  saving: 5,
};

function updateTaskProgress(task: MediaTask, next: ProviderProgress) {
  if (task.record.state !== "running") return;
  const now = Date.now();
  if (next.notice?.id && next.notice.message?.trim()) {
    task.notices ??= [];
    if (!task.notices.some(item => item.id === next.notice!.id)) {
      task.notices.push({
        id: next.notice.id,
        type: next.notice.type === "info" ? "info" : "warning",
        ...(next.notice.title ? { title: next.notice.title.slice(0, 80) } : {}),
        message: next.notice.message.trim().slice(0, 300),
        createdAt: now,
      });
      if (task.notices.length > 20) task.notices.splice(0, task.notices.length - 20);
    }
  }
  const prev = task.progress;
  const percent = typeof next.percent === "number" && Number.isFinite(next.percent)
    ? Math.max(0, Math.min(99, Math.round(next.percent)))
    : undefined;
  const message = typeof next.message === "string" && next.message.trim()
    ? next.message.trim().slice(0, 120)
    : undefined;
  const stageChanged = !prev || prev.stage !== next.stage;

  // 同阶段非精确进度不倒退；精确进度或阶段切换（含重试切号）直接更新。
  let finalPercent = percent;
  if (!stageChanged && !next.exact && prev?.percent !== undefined) {
    finalPercent = percent === undefined ? prev.percent : Math.max(prev.percent, percent);
  }
  // 同一请求里如果已有更靠后的精确进度，不被低阶段通用探测回退（显式重试切回 submitting/queued 或带最新 replyText 时允许更新）。
  const hasNewReplyText = typeof next.replyText === "string" && next.replyText.trim().length > 0;
  const muse = isMuseMedia(task.record);
  const webPreparation = isWebImage(task.record) && prev && stageRank[prev.stage] < stageRank.generating;
  if (prev && !muse && !webPreparation && !next.exact && stageRank[next.stage] < stageRank[prev.stage] && !hasNewReplyText
    && !message?.includes("重试") && !message?.includes("切换") && !message?.includes("排队") && !message?.includes("等待")) {
    return;
  }

  // Muse 的文字可能早于成品很久。原文随任务保存，不能因进度刷新、恢复或终态移除。
  if (muse && hasNewReplyText && next.replyText !== task.record.replyText) {
    const text = next.replyText;
    task.record.replyText = text;
    void locked(task.key, async () => {
      if (task.record.state === "running" && task.record.replyText === text) await persist(task);
    }).catch(cause => console.error("保存 Muse 文字回复失败", cause));
  }
  const replyText = muse ? task.record.replyText : next.replyText !== undefined
    ? (next.replyText.trim() ? next.replyText.trim().slice(0, 2000) : undefined)
    : prev?.replyText;

  task.progress = {
    stage: next.stage,
    ...(muse && next.step && /^[a-z][a-z0-9]{0,63}$/i.test(next.step) ? { step: next.step } : {}),
    ...(finalPercent !== undefined ? { percent: finalPercent } : {}),
    ...(message ? { message } : {}),
    ...(next.exact ? { exact: true } : {}),
    ...(replyText ? { replyText } : {}),
    updatedAt: now,
    stageStartedAt: stageChanged ? now : prev.stageStartedAt,
  };
}

function supportsTaskAccount(record: TaskRecord) {
  return !!record.nodeId && !!record.canvasPath && !record.ownerUserId && !record.modelRouteCipher && !modelGateway.enabled()
    && ["muse", "doubao", "geminiWeb", "chatgptWeb"].includes(record.request?.providerId ?? "");
}

// 旧版任务与 checkpoint 都是严格结构，providerData 非空还会触发任务恢复。账号映射独立保存在
// 同一私有任务目录，仅换号时写入，随任务缓存加载一次。只保存本机账号 ID，不复制登录凭据。
async function restoreTaskAccount(task: MediaTask) {
  const { record } = task;
  try {
    const bytes = await readPrivateFile(task.key + ".account", 4096);
    const saved = accountWindowSchema.parse(JSON.parse(bytes.toString("utf8")));
    if (saved.taskId !== record.taskId || saved.providerId !== record.request?.providerId || saved.createdAt !== record.createdAt) {
      invalid("账号记录不属于当前任务", 409);
    }
    task.accountWindow = { id: saved.id, accountId: saved.accountId };
    return;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("读取任务账号记录失败", record.taskId);
      return;
    }
  }
  // 旧版只在 Muse 的原会话回执中留下了可靠的账号 ID。无回执时不能根据当前账号池推测。
  const receipt = record.checkpoint.providerData;
  if (isMuseMedia(record) && receipt?.browserResult === "muse"
    && receipt.kind === record.mediaType && typeof receipt.accountId === "string" && /^muse_[a-f0-9]{10}$/.test(receipt.accountId)
    && typeof receipt.path === "string" && threadPath.test(receipt.path)) {
    task.accountWindow = { id: randomUUID(), accountId: receipt.accountId };
  }
}

function assignTaskAccount(task: MediaTask, accountId: string) {
  const { record } = task;
  if (record.state !== "running" || !supportsTaskAccount(record)) return false;
  if (task.accountWindow?.accountId === accountId) return true;
  const entry = { id: randomUUID(), accountId };
  task.accountWindow = entry;
  // 与取消和终态使用同一队列，避免用户刚分配到账号就停止时遗失记录。
  void locked(task.key, async () => {
    if (task.accountWindow !== entry) return;
    const saved = accountWindowSchema.parse({
      ...entry, taskId: record.taskId, providerId: record.request?.providerId, createdAt: record.createdAt,
    });
    if (!await privateDirectory(dirname(task.key), false)) invalid("任务数据目录不存在", 404);
    await writeAtomic(task.key + ".account", JSON.stringify(saved), { mode: 0o600 });
  }).catch(cause => console.error("保存任务账号失败", cause));
  return true;
}

export async function openAccount(cwd: string, taskId: string, nodeId: string, canvasPath: string, accountWindowId: string) {
  // 只读取任务记录，不能触发恢复或重新分配。释放任务锁后再启动窗口，以免阻塞取消和回执落盘。
  cwd = await realpath(cwd);
  const key = taskPath(cwd, taskId);
  const task = await locked(key, () => load(cwd, taskId, key));
  if (!task || task.record.nodeId !== nodeId || task.record.canvasPath !== canvasPath) invalid("生成任务不存在", 404);
  const { record } = task;
  const account = task.accountWindow;
  if (!account || !record.request) invalid("当前没有可查看的账号，请等待任务分配账号", 409);
  const checkCurrent = () => {
    if (suspending) invalid("应用正在退出", 503);
    if (!supportsTaskAccount(record) || task.accountWindow?.id !== accountWindowId) invalid("本次任务已切换账号，请使用节点上的新入口", 409);
  };
  checkCurrent();
  const receipt = record.checkpoint.providerData;
  const path = receipt?.accountId === account.accountId && typeof receipt.path === "string" ? receipt.path : undefined;
  await openTaskAccount(account.id, record.request.providerId, account.accountId, task.controller?.signal, path, checkCurrent);
}

async function snapshot(task: MediaTask, owner?: AuthIdentity | null, allowAccount = false) {
  const { taskId, state, nodeId, canvasPath, result, replyText } = task.record;
  const accountWindowId = allowAccount && !owner && supportsTaskAccount(task.record) ? task.accountWindow?.id : undefined;
  return { taskId, state, resumable: await resumable(task), nodeId, canvasPath,
    ...(accountWindowId ? { accountWindowId } : {}),
    ...(replyText ? { replyText } : {}),
    ...(state === "running" && task.progress ? { progress: accountWindowId ? { ...task.progress, accountWindowId } : task.progress } : {}),
    ...(task.notices?.length ? { notices: task.notices } : {}),
    ...(owner?.role === "user" ? {} : { providerData: publicData(task) }), ...(result ? { result } : {}) };
}

async function finalizeCharge(task: MediaTask, outcome: ModelOutcome) {
  const { record } = task;
  if (!record.chargeId) return;
  const charge = await modelGateway.finalize(record.chargeId, record.ownerUserId, outcome);
  if (charge) record.chargeStatus = charge.status === "held" ? "pendingReview" : charge.status;
  task.chargeFinalized = charge?.status !== "held";
  return charge;
}

async function settleCharge(task: MediaTask, files: GeneratedMedia[], signal = task.controller?.signal) {
  const { record } = task;
  if (!record.chargeId || !record.ownerUserId || task.chargeFinalized) return;
  if (record.chargeStatus === "settled" || record.chargeStatus === "released") { task.chargeFinalized = true; return; }
  if (!record.modelRouteCipher || !record.request || !record.mediaType) invalid("媒体任务扣费记录无效", 409);
  if (!files.length) invalid("媒体任务扣费记录无效", 409);
  let seconds = 0;
  let durationKnown = record.mediaType === "video";
  const paths = await Promise.all(files.map(file => resolveWorkspacePath(record.cwd, file.path)));
  const release = lockWorkspaceFiles(paths.map(item => item.path));
  try {
    // 交付和计量都绑定私有哈希；业务锁阻止 HTTP 在核验和探测之间替换输出，不重复持有文件原语锁。
    for (const [index, file] of files.entries()) {
      signal?.throwIfAborted();
      const original = record.checkpoint.files?.find(item => item.path === file.path && item.mimeType === file.mimeType && item.mediaType === file.mediaType);
      const bytes = await readPrivateFile(paths[index]!.path, 100 * 1024 * 1024);
      if (!original || createHash("sha256").update(bytes).digest("hex") !== original.hash) invalid("任务结果文件已被修改，不能覆盖", 409);
      if (record.mediaType === "video") {
        const metadata = await readPriceReference(record.cwd, file, "video", signal);
        if (!metadata.duration || !Number.isFinite(metadata.duration) || metadata.duration <= 0) durationKnown = false;
        else seconds += metadata.duration;
      }
    }
  } finally { release(); }
  signal?.throwIfAborted();
  // ACT: 媒体仅证明交付与实际用量，缺失时长是否阻止结算由统一网关按价格快照决定。
  const charge = await finalizeCharge(task, { kind: "usage", usage: { requests: 1, ...(durationKnown ? { seconds } : {}) } });
  if (!charge || charge.status === "held") invalid("媒体任务扣费记录无效", 503);
}

async function releaseCharge(task: MediaTask, notSubmitted = false) {
  const { record } = task;
  if (!record.ownerUserId || task.chargeFinalized || !record.chargeId && !record.modelRouteCipher) return;
  if (record.chargeStatus === "settled" || record.chargeStatus === "released") { task.chargeFinalized = true; return; }
  if (!record.chargeId) {
    let existing;
    try { existing = await modelGateway.getCharge(record.taskId, record.ownerUserId); }
    catch (cause) { if ([403, 404].includes((cause as { status?: number } | null)?.status ?? 0)) return; throw cause; }
    if (existing.status !== "reserved") return;
    // ACT: taskId 可能被其他工作区或文本请求占用；按冻结快照和原 scope 证明同一预占后才可恢复并释放。
    try { await prepareCharge(task, true); }
    catch (cause) { if ([403, 409].includes((cause as { status?: number } | null)?.status ?? 0)) return; throw cause; }
  }
  if (record.checkpoint.files?.length) {
    // 输出记录写在公开文件之前；无法确认交付时保留预占，不能把取消作为拿到部分结果后的全额退款。
    record.chargeStatus = "pendingReview";
    try {
      await settleCharge(task, record.checkpoint.files.map(({ path, mimeType, mediaType }) => ({ path, mimeType, mediaType })), AbortSignal.timeout(15000));
    } catch {
      await persist(task);
      return;
    }
    await persist(task);
    return;
  }
  await finalizeCharge(task, notSubmitted ? { kind: "notSubmitted" }
    : { kind: record.state === "cancelled" ? "cancelled" : "failed", delivered: false });
}

async function reconcileCharge(task: MediaTask) {
  const previous = task.record.chargeStatus;
  if (task.record.state === "succeeded") await settleCharge(task, task.record.result?.data ?? []);
  else if (["failed", "cancelled"].includes(task.record.state)) await releaseCharge(task);
  if (task.record.chargeStatus !== previous) await persist(task);
}

async function prepareCharge(task: MediaTask, recoverExisting = false) {
  const { record } = task;
  if (!record.ownerUserId || record.chargeId) return false;
  if (!record.modelRouteCipher || !record.request || !record.mediaType) invalid("媒体任务扣费记录无效", 409);
  try {
    record.chargeId = await modelGateway.reserveSnapshot(record.mediaType, record.request.providerId, record.request.modelId,
      record.modelRouteCipher, record.request, {
        actor: { id: record.ownerUserId, role: "user" }, requestId: record.taskId,
        payload: record.request, scope: record.cwd, recoverExisting,
      });
  } catch (cause) {
    if ((cause as { status?: number } | null)?.status === 402) {
      record.state = "failed";
      record.result = { ...errorFromCause(cause), data: null };
      await persist(task);
    }
    throw cause;
  }
  if (!record.chargeId) invalid("媒体任务扣费记录无效", 409);
  await persist(task);
  return true;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("生成已取消", "AbortError"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException("生成已取消", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// 网页生图由各渠道在发送前选择账号、发送后等待原会话。任务层无法判断网页是否已经接收，不能重新发送。
function isWebImage(record: TaskRecord) {
  const request = record.request;
  return record.mediaType === "image" && (request?.providerId === "geminiWeb" || request?.providerId === "chatgptWeb"
    || (request?.providerId === "doubao" && !request.modelId.endsWith("-dola") && !record.modelRouteCipher));
}

function isMuseMedia(record: TaskRecord) {
  return record.request?.providerId === "muse" && (record.mediaType === "image" || record.mediaType === "video");
}

const nonRetryableParamPattern = /参数错误|参数无效|所选媒体模型不存在|请输入(?:图片|视频|音频)?(?:生成)?提示词|提示词不能为空|仅支持\s*720p|不支持该画幅比例|时长须为|参考图最多支持|参考图数量超过模型上限|生图最多支持|生视频最多支持|音乐最多支持|参考素材最多支持|Dola 网页暂无音乐生成技能|参考媒体(?:须为|为空|类型须为|需要工作目录)|参考 \d+ 指向的素材不存在|引用标记 .* 没有对应素材|拒绝生成该内容/i;

const terminalReplyCodes = new Set(["CHATGPT_REFUSAL", "CHATGPT_CONTENT_POLICY", "GEMINI_CONTENT_POLICY", "GEMINI_IMAGE_REFUSAL"]);

function isNonRetryableTaskError(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const e = cause as { code?: unknown; message?: unknown; name?: unknown };
  if (e.code === "INVALID_MEDIA_PARAMS" || terminalReplyCodes.has(String(e.code ?? ""))) return true;
  return nonRetryableParamPattern.test(String(e.message ?? ""));
}

function isQuotaLimitCause(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const e = cause as { status?: unknown; code?: unknown; message?: unknown };
  if (e.status === 429) return true;
  if (/^(?:CHATGPT_ALL_LIMIT|CHATGPT_QUOTA_LIMIT|DOUBAO_VIDEO_QUOTA_LIMIT|DOUBAO_DOLA_VIDEO_DAILY_QUOTA|DOUBAO_DOLA_IMAGE_DAILY_QUOTA|DOUBAO_QUOTA_LIMIT)$/.test(String(e.code ?? ""))) return true;
  return /额度已达上限|免费次数已用完|点数不足|额度已用完|全部账号.*(?:额度|点数)|weekly limit|usage limit|rate limit|limit reached/i.test(String(e.message ?? ""));
}

function shouldFallbackFreshSubmit(cause: unknown, round: number): boolean {
  if (round >= 2) return true;
  const msg = cause instanceof Error ? cause.message : String(cause ?? "");
  const code = (cause as { code?: string } | null)?.code;
  return code === "MEDIA_ASSET_URL_EXPIRED" || code === "MEDIA_RESUME_UNAVAILABLE"
    || /没有可恢复的供应商凭据|不能重新提交生成|未确认本轮消息|拒绝生成该内容|结果数量发生变化/.test(msg);
}

async function execute(task: MediaTask, initialResume: boolean) {
  const { record } = task;
  const signal = task.controller!.signal;
  const untrack = supportsTaskAccount(record) ? trackTaskAccount(signal, record.taskId, accountId => assignTaskAccount(task, accountId)) : undefined;
  let currentResume = initialResume;
  try {
    updateTaskProgress(task, {
      stage: initialResume ? "generating" : "submitting",
      percent: initialResume ? 20 : 5,
      message: initialResume ? "正在查询生成进度…" : "正在提交生成任务…",
    });

    for (let round = 0; ; round++) {
      signal.throwIfAborted();
      if (record.state !== "running") throw new DOMException("生成已取消", "AbortError");
      let causeForRetry: unknown;
      try {
        const files = await generateMedia(record.cwd, record.mediaType!, record.request!, signal, {
          taskId: record.taskId, resume: currentResume, checkpoint: record.checkpoint, modelRouteCipher: record.modelRouteCipher,
          onProgress: progress => updateTaskProgress(task, progress),
          save: patch => locked(task.key, async () => {
            if (record.state !== "running") throw new Error("生成已停止");
            Object.assign(record.checkpoint, patch);
            await persist(task);
          }),
        });
        await locked(task.key, async () => {
          if (record.state !== "running") return;
          await settleCharge(task, files);
          record.state = "succeeded";
          record.result = success(files);
          await persist(task);
        });
        return;
      } catch (cause) {
        causeForRetry = cause;
      }

      if (suspending && record.state === "running") return;
      // 用户主动取消（cancel 已将 state 落盘为 cancelled 并触发 controller.abort）：立即停止，不重试。
      if ((record.state as string) === "cancelled" || signal.aborted) {
        await locked(task.key, async () => {
          if (record.state === "running") {
            record.state = "cancelled";
            record.result = error("生成已取消", null, 499);
            await persist(task);
          }
          await releaseCharge(task).catch(() => undefined);
        });
        return;
      }

      // 网页生图与 Muse 的原会话恢复只由引擎处理，外层不得清空回执后重发。
      if (isMuseMedia(record) || isWebImage(record) || isNonRetryableTaskError(causeForRetry)) {
        try {
          await locked(task.key, async () => {
            if (record.state !== "running") return;
            const notSubmitted = isMediaNotSubmitted(causeForRetry);
            record.state = "failed";
            console.error(`[媒体任务终态停止] taskId=${record.taskId} provider=${record.request?.providerId} code=${(causeForRetry as { code?: string })?.code ?? ""} cause=${causeForRetry instanceof Error ? causeForRetry.message.slice(0, 300) : String(causeForRetry)}`);
            const result = errorFromCause(causeForRetry);
            const preferReply = terminalReplyCodes.has(String((causeForRetry as { code?: unknown })?.code ?? ""))
              ? String((causeForRetry as { replyText?: unknown })?.replyText ?? "").trim()
              : "";
            const realMsg = preferReply || (causeForRetry instanceof Error ? causeForRetry.message.trim() : String(causeForRetry || "").trim());
            const keepRealMsg = realMsg.length >= 2 && realMsg.length <= 2400;
            const timedOut = isMuseMedia(record) && (result.code === 504 || (causeForRetry as { code?: string })?.code === "MUSE_TIMEOUT");
            const message = isMuseMedia(record) && realMsg
              ? realMsg.replace("将自动重新提交", "请查看原会话，不会重复提交")
              : keepRealMsg ? realMsg.slice(0, 2000) : result.message;
            record.result = { ...result, message, code: timedOut ? 504 : result.code === 200 ? 500 : result.code, data: null };
            await persist(task);
            if (record.state === "failed") await releaseCharge(task, notSubmitted);
          });
        } catch (failure) { task.persistenceError = failure; console.error("保存媒体任务失败", failure); }
        return;
      }

      // 其余任何失败均不终止任务：自动退避 + 切换账号/重新提交，无限循环直到成功取回或用户主动取消。
      if (currentResume && shouldFallbackFreshSubmit(causeForRetry, round)) {
        currentResume = false;
        await locked(task.key, async () => {
          delete record.checkpoint.providerData;
          delete record.checkpoint.assets;
          delete record.checkpoint.assetCount;
          await persist(task).catch(() => undefined);
        });
      } else if (currentResume && causeForRetry && (causeForRetry as { code?: string }).code === "MEDIA_ASSET_URL_EXPIRED") {
        delete record.checkpoint.assets;
      }

      const quotaWait = isQuotaLimitCause(causeForRetry);
      const delayMs = quotaWait
        ? Math.min(60_000, 15_000 * Math.min(round + 1, 4))
        : Math.min(20_000, 4_000 + round * 2_000);
      const rawReason = causeForRetry instanceof Error ? causeForRetry.message : String(causeForRetry ?? "未知异常");
      const shortReason = rawReason.replace(/\s+/g, " ").trim().slice(0, 120);
      console.warn(`[媒体任务自动重试] taskId=${record.taskId} round=${round + 1} delay=${Math.round(delayMs / 1000)}s reason=${shortReason}`);
      try {
        updateTaskProgress(task, {
          stage: "queued",
          percent: Math.min(28, 10 + round * 2),
          message: quotaWait ? "账号额度暂时不足，正在自动排队等待并重试…" : "正在自动重试生成任务…",
          notice: {
            id: `auto-retry-${round + 1}`,
            type: "info",
            message: quotaWait
              ? `正在切换可用账号或等待额度恢复后自动重试（${shortReason}）`
              : `本次尝试未完成，正在自动重试并切换可用账号（${shortReason}）`,
          },
        });
      } catch { /* 进度通知失败不影响重试 */ }
      await sleepWithSignal(delayMs, signal);
    }
  } catch (cause) {
    if (suspending) return;
    // signal 中止等导致的意外退出：若是取消则落盘 cancelled，否则保持可恢复并在下次轮询时自动拉起。
    try {
      await locked(task.key, async () => {
        if (record.state !== "running") return;
        if (signal.aborted) {
          record.state = "cancelled";
          record.result = error("生成已取消", null, 499);
        } else {
          record.state = "interrupted";
          const realMsg = cause instanceof Error ? cause.message.trim() : String(cause || "");
          record.result = error(realMsg ? realMsg.slice(0, 300) : "生成中断，等待自动恢复", null, 503);
        }
        await persist(task);
      });
    } catch (failure) { task.persistenceError = failure; }
  } finally {
    untrack?.();
    await locked(task.key, async () => {
      task.active = false;
      task.progress = undefined;
      task.controller = undefined;
      task.settledAt = Date.now();
      activeCount--;
      if (task.prepared && task.prepared.source === record.checkpoint.providerData && task.prepared.blobs.length) {
        record.checkpoint.providerData = task.prepared.data;
        task.blobs = task.prepared.blobs;
        task.prepared = undefined;
      }
    });
  }
}

async function recoverTask(task: MediaTask) {
  const canResume = await resumable(task);
  if (!canResume && (isMuseMedia(task.record) || isWebImage(task.record))) {
    task.record.state = "failed";
    task.record.result = error(isMuseMedia(task.record)
      ? "Muse 生成已中断，缺少可恢复的原任务回执。为避免重复生成，请先在 Muse 查看原会话。"
      : "网页生图已中断，无法确认原任务结果。为避免重复生成，请先在平台查看原会话。", null, 409);
    await persist(task);
    await releaseCharge(task);
    return;
  }
  await launch(task, canResume);
}

async function launch(task: MediaTask, resume: boolean, exclusive = false) {
  if (suspending) invalid("应用正在退出", 503);
  if (task.active) return;
  if (task.record.ownerUserId && (!task.record.modelRouteCipher || !task.record.chargeId)) invalid("媒体任务扣费记录无效", 409);
  if (!resume && task.record.ownerUserId) {
    const chargeId = task.record.chargeId;
    if (!chargeId) invalid("媒体任务扣费记录无效", 409);
    const charge = await modelGateway.getCharge(chargeId, task.record.ownerUserId);
    if (!charge || charge.status !== "reserved") {
      task.record.state = "failed";
      task.record.chargeStatus = charge?.status === "settled" ? "settled" : charge?.status === "released" ? "released" : "pendingReview";
      task.record.result = error("媒体任务扣费状态已变更，不能重新提交", null, 409);
      await persist(task);
      invalid("媒体任务扣费状态已变更，不能重新提交", 409);
    }
  }
  if (activeCount >= 1000) {
    if (task.record.modelRouteCipher) {
      task.record.state = "failed";
      task.record.result = error("生成任务过多，请稍后重试", null, 429);
      await persist(task);
      await releaseCharge(task);
    }
    invalid("生成任务过多，请稍后重试", 429);
  }
  task.active = true;
  activeCount++;
  const previousState = task.record.state;
  const previousResult = task.record.result;
  try {
    await restoreBlobs(task);
    task.record.state = "running";
    task.record.result = undefined;
    task.notices = [];
    task.progress = {
      stage: resume ? "generating" : "submitting",
      percent: resume ? 20 : 4,
      message: resume ? "正在查询生成进度…" : "正在提交生成任务…",
      updatedAt: Date.now(),
      stageStartedAt: Date.now(),
    };
    task.controller = new AbortController();
    await persist(task, exclusive);
  } catch (cause) {
    task.record.state = previousState;
    task.record.result = previousResult;
    task.controller = undefined;
    task.active = false;
    activeCount--;
    throw cause;
  }
  if (suspending) task.controller.abort(new Error("应用正在退出"));
  task.completion = execute(task, resume);
}

export async function start(cwd: string, taskId: string, mediaType: "image" | "video" | "audio", request: MediaGenerationRequest,
  attachment: TaskOwner = {}, owner?: AuthIdentity | null) {
  requireOwner(owner);
  cwd = await realpath(cwd);
  const key = taskPath(cwd, taskId);
  const parsed = requestSchemas[mediaType].parse(request);
  if (attachment.nodeId !== undefined) z.string().min(1).max(512).parse(attachment.nodeId);
  if (attachment.canvasPath !== undefined) {
    relativePathSchema.parse(attachment.canvasPath);
    const resolved = await resolveWorkspacePath(cwd, attachment.canvasPath, true);
    attachment = { ...attachment, canvasPath: relative(cwd, resolved.path).replace(/\\/g, "/") };
  }
  return locked(key, async () => {
    const current = await load(cwd, taskId, key, owner);
    if (current) {
      if (current.record.request && serialize({ mediaType: current.record.mediaType, request: current.record.request, nodeId: current.record.nodeId, canvasPath: current.record.canvasPath })
        !== serialize({ mediaType, request: parsed, nodeId: attachment.nodeId, canvasPath: attachment.canvasPath })) invalid("相同任务 ID 不能用于不同的生成请求", 409);
      if (current.persistenceError) await persist(current);
      if (current.record.state === "running" && !current.active && (!current.record.ownerUserId || await prepareCharge(current, true))) {
        await recoverTask(current);
      }
      await reconcileCharge(current);
      return snapshot(current, owner);
    }
    if (activeCount >= 1000) invalid("生成任务过多，请稍后重试", 429);
    const modelRouteCipher = modelGateway.enabled()
      ? await modelGateway.capture(mediaType, parsed.providerId, parsed.modelId, parsed) : undefined;
    if (owner?.role === "user" && !modelRouteCipher) invalid("多租户模型路由尚未开启", 403);
    const now = Date.now();
    const task: MediaTask = { key, blobs: [], active: false, record: {
      version: 1, taskId, cwd, mediaType, request: parsed, ...attachment,
      ownerUserId: owner?.role === "user" ? owner.id : undefined, modelRouteCipher,
      state: "running", createdAt: now, updatedAt: now, checkpoint: {},
    } };
    try {
      // SQL 预占与文件提交不能原子完成；先保留提交意图，chargeId 成功落盘后才允许调用上游。
      await persist(task, true);
      tasks.set(key, task);
      await prepareCharge(task);
      await launch(task, false);
    } catch (cause) {
      task.settledAt = Date.now();
      if (!task.active && !task.persistenceError) {
        task.record.state = "failed";
        const failure = errorFromCause(cause);
        task.record.result = { ...failure, data: null };
        await persist(task);
        await releaseCharge(task);
      }
      throw cause;
    }
    return snapshot(task, owner);
  });
}

export async function status(cwd: string, taskIds: string[], resume = false, owner?: AuthIdentity | null, allowAccount = false, accountsOnly = false) {
  requireOwner(owner);
  cwd = await realpath(cwd);
  return Promise.all(taskIds.map(taskId => {
    const key = taskPath(cwd, taskId);
    return locked(key, async () => {
      const task = await load(cwd, taskId, key, owner);
      if (accountsOnly) {
        // 查看历史入口不应唤醒上次中断的任务或触发扣费处理。
        const record = task?.record;
        const accountWindowId = record && allowAccount && !owner && supportsTaskAccount(record) ? task?.accountWindow?.id : undefined;
        return { taskId, state: record?.state ?? "interrupted", nodeId: record?.nodeId, canvasPath: record?.canvasPath, accountWindowId };
      }
      if (!task) return { taskId, state: "interrupted" as const, resumable: false, result: error<GeneratedMedia[]>("生成任务不存在", null, 404) };
      if (task.persistenceError) await persist(task);
      await reconcileCharge(task);
      if (!task.active && task.record.state === "running" && (!task.record.ownerUserId || await prepareCharge(task, true))) {
        // 服务重启/进程异常退出导致仍在 running 的任务失去执行句柄：自动恢复执行，不让节点永久卡死或变成 interrupted。
        await recoverTask(task);
      }
      if (!task.active && task.record.state === "interrupted" && resume) {
        if (!task.record.ownerUserId || await prepareCharge(task, true)) await recoverTask(task);
      }
      return snapshot(task, owner, allowAccount);
    });
  }));
}

export async function cancel(cwd: string, taskIds: string[], owner?: AuthIdentity | null) {
  requireOwner(owner);
  cwd = await realpath(cwd);
  await Promise.all(taskIds.map(taskId => {
    const key = taskPath(cwd, taskId);
    return locked(key, async () => {
      let task = await load(cwd, taskId, key, owner);
      const now = Date.now();
      const exclusive = !task;
      if (!task) {
        task = { key, blobs: [], active: false, settledAt: now, record: {
          version: 1, taskId, cwd, ownerUserId: owner?.role === "user" ? owner.id : undefined,
          state: "cancelled", checkpoint: {}, createdAt: now, updatedAt: now,
          result: error<GeneratedMedia[]>("生成已取消", null, 499),
        } };
        tasks.set(key, task);
      } else if (["succeeded", "failed", "cancelled"].includes(task.record.state)) {
        if (task.persistenceError) await persist(task);
        await reconcileCharge(task);
        return;
      }
      task.record.state = "cancelled";
      task.record.result = error<GeneratedMedia[]>("生成已取消", null, 499);
      // 取消先落盘；包括尚未收到提交的 ID，防止乱序请求稍后创建付费任务。
      await persist(task, exclusive);
      await releaseCharge(task);
    });
  }));
}

export async function wait(cwd: string, taskId: string, owner?: AuthIdentity | null, signal?: AbortSignal): Promise<GeneratedMedia[]> {
  requireOwner(owner);
  if (signal?.aborted) { await cancel(cwd, [taskId], owner); signal.throwIfAborted(); }
  cwd = await realpath(cwd);
  const task = await load(cwd, taskId, taskPath(cwd, taskId), owner);
  if (!task) invalid("生成任务不存在", 404);
  let abort: (() => void) | undefined;
  try {
    await Promise.race([task.completion, new Promise<never>((_resolve, reject) => {
      abort = () => {
        void cancel(cwd, [taskId], owner).catch(() => { console.warn("取消媒体任务失败"); });
        reject(signal?.reason);
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    })]);
    signal?.throwIfAborted();
    const result = task.record.result;
    if (task.record.state === "succeeded" && result?.data) return result.data;
    throw Object.assign(new Error(result?.message ?? "媒体生成失败"), { status: result?.code ?? 500, taskId });
  } finally { if (abort) signal?.removeEventListener("abort", abort); }
}

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, task] of tasks) {
    if (!task.active && !task.persistenceError && !operations.has(key) && task.settledAt !== undefined && task.settledAt + 300000 <= now) tasks.delete(key);
  }
}, 30000);
cleanupTimer.unref();
