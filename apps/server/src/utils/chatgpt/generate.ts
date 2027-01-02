import crypto from "node:crypto";
import { join } from "node:path";
import { unlink, writeFile } from "@super-agent-tv/file";
import { account, ensureProfile, saveAccount, type ChatGptAccount } from "./accountStore";
import { apiFetch, ensureAccessToken, headersForAccount } from "./apiClient";
import { chatGptError, closeBrowser, getAccountSession, getOpenSession, withAccountLock, type WebView2Session } from "./browser";
import { isFreePlan, isFreeQuotaExhausted, matchQuotaNoticeText } from "./quota";
import { getPoolCandidates, markAccountQuotaCooldown } from "./pool";
import { recordImageGenerated } from "./engine";
import { ensureEnglishPrompt } from "@/utils/media/promptEnglish";
import { bindTaskAccount } from "@/utils/media/taskAccount";
import { imageFingerprint, nearlySameImage } from "@/utils/media/imageFingerprint";
import { isPolicyRefusalText, sniffRasterImage } from "@/utils/media/platformReply";

type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

export type ChatGptMediaAsset = {
  mediaType: "image";
  type: "base64";
  data: string;
  mimeType: string;
};

type ProgressEvent = {
  stage: "preparing" | "submitting" | "queued" | "generating" | "downloading" | "saving";
  percent?: number;
  exact?: boolean;
  message?: string;
  replyText?: string;
  notice?: { id: string; type?: "warning" | "info"; title?: string; message: string };
};

type GenerateOptions = {
  signal?: AbortSignal;
  onProgress?: (progress: ProgressEvent) => void;
};

type QuotaErrorDetail = Error & {
  status?: number;
  code?: string;
  gptText?: string;
  until?: number;
  kindHint?: "fiveHours" | "week" | "rateLimit";
};

type References = { hashes: Set<string>; fingerprints: string[] };

function chatGptOriginUrl() {
  return "https://chatgpt.com";
}

function sleep(ms: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException("生成已取消", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function mimeFromUrl(url: string) {
  let path = url.toLowerCase();
  try { path = new URL(url).pathname.toLowerCase(); } catch { /* 忽略 */ }
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".gif")) return "image/gif";
  return "image/png";
}

function extFromMime(mimeType: string) {
  if (/jpeg|jpg/i.test(mimeType)) return ".jpg";
  if (/webp/i.test(mimeType)) return ".webp";
  if (/gif/i.test(mimeType)) return ".gif";
  return ".png";
}

