import { createDecipheriv, createHash } from "node:crypto";
import type { MuseProxyConfig } from "@/utils/muse/types";

export type SharedDoubaoVideo = {
  vid: string;
  model: {
    video_id?: string;
    fallback_api?: string;
    key_seed?: string;
    video_list?: Record<string, unknown>;
  };
  directUrls?: string[];
};

const defaultUserAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

const mediaDomains = [
  "doubao.com",
  "dola.com",
  "byteimg.com",
  "ibytedtos.com",
  "bytedtos.com",
  "365yg.com",
  "douyinvod.com",
  "douyin.com",
  "bytevcloud.com",
  "vlabvod.com",
  "bytedancevod.com",
  "zjcdn.com",
  "bytecdn.cn",
  "toutiaovod.com",
  "ixigua.com",
  "pstatp.com",
  "volccdn.com",
  "volcvideo.com",
  "bdurl.net",
  "bytefcdnrd.com",
  "byteintl.com",
  "byteintlapi.com",
  "tiktokcdn.com",
];
const playbackDomains = ["snssdk.com", "doubao.com", "dola.com", "byteintlapi.com", "bytedanceapi.com"];

/**
 * 直接使用 Bun 原生 fetch 的 proxy 选项（支持 http://user:pass@host:port 认证内嵌），
 * 严禁用 MuseProxyRelay + server.close() 包装流式响应：server.close 会等待 keep-alive 断开，
 * 而响应体尚未消费时连接一直开着，导致 await relay.stop() 永久死锁！
 */
export function fetchWithOptionalProxy(url: string, init: RequestInit = {}, proxy?: MuseProxyConfig | null): Promise<Response> {
  if (!proxy?.server) return fetch(url, init);
  try {
    const u = new URL(proxy.server);
    if (proxy.username) {
      u.username = encodeURIComponent(proxy.username);
      u.password = encodeURIComponent(proxy.password || "");
    }
    return fetch(url, { ...init, proxy: u.toString() } as RequestInit);
  } catch {
    return fetch(url, init);
  }
}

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
    throw new Error(`豆包返回了不受支持的视频资源地址 (${url.hostname})`);
  }
  return url;
}

/**
 * 豆包无水印原画播放地址解包（参考 dbgzz/doubao-share.ts）：
 * SHA512(SHA512(seed) || public_salt) → AES-128-CBC 解密。
 */
