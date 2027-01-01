import { basename } from "node:path";
import { file } from "@super-agent-tv/file/bun";
import type { Request } from "express";
import conf from "@/utils/conf";
import type { DesktopRuntime, desktopUpdateAttempt, updateSnapshot } from "@/types/desktop";
import { msg, translateError, translateMessage } from "@/lib/i18n";
import { messageError } from "@super-agent-tv/i18n/errors";

const githubRepo = "tangyin051212-droid/Super-Agent-TV";
const githubReleasesUrl = `https://github.com/${githubRepo}/releases/latest`;
const githubLatestReleaseApiUrl = `https://api.github.com/repos/${githubRepo}/releases/latest`;
const updateBaseUrls = {
  github: `https://github.com/${githubRepo}/releases/latest/download`,
};
const updateRuntimeId = crypto.randomUUID();
let cancelledUpdateAttempt: string | undefined;

const versionPattern = /^\d+\.\d+\.\d+(?:\.\d+)?$/;

function compareVersions(left: string, right: string): number {
  if (!versionPattern.test(left) || !versionPattern.test(right)) {
    throw new Error(`Invalid version: ${left} vs ${right}`);
  }
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function getInstallFailure(local: Awaited<ReturnType<DesktopRuntime["updater"]["getLocalInfo"]>>, applyError?: string): updateSnapshot["installFailure"] {
  if (local.channel === "dev") return;
  const attempt = conf.get("desktopUpdateAttempt");
  if (!attempt) return;
  if (typeof attempt !== "object" || ![attempt.attemptId, attempt.runtimeId, attempt.channel, attempt.targetVersion, attempt.targetHash]
    .every(value => typeof value === "string" && value.length > 0 && value.length <= 512)
    || (attempt.failure !== undefined && typeof attempt.failure !== "string")) {
    try { conf.delete("desktopUpdateAttempt"); }
    catch (error) { console.error("清理无效更新核验记录失败：", error); }
    return;
  }
  if (attempt.attemptId === cancelledUpdateAttempt) {
    // 取消时可能遇到短暂写锁；后续只读回查继续清理，不能误报为安装失败。
    try { conf.delete("desktopUpdateAttempt"); }
    catch (error) { console.error("清理已取消更新核验记录失败：", error); }
    return;
  }
  // ACT: 页面刷新不算重启；由进程内标识区分交接中与下一次实际启动。
  if (attempt.runtimeId === updateRuntimeId && !attempt.failure && !applyError) return;
  try {
    compareVersions(attempt.targetVersion, attempt.targetVersion);
  } catch {
    try { conf.delete("desktopUpdateAttempt"); }
    catch (error) { console.error("清理无效更新核验记录失败：", error); }
    return;
  }
  let installedNewerVersion = false;
  try { installedNewerVersion = compareVersions(local.version, attempt.targetVersion) > 0; }
  catch { /* 本地版本异常也属于核验失败，保留合法的更新目标。 */ }
  // 仅发布 Setup 的版本无 SDK 构建号。助手在交接前核对 EXE 摘要，启动时再按实际构建号确认。
  if (local.channel === attempt.channel && (local.version === attempt.targetVersion && (local.hash === attempt.targetHash || attempt.installer === true)
    || installedNewerVersion)) {
    try { conf.delete("desktopUpdateAttempt"); }
    catch (error) { console.error("清理已完成更新核验记录失败：", error); }
    return;
  }
  const message = attempt.failure || applyError || "更新重启后的版本或构建号与目标不一致，请下载完整安装包重新安装。";
  if (!attempt.failure) {
    // ACT: 磁盘满或权限异常时，已有目标仍足以显示完整安装指引，补记失败不能阻断状态查询。
    try { conf.set("desktopUpdateAttempt", { ...attempt, failure: message }); }
    catch (error) { console.error("保存更新核验失败信息失败：", error); }
  }
  return {
    attemptId: attempt.attemptId,
    targetVersion: attempt.targetVersion,
    targetHash: attempt.targetHash,
    currentVersion: local.version,
    currentHash: local.hash,
    message: translateMessage(message),
    downloadUrl: githubReleasesUrl,
  };
}

interface GithubReleaseCheck {
  version: string;
  updateAvailable: boolean;
  releaseUrl: string;
  notes?: string;
  installer?: { baseUrl: string; asset: { file: string; size: number; sha256: string } };
}

interface DesktopState {
  selectedProviderFile?: { token: string; path: string };
  checkingUpdate: boolean;
  downloadingUpdate: boolean;
  applyingUpdate: boolean;
  updateHandoffComplete?: boolean;
  updateError: string | Error;
  updateProgress?: updateSnapshot["updateProgress"];
  githubReleaseCheck?: GithubReleaseCheck;
  releaseNotes?: string;
  checkedBaseUrl?: string;
  lastBaseUrl?: string;
}

export function isValidUpdateUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 2048 || value.trim() !== value || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && !url.search && !url.hash;
}

