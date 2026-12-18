import { officialControl, downloadOfficialFile, type OfficialAction } from "./officialDownload";
import { imageFingerprint, similarImage } from "@/utils/media/imageFingerprint";
import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "@super-agent-tv/file";
import { join } from "node:path";
import type { MuseCdpClient } from "@/utils/muse/cdpClient";
import type { DoubaoGeneratedAsset } from "./types";

// 只在本次回复的生成卡片内找官方原图或下载操作。页面素材、预览 src 和输入附件不是候选。
export const resultControls = String.raw`(node => {
  const controls = [...node.querySelectorAll('a[download], button, [role=button], [data-testid*="download"], [data-original-src], [data-original-url]')];
  const downloads = controls.filter(el => {
    if (el.closest('nav,aside,header,[data-testid*=attachment],[class*=avatar],[class*=suggest]') || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    const label = [el.title,el.getAttribute('aria-label'),el.getAttribute('data-testid'),el.innerText].join(' ').trim();
    return el.hasAttribute('data-original-src') || el.hasAttribute('data-original-url') || el.hasAttribute('download') || /下载|download|保存原图/i.test(label);
  }).filter(el => !controls.some(other => other !== el && other.contains(el) && other.matches('button,a[download]')));
  if (downloads.length) return downloads;
  // 部分新版界面把下载收进更多菜单；已加载的结果卡片原图仍是同尺寸成片，作为兜底候选，后续仍校验尺寸与内容。
  const seen = new Set();
  return [...node.querySelectorAll('[data-testid="message_image_content"] img')].filter(img => {
    if (!img.complete || !img.naturalWidth || !img.naturalHeight) return false;
    if (Math.max(img.naturalWidth, img.naturalHeight) < 1000) return false;
    if (img.closest('nav,aside,header,[data-testid*=attachment],[class*=avatar],[class*=suggest]')) return false;
    const src = img.currentSrc || img.src || '';
    if (!/^https:\/\//i.test(src) || /svg|avatar|emoji|logo|icon/i.test([src, String(img.className || ''), img.alt || ''].join(' '))) return false;
    if (seen.has(src)) return false;
    seen.add(src);
    return true;
  });
})`;

export async function originalFromReply(page: MuseCdpClient, replyId: string, index: number, directory: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const before = new Set(await readdir(directory));
  const action = await page.js<string>(`(async () => {
    const node = window.__dolaResultNodes?.get(${JSON.stringify(replyId)});
    if (!node?.isConnected) return 'missing';
    const target = ${resultControls}(node)[${index}];
    if (!target) return 'missing';
    const src = target.tagName === 'IMG' ? (target.currentSrc || target.src) : (target.getAttribute('data-original-url') || target.getAttribute('data-original-src'));
    if (src) {
      const url = new URL(src, location.href);
      if (url.protocol !== 'https:' || !/(^|\\.)(dola\\.com|byteimg\\.com|ibyteimg\\.com|byteoversea\\.com|ibytedtos\\.com|bytepluscdn\\.com)$/i.test(url.hostname)) return 'unsupported';
      const res = await fetch(url, {credentials:'omit',redirect:'error',signal:AbortSignal.timeout(20000)});
      if (!res.ok || !res.headers.get('content-type')?.startsWith('image/')) return 'unavailable';
      const blob = await res.blob();
      if (blob.size > 100*1024*1024) return 'unsupported';
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = 'original';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href),30000);
    } else target.click();
    return 'requested';
  })()`, { awaitPromise: true, timeoutMs: 24000 });
  if (action !== "requested") {
    console.warn("[Dola] 原图下载入口不可用", action);
    return;
  }
  // 单次下载等待保持有限，失败后由外层无限生成等待重试；同账号并发下载或大图落盘可能较慢，窗口放宽到 45 秒。
  const deadline = Date.now() + 45000;
  let lastSize = 0;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    await Bun.sleep(350);
    const files = (await readdir(directory)).filter(name => !before.has(name) && !/\.(crdownload|tmp|part)$/i.test(name));
    if (files.length > 1) throw new Error("Dola 下载结果不唯一，未保存到画布");
    if (!files[0]) continue;
    const path = join(directory, files[0]);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || !info.size) continue;
    if (info.size > 100 * 1024 * 1024) throw new Error("Dola 图片超过 100 MB");
    if (info.size === lastSize) return new Uint8Array(await readFile(path));
    lastSize = info.size;
  }
  console.warn("[Dola] 原图下载文件未落盘", lastSize);
}