async function inputBytes(input: MediaInput, proxy?: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; mimeType: string }> {
  signal?.throwIfAborted();
  if (input.type === "binary") return { bytes: input.data, mimeType: input.mimeType || "image/png" };
  if (input.type === "base64") {
    const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(input.data);
    const content = (match?.[2] ?? input.data).replace(/\s/g, "");
    return { bytes: new Uint8Array(Buffer.from(content, "base64")), mimeType: match?.[1] || input.mimeType || "image/png" };
  }
  const response = await apiFetch(input.url, { proxy, signal, timeoutMs: 60000 });
  if (!response.ok) throw chatGptError(`读取参考图失败（HTTP ${response.status}）`, response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { bytes, mimeType: input.mimeType || response.headers.get("content-type")?.split(";")[0]?.trim() || mimeFromUrl(input.url) };
}

const verificationMessage = "ChatGPT 触发了官方人机验证，请在「设置 → ChatGPT 账号」点击「打开账号」完成验证后再重试（后台生成不会自动弹出浏览器窗口）。";

async function isTemporaryChatActive(session: WebView2Session): Promise<boolean> {
  return session.eval<boolean>(`(() => {
    if (/\/c\/[0-9a-f-]{20,}/i.test(location.pathname)) return false;
    // 官方临时聊天激活的可靠标志：顶栏「关闭临时聊天」按钮或主区域临时聊天说明横幅。
    const closeBtn = [...document.querySelectorAll('button, [role="button"]')].find(b => {
      const label = (b.getAttribute('aria-label') || '').trim();
      return /关闭临时|退出临时|结束临时|close temporary|turn off temporary|exit temporary/i.test(label);
    });
    if (closeBtn && closeBtn.getClientRects().length) return true;
    const main = document.querySelector('main');
    const mainText = (main?.innerText || '').slice(0, 1500);
    return /不会显示在你的历史记录|不會顯示在你的歷史|not appear in your history|won't appear in your history|won’t appear in your history/i.test(mainText);
  })()`).catch(() => false);
}

async function enableTemporaryChat(session: WebView2Session, signal?: AbortSignal): Promise<boolean> {
  // 若当前已处于普通会话 /c/<id>，先回到首页（绝不继续在普通会话里生成）。
  const currentPath = await session.eval<string>("location.pathname || ''").catch(() => "");
  if (/\/c\/[0-9a-f-]{20,}/i.test(currentPath)) {
    await session.navigate(`${chatGptOriginUrl()}/`);
  }
  if (await isTemporaryChatActive(session)) return true;

  // 冷导航 ?temporary-chat=true 实测可直达官方临时聊天（URL 保留参数且出现「关闭临时聊天」按钮）。
  // 如果 SPA 已加载导致 query 参数未消费，再点击顶栏「临时聊天」按钮兜底。
  await session.navigate(`${chatGptOriginUrl()}/?temporary-chat=true`);
  for (let i = 0; i < 20; i++) {
    signal?.throwIfAborted();
    await sleep(1000, signal);
    if (await isTemporaryChatActive(session)) return true;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    await session.eval(`(() => {
      const btn = [...document.querySelectorAll('button, [role="button"]')].find(b => {
        if (!b.getClientRects().length) return false;
        const label = (b.getAttribute('aria-label') || '').trim();
        return /^(临时聊天|临时对话|Temporary chat|Temporary Chat)$/i.test(label) && !/关闭|退出|close|turn off|exit/i.test(label);
      });
      if (btn) { btn.click(); return true; }
      return false;
    })()`).catch(() => false);

    for (let i = 0; i < 10; i++) {
      signal?.throwIfAborted();
      await sleep(800, signal);
      if (await isTemporaryChatActive(session)) return true;
    }
    if (attempt === 0) {
      // 退出可能残留的 /c/<id> 后再点一次
      const pathNow = await session.eval<string>("location.pathname || ''").catch(() => "");
      if (/\/c\//.test(pathNow)) await session.navigate(`${chatGptOriginUrl()}/`);
      else await session.navigate(`${chatGptOriginUrl()}/?temporary-chat=true`);
      for (let i = 0; i < 12; i++) {
        signal?.throwIfAborted();
        await sleep(1000, signal);
        if (await isTemporaryChatActive(session)) return true;
      }
    }
  }
  return false;
}

async function ensureComposerReady(session: WebView2Session, row: ChatGptAccount, signal?: AbortSignal) {
  if (row.cookie) await session.setCookieHeader(row.cookie).catch(() => undefined);
  await session.navigate(`${chatGptOriginUrl()}/`);
  const deadline = Date.now() + 50_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    await sleep(1200, signal);
    // 首屏 pending-home-input 仅是加载占位，账号加载失败时也会短暂出现。
    const state = await session.eval<{ challenge: boolean; hasEditor: boolean; accountError: boolean; unauthorized: boolean }>(`(() => {
      const visible = el => el.getClientRects().length && el.getBoundingClientRect().height > 10;
      const ed = [...document.querySelectorAll('.ProseMirror[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea:not(#pending-home-input)')]
        .find(el => !el.disabled && visible(el));
      const challengeForm = Boolean(document.querySelector('#challenge-form, form[action*="__cf_chl"], .cf-turnstile'));
      const challenge = /请稍候|just a moment/i.test(document.title) || location.href.includes('__cf_chl') || (challengeForm && !ed);
      const main = (document.querySelector("main")?.innerText || "").slice(0, 500);
      const accountError = !ed && /无法加载你的账[号户]|無法載入你的帳[號戶]|(?:unable to|couldn.t|failed to) load your account/i.test(main);
      const unauthorized = accountError && performance.getEntriesByType("resource").some(item =>
        item.responseStatus === 401 && item.name.startsWith(location.origin + "/backend-api/"));
      return { challenge, hasEditor: !!ed, accountError, unauthorized };
    })()`).catch(() => undefined);
    if (!state) continue;
    if (state.challenge) throw chatGptError(verificationMessage, 409, "CHATGPT_VERIFICATION_REQUIRED");
    if (state.accountError && !state.unauthorized) {
      throw chatGptError("ChatGPT 网页无法加载当前账户，请在设置中打开账号检查登录和网络。", 503, "CHATGPT_ACCOUNT_LOAD_FAILED");
    }
    if (!state.hasEditor && !state.unauthorized) continue;
    if (!state.unauthorized) {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) await sleep(2000, signal);
        const email = await session.eval<string | null>(`(async () => {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 8000);
          try {
            const r = await fetch('/api/auth/session', { credentials: 'include', signal: ctrl.signal });
            return (await r.json())?.user?.email || null;
          } finally { clearTimeout(t); }
        })()`, 20000).catch(() => null);
        if (!email) continue;
        if (row.identity?.email && row.identity.email.toLowerCase() !== email.toLowerCase()) {
          throw chatGptError("ChatGPT 当前登录账号与所选账号不一致，未发送生成任务。", 409, "CHATGPT_ACCOUNT_MISMATCH");
        }
        return;
      }
    }
    throw chatGptError("ChatGPT 网页登录已失效，请在「设置 → ChatGPT 账号」重新导入会话或打开登录窗口。", 401, "CHATGPT_LOGIN_EXPIRED");
  }
  throw chatGptError("ChatGPT 网页输入框加载超时，请检查代理网络后重试。", 504);
}

async function ensureNormalChatForImage(session: WebView2Session, signal?: AbortSignal): Promise<void> {
  // 官方临时聊天明确禁用图片生成工具，因此生图必须在普通新会话执行；
  // 会话结束后在 finally 中通过官方接口立即归档，不在历史记录中保留。
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    // ensureComposerReady 已打开首页。重复导航会重建编辑器，期间会挂载空的用户消息占位符。
    if (attempt > 0) {
      await session.navigate(`${chatGptOriginUrl()}/`).catch(() => undefined);
      await sleep(1500, signal);
    }
    const state = await session.eval<{ path: string; temp: boolean }>(`(() => {
      const closeBtn = [...document.querySelectorAll('button, [role="button"]')].find(b => {
        const label = (b.getAttribute('aria-label') || '').trim();
        return /关闭临时|退出临时|结束临时|close temporary|turn off temporary|exit temporary/i.test(label);
      });
      const mainText = ((document.querySelector('main') || {}).innerText || '').slice(0, 1500);
      const temp = Boolean(closeBtn && closeBtn.getClientRects().length)
        || /不会显示在你的历史记录|不會顯示在你的歷史|not appear in your history|won't appear in your history|won’t appear in your history/i.test(mainText);
      return { path: location.pathname || '', temp };
    })()`).catch(() => undefined);
    if (state && !state.temp && state.path === "/") return;
    if (state?.temp) {
      await session.eval(`(() => {
        const btn = [...document.querySelectorAll('button, [role="button"]')].find(b => {
          const label = (b.getAttribute('aria-label') || '').trim();
          return /关闭临时|退出临时|结束临时|close temporary|turn off temporary|exit temporary/i.test(label);
        });
        if (btn) { btn.click(); return true; }
        return false;
      })()`).catch(() => false);
      await sleep(1200, signal);
    }
  }
  throw chatGptError("无法确认 ChatGPT 已进入普通新会话，本次未发送。", 503);
}

