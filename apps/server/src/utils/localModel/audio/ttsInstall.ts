import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "@super-agent-tv/file";
import { unzipSync } from "fflate";
import { safeFetch } from "@/utils/media/safeFetch";
import { bundledTtsRoot, getTtsSettings, ttsFilesReady } from "./tts";

/**
 * 下载源白名单：只允许官方发布域名，防止镜像站把重定向指向任意地址。
 * 与既有 streamAsset 的来源校验保持一致（GitHub 发布资产 / Hugging Face 及镜像）。
 */
const ALLOWED_HOSTS = [
  "github.com",
  "release-assets.githubusercontent.com",
  "raw.githubusercontent.com",
  "media.githubusercontent.com",
  "huggingface.co",
  ".hf.co",
  ".huggingface.co",
  "hf-mirror.net",
  "hf-mirror.com",
  "hf-cdn.sufy.com",
  "ghfast.top",
  "ghproxy.net",
];

/** 校验地址是否属于白名单域名，且为无凭据 HTTPS。 */
function assertAllowedUrl(url: string, label: string) {
  let address: URL;
  try { address = new URL(url); } catch { throw new Error(`${label} 地址非法`); }
  if (address.protocol !== "https:" || address.username || address.password || address.port) {
    throw new Error(`${label} 必须为无凭据 HTTPS 直链`);
  }
  const allowed = ALLOWED_HOSTS.some(host => host.startsWith(".") ? address.hostname.endsWith(host) : address.hostname === host);
  if (!allowed) throw new Error(`${label} 域名不在白名单内：${address.hostname}`);
  return address;
}

/**
 * 安全下载：跟随重定向，但每跳都校验目标域名在白名单内，
 * 防止镜像站把请求重定向到任意第三方地址。
 */
