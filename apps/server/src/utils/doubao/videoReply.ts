import { createHash } from "node:crypto";
import { join } from "node:path";
import { readFile, readdir, stat } from "@super-agent-tv/file";
import { detectMimeType } from "@/utils/media/priceReference";
import { withNativeDownload, withForeground } from "@/utils/media/taskTabs";
import { validateVideo } from "@/utils/media/validateVideo";
import type { MuseCdpClient } from "@/utils/muse/cdpClient";
import type { DoubaoGeneratedAsset } from "./types";
import { downloadOfficialFile, officialControl, type OfficialAction } from "./officialDownload";

export type VideoSpec = { model: string; ratio: string; duration: number; resolution: string };
export type VideoTurn = {
  origin: string; prompt: string; promptHash: string; oldIds: string[]; anchor: string; thread: string;
  // 发送前基线：DOM 临时 ID 在页面重载后会变化，用于避免把历史里相同提示词的旧消息当成本轮。
  fixedThread?: boolean; oldUserCount?: number; oldLastUserHash?: string; pageAnchor?: string;
};
export type VideoReply = {
  id: string; text: string; percent: number | null; rendering: boolean; downloads: number;
  hasCard: boolean; hasVideo: boolean; videoCard: boolean; mediaId: string; stableMediaId: string; aliases?: string[]; mediaUrl?: string; playPoint?: { x: number; y: number };
};
type Snapshot = { official?: OfficialAction; ids: string[]; thread: string; anchor: string; replies: VideoReply[]; clicked?: boolean; userCount?: number; lastUserHash?: string; streaming?: boolean };
type Action = { id: string; mediaId: string } &
  ({ kind: "confirm"; expectText?: string } | { kind: "official"; click: boolean } | { kind: "player" } | { kind: "download"; index: number });

const maxVideoBytes = 100 * 1024 * 1024;

// 只在页面内读取播放器已展示的完整文件，沿用浏览器的跨域和下载限制。地址不传回服务端。
const savePlayer = String.raw`(async (src, current) => {
  const url = new URL(src);
  if (url.protocol === 'blob:') {
    if (url.origin !== location.origin) return false;
  } else if (url.protocol !== 'https:' || url.username || url.password || url.port ||
    !/(^|\.)(doubao\.com|dola\.com|byteimg\.com|ibytedtos\.com|bytedtos\.com|byteoversea\.com|bytepluscdn\.com|365yg\.com|douyinvod\.com|bytevcloud\.com|vlabvod\.com|bytedancevod\.com|toutiaovod\.com|volccdn\.com|volcvideo\.com|byteintlapi\.com|tiktokcdn\.com)$/i.test(url.hostname)) return false;
  const response = await fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(30000) });
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (response.status !== 200 || !response.body || !/^(video\/(mp4|webm|quicktime)|application\/octet-stream)$/.test(type)) return false;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > ${maxVideoBytes}) { await reader.cancel(); return false; }
    chunks.push(value);
  }
  if (!size || !await current()) return false;
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(chunks, { type }));
  link.download = 'video';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  return true;
})`;

