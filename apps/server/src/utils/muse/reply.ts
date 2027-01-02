import { createHash } from "node:crypto";
import type { MuseCdpClient } from "./cdpClient";

export const threadPath = /^\/thread\/(?!new\/?$)[a-zA-Z0-9_-]{1,128}\/?$/i;

type Turn = {
  replyId?: string;
  promptHash: string;
  userCount: number;
  path: string;
};

type Sources = { urls: string[]; downloads: number; cards: number };
type Snapshot = Sources & {
  replyId?: string;
  path: string;
  matched: boolean;
  weeklyVideo?: boolean;
  reason?: string;
  status: "waiting" | "login" | "quota" | "busy" | "failed" | "sending" | "queued" | "generating" | "ready" | "textOnly";
  percent?: number;
  replyText?: string;
};

const selectors = String.raw`
  const userSelector = '.hatch-chat-groupable-bubble[class*="user-bubble"], [data-hatch-user-message-body="true"], [data-testid*="chat-user-message"], [data-message-author-role="user"]';
  const agentSelector = '.hatch-chat-groupable-bubble[class*="hatch-agent-bubble-bg"], [data-hatch-assistant-message-body="true"], [data-testid*="chat-agent-message"], [data-message-author-role="assistant"]';
  const presentation = '[data-testid^="hatch-chat-attachment-presentation-"], [data-testid^="hatch-chat-artifact-"]';
  const attachment = presentation + ', [data-testid="hatch-chat-attachment"], [data-hatch-thread-media], [data-hatch-video-wrapper="true"], .hatch-chat-groupable-bubble:is(button,[role="button"],.bg-fill-secondary):has(img,video)';
  const visible = el => !el.closest('[hidden], [aria-hidden="true"]') && el.getClientRects().length &&
    el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const dialog = '[role="dialog"], [aria-modal="true"]';
  const chrome = 'form, nav, aside, header, [data-hatch-composer-root], [class*="muse-charm"], [class*="status-avatar"], [data-hatch-avatar-media-loading], [data-testid="hatch-status-panel-sliding-surface"], [data-testid="hatch-dock-rail"], [data-testid="hatch-side-chats-panel-shell"]';
  const messages = selector => [...document.querySelectorAll(selector)].filter(el =>
    !el.closest(chrome + ', ' + dialog) && !el.parentElement?.closest(selector));
  const users = messages(userSelector);
`;

// 在点击发送前记录边界。每个任务有独立标签页，即使提示词相同也不共享轮次。
export async function captureTurn(page: MuseCdpClient, prompt: string): Promise<Turn> {
  const userCount = await page.js<number>(`(() => { ${selectors} return users.length; })()`);
  const promptHash = createHash("sha256").update(prompt.normalize("NFC").replace(/[\s​-‍﻿]+/g, "")).digest("hex");
  return { promptHash, userCount, path: "" };
}