function parseStrictImageDimensions(buffer: Buffer, mimeType: string): { width: number; height: number } | null {
  try {
    if (mimeType === "image/png" && buffer.length >= 24 && buffer.toString("ascii", 12, 16) === "IHDR") {
      const width = buffer.readUInt32BE(16);
      const height = buffer.readUInt32BE(20);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (mimeType === "image/webp" && buffer.length >= 30 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
      const chunk = buffer.toString("ascii", 12, 16);
      if (chunk === "VP8X") {
        const width = 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16));
        const height = 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16));
        return width > 0 && height > 0 ? { width, height } : null;
      }
      if (chunk === "VP8 ") {
        const width = buffer.readUInt16LE(26) & 0x3fff;
        const height = buffer.readUInt16LE(28) & 0x3fff;
        return width > 0 && height > 0 ? { width, height } : null;
      }
      if (chunk === "VP8L" && buffer.length >= 25) {
        const bits = buffer.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        return width > 0 && height > 0 ? { width, height } : null;
      }
    }
    if (mimeType === "image/jpeg" && buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
        if (offset >= buffer.length) break;
        const marker = buffer[offset++]!;
        if (marker === 0xd9 || marker === 0xda) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
        if (offset + 2 > buffer.length) break;
        const length = buffer.readUInt16BE(offset);
        if (length < 2 || offset + length > buffer.length) break;
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          if (offset + 7 > buffer.length) break;
          const height = buffer.readUInt16BE(offset + 3);
          const width = buffer.readUInt16BE(offset + 5);
          return width > 0 && height > 0 ? { width, height } : null;
        }
        offset += length;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function validateOriginal(page: MuseCdpClient, data: Uint8Array, ratio: string, size: string | undefined, hashes: Set<string>, label = "Dola", references: string[] = [], officialWeb = false): Promise<DoubaoGeneratedAsset> {
  const hash = createHash("sha256").update(data).digest("hex");
  if (hashes.has(hash)) throw new Error(`${label} 返回了参考图或重复图片`);
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (buffer.length < 12) throw new Error(`${label} 下载文件格式不正确`);
  const mimeType = buffer.readUInt32BE(0) === 0x89504e47 ? "image/png" : buffer.readUInt16BE(0) === 0xffd8 ? "image/jpeg" : buffer.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : "";
  if (!mimeType) throw new Error(`${label} 下载文件格式不正确`);
  // 优先在本机通过 Bun.Image 完成真实像素解码校验并读取严格头尺寸（~40ms），避免通过 CDP 传 7MB+ base64 阻塞浏览器主线程。
  let dims: { width: number; height: number } | null = null;
  const headerDims = parseStrictImageDimensions(buffer, mimeType);
  if (headerDims) {
    const decodedOk = await new Bun.Image(data, { maxPixels: 48_000_000 }).resize(1, 1).png().bytes()
      .then(out => out.byteLength > 0)
      .catch(() => false);
    if (decodedOk) dims = headerDims;
  }
  if (!dims) {
    dims = await page.js<{ width: number; height: number }>(`(async () => {
      const bytes = Uint8Array.from(atob('${buffer.toString("base64")}'), c => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes],{type:'${mimeType}'}));
      const dims = { width: bitmap.width, height: bitmap.height };
      bitmap.close();
      return dims;
    })()`, { awaitPromise: true, timeoutMs: 20000 }).catch(() => null);
  }
  if (!dims?.width || !dims.height) throw new Error(`${label} 原图解码失败`);
  const { width, height } = dims;
  const [w, h] = ratio.split(":").map(Number);
  const target = size?.match(/^([124])K$/i)?.[1];
  // 两站没有尺寸选择器；自动档仍保留原件长边门槛，旧回执按原目标校验。
  const minEdge = target ? (officialWeb && target === "2" ? 1500 : Number(target) * 1000) : officialWeb ? 1500 : 2000;
  if (Math.max(width, height) < minEdge || (w && h && Math.abs(width * h / (height * w) - 1) > 0.025)) {
    throw new Error(`${label} 下载图片为 ${width}×${height}，不符合 ${ratio} ${size || "原图"}，未写入画布`);
  }
  if (references.length) {
    const fingerprint = await imageFingerprint(data);
    if (references.some(ref => similarImage(fingerprint, ref))) throw new Error(`${label} 返回了参考图的转码副本`);
  }
  hashes.add(hash);
  console.info(`[${label}] 原图已解码 ${width}×${height} sha256=${hash.slice(0, 12)}`);
  return { type: "binary", mediaType: "image", data, mimeType };
}

