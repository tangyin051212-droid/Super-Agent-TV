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
}

export function validateMuseCounts(input: { images?: unknown[]; videos?: unknown[]; audios?: unknown[]; firstFrame?: unknown; lastFrame?: unknown }) {
  const images = (input.images?.length ?? 0) + Number(!!input.firstFrame) + Number(!!input.lastFrame);
  if (images > maxVideoImages || (input.videos?.length ?? 0) > maxVideoClips || (input.audios?.length ?? 0) > maxAudioClips) {
    throw new MuseReferenceError("Muse 视频最多参考 20 张图片、5 段视频和 5 段音频。");
  }
}

export async function readReferenceSeconds(path: string, ratio: string, signal?: AbortSignal) {
  const video = await probeVideoFile(path, signal).catch(error => {
    signal?.throwIfAborted();
    if (error?.code === "FFMPEG_REQUIRED") throw error;
    throw new MuseReferenceError("无法读取 Muse 参考视频，请检查 MP4 或 MOV 文件。");
  });
  if (!video.format.split(",").includes("mov") || video.frameRate !== 24 || video.hasRotation) {
    throw new MuseReferenceError("Muse 参考视频须为 MP4 或 MOV、24 fps，且不含旋转元数据。");
  }
  const [w, h] = ratio.split(":").map(Number);
  if (Math.min(video.width, video.height) !== 720 || video.width * h !== video.height * w) {
    throw new MuseReferenceError("Muse 参考视频尺寸须与所选画幅的 720p 输出一致。");
  }
  if (!Number.isFinite(video.seconds) || video.seconds < 4) {
    throw new MuseReferenceError("Muse 参考视频每段至少 4 秒，合计不能超过 30 秒。");
  }
  return video.seconds;
}