async function attachReferenceFiles(session: WebView2Session, tempPaths: string[], signal?: AbortSignal) {
  const files = tempPaths.map(p => p.replace(/\//g, "\\"));
  const deadline = Date.now() + 45_000;
  await session.cdp("DOM.enable", {});
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    // 只重试页面探测。React 重新挂载上传入口时，之前的 nodeId 可能已失效。
    const chosen = await (async () => {
      const doc = await session.cdp<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
      const q = await session.cdp<{ nodeIds: number[] }>("DOM.querySelectorAll", {
        nodeId: doc.root.nodeId, selector: 'input[type="file"]:not([capture]):not(:disabled)',
      });
      const candidates: Array<{ nodeId: number; multiple: boolean; photos: boolean; image: boolean }> = [];
      for (const nodeId of q.nodeIds) {
        const attrs = await session.cdp<{ attributes: string[] }>("DOM.getAttributes", { nodeId }).catch(() => undefined);
        if (!attrs) continue;
        const map = new Map<string, string>();
        for (let i = 0; i < attrs.attributes.length; i += 2) map.set(attrs.attributes[i]!, attrs.attributes[i + 1] ?? "");
        const multiple = map.has("multiple");
        if (!multiple && files.length > 1) continue;
        const photos = /附加照片|添加照片|照片或视频|attach photos|add photos/i.test(map.get("aria-label") || "");
        const accept = map.get("accept") || "";
        const image = /image|[.](png|jpe?g|webp)/i.test(accept);
        if (photos || image || (multiple && !accept)) candidates.push({ nodeId, multiple, photos, image });
      }
      return candidates.find(c => c.multiple && c.photos) ?? candidates.find(c => c.multiple && c.image)
        ?? candidates.find(c => c.photos || c.image) ?? candidates[0];
    })().catch(() => undefined);
    if (chosen) {
      signal?.throwIfAborted();
      await session.cdp("DOM.setFileInputFiles", { nodeId: chosen.nodeId, files });
      return;
    }
    if (!session.alive) throw chatGptError("ChatGPT 上传窗口已关闭，未提交生成任务。", 503, "CHATGPT_WINDOW_CLOSED");
    await sleep(800, signal);
  }
  throw chatGptError("未找到 ChatGPT 图片上传入口，请检查账号和网页加载状态。", 502);
}

async function uploadReferenceImages(session: WebView2Session, row: ChatGptAccount, images: MediaInput[], signal?: AbortSignal) {
  const dir = ensureProfile(row.profile || "");
  const tempPaths: string[] = [];
  const references: References = { hashes: new Set(), fingerprints: [] };
  try {
    const stamp = Date.now();
    for (let i = 0; i < images.length; i++) {
      const prepared = await inputBytes(images[i]!, row.proxy, signal);
      if (!prepared.bytes.byteLength) throw chatGptError(`第 ${i + 1} 张参考图为空。`, 400);
      references.hashes.add(crypto.createHash("sha256").update(prepared.bytes).digest("hex"));
      const fingerprint = await imageFingerprint(prepared.bytes).catch(() => undefined);
      if (fingerprint) references.fingerprints.push(fingerprint);
      // 文件名前缀保持纯净（不要因中文/特殊字符被 ChatGPT 重命名导致 alt 前缀丢失）
      const path = join(dir, `satref-${stamp}-${i}.${extFromMime(prepared.mimeType).slice(1)}`);
      await writeFile(path, prepared.bytes);
      tempPaths.push(path);
    }

    await attachReferenceFiles(session, tempPaths, signal);

    const expectedCount = tempPaths.length;
    const thumbDeadline = Date.now() + 90_000;
    let stableTicks = 0;
    while (Date.now() < thumbDeadline) {
      signal?.throwIfAborted();
      await sleep(1200, signal);
      const st = await session.eval<{ count: number; processing: boolean; alerts: string[] }>(`(() => {
        const images = [...document.querySelectorAll('img[alt^="satref-${stamp}-"]')].filter(i => i.naturalWidth > 0);
        const indices = new Set(images.map(i => Number(i.alt.split('-')[2]?.split('.')[0]))
          .filter(index => Number.isInteger(index) && index >= 0 && index < ${expectedCount}));
        const visibleProgress = [...document.querySelectorAll('[role="progressbar"]')].filter(e => e.getClientRects().length > 0).length;
        const alerts = [...document.querySelectorAll('[role="alert"],[role="status"]')].filter(e => e.getClientRects().length > 0).map(e => (e.innerText || '').trim()).filter(Boolean);
        const busyText = alerts.some(t => /正在处理|上传中|正在上传|processing|uploading/i.test(t));
        return { count: indices.size, processing: visibleProgress > 0 || busyText, alerts };
      })()`).catch(() => ({ count: 0, processing: true, alerts: [] }));

      const limitAlert = st.alerts.find(t => /最多|上限|maximum|limit|too many/i.test(t) && /图|照片|文件|image|file|photo/i.test(t));
      if (limitAlert) throw chatGptError(`ChatGPT 参考图上传提示：${limitAlert}`, 400);

      if (st.count >= expectedCount && !st.processing) {
        stableTicks++;
        if (stableTicks >= 2) return references;
      } else {
        stableTicks = 0;
      }
    }
    throw chatGptError(`参考图上传未在 ChatGPT 输入框完成（预期 ${expectedCount} 张），请检查网络/代理后重试。`, 504);
  } finally {
    await Promise.allSettled(tempPaths.map(p => unlink(p)));
  }
}

async function fillAndSend(session: WebView2Session, text: string, hasImages: boolean, onSend: () => void, signal?: AbortSignal) {
  const norm = (s: string) => s.replace(/\s+/g, "");
  const tailProbe = norm(text).slice(-24);
  // 首页骨架也包含隐藏的 data-user-message-bubble。只把有内容的实际消息视为历史或发送回执。
  const userMessage = `[...document.querySelectorAll('main [data-accepted-prompt-id], main [data-user-message-bubble], main [data-message-author-role="user"]')]
    .some(el => !el.closest('form, [data-composer-body]') && !!(el.textContent || '').trim())`;
  const fresh = await session.eval<boolean>(`location.pathname === "/" && !(${userMessage})`);
  if (!fresh) throw chatGptError("ChatGPT 当前页面已有消息，未发送本次请求。", 409);

  for (let fillAttempt = 0; fillAttempt < 3; fillAttempt++) {
    const filled = await session.eval<string>(`(() => {
      const ed = document.querySelector('.ProseMirror[contenteditable="true"]')
        || [...document.querySelectorAll('[contenteditable="true"], textarea')].find(e => e.getClientRects().length);
      if (!ed) return '';
      ed.focus();
      if (ed.tagName === 'TEXTAREA') {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ed, '');
        ed.dispatchEvent(new Event('input', { bubbles: true }));
        setter.call(ed, ${JSON.stringify(text)});
        ed.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(ed);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('delete', false);
        document.execCommand('selectAll', false);
        document.execCommand('delete', false);
        document.execCommand('insertText', false, ${JSON.stringify(text)});
      }
      return ed.innerText || ed.value || '';
    })()`).catch(() => "");
    if (filled.trim() && (!tailProbe || norm(filled).endsWith(tailProbe) || norm(filled).includes(tailProbe))) break;
    await sleep(600, signal);
    if (fillAttempt === 2) throw chatGptError("未能将完整提示词填入 ChatGPT 输入框，请重试。", 502);
  }

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    await sleep(1000, signal);
    const btnInfo = await session.eval<{ ok: boolean; x: number; y: number }>(`(() => {
      const btn = document.querySelector('button[data-testid="send-button"]')
        || document.querySelector('#composer-submit-button')
        || [...document.querySelectorAll('button')].find(b => b.getClientRects().length && /^(发送|Send)$/i.test((b.getAttribute('aria-label') || '').trim()));
      if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true'
        && btn.dataset.testid !== 'stop-button' && !/停止|^stop/i.test(btn.getAttribute('aria-label') || '')) {
        const r = btn.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
      return { ok: false, x: 0, y: 0 };
    })()`).catch(() => ({ ok: false, x: 0, y: 0 }));

    if (btnInfo.ok) {
      // 优先真实 CDP 鼠标点击发送按钮，保证 React pointer/mouse 链路触发
      await session.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: btnInfo.x, y: btnInfo.y }).catch(() => undefined);
      signal?.throwIfAborted();
      onSend();
      await session.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: btnInfo.x, y: btnInfo.y, button: "left", clickCount: 1 }).catch(() => undefined);
      await session.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: btnInfo.x, y: btnInfo.y, button: "left", clickCount: 1 }).catch(() => undefined);

      // 发送按钮可能已经变成“停止”。等待本轮回执，不能再点击或补发 Enter。
      const confirmDeadline = Date.now() + 30_000;
      while (Date.now() < confirmDeadline) {
        await sleep(800, signal);
        const confirmed = await session.eval<boolean>(`Boolean(
          ${userMessage} || /^\\/c\\/[0-9a-f-]{20,}/i.test(location.pathname)
        )`).catch(() => false);
        if (confirmed) return;
      }
      throw chatGptError("未能确认 ChatGPT 是否已接收请求，请检查该账号的会话。本次不会自动重发。", 504, "CHATGPT_RESULT_UNAVAILABLE");
    }
  }
  throw chatGptError(hasImages ? "参考图上传未完成或发送按钮不可用，请检查网络后重试。" : "ChatGPT 发送按钮不可用，请稍后重试。", 504);
}

