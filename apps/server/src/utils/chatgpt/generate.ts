import crypto from "node:crypto";
import { join } from "node:path";
import { unlink, writeFile } from "@super-agent-tv/file";
import { account, ensureProfile, saveAccount, type ChatGptAccount } from "./accountStore";
import { apiFetch, ensureAccessToken } from "./apiClient";
import { chatGptError, closeBrowser, getAccountSession, withAccountLock, type WebView2Session } from "./browser";
import { isFreePlan, isFreeQuotaExhausted, matchQuotaNoticeText } from "./quota";
import { getPoolCandidates, markAccountQuotaCooldown } from "./pool";
import { recordImageGenerated } from "./engine";
import { ensureEnglishPrompt } from "@/utils/media/promptEnglish";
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

// 生图等待不设时长上限：直到拿到图片、平台明确回复纯文字（模式 A 分类处理）或用户主动取消。
// 纯文字稳定判定窗口：非忙碌且文本连续 5 秒不变即视为本轮已完结的纯文字回复。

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

async function inputBytes(input: MediaInput, proxy?: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
  if (input.type === "binary") return { bytes: input.data, mimeType: input.mimeType || "image/png" };
  if (input.type === "base64") {
    const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(input.data);
    const content = (match?.[2] ?? input.data).replace(/\s/g, "");
    return { bytes: new Uint8Array(Buffer.from(content, "base64")), mimeType: match?.[1] || input.mimeType || "image/png" };
  }
  const response = await apiFetch(input.url, { proxy, timeoutMs: 60000 });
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
    const state = await session.eval<{ title: string; challenge: boolean; hasEditor: boolean }>(`(() => {
      const title = document.title || '';
      const ed = document.querySelector('.ProseMirror[contenteditable="true"]')
        || [...document.querySelectorAll('[contenteditable="true"], textarea')].find(e => e.getClientRects().length && (e.getBoundingClientRect().height || 0) > 10);
      const challengeForm = Boolean(document.querySelector('#challenge-form, form[action*="__cf_chl"], .cf-turnstile'));
      const challenge = /请稍候|just a moment/i.test(title) || location.href.includes('__cf_chl') || (challengeForm && !ed);
      return { title, challenge, hasEditor: Boolean(ed) };
    })()`).catch(() => undefined);
    if (!state) continue;
    if (state.challenge) {
      throw chatGptError(verificationMessage, 409, "CHATGPT_VERIFICATION_REQUIRED");
    }
    if (state.hasEditor) {
      const email = await session.eval<string | null>(`(async () => {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 8000);
          try {
            const r = await fetch('/api/auth/session', { credentials: 'include', signal: ctrl.signal });
            const j = await r.json();
            return (j && j.user && j.user.email) || null;
          } finally { clearTimeout(t); }
        } catch (e) { return null; }
      })()`, 20000).catch(() => null);
      if (email) return;
      await sleep(2000, signal);
      const retryEmail = await session.eval<string | null>(`(async () => {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 8000);
          try {
            const r = await fetch('/api/auth/session', { credentials: 'include', signal: ctrl.signal });
            const j = await r.json();
            return (j && j.user && j.user.email) || null;
          } finally { clearTimeout(t); }
        } catch (e) { return null; }
      })()`, 20000).catch(() => null);
      if (retryEmail) return;
      throw chatGptError("ChatGPT 网页登录已失效，请在「设置 → ChatGPT 账号」重新导入会话或打开登录窗口。", 401, "CHATGPT_LOGIN_EXPIRED");
    }
  }
  throw chatGptError("ChatGPT 网页输入框加载超时，请检查代理网络后重试。", 504);
}

async function ensureNormalChatForImage(session: WebView2Session, signal?: AbortSignal): Promise<void> {
  // 官方临时聊天明确禁用图片生成工具，因此生图必须在普通新会话执行；
  // 会话结束后在 finally 中通过官方接口立即归档，不在历史记录中保留。
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    await session.navigate(`${chatGptOriginUrl()}/`).catch(() => undefined);
    await sleep(1500, signal);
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
    if (state && !state.temp && !/\/c\/[0-9a-f-]{20,}/i.test(state.path)) return;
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
  await session.navigate(`${chatGptOriginUrl()}/`).catch(() => undefined);
  await sleep(1500, signal);
}

