import { DoubaoAccountError } from "@/utils/doubao/accountStore";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { lstat, mkdir, opendir, readFile, realpath, writeAtomic } from "@super-agent-tv/file";
import type { ProviderProgress, ProviderTaskData } from "@super-agent-tv/providers";
import type { GeneratedMedia, MediaGenerationRequest } from "@super-agent-tv/tools-scaffold/runtime";
import type { AuthIdentity } from "@super-agent-tv/multi-tenant-auth";
import type { ModelOutcome } from "@super-agent-tv/multi-tenant-gateway/types";
import { audioGenerationSchema, imageGenerationSchema, videoGenerationSchema } from "@/utils/media/schemas";
import { z } from "zod";
import { error, errorFromCause, success } from "@/lib/responseFormat";
import conf from "@/utils/conf";
import { generateMedia, isMediaNotSubmitted, resumeStage, type MediaGenerationCheckpoint } from "@/utils/media/generation";
import { lockWorkspaceFiles, resolveWorkspacePath } from "@/utils/workspace/files";
import { modelGateway } from "@/utils/multiTenant/gateway";
import { readPriceReference } from "@/utils/media/priceReference";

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
  createdAt: z.number().finite().nonnegative(), updatedAt: z.number().finite().nonnegative(),
  acceptedAt: z.number().finite().nonnegative().optional(),
  timeline: z.array(z.object({ at: z.number(), stage: z.string().max(24), step: z.string().max(40).optional() })).max(100).optional(),
  checkpoint: checkpointSchema,
  blobs: z.array(blobSchema).optional(),
  cancelledBy: z.enum(["request", "abort"]).optional(),
  firstFailure: z.strictObject({ code: z.number().int(), message: z.string() }).optional(),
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

function invalid(message: string, status = 400): never { throw Object.assign(new Error(message), { status }); }
function requireOwner(owner?: AuthIdentity | null) {
  if (modelGateway.enabled() && !owner) invalid("请先登录 Super-Agent-TV", 401);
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
  tasks.set(key, task);
  return task;
}

function hasBrowserReceipt(record: TaskRecord) {
  if (record.ownerUserId || record.modelRouteCipher || record.chargeId || !record.request) return false;
  const data = record.checkpoint.providerData;
  if (!data?.accountId) return false;
  if (record.request.providerId === "muse") return data.browserResult === "muse" && data.kind === record.mediaType && !!data.path;
  return record.request.providerId === "doubao" && data.browserResult === (record.mediaType === "image" ? "doubaoImage" : "doubao")
    && data.platform === (record.request.modelId.endsWith("-dola") ? "dola" : "doubao");
}