// 每次操作都在同一次 DOM 读取中核对会话、用户消息、助手回复和成品。只读取本轮消息正文。
const inspectTurn = String.raw`(async function inspectTurn(turn, action) {
  if (location.origin !== turn.origin || (action && !turn.anchor && !turn.pageAnchor)) return null;
  const thread = location.pathname.match(/^\/chat\/(?!create-image\/?$)([\w-]+)\/?$/)?.[1] || '';
  const visible = n => n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden';
  const excluded = 'aside,nav,form,textarea,[contenteditable=true],[role=textbox],[role=dialog],[aria-modal=true],[data-testid=chat_input],[data-testid*=attachment i],[data-testid*=reference i],[data-testid*=suggest i],[aria-hidden=true],[hidden],[inert],[class*=recommend i],[class*=suggest i],[class*=related-question],[class*=follow-up],[class*=quoted],[class*=reference i],[class*=upload i]';
  const modal = () => [...document.querySelectorAll('[role=dialog],[aria-modal=true],dialog[open]')].some(visible);
  if (action && modal()) return null;
  const markers = names => names.flatMap(s => ['[data-testid*="'+s+'" i]','[class*="'+s+'" i]']).join(',');
  const roles = names => names.flatMap(name => [
    '[data-message-author-role=' + name + ']','[data-message-role=' + name + ']','[data-role=' + name + ']',
    markers([name+'-message',name+'_message',name+'Message','message-'+name,'message_'+name])
  ]).join(',');
  const user = roles(['user','human']) + ',[data-testid=send_message],[data-testid=send-message]';
  const assistant = roles(['assistant','bot']) + ',[data-testid=receive_message],[data-testid=receive-message]';
  const selector = user + ',' + assistant;
  const cache = window.__videoMessageIds ||= { nodes: new WeakMap(), next: 0 };
  const domId = node => {
    if (!cache.nodes.has(node)) cache.nodes.set(node, 'dom:' + performance.timeOrigin + ':' + ++cache.next);
    return cache.nodes.get(node);
  };
  const nodes = [...document.querySelectorAll(selector)].filter(n => visible(n) && !n.closest(excluded) && !n.parentElement?.closest(selector));
  const ids = nodes.map(node => {
    const target = node.querySelector('[data-message-id],[data-msg-id]') || node.closest('[data-message-id],[data-msg-id]');
    const id = target?.dataset.messageId || target?.dataset.msgId;
    return id ? 'message:' + id : domId(node);
  });
  if (new Set(ids).size !== ids.length || nodes.some(n => n.matches(user) && n.matches(assistant))) return null;
  const snapshot = { ids, thread, anchor: '', replies: [], userCount: 0, lastUserHash: '', streaming: false };
  const stopBtn = [...document.querySelectorAll('[data-testid=chat_input_local_break_button],[data-testid=chat_input] button[aria-label*="停止"],[data-testid=chat_input] button[aria-label*="stop" i]')].find(visible);
  snapshot.streaming = Boolean(stopBtn);
  const textOf = node => {
    const bodies = [...node.querySelectorAll('[data-testid="message_text_content"]')];
    if (bodies.length) return bodies.map(body => body.textContent || '').join('\n').trim();
    const clone = node.cloneNode(true);
    clone.querySelectorAll(excluded + ',button,[role=button],video,svg,style,script,[data-testid*=toolbar],[data-testid*=action],[class*=toolbar]').forEach(n => n.remove());
    return (clone.textContent || '').trim();
  };
  const normalize = s => s.normalize('NFC').replace(/[\s​-‍﻿]+/g, '');
  const hashText = async text => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  };
  const userIndexes = nodes.map((node, i) => node.matches(user) ? i : -1).filter(i => i >= 0);
  snapshot.userCount = userIndexes.length;
  const index = turn.anchor ? userIndexes.find(i => ids[i] === turn.anchor) ?? -1 : userIndexes[userIndexes.length - 1] ?? -1;
  if (index < 0) return snapshot;
  const userText = normalize(textOf(nodes[index]));
  const hash = await hashText(userText);
  snapshot.lastUserHash = hash;
  if (!turn.promptHash) return snapshot;
  const anchorId = ids[index];
  const stableAnchor = anchorId.startsWith('message:');
  if (action && !turn.anchor && anchorId !== turn.pageAnchor) return snapshot;
  if (turn.anchor) {
    if (anchorId !== turn.anchor) return snapshot;
  } else if (turn.oldIds.includes(anchorId)) return snapshot;
  // 会话范围：绑定稳定消息锚点后，平台把新会话临时路径规范化为正式 ID 不会断开；否则必须仍在同一会话。
  if (turn.thread && thread !== turn.thread && (turn.fixedThread || !thread || !turn.anchor || !stableAnchor || anchorId !== turn.anchor || action)) return snapshot;
  const expected = normalize(turn.prompt || '');
  const promptOk = hash === turn.promptHash || (expected.length >= 12 && userText.includes(expected));
  if (!nodes[index].isConnected || !promptOk) return snapshot;
  // 旧消息从临时 DOM 标识升级到正式标识也不算新增。
  if (!turn.anchor && turn.oldLastUserHash && turn.oldLastUserHash === hash && (turn.oldUserCount ?? 0) >= userIndexes.length) return snapshot;
  if (ids.slice(index + 1).some(id => turn.oldIds.includes(id))) return snapshot;
  snapshot.anchor = anchorId;
  const inputs = new Set([...nodes[index].querySelectorAll('video,source,a[href]')].flatMap(n => [n.currentSrc,n.src,n.href]).filter(Boolean));
  const cardSelector = markers(['video-card','video_card','videoCard','creation-card','creation_card','creationCard','video-result','video_result','videoResult']) + ',[data-video-id],[data-creation-id],[class*="block-video-"]';
  const sourceOf = video => video?.currentSrc || video?.src || video?.querySelector('source[src]')?.src || '';
  const preview = '[data-testid*=preview i],[class*=preview i],[data-testid*=sample i],[class*=sample i],[class*=example i],[class*=image-card],[class*=image_card]';
  const blocked = /授权|同意|许可|版权|协议|条款|隐私|订阅|升级|开通|会员|付费|支付|付款|购买|充值|收费|扣费|消耗|积分|点数|金币|额度|余额|钱包|试用|续费|续订|解锁|验证|登录|无权|禁止下载|不可下载|费用|价格|优惠|折扣|优惠券|自动续|人民币|美元|authoriz|permission|consent|agree|license|subscri|upgrade|premium|membership|payment|\bpay\b|purchase|credit|charge|coins?|points?|billing|balance|wallet|trial|renew|unlock|sign in|log in|\b(?:price|cost|fee|discount|coupon|invoice|rmb|usd)\b|[$¥￥]/i;
  const disabled = '[disabled],[aria-disabled=true],[aria-busy=true]';
  const labels = el => [el.innerText,el.title,el.getAttribute('aria-label'),el.getAttribute('data-testid')].filter(Boolean).map(s => s.trim());
  const confirmations = [];
  let player, source, target, restricted = false;
  for (let i = index + 1; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.matches(user)) break;
    if (!node.matches(assistant)) return null;
    const scoped = query => [...node.querySelectorAll(query)].filter(n => visible(n) && !n.closest(preview + ',[class*=suggest i],[class*=recommend i],[class*=related-question],[class*=follow-up],[class*=quoted]'));
    const cards = scoped(cardSelector).filter(el => !el.matches('video,button,a,[role=button]') &&
      !/(?:card|result)[-_]?(?:header|footer|title|toolbar|action|button|icon|list|wrapper|content|body)/i.test([el.className,el.dataset.testid].join(' ')));
    const videos = scoped('video');
    const card = cards[0];
    const video = videos[0];
    // 外层创作卡和内层视频卡可以指向同一件成品，出现分支时不猜测归属。
    const ambiguous = cards.some((el,j) => j && !cards[j-1].contains(el)) || videos.length > 1 || (card && video && !card.contains(video));
    const src = sourceOf(video);
    const hasVideo = !ambiguous && !!src && !inputs.has(src) && /^(https:|blob:)/i.test(src) && !/preview|sample|thumbnail|poster|\.m3u8\b|\.mpd\b/i.test(src);
    const media = card || video;
    const aliases = !ambiguous && media ? [...new Set([media.dataset.creationId, media.dataset.cardId, media.dataset.videoId, video?.dataset.videoId].filter(Boolean))] : [];
    let mediaId = '', stableMediaId = '';
    if (!ambiguous && media) {
      stableMediaId = aliases[0] || '';
      mediaId = stableMediaId || domId(media);
      // 播放器可能原地换源。只向调用方返回本页标识，不暴露带参数的地址。
      if (hasVideo) {
        const sources = cache.sources ||= new WeakMap();
        if (sources.get(video)?.src !== src) sources.set(video, { src, id: ++cache.next });
        mediaId += ':' + sources.get(video).id;
      }
    }
    const bar = scoped('[role=progressbar][aria-valuenow]')[0];
    const value = Number(bar?.getAttribute('aria-valuenow'));
    const percent = Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value) : null;
    const rendering = !!scoped('[class*=video-generating],[class*=video_generating],[data-testid*=video_generating],[data-testid*=video-generating]')[0];
    const controls = scoped('a[download],button,[role=button],[data-testid*=download i]');
    const gated = blocked.test(node.innerText || '') || controls.some(el => blocked.test(labels(el).join(' ')));
    restricted ||= gated;
    const buttons = ambiguous || gated ? [] : controls.filter(el => {
      if ((card && !card.contains(el)) || el.closest(disabled)) return false;
      const names = labels(el);
      if (/预览|示例|图片|封面|preview|sample|image|cover/i.test(names.join(' '))) return false;
      return el.hasAttribute('download') || names.some(s => /^(下载(?:原片|原视频|视频|作品)?|保存视频|download(?: video| original)?)$/i.test(s))
        || /(?:^|[-_])download(?:$|[-_])/i.test(el.getAttribute('data-testid') || '');
    }).filter((el, _, list) => !list.some(parent => parent !== el && parent.contains(el)));
    let playPoint;
    if (card && !ambiguous && !gated && /block-video/i.test(String(card.className)) && !video) {
      const play = card.querySelector('[class*="play-icon-wrapper"], [class*="video-player-wrapper"]') || card;
      try {
        play.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = play.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) playPoint = { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
      } catch {}
    }
    const replyText = textOf(node);
    snapshot.replies.push({ id: ids[i], text: replyText, percent, rendering, downloads: buttons.length, hasCard: !!media, hasVideo, videoCard: !ambiguous && !!card && /block-video/i.test(String(card.className)), mediaId, stableMediaId, aliases, ...(turn.origin === 'https://www.dola.com' && hasVideo && !gated && !video.controlsList?.contains('nodownload') && /^https:\/\//i.test(src) ? { mediaUrl: src } : {}), playPoint });
    if (action?.kind === 'confirm' && (!action.expectText || replyText.trim() === action.expectText.trim())) {
      for (const el of controls) {
        if (!el.matches('button,[role=button]') || el.closest('a,' + disabled)) continue;
        const name = (el.innerText || el.getAttribute('aria-label') || '').trim();
        if (/^(确认|确认生成|开始生成|立即生成|确认生成视频|开始生成视频|confirm|confirm generation|start generating|start generation)$/i.test(name)) confirmations.push(el);
      }
    }
    // 官方卡片下载只绑定原回复和唯一成品卡片。播放源标识、残留进度条或页面正文提示不能代替按钮自身的可用状态。
    if (action?.kind === 'official') {
      if (action.id === ids[i] && !ambiguous && !rendering && card) snapshot.official = ${officialControl}(card, action.click);
      continue;
    }
    if (action?.id !== ids[i] || action.mediaId !== mediaId || ambiguous || gated || rendering || (percent !== null && percent < 100)) continue;
    if (action.kind === 'download') target = buttons[action.index];
    if (action.kind === 'confirm' && i === nodes.length - 1 && !video && !buttons.length) target = confirmations.find(el => node.contains(el));
    if (action.kind === 'player' && card && hasVideo && !video.closest(disabled) && !video.controlsList?.contains('nodownload') &&
      !controls.some(el => el.closest(disabled) && /下载|download/i.test(labels(el).join(' ')))) {
      player = video;
      source = src;
    }
  }
  if (action?.kind === 'confirm') {
    const last = snapshot.replies.at(-1);
    if (!thread || thread !== turn.thread || !stableAnchor || index !== userIndexes.at(-1) || restricted ||
        !last || last.id !== action.id || last.text.trim() !== action.expectText?.trim() ||
        snapshot.replies.some(r => r.rendering || r.hasCard || r.hasVideo || r.downloads)) return snapshot;
    if (confirmations.length !== 1) return snapshot;
  }
  if (target) { target.click(); snapshot.clicked = true; }
  if (player && snapshot.replies.filter(r => r.hasCard).length === 1) {
    snapshot.clicked = await ${savePlayer}(source, () => player.isConnected && location.origin === turn.origin &&
      (!thread || location.pathname.replace(/\/$/, '') === '/chat/' + thread) && (!player.currentSrc || player.currentSrc === source));
  }
  return snapshot;
})`;