async function attachReferenceFiles(session: WebView2Session, row: ChatGptAccount, images: MediaInput[], tempPaths: string[]) {
  await session.cdp("DOM.enable", {}).catch(() => undefined);
  const winPaths = tempPaths.map(p => p.replace(/\//g, "\\"));

  // ChatGPT 首页挂载了 4 个隐藏 file input，其中 _r_x_「拍照」带 capture 且 multiple=false
  // 只会接收 1 张图；必须选 aria-label 为「附加照片或视频」/「添加照片」或 accept 含 image 的 multiple 输入框。
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const doc = await session.cdp<{ root?: { nodeId?: number } }>("DOM.getDocument", { depth: -1, pierce: true });
      const rootNodeId = doc.root?.nodeId;
      if (rootNodeId) {
        const q = await session.cdp<{ nodeIds?: number[] }>("DOM.querySelectorAll", { nodeId: rootNodeId, selector: 'input[type="file"]' });
        const candidates: Array<{ nodeId: number; accept: string; multiple: boolean; capture: boolean; aria: string }> = [];
        for (const nodeId of q.nodeIds ?? []) {
          const attrs = await session.cdp<{ attributes?: string[] }>("DOM.getAttributes", { nodeId });
          const map: Record<string, string> = {};
          const list = attrs.attributes ?? [];
          for (let i = 0; i < list.length; i += 2) map[list[i]!] = list[i + 1] ?? "";
          candidates.push({
            nodeId,
            accept: map.accept || "",
            multiple: "multiple" in map,
            capture: "capture" in map,
            aria: map["aria-label"] || "",
          });
        }
        const chosen =
          candidates.find(c => c.multiple && !c.capture && /附加照片|添加照片|照片或视频/i.test(c.aria))
          || candidates.find(c => c.multiple && !c.capture && c.accept.includes("image"))
          || candidates.find(c => c.multiple && !c.capture);
        if (chosen) {
          await session.cdp("DOM.setFileInputFiles", { nodeId: chosen.nodeId, files: winPaths });
          return;
        }
      }
    } catch { /* 重试等待 React 挂载 file input */ }
    await sleep(800);
  }

  // 兜底：通过 DataTransfer 派发 change 事件
  const payloads: Array<{ name: string; type: string; b64: string }> = [];
  for (let i = 0; i < images.length; i++) {
    const prepared = await inputBytes(images[i]!, row.proxy);
    payloads.push({ name: tempPaths[i]?.split(/[\\/]/).pop() || `satref-${i}.png`, type: prepared.mimeType, b64: Buffer.from(prepared.bytes).toString("base64") });
  }
  const ok = await session.eval<boolean>(`(() => {
    const dt = new DataTransfer();
    for (const item of ${JSON.stringify(payloads)}) {
      const bin = atob(item.b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      dt.items.add(new File([arr], item.name, { type: item.type }));
    }
    const inputs = [...document.querySelectorAll('input[type="file"]')];
    const input = inputs.find(i => i.multiple && !i.hasAttribute('capture') && (i.accept || '').includes('image'))
      || inputs.find(i => i.multiple && !i.hasAttribute('capture'));
    if (input) {
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    return false;
  })()`).catch(() => false);
  if (!ok) throw chatGptError("未找到 ChatGPT 图片上传入口，请稍后重试。", 502);
}

async function uploadReferenceImages(session: WebView2Session, row: ChatGptAccount, images: MediaInput[], signal?: AbortSignal) {
  const dir = ensureProfile(row.profile || "");
  const tempPaths: string[] = [];
  try {
    const stamp = Date.now();
    for (let i = 0; i < images.length; i++) {
      const prepared = await inputBytes(images[i]!, row.proxy);
      if (!prepared.bytes.byteLength) throw chatGptError(`第 ${i + 1} 张参考图为空。`, 400);
      // 文件名前缀保持纯净（不要因中文/特殊字符被 ChatGPT 重命名导致 alt 前缀丢失）
      const path = join(dir, `satref-${stamp}-${i}.${extFromMime(prepared.mimeType).slice(1)}`);
      await writeFile(path, prepared.bytes);
      tempPaths.push(path);
    }

    await attachReferenceFiles(session, row, images, tempPaths);

    const expectedCount = tempPaths.length;
    const startedAt = Date.now();
    const thumbDeadline = startedAt + 90_000;
    let stableTicks = 0;
    let retried = false;
    while (Date.now() < thumbDeadline) {
      signal?.throwIfAborted();
      await sleep(1200, signal);
      const st = await session.eval<{ count: number; processing: boolean; alerts: string[] }>(`(() => {
        const imgs = [...document.querySelectorAll('img')].filter(i => (i.alt || '').startsWith('satref-') && (i.naturalWidth || 0) > 0);
        const visibleProgress = [...document.querySelectorAll('[role="progressbar"]')].filter(e => e.getClientRects().length > 0).length;
        const alerts = [...document.querySelectorAll('[role="alert"],[role="status"]')].filter(e => e.getClientRects().length > 0).map(e => (e.innerText || '').trim()).filter(Boolean);
        const busyText = alerts.some(t => /正在处理|上传中|正在上传|processing|uploading/i.test(t));
        return { count: imgs.length, processing: visibleProgress > 0 || busyText, alerts };
      })()`).catch(() => ({ count: 0, processing: true, alerts: [] }));

      const limitAlert = st.alerts.find(t => /最多|上限|maximum|limit|too many/i.test(t) && /图|照片|文件|image|file|photo/i.test(t));
      if (limitAlert) throw chatGptError(`ChatGPT 参考图上传提示：${limitAlert}`, 400);

      if (st.count >= expectedCount && !st.processing) {
        stableTicks++;
        if (stableTicks >= 2) return;
      } else {
        stableTicks = 0;
      }

      if (!retried && st.count === 0 && Date.now() - startedAt > 25_000) {
        retried = true;
        await attachReferenceFiles(session, row, images, tempPaths).catch(() => undefined);
      }
    }
    throw chatGptError(`参考图上传未在 ChatGPT 输入框完成（预期 ${expectedCount} 张），请检查网络/代理后重试。`, 504);
  } finally {
    await Promise.allSettled(tempPaths.map(p => unlink(p)));
  }
}

