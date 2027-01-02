import { t, translateMessage } from "@super-agent-tv/server/i18n";
import type { updateSnapshot } from "@super-agent-tv/server/desktop";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeAtomicSync } from "@super-agent-tv/file";
import { file } from "@super-agent-tv/file/bun";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { downloadPackage, matches, partialProgress, readPackageManifest, readUpdateJson, shaPattern, validAsset, type packageAsset } from "./packageDownload";

const execFileAsync = promisify(execFile);
const hashPattern = /^[a-zA-Z0-9]{1,64}$/;
const versionPattern = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}
type versionInfo = { identifier: string; name: string; channel: string; version: string; hash: string; baseUrl: string; installedAt?: number };
type preparedUpdate = { version: string; hash: string; archiveSha256: string; arch: string; baseUrl: string };
type updateLifecycle = { requestQuitApproval(): unknown; cancelQuitApproval(approval: unknown): void; quitAfterApproval(approval: unknown): Promise<void> };

export function confirmWindowsUpdateStartup(resourcesDirectory: string, failed = false) {
  const transactionId = process.env.SUPER_AGENT_TV_UPDATE_TRANSACTION;
  if (!transactionId) return;
  if (!/^[a-f0-9]{32}$/.test(transactionId)) throw new Error(t`更新事务标识无效`);
  const extractionDirectory = resolve(resourcesDirectory, "../../self-extraction");
  if (!lstatSync(extractionDirectory).isDirectory() || lstatSync(extractionDirectory).isSymbolicLink()) throw new Error(t`更新缓存目录不能是链接`);
  const { version, hash } = JSON.parse(readFileSync(join(resourcesDirectory, "version.json"), "utf8"));
  if (typeof version !== "string" || !versionPattern.test(version) || typeof hash !== "string" || !hashPattern.test(hash)) throw new Error(t`桌面安装标识无效，请重新安装`);
  // ACT: 只有本次主界面首次就绪才确认更新；后续页面重载不覆盖事务结果。
  writeAtomicSync(join(extractionDirectory, `update-${transactionId}.started.json`), JSON.stringify({ transactionId, version, hash, success: !failed }), { exclusive: true });
  delete process.env.SUPER_AGENT_TV_UPDATE_TRANSACTION;
}

