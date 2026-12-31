import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, unlink, withFileAccess } from "@super-agent-tv/file";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { detectMimeType } from "./priceReference";

// 30 秒 4K 原片在约 28 Mbps 时已超过普通媒体的 100 MiB 上限。仅放宽本地豆包视频输出。
export function doubaoOutputLimit(resolution?: string) {
  return (resolution?.toLowerCase() === "4k" ? 256 : 100) * 1024 * 1024;
}

type VideoTarget = { duration?: number | string; resolution?: string; ratio?: string; maxBytes?: number; signal?: AbortSignal };

function invalid(reason: string): never {
  throw new Error(`视频校验失败，${reason}`);
}

// 参考片只探测容器和视频轨；验收成片时仍要逐帧解码。
export async function probeVideoFile(path: string, signal?: AbortSignal, countFrames = false) {
  const { ffprobe } = await prepareWorkspaceFfmpeg(signal);
  return withFileAccess([path], "read", async () => {
    signal?.throwIfAborted();
    const child = Bun.spawn([ffprobe, "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm",
      "-threads", "2", "-select_streams", "V:0", ...(countFrames ? ["-count_frames"] : []), "-show_entries",
      "stream=width,height,duration,nb_read_frames,avg_frame_rate:stream_tags=rotate:stream_side_data=rotation:format=duration,format_name", "-of", "json", "-i", path], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: countFrames ? 45000 : 5000, signal,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "FFREPORT")),
    });
    const [output, errors, code] = await Promise.all([Bun.readableStreamToText(child.stdout), Bun.readableStreamToText(child.stderr), child.exited]);
    signal?.throwIfAborted();
    if (code !== 0 || errors.trim()) invalid("文件损坏或未完整下载");
    const metadata = JSON.parse(output);
    const video = metadata.streams?.[0];
    const [num, den] = String(video?.avg_frame_rate).split("/").map(Number);
    return {
      width: Number(video?.width), height: Number(video?.height),
      seconds: Number(video?.duration ?? metadata.format?.duration),
      frames: Number(video?.nb_read_frames), frameRate: num > 0 && den > 0 ? num / den : 0,
      format: String(metadata.format?.format_name ?? ""),
      hasRotation: video?.tags?.rotate != null || !!video?.side_data_list?.some((item: { rotation?: number }) => item.rotation != null),
    };
  }, signal);
}

// 需要可寻址文件才能检查索引位于末尾的 MP4。逐帧解码，避免将只有文件头或部分数据的预览当成成片。
export async function validateVideo(data: Uint8Array, { duration, ratio, resolution, signal, maxBytes = 100 * 1024 * 1024 }: VideoTarget) {
  signal?.throwIfAborted();
  if (!data.byteLength || data.byteLength > maxBytes) invalid(`文件为空或超过 ${maxBytes / 1024 / 1024} MiB`);
  if (!detectMimeType(data, "").startsWith("video/")) invalid("未取得完整视频容器");
  const path = join(tmpdir(), `media${randomUUID()}`);
  const file = await open(path, "wx", 0o600);
  try {
    try { await file.writeFile(data); } finally { await file.close(); }
    const { width, height, seconds, frames, frameRate } = await probeVideoFile(path, signal, true);
    if (!(width > 0 && height > 0 && frames > 1 && Number.isFinite(seconds) && seconds > 0)) invalid("缺少有效视频轨道或时长");
    if (frameRate > 0 && frames + 2 < seconds * frameRate * 0.97) invalid("可解码帧数不足");
    const expected = Number.parseFloat(String(duration));
    if (expected > 0 && Math.abs(seconds - expected) > 0.35) invalid(`实际时长 ${seconds.toFixed(2)} 秒，要求 ${expected} 秒`);
    const [w, h] = (ratio ?? "").split(/[:：/]/).map(Number);
    if (w > 0 && h > 0 && Math.abs(width * h / (height * w) - 1) > 0.03) invalid(`实际尺寸 ${width}×${height}，要求比例 ${w}:${h}`);
    const target = Number(resolution?.match(/^(\d{3,4})p$/i)?.[1]);
    if (target && Math.abs(Math.min(width, height) - target) > 16) invalid(`实际尺寸 ${width}×${height}，要求 ${target}p`);
    // 豆包 4K 可选超宽、竖版和方形画幅，不能把 4K 当作 4p 或固定要求横向 3840。
    if (resolution?.toLowerCase() === "4k" && Math.min(width, height) < 2160 - 16 && Math.max(width, height) < 3840 - 16) {
      invalid(`实际尺寸 ${width}×${height}，未达到 4K 原片校验下限`);
    }
    if (resolution === "auto" && Math.min(width, height) < 720 - 16) invalid(`实际尺寸 ${width}×${height}，未达到原片校验下限`);
    console.info(`[媒体] 视频校验通过 ${width}×${height} ${seconds.toFixed(3)}s ${frames}帧`);
  } finally {
    await unlink(path).catch(() => console.warn("视频校验临时文件清理失败"));
  }
}
