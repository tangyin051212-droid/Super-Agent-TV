import { createDecipheriv, createHash } from "node:crypto";
import { fetchWithProxy } from "@/utils/muse/proxyRelay";
import type { MuseProxyConfig } from "@/utils/muse/types";

export type SharedDoubaoVideo = {
  vid: string;
  model: {
    video_id?: string;
    fallback_api: string;
  };
};

const defaultUserAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

const mediaDomains = ["doubao.com", "dola.com", "byteimg.com", "ibytedtos.com", "365yg.com", "douyinvod.com", "douyin.com", "bytevcloud.com", "vlabvod.com"];
const playbackDomains = ["snssdk.com", "doubao.com", "dola.com"];

function validateResource(value: string, kind: "media" | "playback"): URL {
  const url = new URL(value);
  const domains = kind === "media" ? mediaDomains : playbackDomains;
  if (
    url.protocol !== "https:"
    || url.username
    || url.password
    || (url.port && url.port !== "443")
    || !domains.some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
  ) {
    throw new Error("豆包返回了不受支持的视频资源地址");
  }
  return url;
}

/**
 * 豆包无水印原画播放地址解包（参考 dbgzz/doubao-share.ts）：
 * SHA512(SHA512(seed) || public_salt) → AES-128-CBC 解密。
 */
export function decodeDoubaoPlaybackUrl(encoded: string, seed?: string): string {
  let bytes: Buffer = Buffer.from(encoded, "base64");
  if (!bytes.toString("utf8", 0, 8).startsWith("https://")) {
    if (!seed || bytes.length < 20) throw new Error("视频地址格式已变化");
    const hash = (input: Buffer) => createHash("sha512").update(input).digest();
    const salt = Buffer.from("TdTC5rgxYgkOUrPHpnM7pByyRiuCmrWKGWs521cXdST0m69/COjWjSanLjfBqVovHwWlGJKu8pSXMrYqOKrdWA==", "base64");
    const material = hash(Buffer.concat([hash(Buffer.from(seed, "base64")), salt]));
    const decoder = createDecipheriv("aes-128-cbc", material.subarray(0, 16), material.subarray(16, 32));
    bytes = Buffer.concat([decoder.update(bytes.subarray(4)), decoder.final()]);
  }
  const url = bytes.toString("utf8").replace(/[\x00-\x20]+$/g, "");
  return validateResource(url, "media").toString();
}

function selectCleanVideoUrl(model: Record<string, unknown>): string {
  const videoList = model.video_list;
  const choices = videoList && typeof videoList === "object"
    ? (Object.values(videoList) as Array<Record<string, unknown>>)
    : [];
  const positive = (value: unknown) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  choices.sort(
    (a, b) =>
      positive(b.vwidth) * positive(b.vheight) - positive(a.vwidth) * positive(a.vheight)
      || (positive(b.real_bitrate) || positive(b.bitrate)) - (positive(a.real_bitrate) || positive(a.bitrate))
      || positive(b.size) - positive(a.size),
  );
  for (const entry of choices) {
    const logoType = String(entry.logo_type ?? "").trim().toLowerCase();
    if ((logoType && logoType !== "0" && logoType !== "unwatermarked") || entry.encryption_method || entry.vtype !== "mp4") continue;
    for (const encoded of [entry.main_url, entry.backup_url_1]) {
      if (typeof encoded !== "string" || !encoded) continue;
      try {
        const url = decodeDoubaoPlaybackUrl(encoded, typeof model.key_seed === "string" ? model.key_seed : undefined);
        const watermarkLabel = (new URL(url).searchParams.get("lr") || "").trim().toLowerCase();
        if (watermarkLabel !== "unwatermarked" && /watermark/i.test(watermarkLabel)) continue;
        return url;
      } catch {
        // 尝试备用流
      }
    }
  }
  throw new Error("未解析到无水印高清视频流");
}

async function fetchWithRedirects(
  initialUrl: string,
  kind: "media" | "playback",
  proxy: MuseProxyConfig | null,
  signal?: AbortSignal,
): Promise<Response> {
  let url = initialUrl;
  for (let redirects = 0; redirects <= 4; redirects++) {
    validateResource(url, kind);
    const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(90000), signal]) : AbortSignal.timeout(90000);
    const response = await fetchWithProxy(
      url,
      {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": defaultUserAgent,
          Referer: "https://www.doubao.com/",
        },
        signal: reqSignal,
      },
      proxy,
    );
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error("视频资源跳转异常");
      url = new URL(location, url).toString();
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`下载视频资源失败 (HTTP ${response.status})`);
    }
    return response;
  }
  throw new Error("视频资源跳转次数过多");
}