async function inspect(page: MuseCdpClient, turn: VideoTurn, action?: Action) {
  return page.js<Snapshot | null>(`${inspectTurn}(${JSON.stringify(turn)}, ${JSON.stringify(action ?? null)})`, {
    awaitPromise: true, timeoutMs: action?.kind === "player" ? 35000 : 6000,
  });
}

export async function beginVideoTurn(page: MuseCdpClient, origin: string, prompt: string): Promise<VideoTurn> {
  const turn: VideoTurn = { origin, prompt, promptHash: "", oldIds: [], thread: "", anchor: "" };
  const baseline = await inspect(page, turn);
  if (!baseline) throw new Error("视频会话未确认");
  const promptHash = createHash("sha256").update(prompt.normalize("NFC").replace(/[\s\u200B-\u200D\uFEFF]+/g, "")).digest("hex");
  // 发送前页面可能被平台自动重定向到临时会话；不能把发送前的路径锁定为最终会话。
  return {
    ...turn, promptHash, oldIds: baseline.ids, thread: "",
    oldUserCount: baseline.userCount ?? 0, oldLastUserHash: baseline.lastUserHash ?? "",
  };
}

export async function readVideoTurnState(page: MuseCdpClient, turn: VideoTurn): Promise<{ replies: VideoReply[]; streaming: boolean }> {
  const snapshot = await inspect(page, turn).catch(() => null);
  if (!snapshot?.anchor) {
    turn.pageAnchor = undefined;
    return { replies: [], streaming: Boolean(snapshot?.streaming) };
  }
  // 仅在平台给出稳定的消息 ID 后锁定锚点；会话路径稍后变成正式 ID 时随之更新，避免临时路径把本轮锁死。
  turn.pageAnchor = snapshot.anchor;
  if (snapshot.anchor.startsWith("message:") && !snapshot.anchor.startsWith("message:local_")) {
    if (!turn.anchor) turn.anchor = snapshot.anchor;
    if (turn.anchor === snapshot.anchor && snapshot.thread) turn.thread = snapshot.thread;
  }
  return { replies: snapshot.replies, streaming: Boolean(snapshot.streaming) };
}