async function fillAndSend(session: WebView2Session, text: string, hasImages: boolean, signal?: AbortSignal): Promise<{ baselineAssistantRaw: string }> {
  const norm = (s: string) => s.replace(/\s+/g, "");
  const tailProbe = norm(text).slice(-24);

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

  const before = await session.eval<{ href: string; userCount: number; assistantRaw: string }>(`(() => {
    const roles = [...document.querySelectorAll('[data-conversation-role="assistant"], [data-message-author-role="assistant"]')]
      .filter(el => !el.querySelector('[data-conversation-role="assistant"], [data-message-author-role="assistant"]'));
    return {
      href: location.href,
      userCount: document.querySelectorAll('[data-conversation-role="user"], [data-message-author-role="user"]').length,
      assistantRaw: roles.length ? (roles[roles.length - 1].innerText || '') : '',
    };
  })()`).catch(() => ({ href: "", userCount: 0, assistantRaw: "" }));

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    await sleep(1000, signal);
    const btnInfo = await session.eval<{ ok: boolean; x: number; y: number }>(`(() => {
      const btn = document.querySelector('button[data-testid="send-button"]')
        || document.querySelector('#composer-submit-button')
        || [...document.querySelectorAll('button')].find(b => b.getClientRects().length && /^(发送|Send)$/i.test((b.getAttribute('aria-label') || '').trim()));
      if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
        const r = btn.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
      return { ok: false, x: 0, y: 0 };
    })()`).catch(() => ({ ok: false, x: 0, y: 0 }));

    if (btnInfo.ok) {
      // 优先真实 CDP 鼠标点击发送按钮，保证 React pointer/mouse 链路触发
      await session.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: btnInfo.x, y: btnInfo.y }).catch(() => undefined);
      await session.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: btnInfo.x, y: btnInfo.y, button: "left", clickCount: 1 }).catch(() => undefined);
      await session.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: btnInfo.x, y: btnInfo.y, button: "left", clickCount: 1 }).catch(() => undefined);

      const confirmDeadline = Date.now() + 10_000;
      let attempts = 0;
      while (Date.now() < confirmDeadline) {
        await sleep(800, signal);
        attempts++;
        const confirmed = await session.eval<boolean>(`(() => {
          const ed = document.querySelector('.ProseMirror[contenteditable="true"]');
          const edText = ((ed && ed.innerText) || '').replace(/\\s+/g, '');
          const mainText = ((document.querySelector('main') || document.body).innerText || '').replace(/\\s+/g, '');
          const userCount = document.querySelectorAll('[data-conversation-role="user"], [data-message-author-role="user"]').length;
          const promptInChat = ${JSON.stringify(tailProbe)} ? mainText.includes(${JSON.stringify(tailProbe)}) : false;
          return (location.href !== ${JSON.stringify(before.href)} && promptInChat)
            || (userCount > ${before.userCount} && promptInChat)
            || (edText.length === 0 && promptInChat);
        })()`).catch(() => false);
        if (confirmed) return { baselineAssistantRaw: before.assistantRaw || "" };
        if (attempts === 5) {
          // 合成 click 兜底
          await session.eval(`(() => {
            const btn = document.querySelector('button[data-testid="send-button"]') || document.querySelector('#composer-submit-button') || [...document.querySelectorAll('button')].find(b => b.getClientRects().length && /^(发送|Send)$/i.test((b.getAttribute('aria-label') || '').trim()));
            if (btn) btn.click();
            return true;
          })()`).catch(() => undefined);
        }
      }
      // 仍未发出时通过原生键盘 Enter 再提交一次输入框草稿。
      await session.eval(`document.querySelector('.ProseMirror[contenteditable="true"]')?.focus()`).catch(() => undefined);
      await session.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }).catch(() => undefined);
      await session.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }).catch(() => undefined);
      await sleep(2000, signal);
      const lateCheck = await session.eval<boolean>(`(() => {
        const ed = document.querySelector('.ProseMirror[contenteditable="true"]');
        return !ed || !(ed.innerText || '').trim();
      })()`).catch(() => false);
      if (lateCheck) return { baselineAssistantRaw: before.assistantRaw || "" };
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

