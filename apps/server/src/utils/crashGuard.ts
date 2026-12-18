import { mkdirSync, readFileSync, rmSync, writeFileSync } from "@super-agent-tv/file";
import { join } from "node:path";
/**
 * 崩溃标记与启动自愈。
 *
 * ACT: 之前任何未捕获异常（含子进程 spawn 缺失可执行文件）都会直接终止桌面宿主进程，
 * 且不执行任何清理，导致残留浏览器进程与 profile 锁让后续生成持续失败，
 * 而这类状态位于用户数据目录之外或之内，重装安装包也无法修复。
 *
 * 这里提供三道防线：
 * 1. 启动时写入「运行中」标记，进程正常退出时清除；标记残留即代表上次异常终止。
 * 2. 崩溃标记落盘后，下次启动据此执行自愈（清理残留浏览器与临时 profile）。
 * 3. 全局未捕获异常不再直接退出，记录后尝试保持进程存活。
 */

const CRASH_MARKER = "crash-marker.json";
const RUNNING_MARKER = "running-marker.json";

export type CrashRecord = {
  /** 上次异常终止的时间戳（ISO） */
  at: string;
  /** 触发原因摘要 */
  reason: string;
  /** 错误堆栈（截断，避免超大文件） */
  stack?: string;
  /** 进程 pid */
  pid: number;
  /** 应用版本 */
  version?: string;
};

function markerPath(dataDirectory: string, name: string) {
  return join(dataDirectory, name);
}

/** 启动时调用：若发现上次异常终止的崩溃标记，返回该记录供自愈与诊断使用。 */
export function readCrashMarker(dataDirectory: string): CrashRecord | null {
  try {
    const raw = readFileSync(markerPath(dataDirectory, CRASH_MARKER), "utf8");
    const parsed = JSON.parse(raw) as CrashRecord;
    return parsed && typeof parsed.reason === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/** 启动时调用：检查是否存在未正常退出的运行标记（如强杀、断电、原生崩溃）。 */
export function readRunningMarker(dataDirectory: string): { pid: number; startedAt: string; version?: string } | null {
  try {
    const raw = readFileSync(markerPath(dataDirectory, RUNNING_MARKER), "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown; version?: unknown };
    if (typeof parsed?.pid === "number" && typeof parsed?.startedAt === "string") {
      return { pid: parsed.pid, startedAt: parsed.startedAt, version: typeof parsed.version === "string" ? parsed.version : undefined };
    }
    return null;
  } catch {
    return null;
  }
}

/** 启动时调用：写入运行中标记；崩溃时它会残留，成为下次启动的判断依据。 */
export function markRunning(dataDirectory: string, version?: string) {
  try {
    mkdirSync(dataDirectory, { recursive: true });
    writeFileSync(markerPath(dataDirectory, RUNNING_MARKER), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), version }), { mode: 0o600 });
  } catch (error) {
    console.error("写入运行标记失败：", error);
  }
}

/** 正常退出时调用：清除运行标记与崩溃标记。 */
export function clearMarkers(dataDirectory: string) {
  for (const name of [RUNNING_MARKER, CRASH_MARKER]) {
    try { rmSync(markerPath(dataDirectory, name), { force: true }); } catch { /* 忽略 */ }
  }
}

/** 记录致命错误但不退出进程；返回是否已成功落盘。 */
export function recordFatal(dataDirectory: string, reason: string, error?: unknown, version?: string) {
  try {
    mkdirSync(dataDirectory, { recursive: true });
    const stack = error instanceof Error ? (error.stack ?? error.message).slice(0, 4000) : String(error ?? "").slice(0, 4000);
    const record: CrashRecord = { at: new Date().toISOString(), reason: reason.slice(0, 500), stack, pid: process.pid, version };
    writeFileSync(markerPath(dataDirectory, CRASH_MARKER), JSON.stringify(record, null, 2), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/**
 * 安装全局致命异常兜底。
 *
 * ACT: 之前未监听 uncaughtException / unhandledRejection，任何单点异常（例如子进程 spawn 失败）
 * 都会拖垮整个客户端。这里改为记录 + 保持存活，让用户至少能继续使用其他功能。
 */
export function installFatalGuards(dataDirectory: string, version?: string) {
  const handle = (kind: string) => (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[致命异常·${kind}] ${message}`, error);
    recordFatal(dataDirectory, `${kind}: ${message}`, error, version);
  };
  process.on("uncaughtException", handle("uncaughtException"));
  process.on("unhandledRejection", handle("unhandledRejection"));
}