export async function readVideoTurn(page: MuseCdpClient, turn: VideoTurn) {
  return (await readVideoTurnState(page, turn)).replies;
}

export async function tryConfirmVideoButton(page: MuseCdpClient, turn: VideoTurn, reply: VideoReply): Promise<boolean> {
  const result = await inspect(page, turn, { kind: "confirm", id: reply.id, mediaId: reply.mediaId, expectText: reply.text }).catch(() => null);
  return Boolean(result?.clicked);
}

export async function confirmVideoParameters(page: MuseCdpClient, turn: VideoTurn, reply: VideoReply): Promise<void> {
  if (!(await tryConfirmVideoButton(page, turn, reply))) throw new Error("平台要求确认视频参数，请查看平台原对话");
}

/**
 * 豆包视频参数确认通常只输出纯文本（「视频生成参数确认……确认后我再开始生成视频。」）且无内嵌按钮。
 * 在已完成参数一致性核对且原回复仍唯一、无弹窗/无渲染时，在原会话输入框发送确认消息，并推进 turn 基线以跟踪确认后的出片回复。
 */
export async function sendVideoConfirmationReply(
  page: MuseCdpClient,
  turn: VideoTurn,
  reply: VideoReply,
  confirmText: string,
  signal?: AbortSignal,
): Promise<VideoTurn | null> {
  if (!turn.thread || !turn.anchor.startsWith("message:") || !confirmText.trim()) return null;
  signal?.throwIfAborted();
  // 发送前再次在同一页面核实仍在原会话、最后一条助手回复仍是同一条待确认文本且未开始渲染。
  const current = await inspect(page, turn).catch(() => null);
  const last = current?.replies.at(-1);
  if (!current || current.thread !== turn.thread || current.anchor !== turn.anchor || !last
    || last.id !== reply.id || last.text.trim() !== reply.text.trim()
    || current.replies.some(r => r.rendering || r.hasCard || r.hasVideo || r.downloads)) {
    return null;
  }
  const nextTurn = await beginVideoTurn(page, turn.origin, confirmText);
  nextTurn.thread = turn.thread;
  nextTurn.fixedThread = true;

  const filled = await page.js<boolean>(`(() => {
    if (location.origin !== ${JSON.stringify(turn.origin)}) return false;
    const thread = location.pathname.match(/^\\/chat\\/(?!create-image\\/?$)([\\w-]+)\\/?$/)?.[1] || '';
    if (thread !== ${JSON.stringify(turn.thread)}) return false;
    const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden'; } catch { return false; } };
    if ([...document.querySelectorAll('[role=dialog],[aria-modal=true],dialog[open]')].some(vis)) return false;
    const container = document.querySelector('[data-testid=chat_input_input]');
    const candidates = [...(container || document).querySelectorAll('[contenteditable=true],textarea')].filter(n => vis(n) && !n.disabled);
    const ce = candidates.filter(n => n.getAttribute('contenteditable') === 'true');
    const input = ce.length ? ce[ce.length - 1] : candidates[candidates.length - 1];
    if (!input) return false;
    const readText = el => {
      if (typeof el.value === 'string') return el.value.trim();
      const copy = el.cloneNode(true);
      copy.querySelectorAll('[contenteditable=false]').forEach(x => x.remove());
      return (copy.textContent || '').replace(/[\\u200B-\\u200D\\uFEFF]/g, '').trim();
    };
    if (readText(input)) return false;
    input.focus();
    try {
      if (input.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(input);
        range.collapse(false);
        const sel = window.getSelection();
        if (sel) { sel.removeAllRanges(); sel.addRange(range); }
      }
      if (document.execCommand('insertText', false, ${JSON.stringify(confirmText)})) return true;
    } catch {}
    if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
      const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')?.set.call(input, ${JSON.stringify(confirmText)});
    } else {
      input.textContent = ${JSON.stringify(confirmText)};
    }
    input.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: ${JSON.stringify(confirmText)} }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`, { timeoutMs: 6000 }).catch(() => false);
  if (!filled) return null;

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const sent = await page.js<"sent" | "wait" | "abort">(`(() => {
      if (location.origin !== ${JSON.stringify(turn.origin)}) return 'abort';
      const thread = location.pathname.match(/^\\/chat\\/(?!create-image\\/?$)([\\w-]+)\\/?$/)?.[1] || '';
      if (thread !== ${JSON.stringify(turn.thread)}) return 'abort';
      const vis = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden'; } catch { return false; } };
      if ([...document.querySelectorAll('[role=dialog],[aria-modal=true],dialog[open]')].some(vis)) return 'abort';
      const container = document.querySelector('[data-testid=chat_input_input]');
      const candidates = [...(container || document).querySelectorAll('[contenteditable=true],textarea')].filter(n => vis(n) && !n.disabled);
      const ce = candidates.filter(n => n.getAttribute('contenteditable') === 'true');
      const input = ce.length ? ce[ce.length - 1] : candidates[candidates.length - 1];
      if (!input) return 'wait';
      const readText = el => {
        if (typeof el.value === 'string') return el.value;
        const copy = el.cloneNode(true);
        copy.querySelectorAll('[contenteditable=false]').forEach(x => x.remove());
        return (copy.textContent || '').replace(/[\\u200B-\\u200D\\uFEFF]/g, '');
      };
      const norm = s => String(s || '').replace(/\\s+/g, '');
      if (norm(readText(input)) !== norm(${JSON.stringify(confirmText)})) return 'wait';
      const comp = input.closest('[data-testid=chat_input],form') || document;
      const btn = comp.querySelector('[data-testid=chat_input_send_button]')
        || [...comp.querySelectorAll('button,[role=button]')].find(el => vis(el) && /^(发送|Send)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));
      if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return 'wait';
      btn.scrollIntoView({ block: 'nearest' });
      const r = btn.getBoundingClientRect();
      const opts = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) };
      try {
        btn.dispatchEvent(new PointerEvent('pointerdown', opts));
        btn.dispatchEvent(new MouseEvent('mousedown', opts));
        btn.dispatchEvent(new PointerEvent('pointerup', opts));
        btn.dispatchEvent(new MouseEvent('mouseup', opts));
      } catch {}
      btn.click();
      return 'sent';
    })()`, { timeoutMs: 5000 }).catch(() => "abort");
    if (sent === "sent") return nextTurn;
    if (sent === "abort") return null;
    await Bun.sleep(100);
  }
  return null;
}