async function fetchImageAsset(session: WebView2Session, src: string): Promise<ChatGptMediaAsset | undefined> {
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
  if (result?.b64) {
    const bytes = Buffer.from(result.b64, "base64");
    const sniffed = sniffRasterImage(bytes);
    if (sniffed.ok && bytes.length >= 8000) {
      return { mediaType: "image", type: "base64", data: result.b64, mimeType: sniffed.mimeType || result.mimeType || "image/png" };
    }
  }
  return undefined;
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

type WaitTurnOutcome =
  | { kind: "image"; assets: ChatGptMediaAsset[] }
  | { kind: "policy"; text: string }
  | { kind: "text"; text: string };

async function waitForGeneratedTurn(
  session: WebView2Session,
  row: ChatGptAccount,
  signal: AbortSignal | undefined,
  onProgress: ((progress: ProgressEvent) => void) | undefined,
  createdConvIds: Set<string> | undefined,
  baselineAssistantRaw: string,
): Promise<WaitTurnOutcome> {
  const startedAt = Date.now();
  let sawBusy = false;
  let reportedGenerating = false;
  let lastCandidateText = "";
  let lastTextChangeAt = Date.now();
  let lastReportedReply = "";
  let lastReplyReportAt = 0;
  let consecutiveEvalFails = 0;
  let lastImgSrc = "";
  let imgFirstSeenAt = 0;

  for (;;) {
    signal?.throwIfAborted();
    await sleep(2000, signal);
    const state = await session.eval<{
      challenge: boolean;
      busy: boolean;
      alerts: string[];
      dialogs: string[];
      assistantRaw: string;
      assistantText: string;
      mainTail: string;
      errorBlockText: string;
      imgSrc: string;
      href: string;
    }>(`(() => {
      const main = document.querySelector('main') || document;
      const title = document.title || '';
      const challenge = /请稍候|just a moment/i.test(title) || location.href.includes('__cf_chl');
      const visible = el => !!el && el.getClientRects().length > 0;
      const alertEls = [...document.querySelectorAll('[role="alert"], [data-testid*="toast" i], .toast')].filter(visible);
      const alerts = [...new Set(alertEls.map(e => (e.innerText || '').trim()).filter(t => t && t.length < 800))].slice(0, 8);
      const dialogEls = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
      const dialogs = [...new Set(dialogEls.map(e => (e.innerText || '').trim()).filter(t => t && t.length < 1000))].slice(0, 4);
      const cleanReply = t => {
        let s = String(t || '')
          .replace(/^\\s*ChatGPT\\s*(?:说|said)[:：]\\s*/i, '')
          .replace(/最新一条回复[\\s\\S]*$/, '')
          .replace(/ChatGPT\\s*(?:可能会出错|may make mistakes)[\\s\\S]*$/i, '');
        const lines = s.split('\\n').map(l => l.trim()).filter(l => l.length > 0);
        while (lines.length) {
          const last = lines[lines.length - 1];
          if (/^(?:复制|重试|重新生成|朗读|分享|编辑|切换模型|更多|Copy|Retry|Regenerate|Read aloud|Share|Edit|More|Good response|Bad response|👍|👎|Instant|即时)$/i.test(last)) lines.pop();
          else break;
        }
        s = lines.join('\\n');
        return s.replace(/(?:Instant|即时)\\s*$/i, '').trim();
      };
      const roleNodes = [...main.querySelectorAll('[data-conversation-role="assistant"], [data-message-author-role="assistant"]')]
        .filter(el => !el.querySelector('[data-conversation-role="assistant"], [data-message-author-role="assistant"]'));
      const lastNode = roleNodes.length ? roleNodes[roleNodes.length - 1] : null;
      const assistantRaw = lastNode ? (lastNode.innerText || '') : '';
      let assistantText = lastNode ? cleanReply(assistantRaw) : '';
      if (!assistantText && roleNodes.length === 0) {
        const fullMain = (main.innerText || '');
        const markers = ['ChatGPT 说：', 'ChatGPT 说:', 'ChatGPT said:'];
        let cut = -1;
        for (const mk of markers) { const idx = fullMain.lastIndexOf(mk); if (idx > cut) cut = idx + mk.length; }
        const tailCandidate = cut >= 0 ? cleanReply(fullMain.slice(cut)) : '';
        if (tailCandidate.length > assistantText.length) assistantText = tailCandidate.slice(0, 2000);
      }
      const mainTail = (main.innerText || '').slice(-800);
      // 只针对助手节点自身的文本判断“正在绘制”，不把用户提示词里的字样误判成忙碌。
      const progressMatch = /正在勾勒|正在生成初稿|正在绘制|布置场景|正在创建图像|正在生成图像|Creating image|Sketching|Generating image|Drawing image/i.test(assistantText.slice(-500));
      const stopBtn = [...document.querySelectorAll('button')].some(b => visible(b) && (b.getAttribute('data-testid') === 'stop-button' || /^(停止|停止生成|停止响应|停止流式传输|Stop|Stop generating|Stop streaming)/i.test((b.getAttribute('aria-label') || '').trim())));
      const progressbar = [...main.querySelectorAll('[role="progressbar"]')].some(visible);
      const ariaBusy = [...main.querySelectorAll('[aria-busy="true"]')].some(el => visible(el) && !el.closest('[data-message-author-role="user"], [data-conversation-role="user"]'));
      const busy = Boolean(stopBtn || progressbar || ariaBusy || progressMatch);
      const imgs = [...main.querySelectorAll('img')]
        .filter(i => !i.closest('[data-conversation-role="user"], [data-message-author-role="user"], form, [data-composer-attachments], header, nav'))
        .filter(i => {
          const src = i.currentSrc || i.src || '';
          const w = i.naturalWidth || i.width || 0;
          const inLastAssistant = lastNode ? lastNode.contains(i) : false;
          if (/avatar|icon|logo|emoji/i.test(src) || /用户|user|avatar/i.test(i.alt || '')) return false;
          return /已生成图像|生成图像|generated image/i.test(i.alt || '')
            || /^(blob:https:\\/\\/chatgpt\\.com|https:\\/\\/[^/]*(?:oaiusercontent|files\\.oai|estuary)|https:\\/\\/chatgpt\\.com\\/backend-api\\/(?:estuary|files))/i.test(src)
            || (/^blob:/i.test(src) && w >= 256)
            || (inLastAssistant && w >= 256 && /^(?:blob|https):/i.test(src));
        });
      const lastImg = imgs[imgs.length - 1];
      const imgSrc = lastImg ? (lastImg.currentSrc || lastImg.src || '') : '';
      const errBlocks = [...main.querySelectorAll('[class*="error" i], [data-testid*="error" i]')].filter(visible)
        .map(e => (e.innerText || '').trim()).filter(t => t && t.length >= 4 && t.length < 500);
      return { challenge, busy, alerts, dialogs, assistantRaw, assistantText, mainTail, errorBlockText: errBlocks[0] || '', imgSrc, href: location.href || '' };
    })()`, 20000).catch(error => {
      if (!session.alive || (error as { code?: string })?.code === "CHATGPT_WINDOW_CLOSED") throw error;
      return undefined;
    });

    if (!state) {
      consecutiveEvalFails++;
      onProgress?.({ stage: "generating", percent: 25, message: "ChatGPT 页面响应缓慢，正在重试探测…" });
      if (consecutiveEvalFails >= 3) {
        throw chatGptError("ChatGPT 网页会话连续无响应，正在重建后台窗口并切换账号重试…", 504, "CHATGPT_SESSION_UNRESPONSIVE");
      }
      continue;
    }
    consecutiveEvalFails = 0;

    const convIdNow = (state.href.match(/\/c\/([0-9a-f-]{20,})/i) || [])[1] || "";
    if (convIdNow && createdConvIds) createdConvIds.add(convIdNow);
    if (state.challenge) {
      throw chatGptError(verificationMessage, 409, "CHATGPT_VERIFICATION_REQUIRED");
    }

    // 1. 限额文字优先即时识别（即使页面还在转圈），抛给账号池做冷却与切号。
    for (const alertText of [...state.alerts, ...state.dialogs]) {
      const limitText = matchQuotaNoticeText(alertText, true);
      if (limitText) {
        onProgress?.({ stage: "queued", percent: 12, message: "当前账号额度已达上限，正在切换账号…", replyText: limitText });
        throwQuotaLimit(limitText);
      }
    }
    for (const candidate of [state.assistantText, state.mainTail]) {
      const limitText = matchQuotaNoticeText(candidate, false);
      if (limitText) {
        onProgress?.({ stage: "queued", percent: 12, message: "当前账号额度已达上限，正在切换账号…", replyText: limitText });
        throwQuotaLimit(limitText);
      }
    }

    if (state.busy) sawBusy = true;

    // 2. 有图优先：已生成且页面不忙（或图片地址稳定超过 15 秒）直接取回成品图。
    if (state.imgSrc) {
      if (state.imgSrc !== lastImgSrc) { lastImgSrc = state.imgSrc; imgFirstSeenAt = Date.now(); }
      if (!state.busy || Date.now() - imgFirstSeenAt >= 15_000) {
        const asset = await fetchImageAsset(session, state.imgSrc);
        if (asset) return { kind: "image", assets: [asset] };
      }
    }

    // 实时把助手返回的文字原文同步到节点卡片进度区
    const textNow = (state.assistantText || "").trim();
    if (textNow !== lastCandidateText) {
      lastCandidateText = textNow;
      lastTextChangeAt = Date.now();
    }
    if (textNow.length >= 2 && (textNow !== lastReportedReply && (Date.now() - lastReplyReportAt >= 4000 || !state.busy))) {
      lastReportedReply = textNow;
      lastReplyReportAt = Date.now();
      onProgress?.({
        stage: "generating",
        percent: state.busy ? 28 : 42,
        message: state.busy ? "ChatGPT 正在回复…" : "收到 ChatGPT 文字回复…",
        replyText: textNow.slice(0, 1800),
      });
    }

    if (!reportedGenerating && (state.busy || Date.now() - startedAt > 5000)) {
      reportedGenerating = true;
      onProgress?.({
        stage: "generating",
        percent: 25,
        message: "ChatGPT 正在绘制图片（后台静默生成中）…",
        ...(textNow ? { replyText: textNow.slice(0, 1800) } : {}),
      });
    }

    // 3. 临时聊天模式不支持图片工具（模式错误，切回普通会话重试）
    if (/临时聊天|临时对话|temporary chat/i.test(`${state.assistantText} ${state.mainTail}`)
      && /无法|不能|暂时|unable|cannot|can't/i.test(`${state.assistantText} ${state.mainTail}`)
      && /图片|图像|生成工具|image/i.test(`${state.assistantText} ${state.mainTail}`)) {
      throw chatGptError("ChatGPT 提示当前会话不支持图片生成工具，正在切换普通隐藏会话重试…", 409, "CHATGPT_TEMP_CHAT_BLOCKED");
    }

    // 4. 模式 A：本轮已停止忙碌、纯文字连续稳定 5 秒且无图 -> 识别为最终纯文字回复并分类
    const errorOrAlertText = (state.errorBlockText || state.alerts.find(a => isPolicyRefusalText(a)) || "").trim();
    const settledText = textNow || errorOrAlertText;
    const isFreshTurnOutput = sawBusy || state.assistantRaw !== baselineAssistantRaw || Date.now() - startedAt >= 15_000;
    if (!state.busy
      && settledText.length >= 2
      && isFreshTurnOutput
      && Date.now() - lastTextChangeAt >= 5000
      && Date.now() - startedAt >= 8000) {
      const cleanText = settledText.slice(0, 1800);
      onProgress?.({
        stage: "generating",
        percent: 45,
        message: isPolicyRefusalText(cleanText) ? "ChatGPT 返回内容限制说明" : "ChatGPT 返回了纯文字回复…",
        replyText: cleanText,
      });
      return isPolicyRefusalText(cleanText)
        ? { kind: "policy", text: cleanText }
        : { kind: "text", text: cleanText };
    }
  }
}

const textOnlyFollowUpPrompt = "请直接调用图片生成工具，根据我上面的要求立即生成并输出最终图片，不要只回复文字说明。(Please generate the image directly using the image generation tool now based on my prompt above; do not reply with text only.)";

function shortAccountName(row: ChatGptAccount) {
  return row.identity?.email || row.identity?.name || row.label || "ChatGPT 账号";
}

async function runSingleAccountAttempt(
  accountId: string,
  trimmedPrompt: string,
  images: MediaInput[],
  ratio: string | undefined,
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
    const taskStartedMs = Date.now();
    const session = await getAccountSession(row, { headless: true, injectCookie: true });
    const createdConvIds = new Set<string>();
    let poisonedSession = false;
    try {
      await ensureComposerReady(session, account(accountId), signal);
      onProgress?.({ stage: "preparing", percent: 11, message: "正在准备 ChatGPT 后台隐藏会话（完成后自动归档，不保留历史）…" });
      await ensureNormalChatForImage(session, signal);
      onProgress?.({ stage: "preparing", percent: 12, message: "已进入 ChatGPT 后台静默会话，生成完成后将自动归档会话记录…" });
      const currentRow = account(accountId);
      const hasImages = images.length > 0;
      if (hasImages) {
        onProgress?.({ stage: "submitting", percent: 15, message: `正在向 ChatGPT 上传 ${images.length} 张参考图…` });
        await uploadReferenceImages(session, currentRow, images, signal);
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
      const sent = await fillAndSend(session, text, hasImages, signal);
      onProgress?.({ stage: "queued", percent: 22, message: "ChatGPT 已接收生图任务，正在确认回复…" });

      let baselineAssistantRaw = sent.baselineAssistantRaw;
      for (let turn = 0; ; turn++) {
        const outcome = await waitForGeneratedTurn(session, account(accountId), signal, onProgress, createdConvIds, baselineAssistantRaw);
        if (outcome.kind === "image") {
          const assets = outcome.assets;
          onProgress?.({ stage: "downloading", percent: 92, message: "ChatGPT 图片已生成，正在无损取回原图…", replyText: "" });
          const latestCookie = await session.getCookieHeader().catch(() => "");
          if (latestCookie) saveAccount({ ...account(row.id), cookie: latestCookie });
          await recordImageGenerated(row.id, assets.length).catch(() => undefined);
          onProgress?.({ stage: "saving", percent: 98, message: "正在整理图片文件并保存…", replyText: "" });
          return assets;
        }

        if (outcome.kind === "policy") {
          // 内容政策/版权/IP 防护拒绝：抛出官方原文（不包装前缀），交给外层模式 A 换号验证计数。
          throw chatGptError(outcome.text, 422, "CHATGPT_REFUSAL");
        }

        // 非政策类纯文字：先在当前会话自动追发一次生图指令；仍为纯文字则抛可重试错误切号。
        if (turn === 0) {
          onProgress?.({ stage: "generating", percent: 32, message: "ChatGPT 仅返回文字，正在自动追发生图指令…", replyText: outcome.text });
          const follow = await fillAndSend(session, textOnlyFollowUpPrompt, false, signal);
          baselineAssistantRaw = follow.baselineAssistantRaw;
          onProgress?.({ stage: "queued", percent: 25, message: "已追发生图指令，正在等待图片…", replyText: outcome.text });
          continue;
        }
        throw Object.assign(chatGptError(outcome.text, 503, "CHATGPT_TEXT_ONLY"), { replyText: outcome.text });
      }
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "CHATGPT_SESSION_UNRESPONSIVE" || code === "CHATGPT_WINDOW_CLOSED") poisonedSession = true;
      if (code === "CHATGPT_LOGIN_EXPIRED") {
        saveAccount({ ...account(row.id), health: "expired", message: (error as Error).message });
      }
      throw error;
    } finally {
      // 会话已假死/窗口关闭时直接销毁 WebView2 进程，避免污染账号会话池导致后续任务全部复用坏会话。
      if (poisonedSession || !session.alive) {
        await closeBrowser(row).catch(() => undefined);
      } else {
        const activeConv = await session.eval<string>("(location.pathname.match(/\\/c\\/([0-9a-f-]{20,})/i) || [])[1] || ''", 8000).catch(() => "");
        if (activeConv) createdConvIds.add(activeConv);
        if (createdConvIds.size) {
          const idsJson = JSON.stringify([...createdConvIds]);
          await session.eval(`(async () => {
            try {
              for (const cid of ${idsJson}) {
                const ctrl = new AbortController();
                const t = setTimeout(() => ctrl.abort(), 8000);
                try {
                  await fetch('/backend-api/conversation/' + encodeURIComponent(cid), {
                    method: 'PATCH', credentials: 'include', signal: ctrl.signal,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ is_archived: true }),
                  }).catch(() => null);
                } finally { clearTimeout(t); }
              }
              return true;
            } catch { return false; }
          })()`, 12000).catch(() => false);
        }
      }

      for (let archiveRound = 0; archiveRound < (signal?.aborted ? 1 : 2); archiveRound++) {
        try {
          const { row: freshRow, accessToken } = await ensureAccessToken(row.id);
          const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
          if (freshRow.cookie) headers.Cookie = freshRow.cookie;
          if (freshRow.accountRemoteId) headers["chatgpt-account-id"] = freshRow.accountRemoteId;
          const convIds = new Set<string>(createdConvIds);
          try {
            const listRes = await apiFetch("https://chatgpt.com/backend-api/conversations?offset=0&limit=10&order=updated", { headers, timeoutMs: 8000 });
            if (listRes.ok) {
              const data = (await listRes.json().catch(() => null)) as { items?: Array<{ id?: string; is_archived?: boolean; create_time?: string }> } | null;
              const cutoff = taskStartedMs - 15_000;
              for (const item of data?.items || []) {
                if (!item?.id || item.is_archived) continue;
                const createdMs = item.create_time ? Date.parse(item.create_time) : 0;
                if (Number.isFinite(createdMs) && createdMs >= cutoff && createdMs <= Date.now() + 60_000) convIds.add(item.id);
              }
            }
          } catch { /* ignore */ }
          for (const cid of convIds) {
            await apiFetch(`https://chatgpt.com/backend-api/conversation/${encodeURIComponent(cid)}`, {
              method: "PATCH",
              headers: { ...headers, "Content-Type": "application/json" },
              body: JSON.stringify({ is_archived: true }),
              timeoutMs: 8000,
            }).catch(() => undefined);
          }
          break;
        } catch {
          if (archiveRound === 0 && !signal?.aborted) await sleep(1200).catch(() => undefined);
        }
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
  const tempBlockedRetriedIds = new Set<string>();
  const policyIds = new Set<string>();
  let lastPolicyText = "";
  let lastLimitText = "";
  let lastAccountError: Error | undefined;
  const accountErrors: string[] = [];

  for (let step = 0; ; step++) {
    signal?.throwIfAborted();
    const pool = getPoolCandidates(preferredId);
    if (pool.totalReady === 0) {
      throw chatGptError("暂无可用账号：请在「设置 → ChatGPT 账号」中登录并启用至少一个账号。", 404, "CHATGPT_NO_ACCOUNT");
    }

    const nextAccount = pool.available.find(row => !triedIds.has(row.id));
    if (!nextAccount) {
      // 非政策/非额度类失败（网络、纯文字重试、会话异常等）：不终态失败，退避后自动重试直至成功或用户取消。
      const delayMs = lastLimitText ? 60_000 : Math.min(30_000, 10_000 + step * 2_000);
      onProgress?.({
        stage: "queued",
        percent: 10,
        message: lastLimitText ? "ChatGPT 全部账号暂时冷却，正在等待额度恢复后自动重试…" : "正在自动重试 ChatGPT 账号生成…",
      });
      await sleep(delayMs, signal);
      triedIds.clear();
      continue;
    }

    triedIds.add(nextAccount.id);
    const label = shortAccountName(nextAccount);
    if (step === 0 && triedIds.size === 1 && nextAccount.id === pool.available[0]?.id && !accountErrors.length && !policyIds.size) {
      // 首次尝试沿用提交阶段
    } else {
      onProgress?.({
        stage: "queued",
        percent: 10,
        message: lastLimitText ? `正在切换可用账号继续生成（${label}）…` : `正在使用下一个可用 ChatGPT 账号继续提交（${label}）…`,
      });
    }

    try {
      return await runSingleAccountAttempt(nextAccount.id, trimmedPrompt, allImages, ratio, signal, onProgress);
    } catch (error) {
      if (signal?.aborted || (error as { name?: string })?.name === "AbortError") throw error;
      const info = error as QuotaErrorDetail;
      const code = info?.code;
      if (code === "CHATGPT_TEMP_CHAT_BLOCKED") {
        if (!tempBlockedRetriedIds.has(nextAccount.id)) {
          tempBlockedRetriedIds.add(nextAccount.id);
          triedIds.delete(nextAccount.id);
          onProgress?.({ stage: "queued", percent: 10, message: "正在使用 ChatGPT 普通后台隐藏会话重试…" });
        } else {
          lastAccountError = error as Error;
        }
        continue;
      }

      // 模式 A：内容政策/版权/IP 防护拒绝 -> 自动换号验证最多 2 个账号；仍被拒绝（或无其它可换账号）则停止并展示官方原文。
      if (code === "CHATGPT_REFUSAL") {
        const policyText = (info.message || "").trim() || "ChatGPT 拒绝了本次图片生成请求。";
        policyIds.add(nextAccount.id);
        lastPolicyText = policyText;
        const remainingUntried = getPoolCandidates(preferredId).available.filter(r => !triedIds.has(r.id)).length;
        if (policyIds.size >= 2 || remainingUntried === 0) {
          console.warn(`[ChatGPT 生图政策拒绝终态] 已在 ${policyIds.size} 个账号验证，停止重试并上卡原文`);
          onProgress?.({ stage: "generating", percent: 45, message: "ChatGPT 返回内容限制说明", replyText: lastPolicyText });
          throw Object.assign(chatGptError(lastPolicyText, 422, "CHATGPT_REFUSAL"), { replyText: lastPolicyText });
        }
        lastAccountError = error as Error;
        onProgress?.({ stage: "queued", percent: 12, message: "正在换号验证内容限制…", replyText: lastPolicyText });
        continue;
      }

      // 额度问题：标记该账号冷却，自动切换下一个可用账号（不受 2 个政策验证名额限制）。
      if (code === "CHATGPT_QUOTA_LIMIT") {
        const rawText = info.gptText || info.message || "";
        lastLimitText = rawText.replace(/^ChatGPT 额度已达上限：/, "");
        markAccountQuotaCooldown(nextAccount.id, {
          ...(info.until ? { until: info.until } : {}),
          text: lastLimitText,
          ...(info.kindHint ? { kindHint: info.kindHint } : {}),
        });
        accountErrors.push(`${label}: ${lastLimitText}`);
        onProgress?.({ stage: "queued", percent: 10, message: "当前账号额度已达上限，正在切换账号…", replyText: info.gptText || info.message || undefined });
        continue;
      }

      // 非政策类纯文字、登录失效、窗口假死/异常、网络/上传/CDP 异常等全部自动切换其它账号重试（replyText 由 tasks.ts 自动保留）。
      lastAccountError = error as Error;
      accountErrors.push(`${label}: ${info?.message || (error instanceof Error ? error.message : String(error))}`);
      const errReply = (error as { replyText?: unknown })?.replyText;
      onProgress?.({
        stage: "queued",
        percent: 10,
        message: code === "CHATGPT_TEXT_ONLY" ? "ChatGPT 未返回图片，正在自动换号重试…" : "正在自动重试并切换可用账号…",
        ...(typeof errReply === "string" && errReply.trim() ? { replyText: errReply } : {}),
      });
      continue;
    }
  }
}

export const generate = generateImage;
