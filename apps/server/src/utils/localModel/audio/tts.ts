import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm } from "@super-agent-tv/file";
import conf from "@/utils/conf";
import { safeFetch } from "@/utils/media/safeFetch";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { runAudioCommand } from "@/utils/localModel/audio/command";

/**
 * Breeze-TTS-2 本地语音服务。
 *
 * 可执行文件与模型已随项目复制到 `data/model/breeze-tts-2/`，画布通过 HTTP 调用本地服务：
 * 音色设计（instruction）、音色克隆（ref_audio / voice_id）、声音替换（/v1/audio/convert）。
 * 服务地址、模型路径和可执行文件都可以在设置里覆盖；旧配置若仍指向 `D:\AI\tts` 则自动使用项目内副本。
 */

export type TtsSettings = {
  baseUrl: string;
  serverPath: string;
  modelPath: string;
  voicesDir: string;
  autoStart: boolean;
};

/**
 * 项目内的 Breeze-TTS-2 运行目录（`<数据目录>/model/breeze-tts-2`）。
 * ACT: 必须与本地模型目录 `dirname(conf.path)/model` 同源，禁止落到数据目录之外。
 */
export function bundledTtsRoot() {
  return join(dirname(conf.path), "model", "breeze-tts-2");
}

const defaults: TtsSettings = {
  baseUrl: "http://127.0.0.1:8080",
  serverPath: "",
  modelPath: "",
  voicesDir: "",
  autoStart: true,
};

function bundledDefaults(): TtsSettings {
  const root = bundledTtsRoot();
  return {
    ...defaults,
    serverPath: join(root, "bin", "breeze-server.exe"),
    modelPath: join(root, "models", "breeze-tts-2-q8_0.gguf"),
    voicesDir: join(root, "voices"),
  };
}

/** 运行所需文件是否齐备（可执行文件 + 动态库 + 模型）。缺失时绝不 spawn，避免未监听 error 事件拖垮宿主进程。 */
export function ttsFilesReady(settings: TtsSettings = getTtsSettings()) {
  const missing: string[] = [];
  if (!existsSync(settings.serverPath)) missing.push(settings.serverPath);
  if (process.platform === "win32") {
    const dllPath = join(dirname(settings.serverPath), "libbreeze.dll");
    if (!existsSync(dllPath)) missing.push(dllPath);
  }
  if (!existsSync(settings.modelPath)) missing.push(settings.modelPath);
  return { ready: missing.length === 0, missing };
}

/** 缺失运行文件时抛出的可识别错误：前端据此提示下载模型，而不是报「生成失败」。 */
export function ttsModelMissingError(missing: string[]) {
  return Object.assign(
    new Error("本地语音模型尚未安装，请先点击音频节点下方的「下载模型」按钮完成安装后再生成"),
    { code: "TTS_MODEL_MISSING", status: 424, missing },
  );
}

/** 判断错误是否为「模型未安装」，供路由降级为可引导状态而非 500。 */
export function isTtsModelMissing(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { code?: unknown }).code === "TTS_MODEL_MISSING";
}

/** 已废弃的外部路径（`D:\AI\tts`）在项目内已有副本，读取时静默替换，避免依赖外部目录。 */
function migrateLegacyPath(value: string, bundled: string) {
  return /^d:\\ai\\tts\\/i.test(value) ? bundled : value;
}

export function getTtsSettings(): TtsSettings {
  const saved = conf.get("settings", {}).tts as Partial<TtsSettings> | undefined;
  const bundled = bundledDefaults();
  return {
    baseUrl: typeof saved?.baseUrl === "string" && saved.baseUrl.trim() ? saved.baseUrl.trim().replace(/\/+$/, "") : defaults.baseUrl,
    serverPath: typeof saved?.serverPath === "string" && saved.serverPath.trim() ? migrateLegacyPath(saved.serverPath.trim(), bundled.serverPath) : bundled.serverPath,
    modelPath: typeof saved?.modelPath === "string" && saved.modelPath.trim() ? migrateLegacyPath(saved.modelPath.trim(), bundled.modelPath) : bundled.modelPath,
    voicesDir: typeof saved?.voicesDir === "string" && saved.voicesDir.trim() ? migrateLegacyPath(saved.voicesDir.trim(), bundled.voicesDir) : bundled.voicesDir,
    autoStart: saved?.autoStart !== false,
  };
}