function parseResetHint(text: string): { until?: number; kindHint?: "fiveHours" | "week" | "rateLimit" } {
  const now = Date.now();
  const daysMatch = /(\d+)\s*(?:天|days?)/i.exec(text);
  if (daysMatch) return { until: now + Number(daysMatch[1]) * 24 * 3600 * 1000 + 60_000, kindHint: "week" };
  const hoursMatch = /(\d+)\s*(?:小时|hours?)/i.exec(text);
  if (hoursMatch) return { until: now + Number(hoursMatch[1]) * 3600 * 1000 + 60_000, kindHint: "fiveHours" };
  const clockMatch = /(\d{1,2})[:：](\d{2})\s*(?:后|之后|左右|后重试)/.exec(text);
  if (clockMatch) {
    const target = new Date(now);
    target.setHours(Number(clockMatch[1]), Number(clockMatch[2]), 30, 0);
    if (target.getTime() <= now + 60_000) target.setDate(target.getDate() + 1);
    return { until: target.getTime(), kindHint: "fiveHours" };
  }
  return {};
}

async function fetchImageAsset(session: WebView2Session, src: string, references?: References): Promise<ChatGptMediaAsset | undefined> {
  const result = await session.eval<{ b64?: string; mimeType?: string } | null>(`(async () => {
    const src = ${JSON.stringify(src)};
    const toB64 = (b) => new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result).split(',')[1] || '');
      fr.onerror = () => rej(fr.error || new Error('read failed'));
      fr.readAsDataURL(b);
    });
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      try {
        const r = await fetch(src, { credentials: 'include', signal: ctrl.signal });
        if (r.ok) {
          const b = await r.blob();
          if (b.size > 10000 && (b.type || '').startsWith('image/')) {
            const b64 = await toB64(b);
            if (b64) return { b64, mimeType: b.type || 'image/png' };
          }
        }
      } finally { clearTimeout(timer); }
    } catch (e) {}
    const target = [...document.querySelectorAll('img')].find(i => (i.currentSrc || i.src) === src);
    if (target && (target.naturalWidth || target.width) >= 128) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = target.naturalWidth || target.width || 1024;
        canvas.height = target.naturalHeight || target.height || 1024;
        canvas.getContext('2d').drawImage(target, 0, 0);
        return { b64: canvas.toDataURL('image/png').split(',')[1], mimeType: 'image/png' };
      } catch (e) {}
    }
    return null;
  })()`, 30000).catch(() => null);
  if (result?.b64) return verifiedImage(Buffer.from(result.b64, "base64"), references);
}