// 每次轮询只保留本轮 DOM 节点的短期引用。下载锁排队期间若节点已被替换，放弃这次点击。
const inspect = String.raw`
  const empty = (status, reason) => ({ snapshot: { status, reason, path: '', matched: false, urls: [], downloads: 0, cards: 0 } });
  if (location.origin !== 'https://muse.ai') return empty('waiting');
  if (/^\/(login|signin|sign-in|auth)(\/|$)/i.test(location.pathname)) return empty('login');
  const path = ${threadPath}.test(location.pathname) ? location.pathname.replace(/\/$/, '') : '';
  if (turn.path && turn.path !== path) return empty('waiting');
  let user = users[turn.userCount];
  const normalized = s => (s || '').normalize('NFC').replace(/[\s\u200B-\u200D\uFEFF]+/g, '');
  const matches = async text => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized(text)));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('') === turn.promptHash;
  };
  // 工作台的气泡标记变化时，仅凭本轮完整中英文提示词摘要匹配唯一的用户消息。
  if (!user && !users.length && !turn.userCount && path) {
    const candidates = [...document.querySelectorAll('p,div,span,pre')].filter(node =>
      !node.closest(chrome + ', ' + agentSelector + ', ' + dialog + ', [contenteditable], [role="textbox"]') &&
      /(?:Video content|Image requirements|视频内容|画面要求)[:：]/i.test(node.textContent) && node.textContent.length <= 50000 && visible(node));
    const found = [];
    for (const node of candidates.reverse()) {
      if (!found.some(el => node.contains(el)) && await matches(node.textContent)) found.push(node);
    }
    if (found.length === 1) user = found[0];
  }
  if (!user) return empty('waiting', !path ? 'threadMissing' : 'userMissing');
  // 重载后临时消息 ID 可能改变。只比较该序号下的完整正文，去掉附件和发送状态。
  const body = user.cloneNode(true);
  body.querySelectorAll(attachment + ', audio, video, button, time, [role="status"], [data-testid*="delivery"], [data-testid*="message-status"], [aria-hidden="true"], span.sr-only').forEach(el => el.remove());
  const sending = /(?:still sending|delivery not confirmed|sending|发送中|傳送中|尚未确认送达)[.…\s]*$/i;
  const texts = new Set([body.textContent, body.textContent.replace(sending, ''), user.innerText, ...[...body.querySelectorAll('p, [data-testid*="message-text"], [class*="whitespace-pre"]')].map(el => el.textContent)]);
  let matched = false;
  for (const text of texts) {
    if (await matches(text)) { matched = true; break; }
  }
  if (!matched) {
    // 长提示词折叠时，优先展开这条用户消息，在下一轮核验完整正文。
    const expand = [...user.querySelectorAll('button, [role="button"]')].find(el =>
      visible(el) && !el.closest(attachment) && el.getAttribute('aria-expanded') !== 'true' &&
      /^(?:展开(?:全文|更多)?|显示更多|阅读全文|show more|read more|expand(?: message)?)$/i.test((el.getAttribute('aria-label') || el.innerText || '').trim()));
    if (expand) expand.click();
  }
  if (!matched || !user.isConnected) return empty('waiting', 'promptMismatch');
  const before = (left, right) => Boolean(left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING);
  const next = users.length ? users[turn.userCount + 1] : messages('.hatch-chat-groupable-bubble').find(el =>
    before(user, el) && !user.contains(el) && !el.closest(agentSelector + ', ' + attachment) && !el.querySelector(attachment));
  const userGroup = user.closest('[data-message-id]') || user.closest('.hatch-chat-groupable-bubble') || user;
  const inTurn = el => before(user, el) && !userGroup.contains(el) && !el.closest(userSelector) && (!next || before(el, next));
  const excluded = chrome + ', ' + userSelector + ', [data-testid*="reference" i], [data-testid*="upload" i], [data-testid*="avatar" i], [data-testid*="composer" i], [data-testid*="user-attachment" i]';
  const agents = messages(agentSelector).filter(el => inTurn(el) && !el.closest(excluded) && visible(el));
  const label = el => ['title','aria-label','data-testid','download'].map(k => el.getAttribute(k)).join(' ') + ' ' + (el.innerText || '');
  const videoMarker = 'video, [data-hatch-video-wrapper="true"], [data-hatch-video-poster], [data-testid*="presentation-video"], [data-testid*="artifact-video"]';
  const mediaKind = el => {
    // 30 秒视频卡片最初只有 img 封面，播放器甚至可能一直未挂载。
    if (el.matches('[data-testid*="presentation-audio"]') || el.querySelector('audio')) return '';
    if (el.matches(videoMarker) || el.querySelector(videoMarker) || /\.(mp4|webm|mov)\b/i.test(label(el))) return 'video';
    if (el.matches('img') || el.querySelector('img') || /(?:presentation|artifact)-image|\.(png|jpe?g|webp|avif)\b/i.test(label(el))) return 'image';
    return '';
  };
  // 每个生成附件可能有自己的消息 ID。边界由已核对的会话、用户消息及下一条用户消息确定。
  const cards = messages(attachment).flatMap(root => {
    const items = [...root.querySelectorAll(presentation)];
    return items.length ? items.filter(item => !item.querySelector(presentation)) : [root];
  }).filter(el => {
    if (!inTurn(el) || !visible(el) || el.closest(excluded + ', [aria-busy="true"]') || mediaKind(el) !== kind) return false;
    if (agents.some(agent => agent.contains(el) || before(agent, el))) return true;
    // 成品可能位于说明文字之前。必须属于本轮中独立于用户消息的正式附件。
    const authorId = userGroup.getAttribute('data-message-id');
    const cardId = el.closest('[data-message-id]')?.getAttribute('data-message-id');
    return authorId && cardId && authorId !== cardId && el.matches(presentation);
  });
  const extension = kind === 'video' ? /\.(mp4|mov|webm)(?:[?#]|$)/i : /\.(png|jpe?g|webp|avif)(?:[?#]|$)/i;
  // 部分正式文件只给出了下载链接。仅匹配当前助手回复中明确标注目标类型的文件。
  for (const agent of agents) {
    for (const link of agent.querySelectorAll('a[download][href], [data-original-url], [data-download-url], [data-full-url]')) {
      if (!visible(link) || link.closest(attachment + ', ' + excluded + ', [aria-busy="true"]')) continue;
      if (['href','download','data-original-url','data-download-url','data-full-url'].some(key => extension.test(link.getAttribute(key) || ''))) cards.push(link);
    }
  }
  const replyId = cards.map(c => c.closest('[data-message-id]')?.getAttribute('data-message-id')).find(id => id && /^[\w:-]{1,160}$/.test(id));
  const ignored = 'button, [role="button"], [role="progressbar"], [aria-hidden="true"], [hidden], time, .sr-only, ' + attachment;
  const prose = el => {
    if (el.matches(ignored)) return '';
    if (!el.querySelector(ignored)) return el.innerText || '';
    // 克隆节点上的 innerText 等同 textContent，会吃掉段落、换行和列表之间的分隔。
    const body = el.cloneNode(true);
    body.querySelectorAll(ignored).forEach(node => node.remove());
    body.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
    body.querySelectorAll('p,div,li,pre,blockquote,h1,h2,h3,h4,h5,h6').forEach(node => {
      if (node.nextSibling && !node.textContent.endsWith('\n')) node.after('\n');
    });
    return body.textContent;
  };
  const replyText = [...new Set(agents.map(prose).filter(value => value.trim()))].join('\n');
  const text = replyText.replace(/\s+/g, ' ').trim();
  const bar = agents.map(el => el.querySelector('[role="progressbar"][aria-valuenow]')).find(Boolean);
  const percent = Number(bar?.getAttribute('aria-valuenow') ?? [...text.matchAll(/(\d{1,3})\s*%/g)].at(-1)?.[1]);
  const snapshot = { path, matched, replyId, reason: !path ? 'threadMissing' : cards.length ? 'bound' : agents.length ? 'attachmentMissing' : 'replyMissing', status: 'waiting', urls: [], downloads: 0, cards: 0, replyText };
  if (Number.isFinite(percent) && percent >= 0 && percent <= 100) snapshot.percent = Math.round(percent);
  const composer = [...document.querySelectorAll('textarea, [contenteditable="true"]')].find(el => visible(el) && !el.closest(dialog + ', nav, aside'))
    ?.closest('form, [data-testid="hatch-composer"], [data-testid="hatch-composer-container"], [class*="composer-wrapper"]');
  const generating = !next && [...document.querySelectorAll('[data-testid="hatch-composer-stop-button"], button[aria-label]')].some(el =>
    visible(el) && !el.closest(dialog + ', nav, aside, ' + agentSelector) && (el.matches('[data-testid="hatch-composer-stop-button"]') ||
      (composer?.contains(el) && /^(stop(?: generating| generation| response)?|停止(?:生成|回答|回复|响应)?)$/i.test(el.getAttribute('aria-label').trim()))));
  // 周限额卡片可能出现在本轮两段回复之间。只看已匹配的助手消息，避免历史记录或提示词触发限额。
  const weeklyVideo = kind === 'video' && agents.some(el => {
    const body = el.cloneNode(true);
    body.querySelectorAll('[class*="quoted"], [class*="reference"], [data-testid*="quote" i], [data-testid*="reference" i]').forEach(node => node.remove());
    const message = (body.innerText || '').replace(/\s+/g, ' ').trim();
    return /(?:已达(?:到)?|已達(?:到)?|超[过過]了?)\s*(?:了|你的|您的)?\s*(?:每|本)[周週]\s*(?:视频|視頻|影片)(?:生成|创建|建立)?(?:数量|數量|次数|次數)?上限|(?:每|本)[周週](?:视频|視頻|影片)(?:生成|创建|建立)?(?:数量|數量|次数|次數|额度|額度)?(?:已达|已達|已用尽|已用盡|已耗尽|已耗盡|用完)/.test(message)
      || /(?:reached|hit|exceeded) (?:your |the |a )?weekly (?:video(?: generation| creation)? limit|limit (?:for|on|of) (?:generating |creating )?(?:\d+ )?videos?)|weekly video(?: generation| creation)? limit (?:has been )?reached/i.test(message);
  });
  // 停止按钮可能属于后续解说。目标附件一出现就尝试读取，最终是否有效仍由实际文件校验决定。
  if (cards.length) snapshot.status = 'ready';
  else if (weeklyVideo) { snapshot.status = 'quota'; snapshot.weeklyVideo = true; }
  else if (!agents.length && (!generating || sending.test(user.innerText))) snapshot.status = 'sending';
  else if (/额度不足|积分不足|額度不足|積分不足|out of credits|usage limit|reached your limit|weekly limit|token limit/i.test(text)) snapshot.status = 'quota';
  else if (!generating && /service unavailable|temporarily overloaded|too many requests|try again later|服务器繁忙|系统繁忙|服务暂时不可用/i.test(text)) snapshot.status = 'busy';
  else if (!generating && /(?:无法|不能|未能|没法|拒绝|不便)(?:直接|立即|马上|为你|帮您|帮你)?(?:生成|创建|制作|完成|满足)|生成失败|内容(?:违规|不符合|受限)|违反.{0,8}(?:规定|政策)|(?:can't|cannot|unable to) (?:directly |immediately )?(?:generate|create|produce)|generation failed|violates? (?:our |the )?(?:content )?polic(?:y|ies)|没有收到.{0,30}(?:Image|参考图|图片)|规格.{0,12}冲突|didn't receive.{0,30}(?:image|reference)/i.test(text)) snapshot.status = 'failed';
  else if (/\bqueued\b|in queue|排队中|正在排队/i.test(text)) snapshot.status = 'queued';
  else if (generating || agents.some(el => el.matches('[aria-busy="true"]')) || (bar && percent < 100) ||
    /正在(?:为您|为你)?(?:生成|制作|渲染)(?:视频|图片)|(?:generating|creating|rendering) (?:your |the )?(?:video|image)|(?:video|image) generation in progress/i.test(text)) snapshot.status = 'generating';
  else if (text) snapshot.status = 'textOnly';
  if (snapshot.status !== 'ready' || !path) return { snapshot };

  const isDownload = el => el.hasAttribute('download') || /\bdownload\b|下载|下載|保存原图|保存视频/i.test(label(el));
  const preview = /(?:^|[\W_])(?:thumb(?:nail)?|poster|preview|placeholder|avatar|ref_\d+)(?:[\W_]|$)|缩略图|预览图|参考图/i;
  const inputUrls = new Set([...userGroup.querySelectorAll('img, video, audio, source, a[href]')].flatMap(el => [el.src, el.currentSrc, el.href]).filter(Boolean));
  const dialogs = () => [...document.querySelectorAll(dialog)].filter(el => visible(el) && !el.parentElement?.closest(dialog));
  const blocked = '[aria-busy="true"], [aria-disabled="true"], [disabled], [hidden], [aria-hidden="true"], [data-testid*="thumbnail" i], [data-testid*="poster" i]';
  const controls = [];
  const triggers = [];
  let modal;
  const collect = (scopes, inModal) => {
    const urls = new Set();
    controls.length = 0;
    const add = raw => {
      if (!raw || raw.startsWith('#')) return;
      try {
        const url = new URL(raw, location.href);
        if (!['https:', 'blob:'].includes(url.protocol) || url.username || url.password || inputUrls.has(url.href)) return;
        if (preview.test(decodeURIComponent(url.pathname)) || /\/(?:_next\/image|cdn-cgi\/image)\//i.test(url.pathname + '/') ||
          /[?&](?:w|h|width|height|resize|thumbnail|preview|x-oss-process)=/i.test(url.search)) return;
        urls.add(url.href);
      } catch {}
    };
    for (const root of scopes) {
      const nodes = [root, ...root.querySelectorAll('button, [role="button"], a[href], img, video, video source, [data-original-url], [data-download-url], [data-full-url]')];
      for (const el of nodes) {
        if (el.closest(blocked) || (!inModal && el.closest(excluded))) continue;
        const card = el.closest(attachment);
        if (inModal && card && mediaKind(card) && mediaKind(card) !== kind) continue;
        const formal = inModal || !!card;
        if (el.matches('button, [role="button"], a[href]') && isDownload(el) && !preview.test(label(el))) {
          if (el.matches('a[href]')) add(el.getAttribute('href'));
          if (visible(el)) controls.push(el);
        } else if (formal && el.matches('a[href]') && extension.test(el.href) && !preview.test(label(el))) add(el.href);
        add(el.getAttribute('data-original-url'));
        add(el.getAttribute('data-download-url'));
        add(el.getAttribute('data-full-url'));
        if (!formal || preview.test(label(el))) continue;
        if (kind === 'video' && el.matches('video, video source')) {
          add(el.getAttribute('src'));
          add(el.currentSrc);
        }
        // 只允许本轮正式附件内已加载的大图，过滤缩略图、转码地址后仍需解码及参考图比对。
        if (kind === 'image' && el.matches('img') && visible(el) && el.complete && !preview.test(el.alt) &&
          Math.max(el.naturalWidth, el.naturalHeight) >= 1024 && Math.min(el.naturalWidth, el.naturalHeight) >= 512) {
          add(el.currentSrc || el.src);
        }
      }
    }
    return { urls: [...urls], downloads: controls.length, cards: triggers.length };
  };
  for (const card of cards) {
    if (!visible(card) || card.closest('[aria-busy="true"]')) continue;
    const trigger = [card, ...card.querySelectorAll('button, [role="button"], img, video')].find(el =>
      visible(el) && !el.closest('a, [disabled], [aria-disabled="true"]') && !isDownload(el) &&
      (el.matches('[aria-haspopup="dialog"], img, video') && visible(el) || /open|view|preview|查看|预览|打开|播放/i.test(label(el))));
    triggers.push(trigger);
  }
  const current = () => user.isConnected && path === location.pathname.replace(/\/$/, '') && (!next || next.isConnected);
  return {
    snapshot: { ...snapshot, ...collect(cards, false) },
    readTargets(read) {
      if (!current()) return null;
      const active = cards.filter(card => card.isConnected && inTurn(card) && mediaKind(card) === kind);
      return active.length ? read(active) : null;
    },
    download(index) {
      const button = controls[index];
      if (!current() || !button?.isConnected || !visible(button) || !isDownload(button)) return false;
      if (modal ? !modal.contains(button) : !cards.some(el => el.contains(button))) return false;
      button.click();
      return true;
    },
    async open(index) {
      const trigger = triggers[index];
      if (!current() || !trigger?.isConnected || !cards.some(card => card.contains(trigger))) return null;
      const clickClose = d => {
        const button = [...d.querySelectorAll('button, [role="button"]')].find(el => /^(?:关闭|close|×)$/i.test((el.getAttribute('aria-label') || el.title || el.innerText || '').trim()));
        if (button) button.click();
        return Boolean(button);
      };
      if (dialogs().length) {
        dialogs().forEach(clickClose);
        await new Promise(resolve => setTimeout(resolve, 300));
        if (dialogs().length) return null;
      }
      // 允许复用原先隐藏的弹窗，只接受本次点击后唯一变为可见的弹窗。
      modal = undefined;
      const target = trigger.closest('[aria-controls]')?.getAttribute('aria-controls');
      trigger.click();
      let opened;
      for (let i = 0; i < 12; i++) {
        await new Promise(resolve => setTimeout(resolve, 300));
        const active = dialogs();
        if (!current() || active.length > 1) return null;
        if (!active.length) continue;
        opened = active[0];
        if (target && opened.id !== target && !opened.contains(document.getElementById(target))) return null;
        if (modal && modal !== opened) return null;
        modal = opened;
        // 有文件切换列表时，初始画面可能停在参考图。先确认作品，再采集下载入口。
        if ([...opened.querySelectorAll('button, [role="button"]')].some(el => visible(el) && /^(?:查看|view\b)/i.test(el.getAttribute('aria-label') || ''))) break;
        const sources = collect([opened], true);
        if (sources.downloads || sources.urls.length) return sources;
      }
      if (!opened) return null;
      // 媒体灯箱先展示缩略图，点击本次生成文件的“查看”后才会挂载播放器或原图。
      const wanted = kind === 'video' ? /\.(?:mp4|mov|webm)(?:[?#]|$)/i : /\.(?:png|jpe?g|webp|avif)(?:[?#]|$)/i;
      const views = [...opened.querySelectorAll('button, [role="button"]')].filter(el => {
        const name = (el.getAttribute('aria-label') || '').trim();
        if (!visible(el) || !/^(?:查看|view\b)/i.test(name) || /(?:^|[\s_-])ref[_-]?\d|reference|参考图/i.test(name)) return false;
        // 生成图片的查看项可能是中文描述而非文件名，仍需排除参考图。
        return kind === 'video' ? wanted.test(name) : !/\.(?:mp4|mov|webm)\b/i.test(name);
      });
      const filename = (trigger.getAttribute('aria-label') || '').replace(/^(?:打开|播放|查看|open|play|view)\s*/i, '').trim();
      const corresponding = filename && views.filter(el => el.getAttribute('aria-label').replace(/^(?:查看|view)\s*/i, '').trim() === filename);
      const view = views.length === 1 ? views[0] : corresponding.length === 1 ? corresponding[0] : null;
      if (!view) return null;
      view.click();
      for (let j = 0; j < 15; j++) {
        await new Promise(resolve => setTimeout(resolve, 300));
        if (!current()) return null;
        // 切换媒体时灯箱可能重新挂载节点，不能沿用点击前的元素引用。
        const active = dialogs();
        if (!active.length) continue;
        if (active.length !== 1) return null;
        modal = active[0];
        const sources = collect([modal], true);
        if (sources.downloads || sources.urls.length) return sources;
      }
      return null;
    },
    hasModal() { return dialogs().length > 0; },
    close() {
      const active = dialogs();
      if (!active.length) return false;
      let closed = false;
      for (const dialog of active) {
        const button = [...dialog.querySelectorAll('button, [role="button"]')].find(el => /^(?:关闭|close|×)$/i.test((el.getAttribute('aria-label') || el.title || el.innerText || '').trim()));
        if (button) { button.click(); closed = true; }
      }
      return closed;
    }
  };
`;