function getUpdateBaseUrl(): string {
  const settings = conf.get("settings", {});
  if (settings.desktopUpdateSource === "custom" && isValidUpdateUrl(settings.desktopUpdateCustomUrl)) return settings.desktopUpdateCustomUrl;
  return updateBaseUrls.github;
}

function parseReleaseSemver(rawTag: string): string | null {
  const match = rawTag.trim().match(/^v?(\d+\.\d+\.\d+(?:\.\d+)?)(?:[-+].*)?$/i);
  return match?.[1] ?? null;
}

async function checkGithubLatestRelease(localVersion: string): Promise<GithubReleaseCheck> {
  let apiError: Error | undefined;
  try {
    const response = await fetch(githubLatestReleaseApiUrl, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "Super-Agent-TV" },
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 404) {
      return { version: localVersion, updateAvailable: false, releaseUrl: githubReleasesUrl };
    }
    if (response.ok) {
      const data = await response.json() as { tag_name?: unknown; html_url?: unknown; body?: unknown;
        assets?: Array<{ name?: unknown; size?: unknown; digest?: unknown }> };
      const releaseUrl = typeof data.html_url === "string" && data.html_url.startsWith("https://github.com/") ? data.html_url : githubReleasesUrl;
      const remoteVersion = typeof data.tag_name === "string" ? parseReleaseSemver(data.tag_name) : null;
      if (!remoteVersion) return { version: localVersion, updateAvailable: false, releaseUrl };
      const name = `Super-Agent-TV-${remoteVersion}${process.arch === "arm64" ? "-win-arm64" : ""}-Setup.exe`;
      const asset = Array.isArray(data.assets) ? data.assets.find(item => item?.name === name) : undefined;
      // 只接受本仓库、当前架构及确切版本的已校验安装包。正文或重定向提供的任意地址不能用来执行安装。
      const installer = (data.tag_name === `v${remoteVersion}` || data.tag_name === remoteVersion)
        && typeof asset?.size === "number" && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= 512 * 1024 * 1024
        && typeof asset.digest === "string" && /^sha256:[a-f0-9]{64}$/.test(asset.digest)
        ? { baseUrl: `https://github.com/${githubRepo}/releases/download/${data.tag_name}`,
          asset: { file: name, size: asset.size, sha256: asset.digest.slice(7) } } : undefined;
      return {
        version: remoteVersion,
        updateAvailable: compareVersions(remoteVersion, localVersion) > 0,
        releaseUrl,
        notes: typeof data.body === "string" ? data.body.slice(0, 20000) : undefined,
        installer,
      };
    }
    apiError = new Error(`GitHub API HTTP ${response.status}`);
  } catch (error) {
    apiError = error instanceof Error ? error : new Error(String(error));
  }

  // 回退：通过 GitHub releases/latest 跳转头解析最新版本号，不受未认证 API 频次限制。
  try {
    const response = await fetch(githubReleasesUrl, {
      method: "HEAD",
      redirect: "manual",
      headers: { "User-Agent": "Super-Agent-TV" },
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 404) {
      return { version: localVersion, updateAvailable: false, releaseUrl: githubReleasesUrl };
    }
    const location = response.headers.get("location") ?? "";
    if (location) {
      const tagMatch = location.match(/\/releases\/tag\/([^/?#]+)/i);
      if (tagMatch?.[1]) {
        const remoteVersion = parseReleaseSemver(decodeURIComponent(tagMatch[1]));
        if (remoteVersion) {
          const releaseUrl = location.startsWith("https://github.com/") ? location : githubReleasesUrl;
          return {
            version: remoteVersion,
            updateAvailable: compareVersions(remoteVersion, localVersion) > 0,
            releaseUrl,
          };
        }
      }
      if (/\/releases\/?$/i.test(location)) {
        return { version: localVersion, updateAvailable: false, releaseUrl: githubReleasesUrl };
      }
    }
  } catch {
    // 两种方式均无法访问 GitHub 时统一给出联网错误提示。
  }

  throw new Error("无法连接 GitHub 仓库检查更新，请检查网络连接后重试", { cause: apiError });
}

async function withUpdateSource<T>(updater: DesktopRuntime["updater"], updateBaseUrl: string, run: () => Promise<T>) {
  // ACT: SDK 和 Windows 更新器均返回缓存对象；只在互斥的更新操作期间覆盖地址。
  const info = await updater.getLocalInfo();
  const baseUrl = info.baseUrl;
  info.baseUrl = updateBaseUrl;
  try {
    return await run();
  } finally {
    info.baseUrl = baseUrl;
  }
}

async function assertUpdateVersion(updater: DesktopRuntime["updater"], state: DesktopState) {
  const version = updater.updateInfo()?.version;
  if (!version) return;
  const local = await updater.getLocalInfo();
  if (compareVersions(version, local.version) >= 0) return;
  state.checkedBaseUrl = undefined;
  throw messageError(msg`更新源版本 ${version} 早于当前版本 ${local.version}，已阻止降级`);
}

function getDesktopState(req: Request): DesktopState {
  return req.app.locals.desktopState ??= { checkingUpdate: false, downloadingUpdate: false, applyingUpdate: false, updateError: "" };
}

export function getDesktopRuntime(req: Request): DesktopRuntime {
  return req.app.locals.desktop;
}

export async function selectProviderFile(req: Request) {
  const path = await getDesktopRuntime(req).selectProviderFile();
  if (!path) return null;
  if (!/\.ts$/i.test(path)) throw Object.assign(new Error("请选择 .ts 供应商文件"), { status: 400 });
  const selected = { token: crypto.randomUUID(), path };
  getDesktopState(req).selectedProviderFile = selected;
  return { token: selected.token, name: basename(path) };
}

export async function readProviderFile(req: Request, token: string) {
  const selected = getDesktopState(req).selectedProviderFile;
  if (!selected || token !== selected.token) throw Object.assign(new Error("请重新选择并授权供应商文件"), { status: 403 });
  const providerFile = file(selected.path);
  if (!(await providerFile.exists())) throw Object.assign(new Error("供应商文件已被移动或删除，请重新选择"), { status: 404 });
  if (providerFile.size > 2 * 1024 * 1024) throw Object.assign(new Error("供应商文件不能超过 2 MB"), { status: 400 });
  return { name: basename(selected.path), source: await providerFile.text(), lastModified: providerFile.lastModified };
}

export async function getDesktopUpdate(req: Request): Promise<updateSnapshot> {
  const { updater } = getDesktopRuntime(req);
  const state = getDesktopState(req);
  const local = await updater.getLocalInfo();
  const { version, channel, hash } = local;
  const update = updater.updateInfo();
  const updateBaseUrl = getUpdateBaseUrl();
  const validUpdate = state.checkedBaseUrl === updateBaseUrl;
  const githubCheck = validUpdate ? state.githubReleaseCheck : undefined;
  const resumable = validUpdate && !githubCheck && !state.downloadingUpdate && !state.applyingUpdate && !!update?.resumable;
  const applyError = state.applyingUpdate && state.updateHandoffComplete ? update?.error : undefined;
  const installFailure = getInstallFailure(local, applyError);
  if (applyError) state.applyingUpdate = false;
  // ACT: 安装失败跨重启保留，不被切换更新源或普通联网错误覆盖。
  const error = installFailure?.message
    || (state.lastBaseUrl === updateBaseUrl ? state.updateError || (validUpdate && !githubCheck ? update?.error || "" : "") : "")
    || update?.installError || "";
  return {
    version, channel, hash, installedAt: local.installedAt,
    latestVersion: githubCheck ? githubCheck.version : validUpdate ? update?.version || "" : "",
    latestHash: githubCheck ? "" : validUpdate ? update?.hash || "" : "",
    error: translateError(error),
    installFailure,
    updateAvailable: !installFailure && (githubCheck ? githubCheck.updateAvailable : validUpdate && (update?.updateAvailable ?? false)),
    updateReady: !installFailure && !githubCheck && validUpdate && (update?.updateReady ?? false),
    updating: state.downloadingUpdate || state.applyingUpdate,
    canUpdate: !githubCheck && typeof updater.downloadUpdate === "function" && typeof updater.applyUpdate === "function",
    releaseUrl: githubCheck?.releaseUrl || githubReleasesUrl,
    releaseNotes: validUpdate ? state.releaseNotes : undefined,
    resumable,
    usesSystemInstaller: updater.usesSystemInstaller,
    updateProgress: (state.downloadingUpdate || resumable) && validUpdate && !githubCheck ? update?.updateProgress ?? state.updateProgress : undefined,
  };
}

export async function checkDesktopUpdate(req: Request): Promise<void> {
  const { updater } = getDesktopRuntime(req);
  const state = getDesktopState(req);
  if (state.checkingUpdate || state.downloadingUpdate || state.applyingUpdate)
    throw Object.assign(new Error("更新操作正在执行，请稍后再试。"), { status: 409 });
  state.checkingUpdate = true;
  state.updateError = "";
  state.githubReleaseCheck = undefined;
  state.releaseNotes = undefined;
  const updateBaseUrl = getUpdateBaseUrl();
  state.checkedBaseUrl = undefined;
  state.lastBaseUrl = updateBaseUrl;
  try {
    const local = await updater.getLocalInfo();
    // 启动时已展示安装失败详情，用户主动重新检查后才结束旧事务。不能清除尚在交接中的记录。
    const failure = getInstallFailure(local);
    if (failure && conf.get("desktopUpdateAttempt")?.attemptId === failure.attemptId) conf.delete("desktopUpdateAttempt");
    const manifestError = (await withUpdateSource(updater, updateBaseUrl, () => updater.checkForUpdate())).error || "";
    if (!manifestError) {
      await assertUpdateVersion(updater, state);
      state.checkedBaseUrl = updateBaseUrl;
      return;
    }
    if (updateBaseUrl === updateBaseUrls.github && local.channel !== "dev") {
      // GitHub Release 仅发布安装包而无增量清单时，直接通过 GitHub Releases 检测新版本。
      const release = await checkGithubLatestRelease(local.version);
      if (release.updateAvailable && release.installer && local.channel === "stable" && updater.useWindowsInstaller) {
        await updater.useWindowsInstaller(release.version, release.installer.baseUrl, release.installer.asset);
      } else state.githubReleaseCheck = release;
      state.releaseNotes = release.notes;
      state.checkedBaseUrl = updateBaseUrl;
      state.updateError = "";
      return;
    }
    state.updateError = manifestError;
  } catch (error) {
    state.updateError = error instanceof Error ? error : String(error);
  } finally {
    state.checkingUpdate = false;
  }
}

export async function downloadDesktopUpdate(req: Request): Promise<void> {
  const { updater } = getDesktopRuntime(req);
  const state = getDesktopState(req);
  if (!updater.downloadUpdate || !updater.applyUpdate)
    throw Object.assign(new Error("当前客户端不支持应用内更新，请下载安装包。"), { status: 400 });
  if (state.checkingUpdate || state.downloadingUpdate || state.applyingUpdate)
    throw Object.assign(new Error("更新操作正在执行，请稍后再试。"), { status: 409 });
  const updateBaseUrl = getUpdateBaseUrl();
  if (state.checkedBaseUrl !== updateBaseUrl)
    throw Object.assign(new Error("更新源已切换，请重新检查更新。"), { status: 400 });
  if (!updater.updateInfo()?.updateAvailable)
    throw Object.assign(new Error("请先检查并确认有可用更新。"), { status: 400 });
  state.downloadingUpdate = true;
  state.updateError = "";
  state.updateProgress = { phase: "downloading", received: 0 };
  try {
    updater.onStatusChange?.(entry => {
      if (entry.status === "download-progress") {
        const received = entry.details?.bytesDownloaded;
        const total = entry.details?.totalBytes;
        state.updateProgress = {
          phase: "downloading",
          received: typeof received === "number" && Number.isSafeInteger(received) && received >= 0 ? received : 0,
          total: typeof total === "number" && Number.isSafeInteger(total) && total > 0 ? total : undefined,
        };
      } else if (["download-starting", "fetching-patch", "downloading-patch", "downloading-full-bundle"].includes(entry.status)) {
        state.updateProgress = { phase: "downloading", received: 0 };
      } else if (["applying-patch", "extracting-version", "patch-chain-complete", "decompressing", "download-complete"].includes(entry.status)) {
        state.updateProgress = { ...state.updateProgress, phase: "preparing", received: state.updateProgress?.received ?? 0 };
      }
    });
    await withUpdateSource(updater, updateBaseUrl, () => updater.downloadUpdate!());
    const update = updater.updateInfo();
    if (update?.error || !update?.updateReady) throw new Error(update?.error || "更新包尚未准备完成，请重试。");
    await assertUpdateVersion(updater, state);
  } catch (error) {
    state.updateError = error instanceof Error ? error : String(error);
    throw error;
  } finally {
    state.downloadingUpdate = false;
    state.updateProgress = undefined;
    updater.onStatusChange?.(null);
  }
}

export async function applyDesktopUpdate(req: Request): Promise<void> {
  const { updater } = getDesktopRuntime(req);
  const state = getDesktopState(req);
  if (!updater.downloadUpdate || !updater.applyUpdate)
    throw Object.assign(new Error("当前客户端不支持应用内更新，请下载安装包。"), { status: 400 });
  if (state.checkingUpdate || state.downloadingUpdate || state.applyingUpdate)
    throw Object.assign(new Error("更新操作正在执行，请稍后再试。"), { status: 409 });
  const updateBaseUrl = getUpdateBaseUrl();
  if (state.checkedBaseUrl !== updateBaseUrl)
    throw Object.assign(new Error("更新源已切换，请重新检查更新。"), { status: 400 });
  if (!updater.updateInfo()?.updateReady)
    throw Object.assign(new Error("请先下载更新。"), { status: 400 });
  state.applyingUpdate = true;
  state.updateHandoffComplete = false;
  state.updateError = "";
  let attempt: desktopUpdateAttempt | undefined;
  try {
    await assertUpdateVersion(updater, state);
    const target = updater.updateInfo();
    if (!target?.version || !target.hash) throw new Error("更新包缺少目标版本或构建号，请重新下载。");
    if (updater.usesSystemInstaller) {
      // 用户可在系统安装器中取消或稍后安装，打开窗口就释放互斥，允许再次打开。
      await withUpdateSource(updater, updateBaseUrl, () => updater.applyUpdate!());
      state.applyingUpdate = false;
      return;
    }
    const local = await updater.getLocalInfo();
    attempt = { attemptId: crypto.randomUUID(), runtimeId: updateRuntimeId, channel: local.channel, targetVersion: target.version, targetHash: target.hash,
      installer: target.installer };
    // ACT: SDK 可能直接退出进程，必须在交接前写入 app 外的数据目录。
    conf.set("desktopUpdateAttempt", attempt);
    await withUpdateSource(updater, updateBaseUrl, () => updater.applyUpdate!());
    const error = updater.updateInfo()?.error;
    if (error) throw new Error(error);
    state.updateHandoffComplete = true;
    // ACT: 成功后宿主即将退出，保持互斥直到进程结束。
  } catch (error) {
    state.updateError = error instanceof Error ? error : String(error);
    // 交接未完成或用户取消时没有发生重启，不留下虚假的重启失败记录。
    if (attempt) {
      cancelledUpdateAttempt = attempt.attemptId;
      // ACT: 短暂写锁仅重试一次，后续查询可补清理；退出前仍不可写时无法跨进程确认取消。
      for (let retry = 0; retry < 2; retry++) {
        try {
          if (conf.get("desktopUpdateAttempt")?.attemptId === attempt.attemptId) conf.delete("desktopUpdateAttempt");
          break;
        } catch (cleanupError) {
          if (retry === 0) await Bun.sleep(100);
          else console.error("清理已取消更新核验记录失败：", cleanupError);
        }
      }
    }
    state.applyingUpdate = false;
    throw error;
  }
}