async function verifiedImage(bytes: Buffer, references?: References): Promise<ChatGptMediaAsset | undefined> {
  const sniffed = sniffRasterImage(bytes);
  if (!sniffed.ok || !sniffed.mimeType || bytes.length < 8000) return;
  // ChatGPT 会将上传的 PNG 转为 WebP，同一张参考图在页面上的字节和文件名都可能已变化。
  if (references) {
    if (references.hashes.has(crypto.createHash("sha256").update(bytes).digest("hex"))) return;
    const fingerprint = await imageFingerprint(bytes).catch(() => undefined);
    if (fingerprint && references.fingerprints.some(ref => nearlySameImage(fingerprint, ref))) return;
  }
  return { mediaType: "image", type: "base64", data: bytes.toString("base64"), mimeType: sniffed.mimeType };
}

type ConversationNode = {
  parent?: string;
  message?: {
    author?: { role?: string };
    status?: string;
    content?: { parts?: Array<string | {
      asset_pointer?: string;
      metadata?: { generation?: { gen_id?: string }; dalle?: { gen_id?: string } };
    }> };
  };
};

// 画廊延迟挂载或 blob 失效时，只读当前会话的当前分支，遇到用户消息即停止向前查找。
async function recoverTurnImage(row: ChatGptAccount, conversationId: string, references?: References, signal?: AbortSignal) {
  const { row: current, accessToken } = await ensureAccessToken(row.id);
  const options = { headers: headersForAccount({ ...current, accessToken }), proxy: current.proxy, signal, timeoutMs: 10_000, redirect: "error" as const };
  const base = chatGptOriginUrl() + "/backend-api/";
  const response = await apiFetch(base + "conversation/" + conversationId, options);
  if (!response.ok) return;
  const data = await response.json() as { current_node?: string; mapping?: Record<string, ConversationNode> };
  const seen = new Set<string>();
  let key = data.current_node;
  while (key && !seen.has(key)) {
    seen.add(key);
    const node: ConversationNode | undefined = data.mapping?.[key];
    key = node?.parent;
    const message = node?.message;
    const role = message?.author?.role;
    if (role === "user") break;
    if ((role !== "tool" && role !== "assistant") || message?.status !== "finished_successfully") continue;
    for (const part of message.content?.parts ?? []) {
      if (typeof part !== "object" || !(part?.metadata?.generation?.gen_id || part?.metadata?.dalle?.gen_id)) continue;
      const file = /^(?:sediment|file-service):\/\/(file[_-][a-z0-9_-]+)$/i.exec(part.asset_pointer || "")?.[1];
      if (!file) continue;
      const info = await apiFetch(base + "files/" + file + "/download?conversation_id=" + conversationId, options);
      if (!info.ok) continue;
      const { download_url: url } = await info.json() as { download_url?: string };
      // 账号凭据只发给同源原图端点，不跟随重定向。
      if (!url || new URL(url).origin !== chatGptOriginUrl() || new URL(url).pathname !== "/backend-api/estuary/content") continue;
      const result = await apiFetch(url, { ...options, timeoutMs: 20_000 });
      if (!result.ok) continue;
      const asset = await verifiedImage(Buffer.from(await result.arrayBuffer()), references);
      if (asset) return asset;
    }
  }
}

function throwQuotaLimit(text: string): never {
  const clean = matchQuotaNoticeText(text, true) || text;
  const hint = parseResetHint(text);
  const error: QuotaErrorDetail = chatGptError(clean, 429, "CHATGPT_QUOTA_LIMIT") as QuotaErrorDetail;
  error.gptText = clean;
  error.until = hint.until;
  error.kindHint = hint.kindHint;
  throw error;
}