export async function inspectReply(page: MuseCdpClient, turn: Turn, kind: "video" | "image") {
  const handle = await page.send("Runtime.evaluate", {
    expression: `(async (turn, kind) => { ${selectors} ${inspect} })(${JSON.stringify(turn)}, ${JSON.stringify(kind)})`,
    awaitPromise: true,
  }, 5000);
  const objectId = (handle.result as { objectId?: string })?.objectId;
  if (!objectId || handle.exceptionDetails) throw new Error("Muse 回复结构无法读取");
  const invoke = async <T>(expression: string, timeoutMs = 6000): Promise<T | null> => {
    const result = await page.send("Runtime.callFunctionOn", {
      objectId, functionDeclaration: `function() { return this.${expression}; }`, awaitPromise: true, returnByValue: true,
    }, timeoutMs).catch(() => null);
    if (!result || result.exceptionDetails) return null;
    return (result.result as { value?: T })?.value ?? null;
  };
  const release = () => page.send("Runtime.releaseObject", { objectId }, 2000).catch(() => {});
  const snapshot = await invoke<Snapshot>("snapshot");
  if (!snapshot) {
    await release();
    return null;
  }
  if (snapshot.path) turn.path = snapshot.path;
  if (snapshot.replyId) turn.replyId = snapshot.replyId;
  return {
    snapshot,
    // 调用方只提供内部读取脚本，附件列表由本轮已核对的页面句柄提供。
    readTargets: <T>(script: string, timeoutMs = 15000) => invoke<T>(`readTargets(async cards => { ${script}\n })`, timeoutMs),
    download: (index: number) => invoke<boolean>(`download(${index})`),
    open: (index: number) => invoke<Sources>(`open(${index})`, 10000),
    async closeModal() {
      if (!await invoke<boolean>("hasModal()")) return;
      if (!await invoke<boolean>("close()")) {
        for (const type of ["keyDown", "keyUp"]) {
          await page.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, 2000).catch(() => {});
        }
      }
      await new Promise(resolve => setTimeout(resolve, 400));
      if (await invoke<boolean>("hasModal()")) {
        await invoke<boolean>("close()");
        await new Promise(resolve => setTimeout(resolve, 300));
      }
    },
    release,
  };
}
