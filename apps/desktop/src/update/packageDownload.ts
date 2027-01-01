import { createWriteStream, lstatSync, readFileSync, rename, rm } from "@super-agent-tv/file";
import { file } from "@super-agent-tv/file/bun";
import type { updateSnapshot } from "@super-agent-tv/server/desktop";
import { t } from "@super-agent-tv/server/i18n";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const maxSize = 512 * 1024 * 1024;
export const shaPattern = /^[a-f0-9]{64}$/;
const buildPattern = /^[a-zA-Z0-9]{1,64}$/;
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
export type packageAsset = { file: string; size: number; sha256: string };
export type versionInfo = { identifier: string; version: string; channel: string; hash: string; baseUrl: string };
type downloadProgress = NonNullable<updateSnapshot["updateProgress"]>;

export function validAsset(value: packageAsset | undefined, name: string): value is packageAsset {
  return value?.file === name && typeof value.sha256 === "string" && shaPattern.test(value.sha256)
    && Number.isSafeInteger(value.size) && value.size > 0 && value.size <= maxSize;
}

export async function matches(path: string, sha256: string, size?: number) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > maxSize || (size !== undefined && size !== stat.size)) return false;
  const digest = createHash("sha256");
  for await (const chunk of file(path).stream()) digest.update(chunk);
  return digest.digest("hex") === sha256;
}

// 系统即将以管理员身份安装此包；包括重定向在内只接受 HTTPS，本机自定义更新源可用 HTTP。
async function fetchAsset(baseUrl: string, name: string, signal: AbortSignal, offset = 0) {
  let url = new URL(name, baseUrl.replace(/\/?$/, "/"));
  let requiresHttps = false;
  url.searchParams.set("transaction", randomUUID());
  for (let redirect = 0; redirect <= 5; redirect++) {
    requiresHttps ||= url.protocol === "https:";
    if (url.username || url.password || (url.protocol !== "https:" &&
      (requiresHttps || url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
      throw new Error(t`更新地址无效`);
    }
    const response = await fetch(url, { signal, redirect: "manual",
      headers: { "Accept-Encoding": "identity", ...(offset ? { Range: `bytes=${offset}-` } : {}) } });
    if ((response.ok && response.body) || (offset && response.status === 416)) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) throw new Error(t`下载更新失败：HTTP ${response.status}`);
    url = new URL(location, url);
  }
  throw new Error(t`更新地址无效`);
}

export function readInstalledVersion(resourcesDirectory: string, channels: string[]): versionInfo {
  const info = JSON.parse(readFileSync(join(resourcesDirectory, "version.json"), "utf8"));
  if (info?.identifier !== "local.superAgentTv.desktop" || !channels.includes(info.channel) || typeof info.version !== "string"
    || !versionPattern.test(info.version) || typeof info.hash !== "string" || !buildPattern.test(info.hash)
    || typeof info.baseUrl !== "string") throw new Error(t`桌面安装标识无效，请重新安装`);
  return info;
}

export async function readUpdateJson(baseUrl: string, name: string) {
  const { body } = await fetchAsset(baseUrl, name, AbortSignal.timeout(30000));
  if (!body) throw new Error(t`下载更新失败：响应为空`);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of body) {
    length += chunk.length;
    if (length > 65536) throw new Error(t`更新清单过大`);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function readPackageManifest(info: versionInfo, platform: "linux" | "macos" | "win") {
  const next = await readUpdateJson(info.baseUrl, `${info.channel}-${platform}-${process.arch}-update.json`);
  if (next?.schemaVersion !== 1 || next.identifier !== info.identifier || next.channel !== info.channel
    || next.platform !== platform || next.arch !== process.arch || typeof next.version !== "string" || !versionPattern.test(next.version)
    || typeof next.hash !== "string" || !buildPattern.test(next.hash)) throw new Error(t`更新清单不匹配当前应用`);
  if (compareVersions(next.version, info.version) < 0) throw new Error(t`更新源版本 ${next.version} 早于当前版本 ${info.version}，已阻止降级`);
  return next;
}

// 归档和补丁由 Windows 更新器校验最终 TAR；安装包按清单中的 SHA-256 校验。
type downloadAsset = packageAsset | { file: string; build: string; size?: never; sha256?: never };

function partialPath(cache: string, baseUrl: string, asset: downloadAsset) {
  const key = createHash("sha256").update(JSON.stringify([baseUrl, asset.file, "build" in asset ? asset.build : asset.sha256])).digest("hex");
  return join(cache, `download-${key}.part`);
}

export function partialProgress(cache: string, baseUrl: string, asset: downloadAsset): downloadProgress | undefined {
  const stat = lstatSync(partialPath(cache, baseUrl, asset), { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink()) throw new Error(t`更新包路径不能是链接或目录`);
  if (stat.size > 0 && stat.size <= (asset.size ?? maxSize)) return { phase: "downloading", received: stat.size, total: asset.size };
}

export async function downloadPackage(cache: string, baseUrl: string, asset: downloadAsset, path: string, setProgress: (progress: downloadProgress) => void) {
  const signal = AbortSignal.timeout(15 * 60_000);
  const partial = partialPath(cache, baseUrl, asset);
  const progress: downloadProgress = partialProgress(cache, baseUrl, asset) ?? { phase: "downloading", received: 0, total: asset.size };
  setProgress(progress);
  if (progress.received !== asset.size) {
    let response = await fetchAsset(baseUrl, asset.file, signal, progress.received);
    if (response.status === 416) {
      await response.body?.cancel();
      response = await fetchAsset(baseUrl, asset.file, signal);
    }
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
    const length = Number(response.headers.get("content-length"));
    const encoding = response.headers.get("content-encoding");
    const append = response.status === 206;
    const total = append ? Number(range?.[3]) : length || asset.size;
    const validRange = range && Number(range[1]) === progress.received && Number(range[2]) + 1 === total
      && (!length || length + progress.received === total);
    if (!response.body || (encoding && encoding !== "identity") || (append ? !validRange : response.status !== 200)
      || (asset.size && asset.size !== total) || (total !== undefined && (!Number.isSafeInteger(total) || total <= 0 || total > maxSize))) {
      await response.body?.cancel();
      throw new Error(t`更新包大小与清单不一致`);
    }
    // Range 被忽略时当前响应是完整文件，不能接在旧数据后面。
    if (!append || !progress.received) {
      progress.received = 0;
      await rm(partial, { force: true });
    }
    progress.total = total;
    await pipeline(Readable.from(response.body), new Transform({ transform(chunk: Buffer, encoding, callback) {
      progress.received += chunk.length;
      if (progress.received > (total ?? maxSize)) return callback(new Error(t`更新包大小与清单不一致`));
      callback(null, chunk);
    } }), createWriteStream(partial, { flags: progress.received ? "a" : "wx", mode: 0o600 }), { signal });
    if (total && progress.received !== total) throw new Error(t`更新包大小与清单不一致`);
  }
  progress.phase = "preparing";
  if (asset.sha256 && !await matches(partial, asset.sha256, asset.size)) {
    await rm(partial, { force: true });
    throw new Error(t`更新包校验失败`);
  }
  await rename(partial, path);
}