// 图片附件和生成图都是 blob，且在同一 turn 内。附件是用户气泡的兄弟节点，不能靠排除气泡或 URL 判断来源。
const turnProbe = String.raw`(() => {
  const main = document.querySelector('main') || document.body;
  const scope = [...main.querySelectorAll('[data-virtualized-turn], [data-turn-key], [data-testid^="conversation-turn-"]')].at(-1) || main;
  const state = (scope.closest('[data-talvt-turn-state]') || scope.querySelector('[data-talvt-turn-state]'))?.getAttribute('data-talvt-turn-state');
  const completed = /^(complete|completed|done|idle|error|failed|cancelled|canceled)$/i.test(state || '');
  const visible = e => e.getClientRects().length > 0;
  const read = e => (e.innerText || e.textContent || '').trim();
  const notices = [...document.querySelectorAll('[role="alert"], [role="dialog"], [data-testid*="toast" i], .toast')]
    .filter(visible).map(read).filter(t => t && t.length < 1000).slice(0, 10);
  const excluded = '[data-accepted-prompt-id], [data-user-message-bubble], [data-conversation-role="user"], [data-message-author-role="user"], [data-composer-body], [data-composer-attachments], form, header, nav, aside';
  const assistant = '[data-chatgpt-assistant-response], [data-turn-response="answer"], [data-message-author-role="assistant"], [data-conversation-role="assistant"]:not(h4):not(.sr-only)';
  const gallery = '[data-testid="generated-image-gallery"], [data-testid="generated-image-preview"], [class*="generated-image-preview"]';
  const output = [...scope.querySelectorAll(assistant + ', [data-response-body]')].filter(e => !e.closest(excluded));
  const text = output.filter(e => !output.some(parent => parent !== e && parent.contains(e))).map(e => {
    const clone = e.cloneNode(true);
    clone.querySelectorAll(excluded + ', ' + gallery + ', button, [role="button"], .sr-only, [aria-hidden="true"], svg, style, script').forEach(n => n.remove());
    return read(clone);
  }).join('\n').replace(/^\s*ChatGPT\s*(?:说|said)?\s*[:：]?\s*$/gim, '').trim().slice(0, 1800);
  const hasGallery = [...scope.querySelectorAll(gallery)].some(e => !e.closest(excluded));
  const sources = [...scope.querySelectorAll('img')].filter(img => {
    if (img.closest(excluded) || /satref-|avatar|头像/i.test(img.alt || '')) return false;
    const src = img.currentSrc || img.src || '';
    if (!img.complete || Math.min(img.naturalWidth, img.naturalHeight) < 128 || !/^(blob:|https:)/i.test(src)) return false;
    return img.closest(gallery) || /已生成图像|生成的图片|generated image|image generated/i.test(img.alt || '')
      || (img.closest(assistant) && /^(blob:|https:\/\/chatgpt\.com\/backend-api\/(?:estuary|files)\/)/i.test(src));
  }).map(img => img.currentSrc || img.src);
  const stop = [...document.querySelectorAll('button')].some(b => visible(b) &&
    (b.dataset.testid === 'stop-button' || /^(停止|Stop generating|Stop streaming|Stop$)/i.test(b.getAttribute('aria-label') || '')));
  const progress = [...scope.querySelectorAll('[role="progressbar"], [aria-busy="true"]')].some(e => visible(e) && !e.closest(excluded));
  const busy = !completed && (stop || progress || !!state || /正在勾勒|正在生成初稿|正在绘制|布置场景|正在创建图像|正在生成图像|Creating image|Sketching|Generating image/i.test(text.slice(-200)));
  const error = [...scope.querySelectorAll('[class*="error" i], [data-testid*="error" i]')].filter(e => visible(e) && !e.closest(excluded))
    .map(read).find(t => t && t.length < 500) || '';
  const challenge = /请稍候|just a moment/i.test(document.title) || location.href.includes('__cf_chl');
  const id = location.pathname.match(/^\/c\/([0-9a-f-]{20,})/i)?.[1] || '';
  return { id, challenge, busy, completed, notices, text, error, hasGallery, sources: [...new Set(sources)] };
})()`;

type TurnState = {
  id: string;
  challenge: boolean;
  busy: boolean;
  completed: boolean;
  notices: string[];
  text: string;
  error: string;
  hasGallery: boolean;
  sources: string[];
};