// 历史复查仅限本地浏览器回执。普通状态轮询和自动恢复均不能重新激活已取消任务。
export async function review(cwd: string, input: { canvasPath: string; nodeId: string; mediaType: "image" | "video"; taskId?: string }) {
  if (modelGateway.enabled()) invalid("仅支持本地账号作品复查", 403);
  cwd = await realpath(cwd);
  const canvas = await resolveWorkspacePath(cwd, relativePathSchema.parse(input.canvasPath), true);
  const canvasPath = relative(cwd, canvas.path).replaceAll("\\", "/");
  const matches = (record: TaskRecord) => identity(record.cwd) === identity(cwd) && record.canvasPath === canvasPath
    && record.nodeId === input.nodeId && record.mediaType === input.mediaType && hasBrowserReceipt(record);
  const taskId = input.taskId;
  if (taskId) {
    const key = taskPath(cwd, taskId);
    return locked(key, async () => {
      const task = await load(cwd, taskId, key);
      if (!task || !matches(task.record)) invalid("此节点没有对应的原任务回执", 404);
      if (task.persistenceError) await persist(task);
      if (task.active && task.record.state === "cancelled") invalid("原任务正在停止，请稍后复查", 409);
      // 只允许 resume 分支。成功记录直接返回已有文件，不再访问生成入口。
      if (!task.active && task.record.state !== "succeeded") await launch(task, true);
      return { taskId };
    });
  }
  const results: { taskId: string; createdAt: number; modelId: string; state: string; accepted: boolean }[] = [];
  const directory = dirname(taskPath(cwd, "00000000-0000-0000-0000-000000000000"));
  if (!await privateDirectory(directory, false)) return results;
  // 只在打开历史时按需读取，不把整个工作区的任务和大文件引用留在缓存里。
  for await (const entry of await opendir(directory)) {
    if (!entry.isFile() || !/^task[a-f0-9]{32}\.json$/.test(entry.name)) continue;
    const key = join(directory, entry.name);
    try {
      const record = tasks.get(key)?.record ?? recordSchema.parse(JSON.parse((await readPrivateFile(key, maxRecordSize)).toString("utf8")));
      if (!matches(record) || record.state === "succeeded" || taskPath(cwd, record.taskId) !== key) continue;
      results.push({ taskId: record.taskId, createdAt: record.createdAt, modelId: record.request!.modelId, state: record.state,
        accepted: !!record.acceptedAt || record.checkpoint.providerData?.accepted === true || !!record.timeline?.some(event => event.step === "sent") });
    } catch (cause) {
      if (cause instanceof SyntaxError || cause instanceof z.ZodError || (cause as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw cause;
    }
  }
  return results.sort((a, b) => b.createdAt - a.createdAt);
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
  if (data?.browserResult) return undefined;
  if (!data || task.blobs.length || task.prepared?.blobs.length) return undefined;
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
  const provider = task.record.request?.providerId;
  if (provider === "doubao" || provider === "muse") {
    const events = task.record.timeline ??= [];
    const step = next.step?.startsWith("slot:") ? "slot" : next.step && /^[a-zA-Z0-9_.-]{1,40}$/.test(next.step) ? next.step : undefined;
    if ((step && events.at(-1)?.step !== step) || events.at(-1)?.stage !== next.stage) {
      if (step === "sent") task.record.acceptedAt ??= now;
      events.push({ stage: next.stage, step, at: now });
      console.info("[媒体]", task.record.taskId.slice(0, 8), next.stage, step ?? "", now);
      if (step && ["sending", "awaitingReceipt", "sent", "confirmed", "validated", "recheck"].includes(step)) {
        void locked(task.key, async () => { if (task.record.state === "running") await persist(task); })
          .catch(() => console.warn("媒体阶段记录未写入"));
      }
      if (events.length > 100) events.splice(1, 1);
    }
  }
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
  // 同一请求里如果已有更靠后的精确进度，不被低阶段通用探测回退（显式重试切回 submitting/queued 时带消息允许更新）。
  if (prev && !next.step && !next.exact && stageRank[next.stage] < stageRank[prev.stage] && !message?.includes("重试") && !message?.includes("切换")) {
    return;
  }

  task.progress = {
    stage: next.stage,
    ...(finalPercent !== undefined ? { percent: finalPercent } : {}),
    ...(message ? { message } : {}),
    ...(next.exact ? { exact: true } : {}),
    updatedAt: now,
    stageStartedAt: stageChanged ? now : prev.stageStartedAt,
  };
}

async function snapshot(task: MediaTask, owner?: AuthIdentity | null) {
  const { taskId, state, nodeId, canvasPath, result } = task.record;
  return { taskId, state, resumable: await resumable(task), nodeId, canvasPath,
    ...(!modelGateway.enabled() && hasBrowserReceipt(task.record) && state !== "succeeded" ? { reviewable: true } : {}),
    ...(state === "running" && task.progress ? { progress: task.progress } : {}),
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

function mediaFailure(record: TaskRecord, cause: unknown) {
  const message = cause instanceof Error ? cause.message : "";
  // Dola 可能按近七天计算额度，不能按本地每日重置时间承诺明天恢复。
  if (record.request?.providerId === "doubao" && record.request.modelId.endsWith("-dola")
    && ((cause instanceof DoubaoAccountError && cause.step === "quota") || /额度不足|额度已耗尽/.test(message))) {
    return error("Dola 额度不足。", null, 422);
  }
  if (cause instanceof DoubaoAccountError) return error(cause.message, null, 422);
  if (message.startsWith("视频校验失败")) return error("视频校验失败，未取得符合要求的成品，请核对原任务。", null, 422);
  if (message.startsWith("图片校验失败")) return error("图片校验失败，未取得符合要求的原图，请核对原任务。", null, 422);

  const result = errorFromCause(cause);
  // 499 仅由主动取消产生。上游的中止、超时和页面异常不能冒充用户取消。
  const code = result.code === 499 ? 502 : result.code;
  const provider = record.request?.providerId;
  const step = record.timeline?.at(-1)?.step;
  if (record.request?.modelId.endsWith("-dola") && /Dola 返回了参考图(?:的转码副本|或重复图片)/.test(message)) {
    return error("Dola 返回的图片与参考图或已有结果过于相似，未写入画布，请核对原任务。", null, 422);
  }
  if (record.request?.modelId.endsWith("-dola") && step && Object.hasOwn(dolaHints, step)) return error(dolaHints[step]!, null, code);
  if (provider === "doubao" && !record.request?.modelId.endsWith("-dola") && message.startsWith("豆包官方下载")) {
    return error("未取回豆包官方原件，请在原对话检查「AI 生成水印设置」和下载提示，再复查原任务。未保存预览或代为确认。", null, 422);
  }
  if (provider === "doubao" && record.mediaType === "image" && step && Object.hasOwn(imageHints, step)) return error(imageHints[step]!, null, code);
  if (provider === "doubao" && step && Object.hasOwn(videoHints, step)) return error(videoHints[step]!, null, code);
  if ((provider === "doubao" || provider === "muse") && /未确认本轮消息/.test(message)) return error("平台未确认本轮消息，请检查原对话。为避免重复生成，未再次发送。", null, 409);
  if (provider === "doubao" && /平台要求付费或授权确认/.test(message)) return error("平台要求付费或授权，请在原对话中自行确认。", null, 422);
  if (provider === "doubao" && /平台要求确认视频参数/.test(message)) return error("平台要求确认视频参数，请在原对话中核对。", null, 422);
  if (provider === "doubao" || provider === "muse") {
    if (record.timeline?.at(-1)?.stage === "saving") return error("本地保存失败，请检查工作区和磁盘空间。", null, code);
    if (/未确认本轮视频回执|视频提交未确认|未能确认本轮回复/.test(message)) return error("未确认平台受理，请查看原对话，未重复提交。", null, code);
    if (/视频页面或参数未确认/.test(message)) return error("视频模式或参数未确认，本次未提交。", null, code);
    if (/导航到目标页面失败/.test(message)) return error("平台页面连接失败，请检查网络和账号浏览器。", null, code);
    if (/Muse 工作台未就绪|Muse 草稿或发送按钮未就绪/.test(message)) return error("平台页面连接失败，请检查网络和账号浏览器。", null, 503);
    if (/Muse 参考图上传未确认/.test(message)) return error("Muse 参考图未全部就绪，本次未提交。", null, code);
    if (/本轮视频已受理|Muse 等待本轮成品超时/.test(message)) return error("平台已受理，尚未取得成品，可稍后复查原任务。", null, code);
    if (/本轮视频成品|Muse 本轮成品下载失败/.test(message)) return error("已发现作品，正式文件下载或校验未通过。", null, code);
    if (/本轮成品|视频未交付|原图尚未取回/.test(message)) return error("本轮成品尚未取回或未通过校验，请复查原任务。", null, code);
    if (/音频涉及版权限制/.test(message)) return error("平台提示音频涉及版权限制，请修改提示词后重新生成。", null, 422);
    if (/Dola 拒绝生成该图片/.test(message)) return error("Dola 拒绝生成该图片，请修改提示词或参数后重试。", null, 422);
    if (/提示该请求需要参考图/.test(message)) return error("平台提示该请求需要参考图，请添加参考图后重试。", null, 422);
    if (/平台拒绝视频生成/.test(message)) return error("平台拒绝视频生成，请检查原任务。", null, code);
    if (/额度不足|额度已耗尽/.test(message)) return error("当前生成额度不足，请检查对应平台的额度。", null, code);
    if (/访问频繁|限流/.test(message)) return error("平台限流，请稍后再试。", null, code);
    if (/参考图|上传|附件/.test(message) && !record.timeline?.some(event => event.step === "sent")) return error("参考素材未就绪，请检查文件和上传状态。", null, code);
    if (/发送状态|仍在发送|停留在发送中/.test(message)) return error("发送状态不明，请核对平台原对话，未重复提交。", null, code);
    if (/人机验证|人工验证|验证码/.test(message)) return error("平台要求人工验证，请在平台页面检查。", null, code);
    if (/登录.*失效|会话已失效|退出登录|重新登录/.test(message)) return error("平台登录已失效，请检查登录状态。", null, code);
    if (/未输出|未取得.*原图|未返回.*成品/.test(message)) return error("未取得生成成品，请核对平台原任务。", null, code);
    if (/服务繁忙|队列已满/.test(message)) return error("平台服务繁忙，请核对原任务。", null, code);
    if (/已提交|已发送/.test(message) || record.timeline?.some(event => event.step === "sent")) {
      if (/超时|timed?\s*out/i.test(message)) return error("已发送，等待生成结果超时，请核对原任务，未重复提交。", null, code);
      if (cause instanceof Error && cause.name === "AbortError") return error("已发送，结果取回中断，请核对原任务，未重复提交。", null, code);
    }
  }
  return { code, message: result.message, data: null };
}

const imageHints: Record<string, string> = {
  imageModeMissing: "未能进入豆包图片模式，本次未提交。",
  imageModelMissing: "豆包页面未找到或未选中所选图片模型，本次未提交。",
  imageRatioMissing: "豆包页面未能选中所需比例，本次未提交。",
  imageSettingsChanged: "豆包图片模型或比例在发送前发生变化，本次未提交。",
  imageDraftMissing: "豆包输入框或草稿未就绪，本次未提交。",
  imageSendUnavailable: "豆包发送按钮或新对话未就绪，本次未提交。",
  uploadFailed: "豆包参考图上传未确认，本次未提交。",
};

const videoHints: Record<string, string> = {
  pageUnavailable: "平台页面连接失败，请检查网络和账号浏览器。",
  uploadOrder: "参考图顺序未确认，本次未提交。",
  settingsMissing: "视频参数未能核实，本次未提交。", uploadInputMissing: "视频参考图上传入口不明确，本次未提交。",
  uploadCount: "视频附件数量不符，本次未提交。", uploadRejected: "视频参考图上传失败，本次未提交。",
  uploadPending: "视频参考图仍在上传，本次未提交。",
  modeMissing: "未能进入视频模式，本次未提交。", modelMissing: "未能确认视频模型，本次未提交。",
  draftMissing: "视频草稿未就绪，本次未提交。", buttonMissing: "视频发送按钮不可用，本次未提交。",
  refMissing: "视频参考素材未就绪，本次未提交。", noImage: "平台尚未返回图片，请查看原对话，未重复提交。",
};

const dolaHints: Record<string, string> = {
  imageModeMissing: "未能进入 Dola 图片模式，本次未提交。",
  imageSettingsChanged: "Dola 图片模型或比例未确认，本次未提交。",
  uploadFailed: "Dola 未确认参考图上传，请检查附件状态，未提交生成。",
  sendUnavailable: "Dola 发送按钮不可用，请检查页面提示。",
  sendUnknown: "Dola 发送状态不明，请查看平台原对话。未重复提交。",
  editorUnavailable: "Dola 输入区域未就绪，未提交生成。",
  originalUnavailable: "Dola 未取得符合比例和尺寸要求的原图，未写入画布，请检查原任务。",
  timeout: "等待 Dola 页面或结果超时，请检查原任务。",
  rate_limit: "Dola 限流，请稍后再试。",
  logged_out: "Dola 登录已失效，请重新登录。",
  captcha: "请在 Dola 页面完成验证。",
  quota: "Dola 额度不足。",
};

async function execute(task: MediaTask, resume: boolean) {
  const { record } = task;
  try {
    updateTaskProgress(task, {
      stage: resume ? resumeStage(task.record.checkpoint) : "submitting",
      percent: resume ? 20 : 5,
      message: resume ? "正在恢复查询任务…" : "正在提交任务…",
    });
    const files = await generateMedia(record.cwd, record.mediaType!, record.request!, task.controller!.signal, {
      taskId: record.taskId, resume, checkpoint: record.checkpoint, modelRouteCipher: record.modelRouteCipher,
      onProgress: progress => updateTaskProgress(task, progress),
      save: patch => locked(task.key, async () => {
        if (record.state !== "running") {
          // 点击停止时平台回执可能已在落盘队列里。只补回执，不恢复执行或应用输出。
          if (record.state === "cancelled" && patch.providerData && hasBrowserReceipt({ ...record, checkpoint: { providerData: patch.providerData } })) {
            record.checkpoint.providerData = patch.providerData;
            await persist(task);
          }
          throw new Error("生成已停止");
        }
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
  } catch (cause) {
    try {
      await locked(task.key, async () => {
        if (record.state !== "running") return;
        const notSubmitted = isMediaNotSubmitted(cause);
        const validationFailed = cause instanceof Error && /^(视频|图片)校验失败/.test(cause.message);
        record.state = notSubmitted || validationFailed || (cause as { code?: string } | null)?.code === "MEDIA_TASK_FAILED" ? "failed" : "interrupted";
        record.result = mediaFailure(record, cause);
        record.firstFailure ??= { code: record.result.code, message: record.result.message };
        await persist(task);
        if (record.state === "failed") await releaseCharge(task, notSubmitted);
      });
    } catch (failure) { task.persistenceError = failure; console.error("保存媒体任务失败"); }
  } finally {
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

async function launch(task: MediaTask, resume: boolean, exclusive = false) {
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
    // 恢复期间 result 必须为空，单独保留首次中断的脱敏原因，避免复查失败或重启覆盖它。
    if (resume && previousResult && previousResult.code !== 499) task.record.firstFailure ??= { code: previousResult.code, message: previousResult.message };
    task.record.state = "running";
    task.record.result = undefined;
    task.notices = [];
    task.progress = {
      stage: resume ? resumeStage(task.record.checkpoint) : "submitting",
      percent: resume ? 20 : 4,
      message: resume ? "正在恢复查询任务…" : "正在提交任务…",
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
  task.completion = execute(task, resume);
}

async function resumePreparation(task: MediaTask) {
  const { record } = task;
  // 只有仍处在预占前的提交意图可继续首次发送。已有执行证据的任务只允许按检查点取回。
  if (task.active || record.state !== "running" || !record.ownerUserId || record.chargeId || record.firstFailure
    || record.timeline?.length || record.checkpoint.providerData || record.checkpoint.assetCount || record.checkpoint.files?.length) return;
  if (await prepareCharge(task, true)) await launch(task, false);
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
      await resumePreparation(current);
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

export async function status(cwd: string, taskIds: string[], resume = false, owner?: AuthIdentity | null) {
  requireOwner(owner);
  cwd = await realpath(cwd);
  return Promise.all(taskIds.map(taskId => {
    const key = taskPath(cwd, taskId);
    return locked(key, async () => {
      const task = await load(cwd, taskId, key, owner);
      if (!task) return { taskId, state: "interrupted" as const, resumable: false, result: error<GeneratedMedia[]>("生成任务不存在", null, 404) };
      if (task.persistenceError) await persist(task);
      await reconcileCharge(task);
      await resumePreparation(task);
      if (!task.active && (task.record.state === "running" || (resume && task.record.state === "interrupted"))) {
        if (await resumable(task)) await launch(task, true);
        else if (task.record.state === "running") {
          task.record.state = "interrupted";
          task.record.result = task.record.firstFailure ? { ...task.record.firstFailure, data: null }
            : error("上次生成已中断，缺少可恢复的任务凭据，请先确认供应商任务状态", null, 409);
          await persist(task);
        }
      }
      return snapshot(task, owner);
    });
  }));
}

export async function cancel(cwd: string, taskIds: string[], owner?: AuthIdentity | null, source: "request" | "abort" = "request") {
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
      } else if (task.record.state !== "running") {
        // 晚到的取消不能改写已记录的中断原因，也不能把结果未知的预占当成已取消释放。
        if (task.persistenceError) await persist(task);
        await reconcileCharge(task);
        return;
      }
      task.record.cancelledBy = source;
      task.record.state = "cancelled";
      task.record.result = error<GeneratedMedia[]>(hasBrowserReceipt(task.record)
        ? "已停止本地等待，平台可能仍在生成，可在历史记录中复查原任务。" : "生成已取消", null, 499);
      // 取消先落盘；包括尚未收到提交的 ID，防止乱序请求稍后创建付费任务。
      await persist(task, exclusive);
      await releaseCharge(task);
    });
  }));
}

export async function wait(cwd: string, taskId: string, owner?: AuthIdentity | null, signal?: AbortSignal): Promise<GeneratedMedia[]> {
  requireOwner(owner);
  if (signal?.aborted) { await cancel(cwd, [taskId], owner, "abort"); signal.throwIfAborted(); }
  cwd = await realpath(cwd);
  const task = await load(cwd, taskId, taskPath(cwd, taskId), owner);
  if (!task) invalid("生成任务不存在", 404);
  let abort: (() => void) | undefined;
  try {
    await Promise.race([task.completion, new Promise<never>((_resolve, reject) => {
      abort = () => {
        void cancel(cwd, [taskId], owner, "abort").catch(() => { console.warn("取消媒体任务失败"); });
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
