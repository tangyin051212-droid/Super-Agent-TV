import { readdirSync, rmSync, statSync } from "@super-agent-tv/file";
import { join } from "node:path";
import { getDoubaoDataDir } from "./accountStore";

/**
 * 豆包浏览器残留清理。
 *
 * ACT 根因：
 * 进程异常终止或被强杀时不会执行 `runWithDoubaoPage` 的 finally，会留下
 * `worker_<pid>_<hex>` 临时 profile 目录及孤儿浏览器进程。
 * 这类残留位于用户数据目录与系统进程表中，重装安装包无法修复。
 *
 * 判定策略（确定性、并发安全）：
 * 1. 从目录名 `worker_<pid>_<hex>` 解析所属宿主 PID：
 *    - 若 `pid === process.pid` 或 `isPidAlive(pid)` 为真：属于活跃进程，绝不触碰。
 *    - 若 `pid` 已退出：100% 确定为残留，清理占用该 `--user-data-dir` 的孤儿浏览器与目录。
 * 2. 若目录名不符合 `worker_<pid>_*` 格式，回退到 10 分钟 mtime 阈值保护。
 */

const LOCK_FILES = ["SingletonLock", "SingletonCookie", "SingletonSocket", "lockfile", "LOCK"];

export type StaleCleanupResult = {
  /** 已结束残留浏览器进程数 */
  killedProcesses: number;
  /** 已清理的残留 profile 目录数 */
  removedProfiles: number;
  /** 已删除的锁文件数 */
  removedLocks: number;
};

function profilesRoot() {
  return join(getDoubaoDataDir(), "profiles");
}

function parseWorkerPid(dirName: string): number | null {
  const match = /^worker_(\d+)_/i.exec(dirName);
  if (!match) return null;
  const pid = Number.parseInt(match[1]!, 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function isPidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 表示进程存在但无权限发信号，仍视为存活；ESRCH 表示进程不存在。
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** 列出 profile 根目录下属于「一次性 worker」的目录。 */
function listWorkerProfiles(): Array<{ name: string; path: string; pid: number | null }> {
  try {
    return readdirSync(profilesRoot(), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith("worker_"))
      .map(entry => ({ name: entry.name, path: join(profilesRoot(), entry.name), pid: parseWorkerPid(entry.name) }));
  } catch {
    return [];
  }
}

/**
 * 结束占用指定 user-data-dir 的浏览器进程树。
 * ACT: 只按 `--user-data-dir=<目录>` 精确匹配，绝不误杀用户自己的浏览器。
 */
async function killBrowsersUsingProfile(profileDir: string): Promise<number> {
  if (process.platform !== "win32") return 0;
  const marker = `--user-data-dir=${profileDir}`;
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$pids = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe' OR Name='brave.exe'" | Where-Object { $_.CommandLine -like '*${marker.replace(/'/g, "''")}*' } | Select-Object -ExpandProperty ProcessId)
$count = 0
foreach ($p in $pids) {
  & taskkill.exe /PID $p /T /F 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) { $count++ }
}
Write-Output $count
`.trim();
  try {
    const proc = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], {
      stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true,
    });
    const output = await new Response(proc.stdout).text();
    await proc.exited;
    return Number.parseInt(output.trim(), 10) || 0;
  } catch {
    return 0;
  }
}

/** 删除 profile 目录内的 Chromium 单例锁文件。 */
function removeLockFiles(profileDir: string): number {
  let removed = 0;
  for (const name of LOCK_FILES) {
    try {
      rmSync(join(profileDir, name), { force: true });
      removed++;
    } catch { /* 文件不存在或被占用时忽略 */ }
  }
  return removed;
}

/**
 * 清理所有残留的一次性 worker profile。
 *
 * @param options.removeDirectories 是否连同目录一起删除
 */
export async function cleanupStaleDoubaoWorkers(options: { removeDirectories?: boolean } = {}): Promise<StaleCleanupResult> {
  const result: StaleCleanupResult = { killedProcesses: 0, removedProfiles: 0, removedLocks: 0 };
  for (const entry of listWorkerProfiles()) {
    let stale = false;
    if (entry.pid !== null) {
      // 确定性判断：所属宿主进程已死即为残留；仍存活（含当前进程）绝不触碰。
      if (isPidAlive(entry.pid)) continue;
      stale = true;
    } else {
      // 非标准命名目录回退到 10 分钟阈值保护。
      let age = 0;
      try { age = Date.now() - statSync(entry.path).mtimeMs; } catch { continue; }
      stale = age > 10 * 60_000;
    }
    if (!stale) continue;
    result.killedProcesses += await killBrowsersUsingProfile(entry.path);
    result.removedLocks += removeLockFiles(entry.path);
    if (options.removeDirectories) {
      try {
        rmSync(entry.path, { recursive: true, force: true });
        result.removedProfiles++;
      } catch { /* 目录正被占用时跳过 */ }
    }
  }
  return result;
}

/** 启动指定 profile 前调用：确保没有残留进程占用，避免 Chromium 让位退出（exitCode=0）。 */
export async function ensureProfileFree(profileDir: string): Promise<void> {
  await killBrowsersUsingProfile(profileDir);
  removeLockFiles(profileDir);
}
