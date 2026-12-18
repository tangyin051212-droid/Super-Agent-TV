import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, unlink, withFileAccess } from "@super-agent-tv/file";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { detectMimeType } from "./priceReference";

type VideoTarget = { duration?: number | string; resolution?: string; ratio?: string; signal?: AbortSignal };

function invalid(reason: string): never {
  throw new Error(`视频校验失败，${reason}`);
}

// 需要可寻址文件才能检查索引位于末尾的 MP4。逐帧解码，避免将只有文件头或部分数据的预览当成成片。
export async function validateVideo(data: Uint8Array, { duration, ratio, resolution, signal }: VideoTarget) {
  signal?.throwIfAborted();
  if (!data.byteLength || data.byteLength > 100 * 1024 * 1024) invalid("文件为空或超过 100 MB");
  if (!detectMimeType(data, "").startsWith("video/")) invalid("未取得完整视频容器");
  const { ffprobe } = await prepareWorkspaceFfmpeg(signal);
  const path = join(tmpdir(), `media${randomUUID()}`);
  const file = await open(path, "wx", 0o600);
  try {
    try { await file.writeFile(data); } finally { await file.close(); }
    const metadata = await withFileAccess([path], "read", async () => {
      signal?.throwIfAborted();
      const child = Bun.spawn([ffprobe, "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm",
        "-threads", "2", "-select_streams", "V:0", "-count_frames", "-show_entries",
        "stream=width,height,duration,nb_read_frames,avg_frame_rate:format=duration", "-of", "json", "-i", path], {
        stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: 45000, signal,
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "FFREPORT")),
      });
      const [output, errors, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
      signal?.throwIfAborted();
      if (code !== 0 || errors.trim()) invalid("文件损坏或未完整下载");
      return JSON.parse(output);
    }, signal);
    const video = metadata.streams?.[0];
    const width = Number(video?.width), height = Number(video?.height);
    const seconds = Number(video?.duration ?? metadata.format?.duration);
    const frames = Number(video?.nb_read_frames);
    if (!(width > 0 && height > 0 && frames > 1 && Number.isFinite(seconds) && seconds > 0)) invalid("缺少有效视频轨道或时长");
    const [num, den] = String(video.avg_frame_rate).split("/").map(Number);
    if (num > 0 && den > 0 && frames + 2 < seconds * num / den * 0.97) invalid("可解码帧数不足");
    const expected = Number.parseFloat(String(duration));
    if (expected > 0 && Math.abs(seconds - expected) > 0.35) invalid(`实际时长 ${seconds.toFixed(2)} 秒，要求 ${expected} 秒`);
    const [w, h] = (ratio ?? "").split(/[:：/]/).map(Number);
    if (w > 0 && h > 0 && Math.abs(width * h / (height * w) - 1) > 0.03) invalid(`实际尺寸 ${width}×${height}，要求比例 ${w}:${h}`);
    const target = Number(resolution?.match(/^(\d{3,4})p$/i)?.[1]);
    if (target && Math.abs(Math.min(width, height) - target) > 16) invalid(`实际尺寸 ${width}×${height}，要求 ${target}p`);
    if (resolution === "auto" && Math.min(width, height) < 720 - 16) invalid(`实际尺寸 ${width}×${height}，未达到原片校验下限`);
    console.info(`[媒体] 视频校验通过 ${width}×${height} ${seconds.toFixed(3)}s ${frames}帧`);
  } finally {
    await unlink(path).catch(() => console.warn("视频校验临时文件清理失败"));
  }
}