async function waitForGeneratedTurn(
  session: WebView2Session,
  row: ChatGptAccount,
  signal: AbortSignal | undefined,
  onProgress: GenerateOptions["onProgress"],
  turn: { id: string },
  references?: References,
): Promise<ChatGptMediaAsset> {
  let text = "";
  let settledAt = Date.now();
  let lastRecovery = 0;
  let lastChange = settledAt;
  let previousState = "";
  let lastReport = 0;
  let consecutiveEvalFails = 0;

  for (;;) {
    await sleep(2000, signal);
    const state = await session.eval<TurnState>(turnProbe, 20000).catch(() => undefined);
    if (!state) {
      if (!session.alive || ++consecutiveEvalFails >= 3) {
        if (turn.id) {
          const asset = await recoverTurnImage(row, turn.id, references, signal).catch(() => undefined);
          if (asset) return asset;
        }
        throw chatGptError("ChatGPT 网页会话无响应，请在原会话中查看结果。", 504, "CHATGPT_SESSION_UNRESPONSIVE");
      }
      continue;
    }
    consecutiveEvalFails = 0;
    if (state.challenge) throw chatGptError(verificationMessage, 409, "CHATGPT_VERIFICATION_REQUIRED");
    if (turn.id && state.id && turn.id !== state.id) {
      throw chatGptError("ChatGPT 页面切换了会话，已停止取图。", 409, "CHATGPT_RESULT_UNAVAILABLE");
    }
    if (state.id) turn.id = state.id;

    const hasImage = state.hasGallery || state.sources.length > 0;
    const reply = state.text || state.error || state.notices.find(isPolicyRefusalText) || "";
    const now = Date.now();
    // 网页可能长期残留停止按钮或加载标记。按本轮的实际变化计算停滞时长，不让重复探测刷新计时。
    const progress = JSON.stringify([turn.id, state.busy, state.completed, state.hasGallery, state.sources.length, reply]);
    if (progress !== previousState) {
      previousState = progress;
      lastChange = now;
    }
    if (state.busy || reply !== text) settledAt = now;
    if (reply !== text || now - lastReport >= 12_000) {
      text = reply;
      lastReport = now;
      onProgress?.({
        stage: "generating",
        percent: hasImage ? 70 : 30,
        message: hasImage ? "正在读取 ChatGPT 本轮生成的图片…" : "ChatGPT 正在生成图片…",
        replyText: text,
      });
    }

    if (!state.busy) {
      for (const src of state.sources) {
        const asset = await fetchImageAsset(session, src, references);
        if (asset) return asset;
      }
    }

    if (!hasImage && !state.busy) {
      for (const notice of state.notices) {
        const limit = matchQuotaNoticeText(notice, true);
        if (limit) throwQuotaLimit(limit);
      }
      const limit = matchQuotaNoticeText(text, false);
      if (limit) throwQuotaLimit(limit);
    }

    // 文字或“已完成”可能先于图片出现。只回查同一会话，绝不因稳定的文字、加载中的画廊或下载失败而补发。
    const idleMs = now - settledAt;
    if (turn.id && (idleMs >= 10_000 || state.completed || (state.busy && now - lastRecovery >= 45_000))
      && now - lastRecovery >= 15_000) {
      lastRecovery = now;
      const asset = await recoverTurnImage(row, turn.id, references, signal).catch(() => undefined);
      if (asset) return asset;
    }
    if (!state.busy && !hasImage && text && idleMs >= (isPolicyRefusalText(text) ? 6000 : 45_000)) {
      const code = isPolicyRefusalText(text) ? "CHATGPT_REFUSAL" : "CHATGPT_TEXT_ONLY";
      throw Object.assign(chatGptError(text, 422, code), { replyText: text });
    }
    if (idleMs >= 90_000 || now - lastChange >= 10 * 60_000) {
      throw chatGptError("未能取回 ChatGPT 本轮生成的图片，请在原会话中查看。为避免重复生成，未自动重新提交。", 504, "CHATGPT_RESULT_UNAVAILABLE");
    }
  }
}

function shortAccountName(row: ChatGptAccount) {
  return row.identity?.email || row.identity?.name || row.label || "ChatGPT 账号";
}

export async function showChatGptTaskAccount(accountId: string, checkCurrent: () => void) {
  checkCurrent();
  const existing = getOpenSession(account(accountId));
  if (existing) return existing.show(true);
  await withAccountLock(accountId, async () => {
    checkCurrent();
    const row = account(accountId);
    const active = getOpenSession(row);
    if (active) return active.show(true);
    const session = await getAccountSession(row, { headless: true, injectCookie: true });
    try {
      checkCurrent();
      await session.navigate(chatGptOriginUrl() + "/");
      checkCurrent();
      await session.show(true);
    } catch (cause) {
      if (getOpenSession(row) === session) await closeBrowser(row);
      throw cause;
    }
  });
}

