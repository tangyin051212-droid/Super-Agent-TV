import { MuseCdpClient } from "@/utils/muse/cdpClient";
import { maskedLogin } from "@super-agent-tv/providers/loginAccount";
import {
  accountReadNotice,
  classifyAccountStage,
  worstAccountStatus,
  type AccountReadStage,
  type AccountReadStatus,
} from "./errorNotice";

/**
 * Download an account avatar once and keep the rendered image as a data URL.
 * The source URL is persisted separately so background account checks can
 * reuse the local image without issuing another request. A changed source is
 * fetched once and replaces the cache when the response is a small image.
 */
export async function cacheAvatar(
  source: string | undefined,
  previous?: { avatar?: string; avatarSource?: string },
): Promise<{ avatar?: string; avatarSource?: string }> {
  const dataUrl = typeof source === "string" && /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,/i.test(source) && source.length <= 2_200_000 ? source : "";
  if (dataUrl) return { avatar: dataUrl, ...(previous?.avatarSource ? { avatarSource: previous.avatarSource } : {}) };
  const url = typeof source === "string" && /^https:\/\//i.test(source) ? source.slice(0, 2048) : "";
  if (!url) return previous?.avatar ? { avatar: previous.avatar, avatarSource: previous.avatarSource } : {};
  if (previous?.avatar && previous.avatarSource === url) return { avatar: previous.avatar, avatarSource: url };
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(10000),
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/136 Safari/537.36",
        Referer: "https://www.doubao.com/",
      },
    });
    if (!response.ok) throw new Error(`avatar HTTP ${response.status}`);
    if (!/^https:\/\//i.test(response.url)) throw new Error("avatar redirect is not HTTPS");
    const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() || "image/jpeg";
    if (!mime.startsWith("image/") || mime === "image/svg+xml") throw new Error("unsupported avatar type");
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.byteLength === 0 || data.byteLength > 1024 * 1024) throw new Error("avatar is too large");
    return { avatar: `data:${mime};base64,${Buffer.from(data).toString("base64")}`, avatarSource: url };
  } catch (error) {
    // Keep the last local image if the provider is temporarily unreachable.
    console.warn(`[账号头像] 缓存失败（${new URL(url).hostname}）：${error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120)}`);
    // Keep a verified HTTPS source as a display fallback when the image CDN
    // resets a server-side fetch. A later refresh can replace it with the
    // local data URL cache without losing the recognized avatar in the UI.
    return { avatar: previous?.avatar || url, avatarSource: previous?.avatarSource || url };
  }
}

type AccountPanel = {
  identity?: string;
  nickname?: string;
  avatar?: string;
  subscriptionLabel?: string;
  usage?: string;
  opened?: boolean;
  stage?: string;
};

type FrameNode = {
  frame?: { id?: string; url?: string };
  childFrames?: FrameNode[];
};

export type AccountPanelInfo = {
  identity: string;
  nickname: string;
  avatar: string;
  subscriptionLabel: string;
  usage: string;
  /** 本次读取属于成功、页面暂时读不到、还是需要重新登录。 */
  status: AccountReadStatus;
  /** status 非 ok 时的中文提示，可直接展示给用户。 */
  notice: string;
};

// Muse / 豆包 / Dola 设置面板里的导航项与栏目标题，绝不能当作账号昵称。
const nonNicknamePattern = /^(?:匹配我的虚拟形象|创建我的虚拟形象|编辑虚拟形象|自定义虚拟形象|创建虚拟形象|通用|一般|常规|浏览器|连接器|钱包|安全存储|权限|消息渠道|设备|数据控制|帮助与支持|法律信息|声音和虚拟形象|设置|設定|账户|帳戶|账号|帳號|个人资料|個人資料|个人详情|使用情况|用量|订阅|套餐|升级|退出|退出登录|登录|登入|更多|外观|语言|模式|主题颜色|主题|Muse|豆包|Dola|doubao|settings?|general|browser|connectors?|wallet|permissions?|channels?|devices?|account|meta account|profile|usage|billing|plan|upgrade|log ?out|sign ?out|login|more|appearance|language|theme)$/i;

const subscriptionLabelPattern = /(免费体验|标准套餐|加强套餐|高级套餐|免费版|免費版|工作体验·免费创作)/;
const expandedPlanLabelPattern = /^(?:免费体验|标准套餐|加强套餐|高级套餐|免费版|免費版|Dola\s*免费档|工作体验·免费创作|Free|Plus|Pro|Max|Team|Enterprise|Basic|Starter)$/i;

// Windows-1252 把 UTF-8 字节误解码时，0x80-0x9F 会变成可打印符号（如 0x85 -> …），需映射回原始字节再按 UTF-8 还原。
const cp1252ByteMap: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88,
  0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93,
  0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};
const mojibakeRunRe = /[\u00a0-\u00ff\u0080-\u009f\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178]{2,}/g;

export function hasMojibakeText(value?: string): boolean {
  if (!value) return false;
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(value)) return true;
  return /[ÃÂåæçèéêëìíîïðñòóôõö][\u0080-\u00bf\u2026\u20ac]/.test(value);
}