export type TtsVoice = {
  id: string;
  frames?: number;
  seconds?: number;
  saved?: boolean;
  ref_text?: string;
  description?: string;
  metadata?: Record<string, string>;
};

type Health = { status: string; sample_rate: number; ws_port: number };

let starting: Promise<void> | undefined;

async function request(path: string, init: RequestInit = {}, timeout = 15000) {
  const { baseUrl } = getTtsSettings();
  return safeFetch(`${baseUrl}${path}`, { ...init, signal: init.signal ?? AbortSignal.timeout(timeout) });
}

async function readError(response: Response) {
  try {
    const body = await response.json() as { error?: unknown };
    if (typeof body.error === "string") return body.error;
    if (body.error && typeof body.error === "object" && "message" in body.error) return String((body.error as { message?: unknown }).message ?? "");
  } catch { /* 非 JSON 错误体走状态码。 */ }
  return `语音服务请求失败（HTTP ${response.status}）`;
}

export async function ttsHealth(signal?: AbortSignal): Promise<Health | undefined> {
  try {
    const response = await request("/health", { signal, method: "GET" }, 3000);
    if (!response.ok) return undefined;
    return await response.json() as Health;
  } catch {
    return undefined;
  }
}

/** 服务未启动时按需拉起 breeze-server；已有实例或正在启动时直接复用。 */
export async function ensureTtsServer(signal?: AbortSignal): Promise<void> {
  const health = await ttsHealth(signal);
  if (health?.status === "ok") return;
  if (starting) return starting;
  const { autoStart, serverPath, modelPath, voicesDir, baseUrl } = getTtsSettings();
  // ACT: 必须在 spawn 之前校验文件存在。spawn 不监听 error 事件时，缺失可执行文件会以未捕获异常终止整个宿主进程。
  const files = ttsFilesReady({ baseUrl, serverPath, modelPath, voicesDir, autoStart });
  if (!files.ready) throw ttsModelMissingError(files.missing);
  if (!autoStart) throw new Error("语音服务未启动，请先运行 Breeze-TTS-2 服务，或在设置中开启自动启动");
  const port = new URL(baseUrl).port || "8080";
  starting = (async () => {
    await mkdir(voicesDir, { recursive: true });
    const child = spawn(serverPath, [modelPath, "--host", "127.0.0.1", "--port", port, "--voices-dir", voicesDir], {
      cwd: join(serverPath, ".."),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    // ACT: spawn 失败（权限、杀软拦截、文件被占用）或进程提前退出（缺 DLL、端口占用、模型损坏）
    // 必须立刻转为可提示的错误，避免未捕获 error 事件崩溃或空等 180 秒。
    let spawnError: Error | undefined;
    let exitedCode: number | null = null;
    child.on("error", error => { spawnError = error; });
    child.on("exit", code => { exitedCode = code ?? -1; });
    child.unref();
    // 预热约 40 秒，按 1 秒轮询直到健康检查通过。
    for (let attempt = 0; attempt < 180; attempt++) {
      signal?.throwIfAborted();
      if (spawnError) {
        throw Object.assign(new Error(`语音服务启动失败：${spawnError.message}`), { code: "TTS_SPAWN_FAILED", status: 500, cause: spawnError });
      }
      if (exitedCode !== null) {
        // 可能是已有实例占用了端口，先做一次健康检查确认
        if (await ttsHealth(signal)) return;
        throw Object.assign(
          new Error(`语音服务启动后意外退出（exitCode=${exitedCode}），请检查端口 ${port} 是否被占用或重新下载模型`),
          { code: "TTS_EXITED_EARLY", status: 500, exitCode: exitedCode },
        );
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (await ttsHealth(signal)) return;
    }
    throw new Error("语音服务启动超时，请确认模型路径与可执行文件正确");
  })().finally(() => { starting = undefined; });
  return starting;
}

export async function listTtsVoices(signal?: AbortSignal): Promise<TtsVoice[]> {
  await ensureTtsServer(signal);
  const response = await request("/v1/voices", { signal, method: "GET" });
  if (!response.ok) throw new Error(await readError(response));
  const voices = await response.json() as TtsVoice[];
  return Array.isArray(voices) ? voices : [];
}

export type TtsSpeakInput = {
  text: string;
  instruction?: string;
  voiceId?: string;
  reference?: { path: string; mimeType: string };
  refText?: string;
  cfgScale?: number;
  seed?: number;
  temperature?: number;
  topK?: number;
  topP?: number;
  repetitionPenalty?: number;
  splitChars?: number;
  maxNewTokens?: number;
};

export type TtsSpeakResult = { pcm: Uint8Array; sampleRate: number };

/** 参考素材可能是 MP3/AAC/浏览器临时 blob；统一为标准 24kHz 单声道 WAV，避免 Breeze 解码差异与虚假 blob 文件名。 */
async function normalizeReferenceAudio(reference: { path: string; mimeType: string }, signal?: AbortSignal) {
  const { ffmpeg } = await prepareWorkspaceFfmpeg(signal);
  const temporary = await mkdtemp(join(tmpdir(), "super-agent-tv-tts-reference-"));
  const output = join(temporary, "reference.wav");
  try {
    await runAudioCommand(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
      "-i", reference.path, "-map", "0:a:0", "-vn",
      "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", "-f", "wav", output,
    ], temporary, signal, 120000);
    signal?.throwIfAborted();
    const bytes = await readFile(output);
    if (!bytes.length || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error("参考音频转换后不是有效的 WAV 文件");
    }
    return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), mimeType: "audio/wav" };
  } catch (error) {
    const detail = (error as { detail?: string })?.detail;
    throw new Error(`参考音频无法解码，请检查文件是否完整${detail ? `：${detail}` : ""}`, { cause: error });
  } finally {
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}

async function referenceForm(reference: { path: string; mimeType: string }, refText: string | undefined, signal?: AbortSignal) {
  if (!refText?.trim()) throw new Error("克隆声音需要与参考音频完全一致的文本");
  const normalized = await normalizeReferenceAudio(reference, signal);
  return { blob: new Blob([normalized.bytes], { type: normalized.mimeType }), refText: refText.trim() };
}

/** 合成语音，返回裸 PCM（s16le 单声道），由调用方按目标格式封装。 */
export async function speakTts(input: TtsSpeakInput, signal?: AbortSignal): Promise<TtsSpeakResult> {
  await ensureTtsServer(signal);
  const form = new FormData();
  form.set("text", input.text);
  if (input.instruction) form.set("instruction", input.instruction);
  if (input.voiceId) form.set("voice_id", input.voiceId);
  if (input.reference) {
    const reference = await referenceForm(input.reference, input.refText, signal);
    form.set("ref_audio", reference.blob, "reference.wav");
    form.set("ref_text", reference.refText);
  }
  if (input.cfgScale !== undefined) form.set("cfg_scale", String(input.cfgScale));
  if (input.seed !== undefined) form.set("seed", String(input.seed));
  if (input.temperature !== undefined) form.set("temperature", String(input.temperature));
  if (input.topK !== undefined) form.set("top_k", String(input.topK));
  if (input.topP !== undefined) form.set("top_p", String(input.topP));
  if (input.repetitionPenalty !== undefined) form.set("repetition_penalty", String(input.repetitionPenalty));
  if (input.splitChars !== undefined) form.set("split_chars", String(input.splitChars));
  if (input.maxNewTokens !== undefined) form.set("max_new_tokens", String(input.maxNewTokens));
  const response = await request("/v1/audio/speech", { method: "POST", body: form, signal }, 10 * 60_000);
  if (!response.ok) throw new Error(await readError(response));
  const sampleRate = Number(response.headers.get("x-sample-rate")) || 24000;
  return { pcm: new Uint8Array(await response.arrayBuffer()), sampleRate };
}

export type TtsConvertInput = {
  source: { path: string; mimeType: string };
  voiceId?: string;
  reference?: { path: string; mimeType: string };
  refText?: string;
  text?: string;
  temperature?: number;
  topK?: number;
  cfgScale?: number;
  keepAcoustic?: number;
  seed?: number;
};

/** 声音替换：保留原录音的台词与节奏，换成目标音色。 */
export async function convertTtsVoice(input: TtsConvertInput, signal?: AbortSignal): Promise<TtsSpeakResult> {
  await ensureTtsServer(signal);
  const form = new FormData();
  form.set("source", new Blob([await readFile(input.source.path)], { type: input.source.mimeType }), "source.wav");
  if (input.voiceId) form.set("voice_id", input.voiceId);
  if (input.reference) {
    const reference = await referenceForm(input.reference, input.refText, signal);
    form.set("ref_audio", reference.blob, "reference.wav");
    form.set("ref_text", reference.refText);
  }
  if (input.text) form.set("text", input.text);
  if (input.temperature !== undefined) form.set("temperature", String(input.temperature));
  if (input.topK !== undefined) form.set("top_k", String(input.topK));
  if (input.cfgScale !== undefined) form.set("cfg_scale", String(input.cfgScale));
  if (input.keepAcoustic !== undefined) form.set("keep_acoustic", String(input.keepAcoustic));
  if (input.seed !== undefined) form.set("seed", String(input.seed));
  const response = await request("/v1/audio/convert", { method: "POST", body: form, signal }, 10 * 60_000);
  if (!response.ok) throw new Error(await readError(response));
  const sampleRate = Number(response.headers.get("x-sample-rate")) || 24000;
  return { pcm: new Uint8Array(await response.arrayBuffer()), sampleRate };
}

export type TtsVoiceDraft = {
  name: string;
  reference: { path: string; mimeType: string };
  refText: string;
  description?: string;
};

/** 保存克隆音色到 voices 目录，后续可直接用 voiceId 复用。 */
export async function saveTtsVoice(input: TtsVoiceDraft, signal?: AbortSignal): Promise<TtsVoice> {
  await ensureTtsServer(signal);
  const form = new FormData();
  form.set("name", input.name);
  form.set("ref_audio", new Blob([await readFile(input.reference.path)], { type: input.reference.mimeType }), "reference.wav");
  form.set("ref_text", input.refText);
  if (input.description) form.set("description", input.description);
  const response = await request("/v1/voices", { method: "POST", body: form, signal }, 5 * 60_000);
  if (!response.ok) throw new Error(await readError(response));
  return await response.json() as TtsVoice;
}

export async function deleteTtsVoice(id: string, signal?: AbortSignal): Promise<void> {
  await ensureTtsServer(signal);
  const response = await request(`/v1/voices/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  if (!response.ok) throw new Error(await readError(response));
}

export type TtsUpdateInput = { description?: string | null; metadata?: Record<string, string | null> };

export async function updateTtsVoice(id: string, input: TtsUpdateInput, signal?: AbortSignal): Promise<TtsVoice> {
  await ensureTtsServer(signal);
  const response = await request(`/v1/voices/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
  if (!response.ok) throw new Error(await readError(response));
  return await response.json() as TtsVoice;
}

/** 把裸 PCM 包成 WAV，写入目标路径。 */
export async function writePcmWav(path: string, pcm: Uint8Array, sampleRate: number, channels = 1) {
  const bytesPerSample = 2;
  const dataSize = pcm.byteLength;
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const ascii = (offset: number, text: string) => { for (let i = 0; i < text.length; i++) header[offset + i] = text.charCodeAt(i); };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPerSample, true);
  view.setUint16(32, channels * bytesPerSample, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataSize, true);
  const handle = await open(path, "wx");
  try {
    await handle.writeFile(header);
    await handle.writeFile(pcm);
  } finally {
    await handle.close();
  }
  return { path, sampleRate, channels, duration: dataSize / (sampleRate * channels * bytesPerSample) };
}

export async function writeTtsWav(path: string, result: TtsSpeakResult) {
  return writePcmWav(path, result.pcm, result.sampleRate);
}

/** 读取模型与可执行文件是否就绪，供设置页展示。 */
export async function ttsStatus(signal?: AbortSignal) {
  const settings = getTtsSettings();
  const files = ttsFilesReady(settings);
  const health = await ttsHealth(signal);
  return {
    settings,
    running: health?.status === "ok",
    sampleRate: health?.sample_rate,
    // ACT: 前端据此区分「未安装模型」与「已安装但服务未启动」，不再在节点挂载时强制拉起服务。
    modelInstalled: files.ready,
    missingFiles: files.missing,
  };
}