async function downloadCandidate(page: MuseCdpClient, directory: string, turn: VideoTurn, action: Action, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const before = new Set(await readdir(directory));
  if (!(await withForeground(page, () => inspect(page, turn, action), signal))?.clicked) return;
  const deadline = Date.now() + 45000;
  let previousSize = 0;
  while (Date.now() < deadline) {
    await Bun.sleep(400);
    signal?.throwIfAborted();
    const fresh = (await readdir(directory)).filter(name => !before.has(name) && !/\.(crdownload|tmp|part)$/i.test(name));
    if (fresh.length > 1) return;
    const name = fresh[0];
    if (!name) continue;
    const path = join(directory, name);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || !info.size) continue;
    if (info.size > maxVideoBytes) return;
    if (info.size === previousSize) return new Uint8Array(await readFile(path));
    previousSize = info.size;
  }
}

export async function downloadReplyVideo(
  page: MuseCdpClient, directory: string, turn: VideoTurn, reply: VideoReply, spec: VideoSpec, signal?: AbortSignal,
): Promise<DoubaoGeneratedAsset | undefined> {
  const { id, mediaId } = reply;
  if (turn.origin === "https://www.doubao.com") {
    const data = await downloadOfficialFile(page, directory, async click => {
      const snapshot = await inspect(page, turn, { kind: "official", id, mediaId, click });
      return snapshot?.official;
    }, signal);
    if (!data) return;
    await validateVideo(data, { duration: spec.duration, ratio: spec.ratio, resolution: spec.resolution, signal });
    signal?.throwIfAborted();
    return { mediaType: "video", type: "binary", data, mimeType: detectMimeType(data, "") };
  }
  const actions: Action[] = Array.from({ length: reply.downloads }, (_, index) => ({ kind: "download", id, mediaId, index }));
  if (reply.hasVideo) actions.push({ kind: "player", id, mediaId });
  for (const action of actions) {
    signal?.throwIfAborted();
    try {
      const data = await withNativeDownload(page, directory, () => downloadCandidate(page, directory, turn, action, signal));
      if (!data) continue;
      const { duration, ratio, resolution } = spec;
      await validateVideo(data, { duration, ratio, resolution, signal });
      signal?.throwIfAborted();
      return { mediaType: "video", type: "binary", data, mimeType: detectMimeType(data, "") };
    } catch {
      signal?.throwIfAborted();
      // 正式下载不可用时，最后只尝试同一张成品卡片的播放器。
    }
  }
}