async function safeDownload(url: string, label: string, signal: AbortSignal): Promise<Response> {
  let current = url;
  for (let redirects = 0; redirects <= 5; redirects++) {
    assertAllowedUrl(current, label);
    const response = await safeFetch(current, { redirect: "manual", credentials: "omit", signal });
    const location = response.headers.get("location");
    if (location && [301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      current = new URL(location, current).href;
      continue;
    }
    if (!response.ok || !response.body) throw new Error(`${label} 下载失败：HTTP ${response.status}`);
    return response;
  }
  throw new Error(`${label} 重定向次数过多`);
}

/**
 * Breeze-TTS-2 运行文件在线下载与安装。
 *
 * ACT: 运行文件一律落在项目数据目录内（`<data>/model/breeze-tts-2`），
 * 绝不读取或指向项目外目录，避免「开发机有、用户机没有」。
 *
 * 下载源均为官方发布（GitHub Releases 归档 / Hugging Face 模型），逐个文件校验 SHA-256。
 */

/** 官方发布版本：可执行文件归档来自 GitHub Releases，模型来自 Hugging Face。 */
export const TTS_RUNTIME_VERSION = "v0.1.7";

const RELEASE_ARCHIVE = `breeze-tts-2-${TTS_RUNTIME_VERSION}-windows-x64-vulkan.zip`;
const HUGGING_FACE_REPO = "HoppouAI/Breeze-TTS-2.cpp";
const HUGGING_FACE_REVISION = "e4fae6493ffb8bbeacc402d1b36f18dfa18fc8d5";

function huggingFaceSources(file: string) {
  const path = `${HUGGING_FACE_REPO}/resolve/${HUGGING_FACE_REVISION}/${file}`;
  return [
    { id: "hfMirrorNet", label: "HF-Mirror.net", url: `https://hf-mirror.net/${path}` },
    { id: "hfMirror", label: "HF Mirror", url: `https://hf-mirror.com/${path}` },
    { id: "sufy", label: "Sufy CDN", url: `https://hf-cdn.sufy.com/${path}` },
    { id: "huggingface", label: "Hugging Face", url: `https://huggingface.co/${path}` },
  ];
}

function githubReleaseSources(file: string) {
  const url = `https://github.com/HoppouAI/Breeze-TTS-2.cpp/releases/download/${TTS_RUNTIME_VERSION}/${file}`;
  return [
    { id: "ghfast", label: "GHFast", url: `https://ghfast.top/${url}` },
    { id: "ghproxy", label: "GHProxy", url: `https://ghproxy.net/${url}` },
    { id: "github", label: "GitHub", url },
  ];
}

/** 归档内需落盘的可执行文件（官方归档内文件平铺，这里映射到 bin/）。SHA-256 取自官方归档内容。 */
const ARCHIVE_MEMBERS: { member: string; target: string; size: number; sha256: string }[] = [
  { member: "breeze-server.exe", target: "bin/breeze-server.exe", size: 60884158, sha256: "fb203abd0d6e33e29b50156937f3b85ea5154a52611c8cb88e1b041ba7d7403f" },
  { member: "libbreeze.dll", target: "bin/libbreeze.dll", size: 59491188, sha256: "e1f8e7441d902ae9fa0a9477477e1a14cc3a76da1920bc4a3b620f5e83cda412" },
];

/** 归档大小与 SHA-256（官方 release 资产）。 */
const ARCHIVE_SIZE = 72930161;

export const TTS_MODEL_FILE = {
  target: "models/breeze-tts-2-q8_0.gguf",
  size: 3568844480,
  sha256: "a02bcc4b69b0601032727f8040c4942149b1b73aa0f69022fe5aaa6a8f0ef879",
  sources: huggingFaceSources("breeze-tts-2-q8_0.gguf"),
};

export const TTS_REF_VOICE_FILE = {
  target: "models/ref_voice.wav",
  size: 257324,
  sha256: "1c4a899338a9f737e73799fe29fa81e8591c48a475881aed710af2c721b9e697",
  sources: huggingFaceSources("ref_voice.wav"),
};

export type TtsInstallProgress = {
  phase: "idle" | "downloading" | "extracting" | "verifying" | "done" | "error";
  file: string;
  received: number;
  total: number;
  message?: string;
};

let progress: TtsInstallProgress = { phase: "idle", file: "", received: 0, total: 0 };
let installing: Promise<{ installed: string[] }> | undefined;

export function getTtsInstallProgress() {
  return { ...progress };
}

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fileMatches(path: string, size: number, digest: string) {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile() || info.size !== size) return false;
  // ACT: 模型约 3.4 GB，绝不能整文件读入内存校验（会 OOM 崩溃）。
  // 复用项目既有流式哈希做法（见 localModel/index.ts matchesDigest）。
  const { createReadStream } = await import("@super-agent-tv/file");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex") === digest;
}

