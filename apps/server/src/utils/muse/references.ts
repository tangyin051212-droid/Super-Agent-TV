import { withFileAccess } from "@super-agent-tv/file";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { probeVideoFile } from "@/utils/media/validateVideo";

export const maxMuseAudioBytes = 128 * 1024 * 1024;
export const maxMuseVideoSeconds = 30;
export const maxVideoImages = 20;
const maxVideoClips = 5;
const maxAudioClips = 5;
export const maxRefFiles = maxVideoImages + maxVideoClips + maxAudioClips;

export class MuseReferenceError extends Error {
  readonly code = "MEDIA_TASK_FAILED";
  readonly status = 422;

  constructor(message: string) {
    super(`本地检查未通过，未发送至 Muse。${message}`);
  }
}

export function validateMuseCounts(input: { images?: unknown[]; videos?: unknown[]; audios?: unknown[]; firstFrame?: unknown; lastFrame?: unknown }) {
  const images = (input.images?.length ?? 0) + Number(!!input.firstFrame) + Number(!!input.lastFrame);
  if (images > maxVideoImages || (input.videos?.length ?? 0) > maxVideoClips || (input.audios?.length ?? 0) > maxAudioClips) {
    throw new MuseReferenceError("Muse 视频最多参考 20 张图片、5 段视频和 5 段音频。");
  }
}

export async function prepareReferenceVideo(path: string, ratio: string, elapsed: number, signal?: AbortSignal) {
  const video = await probeVideoFile(path, signal).catch(error => {
    signal?.throwIfAborted();
    if (error?.code === "FFMPEG_REQUIRED") throw error;
    throw new MuseReferenceError("无法读取 Muse 参考视频，请检查 MP4 或 MOV 文件。");
  });
  if (!video.format.split(",").includes("mov") || video.frameRate !== 24 || video.hasRotation) {
    throw new MuseReferenceError("Muse 参考视频须为 MP4 或 MOV、24 fps，且不含旋转元数据。");
  }
  if (!Number.isFinite(video.seconds) || video.seconds < 4 || elapsed + video.seconds > maxMuseVideoSeconds) {
    throw new MuseReferenceError("Muse 参考视频每段至少 4 秒，合计不能超过 30 秒。");
  }
  const [w, h] = ratio.split(":").map(Number);
  const width = 720 * w / Math.min(w, h);
  const height = 720 * h / Math.min(w, h);
  if (video.width === width && video.height === height) return { path, seconds: video.seconds };

  // path 是本任务下载目录中的随机副本。只对异尺寸参考做等比缩放和居中补边，保留首条音轨。
  const output = path + ".fit.mp4";
  const { ffmpeg } = await prepareWorkspaceFfmpeg(signal);
  const problem = () => new MuseReferenceError(`参考视频 ${video.width}×${video.height} 无法适配为 ${width}×${height}（${ratio}）。请检查素材或调整画幅。`);
  try {
    await withFileAccess([path, output], "write", async () => {
      signal?.throwIfAborted();
      const filter = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
      const child = Bun.spawn([ffmpeg, "-nostdin", "-v", "error", "-n", "-xerror",
        "-protocol_whitelist", "file", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0", "-max_streams", "32",
        "-threads", "2", "-i", path, "-map", "0:V:0", "-map", "0:a:0?", "-map_metadata", "-1", "-t", String(video.seconds),
        "-vf", filter, "-c:v", "libx264", "-threads", "2", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p", "-r", "24",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", output], {
        stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true, timeout: 120000, signal,
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "FFREPORT")),
      });
      const code = await child.exited;
      signal?.throwIfAborted();
      if (code !== 0) throw problem();
    }, signal);
    const fitted = await probeVideoFile(output, signal);
    if (fitted.width !== width || fitted.height !== height || fitted.frameRate !== 24 || fitted.hasRotation ||
      !Number.isFinite(fitted.seconds) || Math.abs(fitted.seconds - video.seconds) > 1 / 24) throw problem();
    console.info(`[Muse 参考视频] 上传副本 ${video.width}×${video.height} → ${width}×${height}，${fitted.seconds}s`);
    return { path: output, seconds: fitted.seconds };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof MuseReferenceError) throw error;
    throw problem();
  }
}