// ACT: 单人桌面单进程使用一个下载任务；保留现有发布协议和 bspatch，不修改 SDK 缓存。
export default function createWindowsUpdater(resourcesDirectory: string, lifecycle: updateLifecycle) {
  const installDirectory = realpathSync(resolve(resourcesDirectory, "../.."));
  const extractionDirectory = join(installDirectory, "self-extraction");
  const preparedPath = join(extractionDirectory, "preparedUpdate.json");
  const resultPath = join(extractionDirectory, "updateResult.json");
  const updateHelperPath = join(resourcesDirectory, "app/updateHelper.exe");
  let localInfo: versionInfo;
  let manifest: { version: string; hash: string; baseUrl: string; artifact: packageAsset | { file: string; build: string } } | undefined;
  let busy = false;
  let applyingTransaction = "";
  let pendingQuitApproval: unknown;
  let observedResult = "";
  let installError = "";
  let updateProgress: updateSnapshot["updateProgress"];
  let state = { version: "", hash: "", error: "", updateAvailable: false, updateReady: false };

  function regularFile(path: string) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return !!stat?.isFile() && !stat.isSymbolicLink();
  }

  function ensureDirectory() {
    mkdirSync(extractionDirectory, { recursive: true });
    if (!lstatSync(extractionDirectory).isDirectory() || lstatSync(extractionDirectory).isSymbolicLink()) throw new Error(t`更新缓存目录不能是链接`);
  }

  function removeUpdateFile(path: string) {
    try { rmSync(path, { force: true }); }
    catch (error) { console.warn(`更新文件清理失败：${path}`, error); }
  }

  function assertUpdatePending(transactionId: string, planPath: string, readyPath?: string) {
    let result;
    if (regularFile(resultPath)) {
      try { result = JSON.parse(readFileSync(resultPath, "utf8")); }
      catch { /* 损坏的旧结果不影响本次计划校验。 */ }
    }
    if (result?.transactionId === transactionId && result.success === false) throw new Error(String(result.error || "本次更新失败，已保留旧版本"));
    if (!regularFile(planPath)) throw new Error(t`更新已取消，请重新准备更新`);
    if (!readyPath) return;
    if (!regularFile(readyPath)) throw new Error(t`更新助手就绪状态已丢失，请重新准备更新`);
    const ready = JSON.parse(readFileSync(readyPath, "utf8"));
    if (ready?.transactionId !== transactionId || !Number.isSafeInteger(ready.helperPid) || ready.helperPid <= 0 || ready.helperPid > 0x7fffffff
      || !Number.isSafeInteger(ready.quitDeadline) || ready.quitDeadline - Date.now() < 5000 || ready.quitDeadline - Date.now() > 65000) {
      throw new Error(t`更新助手就绪状态无效或已过期，请重新准备更新`);
    }
    // ACT: 文件删除也可能被锁阻止；退出前同时确认本次助手存活，不能仅依赖遗留 .ready。
    try { process.kill(ready.helperPid, 0); }
    catch { throw new Error(t`更新助手已退出，请重新准备更新`); }
    return ready.quitDeadline - Date.now();
  }

  function readPrepared(): preparedUpdate | undefined {
    if (!regularFile(preparedPath)) return;
    try {
      const record = JSON.parse(readFileSync(preparedPath, "utf8"));
      if (record.arch === process.arch && record.baseUrl === localInfo.baseUrl
        && typeof record.version === "string" && typeof record.hash === "string" && typeof record.archiveSha256 === "string"
        && versionPattern.test(record.version) && hashPattern.test(record.hash) && /^[a-f0-9]{64}$/.test(record.archiveSha256)
        && regularFile(join(extractionDirectory, `${record.hash}.tar`))) return record;
    } catch { /* ACT: 缓存损坏可重新下载，不影响用户数据。 */ }
  }

  async function getLocalInfo() {
    if (!localInfo) {
      const info = await file(join(resourcesDirectory, "version.json")).json();
      if (!info || info.identifier !== "local.superAgentTv.desktop" || !["stable", "canary", "dev"].includes(info.channel)
        || typeof info.version !== "string" || !versionPattern.test(info.version) || typeof info.hash !== "string" || !hashPattern.test(info.hash)
        || typeof info.baseUrl !== "string" || typeof info.name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(info.name)) {
        throw new Error(t`桌面安装标识无效，请重新安装`);
      }
      const record = lstatSync(join(installDirectory, ".electrobun-uninstall.json"), { throwIfNoEntry: false });
      localInfo = { ...info, installedAt: record?.isFile() ? Math.trunc(record.mtimeMs) : undefined };
    }
    if (existsSync(extractionDirectory)) {
      ensureDirectory();
      // 新版成功启动后才清理旧 app，崩溃或启动失败时保留恢复副本。
      if (regularFile(resultPath)) {
        const result = await file(resultPath).json().catch(() => null);
        if (typeof result?.transactionId !== "string" || !/^[a-f0-9]{32}$/.test(result.transactionId) || result.transactionId === observedResult) return localInfo;
        observedResult = result.transactionId;
        const targetMatches = result.version === localInfo.version && result.hash === localInfo.hash;
        const superseded = (result.success === true || result.success === false) && typeof result.version === "string" && versionPattern.test(result.version)
          && typeof result.hash === "string" && hashPattern.test(result.hash) && compareVersions(localInfo.version, result.version) > 0;
        // 完整安装会保留旧结果；已达到目标或运行更高版时，仅忽略旧故障，不删除该事务备份。
        if (superseded || (result.success === false && targetMatches)) {
          installError = "";
          return localInfo;
        }
        if (result.success === true && targetMatches) {
          installError = "";
          const previous = join(extractionDirectory, `appPrevious-${result.transactionId}`);
          const stat = lstatSync(previous, { throwIfNoEntry: false });
          if (stat?.isDirectory() && !stat.isSymbolicLink()) {
            try { rmSync(previous, { recursive: true }); }
            catch (error) { console.warn("旧版本文件暂时无法清理：", error); }
          }
        } else if (result.success === true) {
          installError = t`更新后版本核验失败，已保留旧版本备份，请使用完整安装包更新`;
        } else if (result?.success === false) {
          installError = translateMessage(String(result.error || "上次更新失败，已保留旧版本"));
          if (result.transactionId === applyingTransaction) {
            if (pendingQuitApproval) lifecycle.cancelQuitApproval(pendingQuitApproval);
            pendingQuitApproval = undefined;
            state.error = installError;
            busy = false;
            applyingTransaction = "";
          }
        }
      }
    }
    return localInfo;
  }

  function installerPath(digest: string) {
    return join(extractionDirectory, `setup-${digest}.exe`);
  }

  async function useWindowsInstaller(version: string, baseUrl: string, asset: packageAsset) {
    if (busy) throw new Error(t`正在准备更新，请稍候`);
    const expectedName = `Super-Agent-TV-${version}${process.arch === "arm64" ? "-win-arm64" : ""}-Setup.exe`;
    if (localInfo.channel !== "stable" || !versionPattern.test(version) || compareVersions(version, localInfo.version) <= 0
      || !validAsset(asset, expectedName)) throw new Error(t`更新清单不匹配当前应用`);
    busy = true;
    try {
      const ready = await matches(installerPath(asset.sha256), asset.sha256, asset.size);
      manifest = { version, hash: asset.sha256, baseUrl, artifact: asset };
      state = { version, hash: asset.sha256, error: "", updateAvailable: true, updateReady: ready };
    } finally { busy = false; }
  }

  async function checkForUpdate() {
    if (busy) throw new Error(t`正在准备更新，请稍候`);
    busy = true;
    updateProgress = undefined;
    manifest = undefined;
    try {
      const info = await getLocalInfo();
      installError = "";
      state.error = "";
      if (info.channel === "dev") return state;
      const next = await readPackageManifest(info, "win");
      if (typeof next.artifact?.file !== "string"
        || !next.artifact.file.startsWith(`${info.channel}-win-${process.arch}-`) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.tar\.zst$/.test(next.artifact.file)) throw new Error(t`更新清单不匹配当前应用`);
      manifest = { version: next.version, hash: next.hash, baseUrl: info.baseUrl, artifact: { file: next.artifact.file, build: next.hash } };
      const prepared = readPrepared();
      state = { version: next.version, hash: next.hash, error: "", updateAvailable: next.hash !== info.hash,
        updateReady: next.hash !== info.hash && prepared?.hash === next.hash && prepared?.version === next.version };
    } catch (error) {
      manifest = undefined;
      state.error = error instanceof Error ? error.message : String(error);
      state.updateAvailable = false;
      state.updateReady = false;
    } finally {
      busy = false;
    }
    return state;
  }

  async function readArchiveInfo(path: string): Promise<versionInfo> {
    const { stdout } = await execFileAsync(updateHelperPath, ["--read-archive-info", installDirectory, path, `${localInfo.name}/Resources/version.json`, "--quiet"], { windowsHide: true, timeout: 75000, maxBuffer: 65536 });
    const info = JSON.parse(stdout);
    if (!info || info.identifier !== localInfo.identifier || info.channel !== localInfo.channel || typeof info.hash !== "string" || !hashPattern.test(info.hash)
      || typeof info.version !== "string" || !versionPattern.test(info.version)) throw new Error(t`更新包安装标识不匹配`);
    return info;
  }

  async function downloadUpdate() {
    if (busy) throw new Error(t`已有更新任务正在执行`);
    if (!manifest) {
      await checkForUpdate();
      if (busy) throw new Error(t`已有更新任务正在执行`);
      if (state.error) throw new Error(state.error);
    }
    if (!manifest || !state.updateAvailable) throw new Error(t`暂无可安装的更新`);
    if (state.updateReady) return;
    busy = true;
    state.error = "";
    updateProgress = undefined;
    const temporaryFiles: string[] = [];
    const temporaryFile = (suffix: string) => { const path = join(extractionDirectory, `${randomUUID()}${suffix}`); temporaryFiles.push(path); return path; };
    try {
      ensureDirectory();
      const target = manifest;
      const progress = (value: NonNullable<typeof updateProgress>) => { updateProgress = value; };
      if ("sha256" in target.artifact) {
        const path = installerPath(target.hash);
        if (existsSync(path) && !regularFile(path)) throw new Error(t`更新包路径不能是链接或目录`);
        await downloadPackage(extractionDirectory, target.baseUrl, target.artifact, path, progress);
        state.updateReady = true;
        return;
      }
      const checksum = await readUpdateJson(target.baseUrl, `${localInfo.channel}-win-${process.arch}-checksum.json`);
      if (checksum?.hash !== target.hash || typeof checksum.tarSha256 !== "string" || !shaPattern.test(checksum.tarSha256)
        || !Number.isSafeInteger(checksum.tarSize) || checksum.tarSize <= 0) throw new Error(t`更新清单不匹配当前应用`);
      let archivePath = join(extractionDirectory, `${localInfo.hash}.tar`);
      let currentHash = localInfo.hash;
      let usedPatch = false;
      try {
        if (!regularFile(archivePath)) throw new Error(t`缺少旧版本更新缓存`);
        const visited = new Set([currentHash]);
        // ACT: 最多追溯 8 跳；更老的安装直接使用全量包，避免无限补丁链。
        for (let count = 0; currentHash !== target.hash && count < 8; count++) {
          const patchPath = temporaryFile(".patch");
          const patch = { file: `${localInfo.channel}-win-${process.arch}-${currentHash}.patch`, build: target.hash };
          await downloadPackage(extractionDirectory, target.baseUrl, patch, patchPath, progress);
          const outputPath = temporaryFile(".tar");
          await execFileAsync(join(installDirectory, "app/bin/bspatch.exe"), [archivePath, outputPath, patchPath], { windowsHide: true, timeout: 10 * 60_000 });
          const info = await readArchiveInfo(outputPath);
          if (visited.has(info.hash)) throw new Error(t`更新补丁链重复`);
          visited.add(info.hash);
          currentHash = info.hash;
          archivePath = outputPath;
        }
        usedPatch = currentHash === target.hash;
      } catch (error) { console.warn("增量更新不可用，改用完整更新包：", error instanceof Error ? error.message : error); }
      if (!usedPatch) {
        const compressedPath = temporaryFile(".tar.zst");
        await downloadPackage(extractionDirectory, target.baseUrl, target.artifact, compressedPath, progress);
        archivePath = temporaryFile(".tar");
        await execFileAsync(join(installDirectory, "app/bin/zig-zstd.exe"), ["decompress", "-i", compressedPath, "-o", archivePath, "--no-timing"], { windowsHide: true, timeout: 10 * 60_000 });
      }
      const digest = createHash("sha256");
      for await (const chunk of file(archivePath).stream()) digest.update(chunk);
      const prepared: preparedUpdate = { hash: target.hash, version: target.version, archiveSha256: digest.digest("hex"), arch: process.arch, baseUrl: target.baseUrl };
      if (prepared.archiveSha256 !== checksum.tarSha256 || lstatSync(archivePath).size !== checksum.tarSize) throw new Error(t`更新包校验失败`);
      const archiveInfo = await readArchiveInfo(archivePath);
      if (archiveInfo.hash !== target.hash || archiveInfo.version !== target.version) throw new Error(t`更新包版本与清单不一致`);
      const targetPath = join(extractionDirectory, `${target.hash}.tar`);
      if (existsSync(targetPath) && !regularFile(targetPath)) throw new Error(t`更新包路径不能是链接或目录`);
      renameSync(archivePath, targetPath);
      writeAtomicSync(preparedPath, JSON.stringify(prepared));
      state.updateReady = true;
      console.log(`更新包已准备：${localInfo.version} → ${target.version}，${usedPatch ? "Patch" : "全量"}`);
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
      state.updateReady = false;
      throw error;
    } finally {
      busy = false;
      updateProgress = undefined;
      for (const path of temporaryFiles) removeUpdateFile(path);
    }
  }

  async function applyUpdate() {
    if (busy) throw new Error(t`已有更新任务正在执行`);
    await getLocalInfo();
    if (busy) throw new Error(t`已有更新任务正在执行`);
    ensureDirectory();
    const installer = manifest && "sha256" in manifest.artifact ? manifest : undefined;
    const prepared = installer ? { version: installer.version, hash: installer.hash, archiveSha256: installer.hash } : readPrepared();
    if (!state.updateReady || !prepared || prepared.hash === localInfo.hash || compareVersions(prepared.version, localInfo.version) < 0
      || (manifest && (prepared.hash !== manifest.hash || prepared.version !== manifest.version))) throw new Error(t`请先下载当前版本的更新包`);
    busy = true;
    state.error = "";
    const transactionId = randomUUID().replaceAll("-", "");
    const planPath = join(extractionDirectory, `update-${transactionId}.json`);
    const readyPath = join(extractionDirectory, `update-${transactionId}.ready`);
    const helperPath = join(tmpdir(), `superAgentTvUpdate-${transactionId}.exe`);
    let approval: unknown;
    let helperStarted = false;
    try {
      approval = lifecycle.requestQuitApproval();
      if (!approval) throw new Error(t`更新重启已取消`);
      installError = "";
      copyFileSync(updateHelperPath, helperPath);
      // 等待最外层启动入口退出，确保兼容启动的监控进程也已释放 app 目录。
      const parentPid = [process.env.SUPER_AGENT_TV_STARTUP_PID, process.env.ELECTROBUN_LAUNCHER_PID]
        .map(Number).find(pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff) ?? process.pid;
      writeAtomicSync(planPath, JSON.stringify({ schemaVersion: 1, transactionId, installDirectory, parentPid,
        identifier: localInfo.identifier, channel: localInfo.channel, version: prepared.version, hash: prepared.hash,
        [installer ? "installerSha256" : "archiveSha256"]: prepared.archiveSha256 }), { exclusive: true });
      const handoffUtc = Date.now();
      const handoffStarted = performance.now();
      try {
        await execFileAsync(helperPath, ["--spawn-update", planPath, "--quiet"], { windowsHide: true, timeout: 15000, encoding: "utf8" });
      } catch (error) {
        const stderr = error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string" ? error.stderr.trim() : "";
        const helperError = stderr ? new Error(stderr) : error;
        try {
          writeAtomicSync(planPath.replace(/\.json$/, ".log"), JSON.stringify({ transactionId, timestamp: new Date().toISOString(), version: prepared.version, hash: prepared.hash,
            error: helperError instanceof Error ? helperError.message : String(helperError) }, null, 2));
        } catch (logError) { console.warn("更新助手启动错误日志保存失败：", logError); }
        throw helperError;
      }
      helperStarted = true;
      const deadline = Date.now() + 120000;
      let quitDeadline = 0;
      while (true) {
        const ready = regularFile(readyPath);
        const remaining = assertUpdatePending(transactionId, planPath, ready ? readyPath : undefined);
        if (ready) {
          // 首次读取 ready 前也可能回拨时钟；扣除回拨量，不把解压耗时计入助手的退出等待。
          const elapsed = performance.now() - handoffStarted;
          const clockRollback = Math.max(0, elapsed - (Date.now() - handoffUtc));
          quitDeadline = handoffStarted + elapsed + Math.min(remaining! - clockRollback, 60000);
          break;
        }
        if (Date.now() >= deadline) throw new Error(t`更新助手未就绪，已取消本次更新`);
        await Bun.sleep(100);
      }
      // 退出已获批准，留出 HTTP 响应时间后消费同一次批准。
      applyingTransaction = transactionId;
      pendingQuitApproval = approval;
      setTimeout(async () => {
        if (applyingTransaction !== transactionId) return;
        try {
          // ACT: .ready 可能早于助手超时；退出前重读本次结果，不依赖状态轮询是否已消费它。
          // 同时保留单调时钟预算，系统时间回拨不能延长助手实际的 60 秒等待。
          if (quitDeadline - performance.now() < 5000) throw new Error(t`更新交接已超时，已保留旧版本，请重试`);
          assertUpdatePending(transactionId, planPath, readyPath);
          await lifecycle.quitAfterApproval(approval);
          pendingQuitApproval = undefined;
        } catch (error) {
          lifecycle.cancelQuitApproval(approval);
          pendingQuitApproval = undefined;
          removeUpdateFile(planPath);
          busy = false;
          applyingTransaction = "";
          state.error = error instanceof Error ? error.message : String(error);
        }
      }, 300);
    } catch (error) {
      if (approval) lifecycle.cancelQuitApproval(approval);
      busy = false;
      removeUpdateFile(planPath);
      // ACT: 启动助手失败不使已验证的更新包失效，可直接重试；助手运行后的包校验失败仍重新下载。
      if (approval && helperStarted) {
        if (!installer) removeUpdateFile(preparedPath);
        state.updateReady = false;
      }
      state.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  function updateInfo() {
    const partial = !busy && manifest && state.updateAvailable && !state.updateReady
      ? partialProgress(extractionDirectory, manifest.baseUrl, manifest.artifact) : undefined;
    return { ...state, installError, installer: !!manifest && "sha256" in manifest.artifact,
      resumable: !!partial, updateProgress: updateProgress ?? partial };
  }

  return { getLocalInfo, updateInfo, checkForUpdate, useWindowsInstaller, downloadUpdate, applyUpdate };
}