/** 下载字节流到内存（仅用于几十 MB 的可执行文件归档）。 */
async function fetchBytes(sources: { id: string; label: string; url: string }[], size: number, label: string, signal: AbortSignal) {
  let lastError: Error | undefined;
  for (const source of sources) {
    try {
      const response = await safeDownload(source.url, source.label, signal);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = response.body;
      if (!body) throw new Error(`${label} 响应体为空`);
      const chunks: Uint8Array[] = [];
      let received = 0;
      for await (const chunk of body) {
        if (received + chunk.byteLength > size) throw new Error("文件大小超出预期");
        chunks.push(chunk);
        received += chunk.byteLength;
        progress = { phase: "downloading", file: label, received, total: size };
      }
      if (received !== size) throw new Error("文件大小不符");
      const bytes = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return bytes;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw new Error(`下载 ${label} 失败：${lastError?.message ?? "所有下载源不可用"}`);
}

/** 流式下载大文件（模型约 3.4 GB），边写边算哈希，避免整文件进内存。 */
async function downloadLargeFile(target: string, file: typeof TTS_MODEL_FILE, signal: AbortSignal) {
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.partial`;
  let lastError: Error | undefined;
  for (const source of file.sources) {
    try {
      const response = await safeDownload(source.url, source.label, signal);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = response.body;
      if (!body) throw new Error(`${file.target} 响应体为空`);
      const hash = createHash("sha256");
      const stream = createWriteStream(temporary);
      let received = 0;
      try {
        for await (const chunk of body) {
          if (received + chunk.byteLength > file.size) throw new Error("文件大小超出预期");
          hash.update(chunk);
          if (!stream.write(chunk)) await new Promise<void>(resolve => stream.once("drain", resolve));
          received += chunk.byteLength;
          progress = { phase: "downloading", file: file.target, received, total: file.size };
        }
      } finally {
        await new Promise<void>(resolve => stream.end(resolve));
      }
      progress = { phase: "verifying", file: file.target, received, total: file.size };
      if (received !== file.size || hash.digest("hex") !== file.sha256) throw new Error("文件校验失败");
      await rename(temporary, target);
      return;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
  throw new Error(`下载 ${file.target} 失败：${lastError?.message ?? "所有下载源不可用"}`);
}

/** 安装 Breeze-TTS-2 运行文件到项目数据目录；并发调用共享同一次安装。 */
export function installTtsRuntime(signal?: AbortSignal) {
  if (installing) return installing;
  installing = (async () => {
    const root = bundledTtsRoot();
    const installed: string[] = [];
    const abort = signal ?? AbortSignal.timeout(3 * 60 * 60_000);
    if (ttsFilesReady(getTtsSettings()).ready) {
      progress = { phase: "done", file: "", received: 0, total: 0 };
      return { installed };
    }

    // 1) 可执行文件：从官方归档解出所需成员并逐个校验。
    const pendingMembers: typeof ARCHIVE_MEMBERS = [];
    for (const member of ARCHIVE_MEMBERS) {
      if (!await fileMatches(join(root, member.target), member.size, member.sha256)) pendingMembers.push(member);
    }
    if (pendingMembers.length) {
      const archive = await fetchBytes(githubReleaseSources(RELEASE_ARCHIVE), ARCHIVE_SIZE, RELEASE_ARCHIVE, abort);
      progress = { phase: "extracting", file: RELEASE_ARCHIVE, received: 0, total: 0 };
      const entries = unzipSync(archive, { filter: item => pendingMembers.some(member => item.name.endsWith(`/${member.member}`)) });
      for (const member of pendingMembers) {
        const name = Object.keys(entries).find(key => key.endsWith(`/${member.member}`));
        const bytes = name ? entries[name] : undefined;
        if (!bytes) throw new Error(`官方归档缺少 ${member.member}`);
        if (bytes.byteLength !== member.size || sha256(bytes) !== member.sha256) throw new Error(`${member.member} 校验失败`);
        const target = join(root, member.target);
        await mkdir(dirname(target), { recursive: true });
        await Bun.write(target, bytes);
        installed.push(member.target);
      }
    }

    // 2) 模型与参考音频：从 Hugging Face 流式下载。
    for (const file of [TTS_REF_VOICE_FILE, TTS_MODEL_FILE]) {
      const target = join(root, file.target);
      if (await fileMatches(target, file.size, file.sha256)) continue;
      await downloadLargeFile(target, file, abort);
      installed.push(file.target);
    }

    const after = ttsFilesReady(getTtsSettings());
    if (!after.ready) throw new Error(`安装后仍缺少文件：${after.missing.join("、")}`);
    progress = { phase: "done", file: "", received: 0, total: 0 };
    return { installed };
  })().catch(error => {
    progress = { phase: "error", file: progress.file, received: progress.received, total: progress.total, message: error instanceof Error ? error.message : String(error) };
    throw error;
  }).finally(() => { installing = undefined; });
  return installing;
}

/** 供设置页展示：运行文件是否齐备、还缺哪些、当前下载进度。 */
export function ttsRuntimeStatus() {
  const files = ttsFilesReady(getTtsSettings());
  return {
    root: bundledTtsRoot(),
    version: TTS_RUNTIME_VERSION,
    installed: files.ready,
    missingFiles: files.missing,
    progress: getTtsInstallProgress(),
  };
}