export function decodeDoubaoPlaybackUrl(encoded: string, seed?: string): string {
  const trimmed = encoded.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return validateResource(trimmed.replace(/^http:\/\//i, "https://"), "media").toString();
  }
  let bytes: Buffer = Buffer.from(trimmed, "base64");
  const decodedHead = bytes.toString("utf8", 0, 8);
  if (!decodedHead.startsWith("https://") && !decodedHead.startsWith("http://")) {
    if (!seed || bytes.length < 20) throw new Error("视频地址格式已变化");
    const hash = (input: Buffer) => createHash("sha512").update(input).digest();
    const salt = Buffer.from("TdTC5rgxYgkOUrPHpnM7pByyRiuCmrWKGWs521cXdST0m69/COjWjSanLjfBqVovHwWlGJKu8pSXMrYqOKrdWA==", "base64");
    const material = hash(Buffer.concat([hash(Buffer.from(seed, "base64")), salt]));
    const decoder = createDecipheriv("aes-128-cbc", material.subarray(0, 16), material.subarray(16, 32));
    bytes = Buffer.concat([decoder.update(bytes.subarray(4)), decoder.final()]);
  }
  const url = bytes.toString("utf8").replace(/[\x00-\x20]+$/g, "").replace(/^http:\/\//i, "https://");
  return validateResource(url, "media").toString();
}

export function selectCleanVideoUrl(model: Record<string, unknown>, allowWatermarkedFallback = true): string {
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
  const pickFromChoices = (strictUnwatermarked: boolean): string | null => {
    for (const entry of choices) {
      if (!entry || typeof entry !== "object" || entry.encryption_method) continue;
      const vtype = String(entry.vtype ?? "mp4").trim().toLowerCase();
      if (strictUnwatermarked && vtype && vtype !== "mp4") continue;
      if (!strictUnwatermarked && vtype && !["mp4", "webm", "mov"].includes(vtype)) continue;
      const logoType = String(entry.logo_type ?? "").trim().toLowerCase();
      if (strictUnwatermarked && logoType && logoType !== "0" && logoType !== "unwatermarked") continue;
      for (const encoded of [entry.main_url, entry.backup_url_1, entry.backup_url_2, entry.backup_url_3]) {
        if (typeof encoded !== "string" || !encoded) continue;
        try {
          const url = decodeDoubaoPlaybackUrl(encoded, typeof model.key_seed === "string" ? model.key_seed : undefined);
          if (strictUnwatermarked) {
            const watermarkLabel = (new URL(url).searchParams.get("lr") || "").trim().toLowerCase();
            if (watermarkLabel !== "unwatermarked") continue;
          }
          return url;
        } catch {
          // 尝试备用流
        }
      }
    }
    return null;
  };

  const strict = pickFromChoices(true);
  if (strict) return strict;
  if (allowWatermarkedFallback) {
    const fallback = pickFromChoices(false);
    if (fallback) return fallback;
  }
  throw new Error("未解析到可用的视频流");
}

async function fetchWithRedirects(
  initialUrl: string,
  kind: "media" | "playback",
  proxy: MuseProxyConfig | null,
  signal?: AbortSignal,
  cookieHeader?: string,
): Promise<Response> {
  let url = initialUrl;
  const initialHost = new URL(initialUrl).hostname;
  for (let redirects = 0; redirects <= 5; redirects++) {
    validateResource(url, kind);
    const headers: Record<string, string> = {
      "User-Agent": defaultUserAgent,
      Referer: "https://www.doubao.com/",
    };
    // 认证 Cookie 只发送给初始同站点。VOD 播放通常跨到 CDN，跨站重定向
    // 时继续带 Cookie 会扩大泄露面，也可能触发 CDN 的拒绝策略。
    if (cookieHeader && new URL(url).hostname === initialHost) headers.Cookie = cookieHeader;

    // 豆包返回的 VOD 地址偶尔会在第一次连接时出现网络层 `Failed to fetch`
    // 或短暂的 5xx。这个阶段不能直接放弃并把账号标记为失败，因为同一个
    // 已完成任务通常只需再次读取即可。仅对网络异常和 5xx 重试，避免重复
    // 请求明确的 4xx 结果。每次重试都会重新构造超时信号，防止已结束的
    // AbortSignal 让后续请求立即失败。
    let response: Response | undefined;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      signal?.throwIfAborted();
      const perAttemptMs = kind === "media" ? 60000 : 20000;
      const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(perAttemptMs), signal]) : AbortSignal.timeout(perAttemptMs);
      try {
        response = await fetchWithOptionalProxy(
          url,
          {
            method: "GET",
            redirect: "manual",
            headers,
            signal: reqSignal,
          },
          proxy,
        );
        if (response.status < 500 || attempt === 2) break;
        await response.body?.cancel().catch(() => {});
      } catch (error) {
        lastError = error;
        if (attempt === 2) throw error;
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, 800 * (attempt + 1));
        const onAbort = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(signal?.reason ?? new Error("操作已取消"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    }
    if (!response) throw (lastError instanceof Error ? lastError : new Error("下载视频资源失败"));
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

async function downloadVideoBytesFromUrl(
  url: string,
  proxy: MuseProxyConfig | null,
  signal?: AbortSignal,
  cookieHeader?: string,
): Promise<{ data: Uint8Array; mimeType: string }> {
  const mediaResp = await fetchWithRedirects(url, "media", proxy, signal, cookieHeader);
  const contentType = mediaResp.headers.get("content-type")?.split(";")[0]?.trim() || "";
  if (contentType.startsWith("text/html") || contentType.startsWith("application/json")) {
    throw new Error(`视频地址返回非视频内容 (${contentType})`);
  }
  const bytes = new Uint8Array(await mediaResp.arrayBuffer());
  if (bytes.byteLength < 8192) throw new Error("视频数据不完整");
  // A VOD endpoint can return a large JSON/HTML error document with a 200
  // status.  Persisting that response as an MP4 leaves the node stuck with a
  // blank preview and makes the next retry look like an account failure.
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 512))).toString("latin1");
  if (/^\s*(?:\{\s*["']|<html|#EXTM3U)/i.test(head)) throw new Error("视频数据不是有效媒体");
  const looksMp4 = head.includes("ftyp");
  const looksWebm = bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  if (!looksMp4 && !looksWebm) throw new Error("视频数据签名无效");
  return { data: bytes, mimeType: contentType.startsWith("video/") ? contentType : "video/mp4" };
}

/**
 * 解析并下载豆包无水印高清原画 MP4 字节（优先无水印原画，若接口限制或流列表仅含普通流则自动回退可用最高画质流）。
 */
export async function downloadCleanHdVideo(
  video: SharedDoubaoVideo,
  proxy: MuseProxyConfig | null,
  signal?: AbortSignal,
  cookieHeader?: string,
): Promise<{ data: Uint8Array; mimeType: string }> {
  const errors: string[] = [];

  // 1. 优先尝试通过 fallback_api 拉取无水印原画播放信息（若无水印参数被拒，自动回退原始 fallback_api）
  const rawApi = video.model?.fallback_api?.replace(/\\u002[fF]/g, "/").replace(/\\u0026/g, "&").replace(/&amp;/g, "&");
  if (rawApi) {
    const apiCandidates: string[] = [];
    try {
      const unwatermarkedApi = validateResource(rawApi, "playback");
      if (unwatermarkedApi.searchParams.get("key_seed")) {
        unwatermarkedApi.searchParams.set("logo_type", "unwatermarked");
        unwatermarkedApi.searchParams.delete("force_fids");
        unwatermarkedApi.searchParams.set("channel", "no");
        unwatermarkedApi.searchParams.set("codec_type", "8");
        apiCandidates.push(unwatermarkedApi.toString());
      }
      const originalApi = validateResource(rawApi, "playback").toString();
      if (!apiCandidates.includes(originalApi)) apiCandidates.push(originalApi);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }

    for (const apiUrl of apiCandidates) {
      for (const cookie of cookieHeader ? [undefined, cookieHeader] : [undefined]) {
        try {
          const metaResp = await fetchWithRedirects(apiUrl, "playback", proxy, signal, cookie);
          const payload = (await metaResp.json()) as {
            code?: number;
            video_info?: { code?: number; data?: Record<string, unknown> };
            data?: Record<string, unknown>;
          };
          const videoData =
            (payload.code === 0 && payload.video_info?.code === 0 ? payload.video_info.data : undefined)
            ?? (payload.video_info?.data && typeof payload.video_info.data === "object" ? payload.video_info.data : undefined)
            ?? (payload.data && typeof payload.data === "object" && "video_list" in payload.data ? payload.data : undefined);
          if (!videoData) continue;
          const cleanUrl = selectCleanVideoUrl(videoData, true);
          return await downloadVideoBytesFromUrl(cleanUrl, proxy, signal, cookie);
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
    }
  }

  // 2. 若 SSE / chain 里已经自带 video_list（含 lr=unwatermarked 无水印流），严格优先解包下载无水印原画
  if (video.model?.video_list && typeof video.model.video_list === "object") {
    for (const strictOnly of [true, false]) {
      try {
        const url = selectCleanVideoUrl(video.model as Record<string, unknown>, !strictOnly);
        return await downloadVideoBytesFromUrl(url, proxy, signal, cookieHeader);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
  }

  // 3. 尝试 fiber 提取到的直链视频 URL
  for (const directUrl of video.directUrls ?? []) {
    try {
      return await downloadVideoBytesFromUrl(directUrl, proxy, signal, cookieHeader);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  throw new Error(errors.length ? `视频流解析失败：${errors[0]}` : "未获取到有效的视频播放信息");
}

/**
 * 注入到豆包页面中扫描最新视频卡片的 React props / fiber，提取 vid、fallback_api、video_list 与视频直链。
 */
export const captureLatestDoubaoVideoScript = `(() => {
  const isVideoLikeUrl = (u) => {
    if (typeof u !== 'string') return false;
    const clean = String(u).replaceAll('&amp;', '&').trim();
    if (!new RegExp('^https?://', 'i').test(clean)) return false;
    if (new RegExp('\\\\.(?:png|jpe?g|webp|gif|svg|ico|css|js)(?:\\\\?|$)', 'i').test(clean)) return false;
    return new RegExp('(?:\\\\.(?:mp4|webm|mov)(?:\\\\?|$)|douyinvod|bytevcloud|vlabvod|bytedancevod|toutiaovod|volcvideo|365yg|mime_type=video|video_id=|/video/tos/)', 'i').test(clean);
  };
  const elements = Array.from(document.querySelectorAll(
    'video, [data-testid*="video"], [data-testid*="creation"], [class*="video-card"], [class*="video_card"], [class*="creation"], [class*="player"], [data-testid="receive_message"], [data-message-role="assistant"], [data-message-id], [class*="message"], [class*="card"], img'
  )).reverse();
  for (const media of elements) {
    let scope = media;
    for (let level = 0; scope && level < 10; level++, scope = scope.parentElement) {
      if (scope === document.body || scope === document.documentElement) break;
      const candidates = new Map();
      const directUrls = [];
      const seen = new WeakSet();
      let visited = 0;
      const pushDirect = (u) => {
        if (!isVideoLikeUrl(u)) return;
        const clean = String(u).replaceAll('&amp;', '&').trim();
        if (!directUrls.includes(clean)) directUrls.push(clean);
      };
      const registerModel = (vidHint, modelObj) => {
        if (!modelObj || typeof modelObj !== 'object') return;
        const vid = String(vidHint || modelObj.video_id || modelObj.vid || '');
        const fallbackApi = typeof modelObj.fallback_api === 'string' ? modelObj.fallback_api : undefined;
        const videoList = modelObj.video_list && typeof modelObj.video_list === 'object' ? modelObj.video_list : undefined;
        const keySeed = typeof modelObj.key_seed === 'string' ? modelObj.key_seed : undefined;
        if (!fallbackApi && !videoList) return;
        const key = new RegExp('^[\\\\w-]{1,100}$').test(vid) ? vid : ('anon_' + candidates.size);
        candidates.set(key, {
          vid: new RegExp('^[\\\\w-]{1,100}$').test(vid) ? vid : '',
          model: {
            video_id: vid || undefined,
            fallback_api: fallbackApi,
            key_seed: keySeed,
            video_list: videoList,
          },
        });
      };
      const walk = (value, depth) => {
        if (++visited > 25000 || depth > 20 || !value) return;
        if (typeof value === 'string') {
          if (value.length < 2 * 1024 * 1024 && new RegExp('^\\\\s*[\\\\[{]').test(value)) {
            try { walk(JSON.parse(value), depth + 1); } catch {}
          } else if (value.length < 4096) {
            pushDirect(value);
          }
          return;
        }
        if (typeof value !== 'object' || value instanceof Node || seen.has(value)) return;
        seen.add(value);
        const raw = value.video_model || value.videoModel;
        if (raw) {
          try {
            const model = typeof raw === 'string' ? JSON.parse(raw) : raw;
            registerModel(value.vid || value.video_id, model);
          } catch {}
        } else if (typeof value.fallback_api === 'string' || (value.video_list && typeof value.video_list === 'object')) {
          registerModel(value.video_id || value.vid, value);
        }
        for (const k of ['play_url', 'playUrl', 'download_url', 'downloadUrl', 'video_url', 'videoUrl', 'media_url', 'mediaUrl', 'main_url', 'backup_url_1', 'origin_url', 'raw_url']) {
          if (typeof value[k] === 'string') pushDirect(value[k]);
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
      if (candidates.size > 0) {
        const picked = [...candidates.values()][candidates.size - 1];
        if (directUrls.length) picked.directUrls = directUrls;
        return picked;
      }
      if (directUrls.length > 0) {
        return { vid: '', model: {}, directUrls };
      }
    }
  }

  return null;
})()`;