/**
 * 解析并下载豆包无水印高清原画 MP4 字节。
 */
export async function downloadCleanHdVideo(
  video: SharedDoubaoVideo,
  proxy: MuseProxyConfig | null,
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; mimeType: string }> {
  if (!/^[\w-]{1,100}$/.test(video.vid)) throw new Error("无效的视频 ID");
  const api = validateResource(video.model.fallback_api.replace(/\\u002[fF]/g, "/"), "playback");
  if (!api.searchParams.get("key_seed")) throw new Error("视频暂不支持无水印原画解析");

  api.searchParams.set("logo_type", "unwatermarked");
  api.searchParams.delete("force_fids");
  api.searchParams.set("channel", "no");
  api.searchParams.set("codec_type", "8");

  const metaResp = await fetchWithRedirects(api.toString(), "playback", proxy, signal);
  const payload = (await metaResp.json()) as {
    code?: number;
    video_info?: { code?: number; data?: Record<string, unknown> };
  };
  if (payload.code !== 0 || payload.video_info?.code !== 0 || !payload.video_info.data) {
    throw new Error("未获取到有效的无水印播放信息");
  }
  const cleanUrl = selectCleanVideoUrl(payload.video_info.data);
  const mediaResp = await fetchWithRedirects(cleanUrl, "media", proxy, signal);
  const bytes = new Uint8Array(await mediaResp.arrayBuffer());
  if (bytes.byteLength < 8192) throw new Error("无水印视频数据不完整");
  return { data: bytes, mimeType: "video/mp4" };
}

/**
 * 注入到豆包页面中扫描最新视频卡片的 React props / fiber，提取 vid 与 fallback_api。
 */
export const captureLatestDoubaoVideoScript = `(() => {
  const elements = Array.from(document.querySelectorAll('video, img, [data-message-id], [class*="message"], [class*="card"], .video-card, [class*="video"], [class*="player"], [data-testid*="video"]')).reverse();
  for (const media of elements) {
    let scope = media;
    for (let level = 0; scope && level < 10; level++, scope = scope.parentElement) {
      if (scope === document.body || scope === document.documentElement) break;
      const candidates = new Map();
      const seen = new WeakSet();
      let visited = 0;
      const walk = (value, depth) => {
        if (++visited > 20000 || depth > 20 || !value) return;
        if (typeof value === 'string') {
          if (value.length < 2 * 1024 * 1024 && /^\\s*[\\[{]/.test(value)) {
            try { walk(JSON.parse(value), depth + 1); } catch {}
          }
          return;
        }
        if (typeof value !== 'object' || value instanceof Node || seen.has(value)) return;
        seen.add(value);
        const raw = value.video_model || value.videoModel;
        if (raw) {
          try {
            const model = typeof raw === 'string' ? JSON.parse(raw) : raw;
            const vid = String(value.vid || model.video_id || model.vid || '');
            if (/^[\\w-]{1,100}$/.test(vid) && typeof model.fallback_api === 'string') {
              candidates.set(vid, { vid, model: { video_id: vid, fallback_api: model.fallback_api } });
            }
          } catch {}
        } else if (typeof value.fallback_api === 'string' && (value.video_id || value.vid)) {
          const vid = String(value.video_id || value.vid || '');
          if (/^[\\w-]{1,100}$/.test(vid)) {
            candidates.set(vid, { vid, model: { video_id: vid, fallback_api: value.fallback_api } });
          }
        }
        for (const [key, child] of Object.entries(value)) {
          if (!['_owner', 'return', 'stateNode', 'video_model', 'videoModel'].includes(key)) walk(child, depth + 1);
        }
      };
      for (const key of Object.keys(scope)) {
        if (key.startsWith('__reactProps$')) walk(scope[key], 0);
        if (key.startsWith('__reactFiber$')) {
          const fiber = scope[key];
          walk(fiber?.memoizedProps, 0);
          walk(fiber?.memoizedState, 0);
          walk(fiber?.stateNode?.props, 0);
        }
      }
      if (candidates.size > 0) return [...candidates.values()][candidates.size - 1];
    }
  }
  return null;
})()`;