export function repairMojibakeText(input?: string): string {
  if (!input) return "";
  return input.replace(mojibakeRunRe, (run) => {
    if (!/[\u00c2-\u00f4]/.test(run)) return run;
    try {
      const bytes = new Uint8Array(run.length);
      for (let i = 0; i < run.length; i++) {
        const code = run.charCodeAt(i);
        bytes[i] = code <= 0xff ? code : (cp1252ByteMap[code] ?? -1);
        if (bytes[i] > 255 || (bytes[i] === 0 && code !== 0)) return run;
      }
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return decoded.includes("\uFFFD") ? run : decoded;
    } catch {
      return run;
    }
  });
}

export function cleanNickname(value?: string): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim().slice(0, 64);
  if (!text || text.length < 2) return "";
  if (hasMojibakeText(text) || nonNicknamePattern.test(text)) return "";
  if (/^(?:豆包号|ID)\s*[:：]?/i.test(text)) return "";
  if (maskedLogin(text)) return "";
  return text;
}

export function cleanSubscriptionLabel(value?: string): string {
  const text = repairMojibakeText(value).trim().split(/\r?\n/)[0]?.trim() || "";
  if (hasMojibakeText(text)) return "";
  if (expandedPlanLabelPattern.test(text)) return /^Muse/i.test(text) ? text.replace(/^Muse\s+/i, "") : text;
  const match = text.match(subscriptionLabelPattern);
  if (match?.[1]) return match[1];
  const freeMatch = text.match(/^(Muse\s*)?(免费版|免費版)$/i);
  return freeMatch ? "免费版" : "";
}

function isAllowedAccountFrameUrl(url: string, domain: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    if (/^\/(?:login|signin|sign-in|auth|oauth|signup|register)(?:\/|$)/i.test(parsed.pathname)) return false;
    const host = parsed.hostname.toLowerCase();
    if (host === domain || host.endsWith(`.${domain}`)) return true;
    // 豆包账号管理设置页使用飞书 / 字节账号中心 iframe
    if (
      domain === "doubao.com"
      && (host.endsWith(".feishu.cn") || host.endsWith(".larkoffice.com") || host.endsWith(".bytedance.com"))
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function collectChildFrameIds(node: FrameNode | undefined, domain: string, out: string[], isRoot = true): void {
  if (!node) return;
  if (!isRoot) {
    const id = node.frame?.id;
    const url = node.frame?.url ?? "";
    if (id && url && isAllowedAccountFrameUrl(url, domain)) {
      out.push(id);
    }
  }
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) {
      collectChildFrameIds(child, domain, out, false);
    }
  }
}

const frameAccountExtractScript = String.raw`(() => {
  const visible = el => el?.isConnected && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility !== 'hidden' && !el.closest('[hidden], [inert]');
  const outside = 'article, [data-message-id], [data-message-role], [data-message-author-role], [contenteditable=true], form';
  const body = document.body;
  if (!body || !visible(body)) return null;
  const text = (body.innerText || '').trim();
  if (!text) return null;

  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  let identity = '';
  const avatar = (() => {
    const src = [...document.querySelectorAll('img[src], [style*="background-image"]')].map(el => {
      const value = el.getAttribute('src') || el.style.backgroundImage || '';
      const match = value.match(/https?:[^\"')\s]+/i);
      return match?.[0] || '';
    }).find(value => /^https:\/\//i.test(value));
    return src && /^https:\/\//i.test(src) ? src.slice(0, 2048) : '';
  })();
  const emailPattern = /[\p{L}\p{N}._+*•…·＊×#＃-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/iu;
  const phonePattern = /(?:\+?\d[\d\s().-]{6,18}\d|\+?\d{1,6}[*•…·＊×xX#＃]{1,16}\d{1,4})/;
  for (const [i, line] of lines.entries()) {
    const email = line.match(/^(?:(?:邮箱|邮件地址|电子邮箱|email|账号|账户)\s*[:：]?\s*)?([\p{L}\p{N}._+*•…·＊×#＃-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)$/iu)?.[1] || line.match(emailPattern)?.[0];
    if (email && !/^(?:support|help|contact|admin|privacy|legal|security|noreply|no-reply|feedback|service|care|hello|info|team|billing|sales)@/i.test(email)) {
      identity = email;
      break;
    }
    const prefix = /^(?:绑定)?(?:手机(?:号码|号)?|电话|電話|phone(?: number)?|mobile|tel)\s*[:：]?\s*/i;
    const number = line.replace(prefix, '').replace(/[\s().-]/g, '');
    if (/^\+?\d{1,6}[*•…·＊×xX#＃]{1,16}\d{1,4}$/.test(number)) {
      identity = number;
      break;
    }
    if (/^\+?\d{8,15}$/.test(number) && (prefix.test(line) || prefix.test(lines[i - 1] || ''))) {
      identity = number;
      break;
    }
    if (!identity && phonePattern.test(line) && /(?:手机|电话|phone|mobile|tel|账号|账户|绑定)/i.test((lines[i - 1] || '') + ' ' + line)) {
      const candidate = line.match(phonePattern)?.[0]?.replace(/[\s().-]/g, '') || '';
      if (candidate) {
        identity = candidate;
        break;
      }
    }
  }

  let subscriptionLabel = '';
  let nickname = '';
  const tierRe = /^(免费体验|标准套餐|加强套餐|高级套餐)$/;
  // 豆包飞书账号管理顶部账号卡片区域（位于「添加账号」或「个人资料」之前）
  const stopIdx = lines.findIndex(line => /^(?:添加账号|个人资料|手机号|登录设备管理|退出登录)$/.test(line));
  const headerLines = stopIdx > 0 ? lines.slice(0, stopIdx) : lines.slice(0, 8);
  for (let i = 0; i < headerLines.length; i++) {
    const line = headerLines[i];
    if (/^(?:豆包飞书账号管理|账号管理|管理账号|账户管理)$/.test(line)) continue;
    const m = line.match(tierRe);
    if (m) {
      if (!subscriptionLabel) subscriptionLabel = m[1];
      if (!nickname && i > 0) {
        const prev = headerLines[i - 1];
        if (prev && !/^(?:豆包飞书账号管理|账号管理|管理账号|账户管理)$/.test(prev) && !tierRe.test(prev)) {
          nickname = prev;
        }
      }
      break;
    }
  }

  if (!identity && !subscriptionLabel && !nickname) {
    // 兜底检查页面非表单可见区域内是否直接展示订阅标签
    const allNodes = [...document.querySelectorAll('span, div, p')].filter(el => visible(el) && !el.closest(outside));
    for (const el of allNodes) {
      if (el.childElementCount > 0) continue;
      const t = (el.innerText || '').trim();
      const m = t.match(tierRe);
      if (m) {
        subscriptionLabel = m[1];
        break;
      }
    }
  }
  if (!nickname) {
    nickname = lines.slice(0, 8).find(line => line.length >= 2 && line.length <= 40 && !/@|手机|电话|账号|账户|设置|套餐|订阅|退出|登录/i.test(line)) || '';
  }
  return { identity, nickname, avatar, subscriptionLabel };
})()`;