export type DoubaoImageTurn = { origin: string; thread: string; anchor?: string; replyId?: string; promptHash: string; prompt?: string };
export type DoubaoImageAction = { replyId: string; cardId: string };
export type DoubaoImageReply = { id: string; text: string; cards: string[] };
export type DoubaoImageSnapshot = { thread: string; anchor: string; replies: DoubaoImageReply[] };

// 只读复查豆包原会话：按原用户消息定位本轮助手回复，只定位本轮官方生成结果卡片。
const doubaoImageInspect = String.raw`(async function inspect(turn, action) {
  if (location.origin !== turn.origin) return null;
  const thread = location.pathname.match(/^\/chat\/(?!create-image\/?$)([\w-]+)\/?$/)?.[1] || '';
  if (turn.thread && thread !== turn.thread) return null;
  const visible = n => { try { return n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden'; } catch { return false; } };
  const excluded = 'aside,nav,form,textarea,[contenteditable=true],[role=textbox],[role=dialog],[aria-modal=true],[data-testid=chat_input],[data-testid*=attachment i],[data-testid*=reference i],[data-testid*=suggest i],[aria-hidden=true],[hidden],[inert],[class*=recommend i],[class*=suggest i],[class*=related-question],[class*=follow-up],[class*=quoted],[class*=reference i],[class*=upload i]';
  const markers = names => names.flatMap(s => ['[data-testid*="' + s + '" i]','[class*="' + s + '" i]']).join(',');
  const roles = names => names.flatMap(name => [
    '[data-message-author-role=' + name + ']','[data-message-role=' + name + ']','[data-role=' + name + ']',
    markers([name + '-message', name + '_message', name + 'Message', 'message-' + name, 'message_' + name])
  ]).join(',');
  const user = roles(['user', 'human']) + ',[data-testid=send_message],[data-testid=send-message]';
  const assistant = roles(['assistant', 'bot']) + ',[data-testid=receive_message],[data-testid=receive-message]';
  const selector = user + ',' + assistant;
  const cache = window.__doubaoImageMessageIds ||= { nodes: new WeakMap(), next: 0 };
  const domId = node => {
    if (!cache.nodes.has(node)) cache.nodes.set(node, 'dom:' + performance.timeOrigin + ':' + ++cache.next);
    return cache.nodes.get(node);
  };
  const nodes = [...document.querySelectorAll(selector)].filter(n => visible(n) && !n.closest(excluded) && !n.parentElement?.closest(selector));
  const ids = nodes.map(node => {
    const target = node.querySelector('[data-message-id],[data-msg-id]') || node.closest('[data-message-id],[data-msg-id]');
    const id = target?.dataset?.messageId || target?.dataset?.msgId;
    return id ? 'message:' + id : domId(node);
  });
  if (new Set(ids).size !== ids.length || nodes.some(n => n.matches(user) && n.matches(assistant))) return null;
  const snapshot = { thread, anchor: '', replies: [] };
  const textOf = node => {
    const bodies = [...node.querySelectorAll('[data-testid="message_text_content"]')];
    if (bodies.length) return bodies.map(body => body.textContent || '').join('\n').trim();
    const clone = node.cloneNode(true);
    clone.querySelectorAll(excluded + ',button,[role=button],video,svg,style,script,img,[data-testid*=toolbar],[data-testid*=action],[class*=toolbar]').forEach(n => n.remove());
    return (clone.textContent || '').trim();
  };
  const normalize = s => String(s || '').normalize('NFC').replace(/[\s​-‍﻿]+/g, '').replace(/^(?:生成图片|图片生成)[:：]/, '');
  const hashOf = async node => {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalize(textOf(node))));
    return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
  };
  // 豆包图片模式会把展示文本渲染成“生成图片：<输入内容>，<所选比例>”，绑定新会话时必须兼容平台附加的格式。
  const matchesPrompt = async node => {
    const actual = normalize(textOf(node));
    if (turn.prompt) {
      const expected = normalize(turn.prompt);
      if (actual === expected) return true;
      if (actual.startsWith(expected) && /^[，,]?\d+:\d+$/.test(actual.slice(expected.length))) return true;
    }
    return await hashOf(node) === turn.promptHash;
  };
  let userIndex = ids.findIndex((id, i) => id === turn.anchor && nodes[i].matches(user));
  const replyIndex = ids.findIndex((id, i) => id === turn.replyId && nodes[i].matches(assistant));
  if (turn.replyId && replyIndex < 0) return snapshot;
  if (turn.anchor && (userIndex < 0 || (turn.replyId && replyIndex <= userIndex))) return snapshot;
  if (userIndex < 0 && replyIndex >= 0) {
    for (let i = replyIndex - 1; i >= 0; i--) if (nodes[i].matches(user)) { userIndex = i; break; }
  }
  if (!turn.anchor && !turn.replyId) {
    // 新建会话初次绑定：只接受唯一一条与本次提示词匹配的消息。
    for (const [index, node] of nodes.entries()) {
      if (!node.matches(user) || !(await matchesPrompt(node))) continue;
      if (userIndex >= 0) return snapshot;
      userIndex = index;
    }
  }
  if (userIndex < 0) return snapshot;
  // 附件和正文可能分为相邻两条消息，其他用户消息均是下一轮的边界。
  if (!normalize(textOf(nodes[userIndex])) && nodes[userIndex + 1]?.matches(user)) userIndex++;
  // 已保存稳定消息锚点时直接按锚点定位原回复，不再用展示文本反推输入内容。
  if (!turn.replyId && !turn.anchor && !(await matchesPrompt(nodes[userIndex]))) return snapshot;
  snapshot.anchor = ids[userIndex];
  const turnReplies = () => {
    const result = [];
    for (let i = userIndex + 1; i < nodes.length && nodes[i].matches(assistant); i++) {
      if (!turn.replyId || i === replyIndex) result.push({ node: nodes[i], id: ids[i] });
    }
    return result;
  };
  for (const reply of turnReplies()) {
    const cards = [...reply.node.querySelectorAll('[data-testid=message_image_content] [class*="image-box-grid-item-"]')]
      .filter(card => visible(card) && !card.closest(excluded) && [...card.querySelectorAll('[data-testid=mdbox_image] img')]
        .some(img => img.complete && img.naturalWidth && /^(https:|blob:)/.test(img.currentSrc || img.src)));
    const ids = cards.map(card => card.querySelector('[data-annotation-resource-type=image]')?.dataset.annotationResourceId || domId(card));
    if (new Set(ids).size !== ids.length) return null;
    if (action?.replyId === reply.id) return { result: ${officialControl}(cards[ids.indexOf(action.cardId)], action.click) };
    snapshot.replies.push({ id: reply.id, text: textOf(reply.node), cards: ids });
  }
  return snapshot;
})`;

export async function inspectDoubaoImageTurn(page: MuseCdpClient, turn: DoubaoImageTurn): Promise<DoubaoImageSnapshot | null> {
  return page.js<DoubaoImageSnapshot | null>(`${doubaoImageInspect}(${JSON.stringify(turn)})`, { awaitPromise: true, timeoutMs: 8000 }).catch(() => null);
}

export function downloadDoubaoImageCandidate(page: MuseCdpClient, directory: string, turn: DoubaoImageTurn, action: DoubaoImageAction, signal?: AbortSignal) {
  return downloadOfficialFile(page, directory, async click => {
    const result = await page.js<{ result?: OfficialAction } | null>(`${doubaoImageInspect}(${JSON.stringify(turn)}, ${JSON.stringify({ ...action, click })})`, {
      awaitPromise: true, timeoutMs: 8000,
    });
    return result?.result;
  }, signal);
}