export async function startReplyVideo(page: MuseCdpClient, reply: VideoReply): Promise<boolean> {
  const point = reply.playPoint;
  if (!point) return false;
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, 4000);
  await Bun.sleep(180);
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, 4000);
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, 4000);
  return true;
}

export async function downloadReplyUrl(url: string, spec: VideoSpec, signal?: AbortSignal): Promise<DoubaoGeneratedAsset | undefined> {
  try {
    const target = new URL(url);
    if (target.protocol !== "https:" || target.username || target.password || target.port ||
      !/(^|\.)(doubao\.com|byteimg\.com|ibytedtos\.com|bytedtos\.com|byteoversea\.com|bytepluscdn\.com|vlabvod\.com|volccdn\.com|volcvideo\.com|byteintlapi\.com|bytedancevod\.com|douyinvod\.com|toutiaovod\.com)$/i.test(target.hostname)) return undefined;
    const timeout = AbortSignal.timeout(90000);
    const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok || !response.body) return undefined;
    const finalUrl = new URL(response.url);
    if (finalUrl.protocol !== "https:" || !/(^|\.)(doubao\.com|byteimg\.com|ibytedtos\.com|bytedtos\.com|byteoversea\.com|bytepluscdn\.com|vlabvod\.com|volccdn\.com|volcvideo\.com|byteintlapi\.com|bytedancevod\.com|douyinvod\.com|toutiaovod\.com)$/i.test(finalUrl.hostname)) return undefined;
    const length = Number(response.headers.get("content-length") ?? 0);
    if (length > 100 * 1024 * 1024) return undefined;
    const data = new Uint8Array(await response.arrayBuffer());
    if (!data.byteLength || data.byteLength > 100 * 1024 * 1024) return undefined;
    const mimeType = detectMimeType(data, response.headers.get("content-type") ?? "video/mp4");
    if (!mimeType.startsWith("video/")) return undefined;
    await validateVideo(data, { duration: spec.duration, ratio: spec.ratio, resolution: spec.resolution, signal });
    return { mediaType: "video", type: "binary", data, mimeType };
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}