async function runSingleAccountAttempt(
  accountId: string,
  trimmedPrompt: string,
  images: MediaInput[],
  ratio: string | undefined,
  onSend: () => void,
  signal?: AbortSignal,
  onProgress?: (progress: ProgressEvent) => void,
): Promise<ChatGptMediaAsset[]> {
  return withAccountLock(accountId, async () => {
    const row = account(accountId);
    if (isFreePlan(row.identity?.planKind, row.identity?.plan) && isFreeQuotaExhausted(row.quota)) {
      const quotaError: QuotaErrorDetail = chatGptError("免费版 4 张额度已用完", 429, "CHATGPT_QUOTA_LIMIT") as QuotaErrorDetail;
      quotaError.gptText = "免费版 24 小时 4 张额度已用完";
      throw quotaError;
    }

    onProgress?.({ stage: "preparing", percent: 10, message: `正在后台连接 ChatGPT 账号（${shortAccountName(row)}）…` });
    const connecting = getAccountSession(row, { headless: true, injectCookie: true });
    // 当前 WebView2 已持有正确的账号和会话，不能走设置页的重新导航流程。
    let viewing = false;
    const unbind = bindTaskAccount(signal, row.id, async checkCurrent => {
      const connected = await connecting;
      checkCurrent();
      viewing = true;
      return connected.show(true);
    });
    const session = await connecting.catch(error => { unbind(); throw error; });
    const turn = { id: "" };
    let retrieved = false;
    let poisonedSession = false;
    try {
      await ensureComposerReady(session, account(accountId), signal);
      onProgress?.({ stage: "preparing", percent: 11, message: "正在准备 ChatGPT 后台隐藏会话（完成后自动归档，不保留历史）…" });
      await ensureNormalChatForImage(session, signal);
      onProgress?.({ stage: "preparing", percent: 12, message: "已进入 ChatGPT 后台静默会话，生成完成后将自动归档会话记录…" });
      const currentRow = account(accountId);
      const hasImages = images.length > 0;
      let references: References | undefined;
      if (hasImages) {
        onProgress?.({ stage: "submitting", percent: 15, message: `正在向 ChatGPT 上传 ${images.length} 张参考图…` });
        references = await uploadReferenceImages(session, currentRow, images, signal);
      }

      const cleanPrompt = hasImages
        ? trimmedPrompt.replace(/\{\{\s*ref\s*(\d+)\s*\}\}/gi, "reference image $1")
        : trimmedPrompt;
      const ratioHint = ratio && ratio !== "auto" && /^\d+:\d+$/.test(ratio) ? `Aspect ratio: ${ratio}. ` : "";
      const rawText = hasImages
        ? `${ratioHint}${cleanPrompt}\nPlease generate and output the final image directly based on the reference images above.`
        : `${ratioHint}Please generate an image: ${cleanPrompt}`;
      const text = await ensureEnglishPrompt(rawText, signal);

      onProgress?.({ stage: "submitting", percent: 20, message: "正在向 ChatGPT 提交生成请求…" });
      await fillAndSend(session, text, hasImages, onSend, signal);
      onProgress?.({ stage: "generating", percent: 25, message: "ChatGPT 已接收请求，正在生成图片…" });
      const asset = await waitForGeneratedTurn(session, currentRow, signal, onProgress, turn, references);
      signal?.throwIfAborted();
      retrieved = true;
      onProgress?.({ stage: "downloading", percent: 92, message: "已取回 ChatGPT 生成图片…", replyText: "" });
      const latestCookie = await session.getCookieHeader().catch(() => "");
      if (latestCookie) saveAccount({ ...account(row.id), cookie: latestCookie });
      await recordImageGenerated(row.id, 1).catch(() => undefined);
      onProgress?.({ stage: "saving", percent: 98, message: "正在整理图片文件并保存…", replyText: "" });
      return [asset];
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "CHATGPT_SESSION_UNRESPONSIVE" || code === "CHATGPT_WINDOW_CLOSED") poisonedSession = true;
      if (code === "CHATGPT_LOGIN_EXPIRED") {
        saveAccount({ ...account(row.id), health: "expired", message: (error as Error).message });
      }
      throw error;
    } finally {
      unbind();
      if (viewing) await session.hide();
      if (poisonedSession || !session.alive) await closeBrowser(row).catch(() => undefined);
      // 尚未取回成图时保留原会话，方便用户核对平台结果。
      if (retrieved && turn.id) {
        try {
          const { row: current, accessToken } = await ensureAccessToken(row.id);
          await apiFetch(chatGptOriginUrl() + "/backend-api/conversation/" + turn.id, {
            method: "PATCH",
            headers: headersForAccount({ ...current, accessToken }, { "Content-Type": "application/json" }),
            proxy: current.proxy,
            body: JSON.stringify({ is_archived: true }),
            timeoutMs: 8000,
          });
        } catch { /* 归档失败不影响已取回的生成结果 */ }
      }
    }
  }, signal);
}

export async function generateImage(
  id: string | undefined,
  prompt: string,
  images?: MediaInput[],
  ratio?: string,
  options?: GenerateOptions,
): Promise<ChatGptMediaAsset[]> {
  const trimmedPrompt = prompt.trim();
  if (!trimmedPrompt) throw chatGptError("请输入图片提示词。", 400);
  const allImages = images ?? [];
  if (allImages.length > 10) throw chatGptError("ChatGPT 最多支持 10 张参考图。", 400);
  const { signal, onProgress } = options ?? {};
  signal?.throwIfAborted();

  const preferredId = id?.trim() || undefined;
  const triedIds = new Set<string>();
  let lastError: unknown;
  for (;;) {
    signal?.throwIfAborted();
    const pool = getPoolCandidates(preferredId);
    const nextAccount = pool.available.find(row => !triedIds.has(row.id));
    if (!nextAccount) {
      if (lastError) throw lastError;
      if (pool.cooling.length) throw chatGptError("ChatGPT 账号均处于额度冷却期，请在额度恢复后重试。", 429, "CHATGPT_ALL_LIMIT");
      throw chatGptError("暂无可用账号：请在「设置 → ChatGPT 账号」中登录并启用至少一个账号。", 404, "CHATGPT_NO_ACCOUNT");
    }

    triedIds.add(nextAccount.id);
    bindTaskAccount(signal, nextAccount.id);
    let attemptedSend = false;
    try {
      return await runSingleAccountAttempt(nextAccount.id, trimmedPrompt, allImages, ratio, () => { attemptedSend = true; }, signal, onProgress);
    } catch (error) {
      if (signal?.aborted || (error as { name?: string })?.name === "AbortError") throw error;
      const info = error as QuotaErrorDetail;
      if (info?.code === "CHATGPT_QUOTA_LIMIT") {
        markAccountQuotaCooldown(nextAccount.id, {
          until: info.until,
          text: info.gptText || info.message,
          kindHint: info.kindHint,
        });
      }
      // 只在尝试发送前切换账号。每个可用账号最多尝试一次。
      if (attemptedSend) throw error;
      lastError = error;
    }
  }
}

export const generate = generateImage;