async function inspectChildAccountFrames(
  page: MuseCdpClient,
  domain: string,
  needIdentity: boolean,
  needTier: boolean,
): Promise<{ identity: string; nickname: string; avatar: string; subscriptionLabel: string }> {
  let identity = "";
  let nickname = "";
  let subscriptionLabel = "";
  let avatar = "";

  const deadline = Date.now() + 3600;
  do {
    const treeRes = await page.send("Page.getFrameTree", {}, 4000).catch(() => null);
    const frameIds: string[] = [];
    collectChildFrameIds(treeRes?.frameTree as FrameNode | undefined, domain, frameIds, true);

    for (const frameId of frameIds) {
      const world = await page
        .send("Page.createIsolatedWorld", { frameId, worldName: "satvAccountInspect", grantUniveralAccess: false }, 3500)
        .catch(() => null);
      const contextId = typeof world?.executionContextId === "number" ? world.executionContextId : null;
      if (contextId === null) continue;

      const evalRes = await page
        .send(
          "Runtime.evaluate",
          { contextId, expression: frameAccountExtractScript, returnByValue: true },
          3500,
        )
        .catch(() => null);
      const value = (evalRes?.result as { value?: { identity?: string; nickname?: string; avatar?: string; subscriptionLabel?: string } | null } | undefined)?.value;
      if (!value) continue;

      if (!identity && value.identity) identity = maskedLogin(value.identity);
      if (!nickname && value.nickname) nickname = cleanNickname(value.nickname);
      if (!avatar && value.avatar && /^https:\/\//i.test(value.avatar)) avatar = value.avatar.slice(0, 2048);
      if (!subscriptionLabel && value.subscriptionLabel) subscriptionLabel = cleanSubscriptionLabel(value.subscriptionLabel);
    }

    if ((!needIdentity || identity) && (!needTier || subscriptionLabel)) break;
    await new Promise(resolve => setTimeout(resolve, 400));
  } while (Date.now() < deadline);

  return { identity, nickname, avatar, subscriptionLabel };
}

// 仅从站点账号设置读取可见的脱敏账号标识、昵称、订阅档位与使用情况，不读取表单、聊天内容、浏览器存储或凭证。
export async function readAccountPanel(
  page: MuseCdpClient,
  domain: string,
  openMenu: boolean,
  readUsage = false,
): Promise<AccountPanelInfo> {
  const result = await page.js<AccountPanel>(String.raw`(async () => {
    const domain = ${JSON.stringify(domain)};
    const muse = domain === 'muse.ai';
    const safePage = () => location.protocol === 'https:' && (location.hostname === domain || location.hostname.endsWith('.' + domain)) && !/^\/(?:login|signin|sign-in|auth|oauth|signup|register|passport)(?:\/|$)/i.test(location.pathname);
    const visible = el => el?.isConnected && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility !== 'hidden' && !el.closest('[hidden], [inert]');
    const outside = 'article, [data-message-id], [data-message-role], [data-message-author-role], [data-testid*="chat-user-message"], [data-testid*="chat-agent-message"], [contenteditable=true], form';
    const first = (root, selector) => [...root.querySelectorAll(selector)].find(el => visible(el) && !el.closest(outside));
    const wait = async (get, ms) => {
      const deadline = Date.now() + ms;
      do {
        const value = get();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 180));
      } while (Date.now() < deadline);
    };
    const label = el => (el.innerText || el.getAttribute('aria-label') || el.title || '').trim();
    const pick = (root, pattern) => [...root.querySelectorAll('button,[role="menuitem"],[role="tab"],[role="button"]')].find(el => visible(el) && !el.closest(outside + ', a[href], [disabled], [aria-disabled=true]') && pattern.test(label(el)));
    const click = el => {
      if (!safePage() || !visible(el) || el.closest('a[href], form, [disabled], [aria-disabled=true]')) return;
      const r = el.getBoundingClientRect();
      const opts = { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.click();
    };
    // Muse renders a Next.js shell first and hydrates the account surface a
    // moment later.  Reading during that shell phase returns no text or
    // selectors, which previously caused a healthy account to be persisted as
    // an unrecognised identity.  Wait briefly for the shell to expose visible
    // content before inspecting profile fields.  A timeout is intentional so
    // a genuinely unavailable page still follows the normal error path.
    if (muse) {
      await wait(() => {
        const shell = document.querySelector('[data-hatch-shell-content-state]');
        const hydration = document.querySelector('[data-hatch-shell-hydration-state]');
        if (shell?.getAttribute('data-hatch-shell-content-state') === 'pending') return false;
        if (hydration && hydration.getAttribute('data-hatch-shell-hydration-state') !== 'hydrated') return false;
        return visible(document.body) && Boolean((document.body.innerText || '').trim());
      }, 12000);
    }
    const tierRe = /(免费体验|标准套餐|加强套餐|高级套餐)/;
    const identify = root => {
      if (!visible(root) || root.closest(outside)) return '';
      const lines = (root.innerText || '').split(/\n/).map(s => s.trim()).filter(Boolean);
      for (const [i, line] of lines.entries()) {
        const email = line.match(/^(?:(?:邮箱|邮件地址|电子邮箱|email|e-mail)\s*[:：]?\s*)?([\p{L}\p{N}._+*•…·＊×#＃-]+@[\p{L}\p{N}*•…·＊×#＃-]+(?:\.[\p{L}\p{N}*•…·＊×#＃-]+)+)$/iu)?.[1]
          ?? line.match(/([\p{L}\p{N}._+*•…·＊×#＃-]+@[\p{L}\p{N}*•…·＊×#＃-]+(?:\.[\p{L}\p{N}*•…·＊×#＃-]+)+)/iu)?.[1];
        if (email && !/^(?:support|help|contact|admin|privacy|legal|security|noreply|no-reply|feedback|service|care|hello|info|team|billing|sales)@/i.test(email)) return email;
        const prefix = /^(?:绑定)?(?:手机(?:号码|号)?|电话|電話|phone(?: number)?|mobile|tel)\s*[:：]?\s*/i;
        const number = line.replace(prefix, '').replace(/[\s().-]/g, '');
        if (/^\+?\d{1,6}[*•…·＊×xX#＃]{1,16}\d{1,4}$/.test(number)) return number;
        if (/^\+?\d{8,15}$/.test(number) && (prefix.test(line) || prefix.test(lines[i - 1] || ''))) return number;
        const embeddedPhone = line.match(/(?:^|[^\d])((?:\+?\d[\d\s().-]{7,18}\d))(?=$|[^\d])/u)?.[1]?.replace(/[\s().-]/g, '');
        if (embeddedPhone && /^\+?\d{8,15}$/.test(embeddedPhone) && (prefix.test(line) || /phone|mobile|tel|手机|电话|号码/i.test(line))) return embeddedPhone;
      }
      return '';
    };
    const readNickname = root => {
      if (!visible(root) || root.closest(outside)) return '';
      const nonNick = /^(?:匹配我的虚拟形象|创建我的虚拟形象|编辑虚拟形象|自定义虚拟形象|创建虚拟形象|通用|一般|常规|浏览器|连接器|钱包|安全存储|权限|消息渠道|设备|数据控制|帮助与支持|法律信息|声音和虚拟形象|设置|設定|账户|帳戶|账号|帳號|个人资料|个人详情|使用情况|用量|订阅|套餐|升级|退出|退出登录|登录|登入|更多|外观|语言|模式|主题颜色|主题|Muse|豆包|Dola|doubao|settings?|general|browser|connectors?|wallet|permissions?|channels?|devices?|account|profile|usage|billing|plan|upgrade|log ?out|sign ?out|login|more|appearance|language|theme)$/i;
      const lines = (root.innerText || '').split(/\n/).map(s => s.trim()).filter(Boolean);
      for (const line of lines) {
        if (/^(?:豆包号|ID)\s*[:：]?/i.test(line)) continue;
        if (nonNick.test(line) || line.length < 2) continue;
        if (/@|^\+?\d[\d*•…·＊×xX#＃\s().-]{5,20}\d$|^\d{1,2}月\d{1,2}日/.test(line)) continue;
        const labeled = line.match(/^(?:名称|姓名|昵称|昵称名称|name|display name|profile name)\s*[:：]\s*(.{2,64})$/i)?.[1]?.trim();
        if (labeled && !nonNick.test(labeled) && !/@|^\+?\d/.test(labeled)) return labeled;
        if (!/[:：]/.test(line) && line.length <= 40) return line;
      }
      const attr = [...root.querySelectorAll?.('[aria-label],[title],img[alt]') ?? []]
        .filter(el => visible(el) && !el.closest(outside))
        .map(el => (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || '').trim())
        .find(text => text && text.length >= 2 && text.length <= 64 && !/@|^\+?\d|设置|账号|account|avatar|头像/i.test(text));
      if (attr) return attr;
      return '';
    };
    const readTierFromSidebar = () => {
      const footer = first(document, '[data-sidebar-footer-account-menu], [data-testid="sidebar_footer_user_info"]');
      const footerMatch = footer && (footer.innerText || '').match(tierRe);
      if (footerMatch) return footerMatch[1];
      return '';
    };
    const extractAccountRecord = (record) => {
      if (!record || typeof record !== 'object') return { identity: '', nickname: '', avatar: '' };
      const emailRe = /[\p{L}\p{N}._+*•…·＊×#＃-]+@[\p{L}\p{N}*•…·＊×#＃-]+(?:\.[\p{L}\p{N}*•…·＊×#＃-]+)+/u;
      const cleanEmail = v => (typeof v === 'string' && emailRe.test(v.trim()) && !/^(?:support|help|contact|admin|privacy|noreply|no-reply)@/i.test(v.trim()) ? v.trim() : '');
      const cleanMobile = v => (typeof v === 'string' && /^\+?[\d\s()-]{6,22}$/.test(v.trim()) ? v.trim() : '');
      const connects = Array.isArray(record.connects) ? record.connects : [];
      let connectEmail = '';
      let connectAvatar = '';
      for (const c of connects) {
        if (!c || typeof c !== 'object') continue;
        if (!connectEmail) connectEmail = cleanEmail(c.open_id) || cleanEmail(c.email) || cleanEmail(c.platform_screen_name);
        if (!connectAvatar && typeof c.profile_image_url === 'string' && /^https:\/\//i.test(c.profile_image_url)) connectAvatar = c.profile_image_url.trim();
      }
      const identity = cleanEmail(record.email) || cleanMobile(record.mobile) || connectEmail;
      const nickname = (typeof record.screen_name === 'string' && record.screen_name.trim()) || (typeof record.name === 'string' ? record.name.trim() : '') || '';
      const avatar = (typeof record.avatar_url === 'string' && /^https:\/\//i.test(record.avatar_url) ? record.avatar_url.trim() : '') || connectAvatar;
      return { identity, nickname, avatar };
    };
    let routerAccount = extractAccountRecord(window._ROUTER_DATA?.loaderData?.chat_layout?.chat_layout?.accountInfo?.data);
    if (!muse) {
      // 官方 passport 接口直接返回当前登录账号的昵称、头像与邮箱/手机号（Dola Google 登录账号在 connects[].open_id 里）。
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 3500);
        const pj = await fetch('/passport/account/info/v2/', { credentials: 'include', signal: ctrl.signal })
          .then(r => (r.ok ? r.json() : null))
          .catch(() => null)
          .finally(() => clearTimeout(timer));
        const pi = extractAccountRecord(pj && (pj.data || pj));
        routerAccount = {
          identity: pi.identity || routerAccount.identity,
          nickname: pi.nickname || routerAccount.nickname,
          avatar: pi.avatar || routerAccount.avatar,
        };
      } catch {}
    }
    // Muse 未登录落地页的「已保存账号」卡片展示官方头像、名称与脱敏邮箱，可直接读取作为身份兜底。
    const landingCard = muse ? first(document, '[data-testid="native-auth-account-list"]') : null;
    const cardIdentity = landingCard ? identify(landingCard) : '';
    const cardNickname = landingCard ? readNickname(landingCard) : '';
    const cardAvatar = await (async () => {
      if (!landingCard) return '';
      const src = landingCard.querySelector('img[src^="https://"]')?.getAttribute('src') || '';
      if (!/^https:\/\//i.test(src) || !/scontent|fbcdn|cdninstagram/i.test(src)) return '';
      // 浏览器页面内拉取 CDN 头像更稳定（Node 直连 scontent 常被重置连接），转成 data URL 由后端直接本地缓存。
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 6000);
        const r = await fetch(src, { credentials: 'omit', signal: ctrl.signal });
        clearTimeout(timer);
        if (r.ok) {
          const b = await r.blob();
          if (b.type.startsWith('image/') && b.size > 500 && b.size < 500000) {
            const durl = await new Promise(resolve => {
              const fr = new FileReader();
              fr.onload = () => resolve(String(fr.result || ''));
              fr.onerror = () => resolve('');
              fr.readAsDataURL(b);
            });
            if (durl && durl.length < 2200000) return durl;
          }
        }
      } catch {}
      return src.slice(0, 2048);
    })();
    if (!safePage() && (!${JSON.stringify(openMenu)} || !await wait(safePage, 3000))) return { stage: 'redirect' };
    const profile = () => {
      const explicit = first(document, '[data-testid="settings-category-user-profile"], [data-sidebar-footer-account-menu], [data-testid="user_info"], [data-testid="account-menu"], [data-testid="user-menu"], [aria-label="个人资料"]');
      if (explicit) return explicit;
      // Current Doubao and Dola shells expose the signed-in identity in the
      // footer as an avatar plus a sibling name, without the older account
      // menu data attributes. Use the small visible footer subtree as the
      // profile root so nickname and cached avatar are read before opening
      // the settings dialog.
      const avatar = first(document, '[data-testid="chat_header_avatar_button"]');
      return avatar?.parentElement?.parentElement || avatar?.parentElement || null;
    };
    const initial = identify(profile()) || cardIdentity || routerAccount.identity;
    const initialNickname = readNickname(profile()) || cardNickname || routerAccount.nickname;
    const initialAvatar = (() => {
      const src = profile()?.querySelector('img[src]')?.getAttribute('src')
        || document.querySelector('[data-testid="chat_header_avatar_button"]')?.getAttribute('src')
        || cardAvatar
        || '';
      if (/^https:\/\//i.test(src)) return src.slice(0, 2048);
      return /^https:\/\//i.test(routerAccount.avatar) ? routerAccount.avatar.slice(0, 2048) : '';
    })();
    const initialTier = !muse ? readTierFromSidebar() : '';
    if (!${JSON.stringify(openMenu)} || (muse && !${JSON.stringify(readUsage)}) || (!muse && initial && !${JSON.stringify(readUsage)} && initialNickname && initialTier)) {
      return { identity: initial, nickname: initialNickname, avatar: initialAvatar, subscriptionLabel: initialTier };
    }
    const dock = muse
      ? '[data-testid="hatch-dock-more"]'
      : 'button[data-testid="sidebar_footer_setting_entry"], [data-sidebar-footer-account-menu], [data-testid="chat_header_setting_button"]';
    const account = 'button[data-testid="settings-category-account"]';
    const settingsDialog = () => [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog')].find(el => visible(el) && (/^(?:设置|設定|Settings)(?:\s|$)/i.test((el.innerText || '').trim()) || el.querySelector(account) || (muse && (el.innerText || '').includes('使用情况'))) && !el.querySelector('input[type="password"]'));
    const panel = () => muse ? settingsDialog() : (first(document, account) || settingsDialog());
    let opened = false;
    if (!panel()) {
      const entry = await wait(() => first(document, dock) || (muse && pick(document, /^(设置|設定|settings)$/i)), 35000);
      if (!entry) return { identity: initial, nickname: initialNickname, avatar: initialAvatar, subscriptionLabel: initialTier, stage: 'entryMissing' };
      if (visible(entry)) click(entry); else entry.click();
      opened = true;
      const next = await wait(() => {
        if (panel()) return null;
        // 只匹配精确文本「设置」的可见元素，并优先点它的 [role="menuitem"]/button 祖先，避免点到外层包裹 div。
        const cands = [...document.querySelectorAll('[role="menuitem"], [role="menu"] button, [data-radix-popper-content-wrapper] * , button, [role="button"], span, div')].filter(el => {
          if (el === entry || entry.contains(el) || el.contains(entry)) return false;
          if (!visible(el) || el.closest(outside + ', nav, aside, [contenteditable=true]')) return false;
          const txt = (el.innerText || el.textContent || '').trim();
          return /^(设置|設定|Settings)$/i.test(txt) && (el.textContent || '').trim().length <= 10;
        });
        const leaf = cands.sort((a, b) => (a.children.length - b.children.length))[0];
        if (!leaf) return null;
        return leaf.closest('[role="menuitem"], button') || leaf;
      }, 3500);
      if (!panel() && next) {
        click(next);
        await new Promise(resolve => setTimeout(resolve, 1200));
        if (!panel()) click(next);
      }
    }
    const surface = await wait(panel, 8000);
    if (!surface) return { identity: initial, nickname: initialNickname, avatar: initialAvatar, subscriptionLabel: initialTier, opened, stage: 'panelMissing' };
    let identity = initial || identify(profile());
    let nickname = initialNickname || readNickname(profile());
    let avatar = initialAvatar;
    let subscriptionLabel = initialTier || (!muse ? readTierFromSidebar() : '');
    if (!muse) {
      await new Promise(resolve => setTimeout(resolve, 600));
      const tab = first(document, account);
      if (tab) {
        const rect = tab.getBoundingClientRect();
        const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (target && tab.contains(target)) click(target); else click(tab);
      }
      await new Promise(resolve => setTimeout(resolve, 900));
      const modalRoot = () => first(document, account)?.closest('[role="dialog"], [aria-modal="true"], dialog, .semi-modal-content, [class*="setting-modal"]') || settingsDialog() || document;
      if (!nickname) {
        const prof = first(modalRoot(), '[data-testid="settings-category-user-profile"]');
        nickname = readNickname(prof);
      }
      if (!subscriptionLabel) {
        const subBtn = [...modalRoot().querySelectorAll('button,[role="tab"],[role="menuitem"]')].find(el => visible(el) && /^(标准套餐|加强套餐|高级套餐)$/.test((el.innerText || '').trim()));
        if (subBtn) subscriptionLabel = (subBtn.innerText || '').trim();
      }
      const accountPane = () => {
        const container = modalRoot();
        const frames = [...container.querySelectorAll('iframe')].filter(el => visible(el) && !el.closest(outside));
        for (const frame of frames) {
          try {
            const body = frame.contentDocument?.body;
            if (body && /手机|邮箱|邮件|账号|绑定|免费体验|标准套餐|加强套餐|高级套餐|account|phone|email/i.test(body.innerText)) return body;
          } catch {}
        }
        return null;
      };
      const pane = await wait(() => {
        const body = accountPane();
        if (body) return body;
        if (identify(profile())) return profile();
        return null;
      }, 2800);
      if (pane) {
        identity ||= identify(pane);
        const paneLines = (pane.innerText || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        const stopIdx = paneLines.findIndex(line => /^(?:添加账号|个人资料|手机号|登录设备管理|退出登录)$/.test(line));
        const head = stopIdx > 0 ? paneLines.slice(0, stopIdx) : paneLines.slice(0, 8);
        for (const line of head) {
          const m = line.match(/^(免费体验|标准套餐|加强套餐|高级套餐)$/);
          if (m) {
            subscriptionLabel = m[1];
            break;
          }
        }
      }
      if (!avatar) {
        const headerSrc = document.querySelector('[data-testid="chat_header_avatar_button"]')?.getAttribute('src') || '';
        if (/^https:\/\//i.test(headerSrc)) avatar = headerSrc.slice(0, 2048);
      }
      return { identity, nickname, avatar, subscriptionLabel, opened, stage: 'account' };
    }
    // 左侧导航本身含“使用情况”四字，必须主动切到「使用情况」页并等待右侧出现真实百分比/词元数值，避免只读到导航标题。
    const usageTab = () => [...surface.querySelectorAll('button, [role="tab"], [role="menuitem"], a, li, div, span')]
      .filter(el => visible(el) && !el.closest(outside) && el !== surface)
      .filter(el => /^(?:使用情况|用量|Usage)$/i.test(((el.innerText || el.textContent || '') + '').trim()))
      .sort((a, b) => (a.children.length - b.children.length) || (a.getBoundingClientRect().width - b.getBoundingClientRect().width))[0] || null;
    const clickUsageTab = (el) => click(el.closest('button, [role="tab"], [role="menuitem"], a, li') || el);
    const usageReady = () => {
      const txt = surface.innerText || '';
      return /(?:已使用|已用|剩余|剩餘)\s*\d+(?:\.\d+)?\s*[%％]/.test(txt)
        || /(?:剩余|剩餘)\s*[\d,.]+\s*(?:亿|億|万|萬)?\s*个?\s*(?:词元|詞元)/i.test(txt)
        || /[\d,.]+\s*(?:亿|億|万|萬)\s*个?\s*(?:词元|詞元)/i.test(txt);
    };
    if (!usageReady()) {
      const ut = usageTab();
      if (ut) clickUsageTab(ut);
    }
    await wait(usageReady, 9000);
    if (!usageReady()) {
      const ut = usageTab();
      if (ut) clickUsageTab(ut);
      await wait(usageReady, 5000);
    }
    identity ||= identify(surface);
    // 注意：Muse 设置弹窗第一行是左侧导航标签（如“通用”），绝不能当作昵称。
    // 昵称只取进入弹窗前页面资料区或账号卡片已读到的值；缺失时保留空串让调用方保留历史昵称。
    // Muse 头像若在弹窗或页面里以 blob: 提供，转成 data URL 一并返回，避免被 https 过滤丢弃。
    const blobImg = [...surface.querySelectorAll('img[src^="blob:"]')].find(el => visible(el) && el.getBoundingClientRect().width <= 120);
    if (!avatar && blobImg) {
      try {
        const br = await fetch(blobImg.src);
        const blob = await br.blob();
        if (blob.type.startsWith('image/') && blob.size > 800 && blob.size < 400000) {
          avatar = await new Promise(resolve => {
            const fr = new FileReader();
            fr.onload = () => resolve(String(fr.result || ''));
            fr.onerror = () => resolve('');
            fr.readAsDataURL(blob);
          });
        }
      } catch {}
    }
    if (!avatar || !/^https:\/\//i.test(avatar)) {
      const source = [...surface.querySelectorAll('img[src^="https://"]')]
        .map(el => el.getAttribute('src') || '')
        .find(src => /^https:\/\//i.test(src));
      if (!avatar && source) avatar = source.slice(0, 2048);
    }
    if (!subscriptionLabel) {
      const plan = [...surface.querySelectorAll('span,div,p,button,[role="tab"], [role="button"]')]
        .filter(el => visible(el) && !el.closest(outside))
        .map(el => (el.innerText || '').trim())
        .find(text => text.length <= 24 && (/^(?:free|pro|plus|max|team|enterprise|basic|starter|免费版|免費版|专业版|專業版|团队版|團隊版|企业版|企業版|高级版|高級版|基础版|基礎版)$/i.test(text) || /(?:Muse\s*|套餐[:：]?\s*)(免费版|免費版|专业版|專業版|Free|Pro|Plus|Max)/i.test(text)));
      if (plan) subscriptionLabel = plan;
    }
    const usage = (surface.innerText || '').split(/\n/).filter(t => !/@/.test(t) && /词元|詞元|tokens?|余额|额度|額度|使用|已用|剩余|剩餘|重置|套餐|额外|額外|[每本][周週]|weekly|this week|usage|plan|extra|bonus|reset|remaining|免费版|免費版|专业版|專業版|团队版|團隊版|企业版|企業版|高级版|高級版|基础版|基礎版|^([\d,.]+\s*[%％]?|\d{1,2}月\d{1,2}日|free|pro|plus|max|team|enterprise|basic|starter)$/i.test(t.trim())).join('\n');
    return { identity, nickname, avatar, usage, opened, stage: 'settings' };
  })()`, { awaitPromise: true, timeoutMs: 60000 }).catch(() => ({ identity: "", nickname: "", avatar: "", subscriptionLabel: "", usage: "", stage: "pageUnavailable" } as AccountPanel));

  let identity = maskedLogin(result.identity ?? "");
  let nickname = cleanNickname(result.nickname);
  let avatar = typeof result.avatar === "string" && (/^https:\/\//i.test(result.avatar) || /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,/i.test(result.avatar)) ? result.avatar.slice(0, 2_200_000) : "";
  let subscriptionLabel = cleanSubscriptionLabel(result.subscriptionLabel);

  // 豆包 / Dola 账号管理页常通过独立或跨域 iframe 承载，在关闭设置弹窗前通过 CDP 跨 Frame 读取可见信息。
  if (openMenu && domain !== "muse.ai" && result.stage === "account" && (!identity || !subscriptionLabel || !nickname)) {
    const frameInfo = await inspectChildAccountFrames(page, domain, !identity, !subscriptionLabel).catch(() => null);
    if (frameInfo) {
      if (!identity && frameInfo.identity) identity = frameInfo.identity;
      if (!nickname && frameInfo.nickname) nickname = frameInfo.nickname;
      if (!avatar && frameInfo.avatar) avatar = frameInfo.avatar;
      if (!subscriptionLabel && frameInfo.subscriptionLabel) subscriptionLabel = frameInfo.subscriptionLabel;
    }
  }

  if (result.opened) {
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" }).catch(() => {});
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" }).catch(() => {});
  }

  // 读取结果分类：页面能否打开、是否跳到登录页、是否读到资料，决定给用户看哪一句提示。
  // 跨域 iframe 补读可能把 empty / unavailable 变成 ok，因此在补读之后再判定一次。
  const filled = Boolean(identity || nickname || avatar || subscriptionLabel || result.usage);
  const status = classifyAccountStage(result.stage as AccountReadStage | undefined, filled);
  return { identity, nickname, avatar, subscriptionLabel, usage: result.usage ?? "", status, notice: accountReadNotice(status) };
}

export async function visibleLogin(page: MuseCdpClient, domain: string, openMenu = false) {
  return (await readAccountPanel(page, domain, openMenu)).identity;
}

export type AccountProfilePanel = {
  identity: string;
  nickname: string;
  avatar: string;
  subscriptionLabel: string;
  status: AccountReadStatus;
  notice: string;
};

const emptyProfilePanel = (): AccountProfilePanel => ({
  identity: "",
  nickname: "",
  avatar: "",
  subscriptionLabel: "",
  status: "unavailable",
  notice: accountReadNotice("unavailable"),
});

export async function accountPanelFromProfile(
  pages: { url: string; wsUrl: string }[],
  domain: string,
): Promise<AccountProfilePanel> {
  const candidates = pages.flatMap(target => {
    try {
      const { hostname, protocol, pathname } = new URL(target.url);
      if (protocol !== "https:" || (hostname !== domain && !hostname.endsWith(`.${domain}`))) return [];
      const priority = /^\/(profile|account|settings)(\/|$)/i.test(pathname) ? 0
        : /^\/(login|signin|sign-in|auth|signup|register|passport)(\/|$)/i.test(pathname) ? 2 : 1;
      return [{ target, priority }];
    } catch { return []; }
  }).sort((a, b) => a.priority - b.priority);
  // 不在其他任务页逐一打开菜单。资料页和当前工作台只查可见资料，最后只操作一个账号菜单。
  const primary = candidates[0];
  if (!primary) return emptyProfilePanel();
  let best = emptyProfilePanel();
  const statuses: AccountReadStatus[] = [];
  for (const { target, priority } of candidates.slice(0, 3)) {
    if (priority === 2 && primary.priority !== 2) continue;
    const page = new MuseCdpClient();
    try {
      await page.connect(target.wsUrl, 3000);
      const panel = await readAccountPanel(page, domain, domain !== "muse.ai" && target === primary.target);
      statuses.push(panel.status);
      if (panel.identity && !best.identity) best.identity = panel.identity;
      if (panel.nickname && !best.nickname) best.nickname = panel.nickname;
      if (panel.avatar && !best.avatar) best.avatar = panel.avatar;
      if (panel.subscriptionLabel && !best.subscriptionLabel) best.subscriptionLabel = panel.subscriptionLabel;
      // 停手条件对齐“整套资料”：身份之外还要拿到昵称或套餐。
      // 只读到 identity 就退出，会让卡片长期缺昵称、头像与订阅档位（Muse 同样适用）。
      const profileComplete = Boolean(best.identity && (best.nickname || best.subscriptionLabel));
      if (profileComplete && (domain === "muse.ai" ? Boolean(best.avatar) : Boolean(best.nickname && best.subscriptionLabel))) break;
    } catch {
      // 登录跳转或页面被任务关闭：连接本身失败时按临时读不到处理，不覆盖已识别资料。
      statuses.push("unavailable");
    }
    finally { page.close(); }
  }
  const filled = Boolean(best.identity || best.nickname || best.avatar || best.subscriptionLabel);
  best.status = filled ? "ok" : worstAccountStatus(statuses);
  best.notice = accountReadNotice(best.status);
  return best;
}

export async function loginFromProfile(pages: { url: string; wsUrl: string }[], domain: string) {
  return (await accountPanelFromProfile(pages, domain)).identity;
}
