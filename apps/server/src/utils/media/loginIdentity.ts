import { MuseCdpClient } from "@/utils/muse/cdpClient";
import { maskedLogin } from "@super-agent-tv/providers/loginAccount";

type AccountPanel = {
  identity?: string;
  nickname?: string;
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
  subscriptionLabel: string;
  usage: string;
};

const subscriptionLabelPattern = /(免费体验|标准套餐|加强套餐|高级套餐)/;

function cleanNickname(value?: string): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim().slice(0, 64);
  if (!text) return "";
  if (/^(?:设置|設定|settings|账号管理|个人资料|订阅豆包|订阅与额度管理|免费体验|标准套餐|加强套餐|高级套餐|添加账号|更多账号|退出登录|豆包|dola)$/i.test(text)) {
    return "";
  }
  if (/^(?:豆包号|ID)\s*[:：]?/i.test(text)) return "";
  if (maskedLogin(text)) return "";
  return text;
}

function cleanSubscriptionLabel(value?: string): string {
  const match = (value ?? "").match(subscriptionLabelPattern);
  return match?.[1] ?? "";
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
  for (const [i, line] of lines.entries()) {
    const email = line.match(/^(?:(?:邮箱|邮件地址|电子邮箱|email)\s*[:：]?\s*)?([\p{L}\p{N}._+*•…·＊×#＃-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)$/iu)?.[1];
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
  return { identity, nickname, subscriptionLabel };
})()`;

async function inspectChildAccountFrames(
  page: MuseCdpClient,
  domain: string,
  needIdentity: boolean,
  needTier: boolean,
): Promise<{ identity: string; nickname: string; subscriptionLabel: string }> {
  let identity = "";
  let nickname = "";
  let subscriptionLabel = "";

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
      const value = (evalRes?.result as { value?: { identity?: string; nickname?: string; subscriptionLabel?: string } | null } | undefined)?.value;
      if (!value) continue;

      if (!identity && value.identity) identity = maskedLogin(value.identity);
      if (!nickname && value.nickname) nickname = cleanNickname(value.nickname);
      if (!subscriptionLabel && value.subscriptionLabel) subscriptionLabel = cleanSubscriptionLabel(value.subscriptionLabel);
    }

    if ((!needIdentity || identity) && (!needTier || subscriptionLabel)) break;
    await new Promise(resolve => setTimeout(resolve, 400));
  } while (Date.now() < deadline);

  return { identity, nickname, subscriptionLabel };
}

// 仅从站点账号设置读取可见的脱敏账号标识、昵称、订阅档位与使用情况，不读取表单、聊天内容、浏览器存储或凭证。
export async function readAccountPanel(page: MuseCdpClient, domain: string, openMenu: boolean, readUsage = false): Promise<AccountPanelInfo> {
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
    const tierRe = /(免费体验|标准套餐|加强套餐|高级套餐)/;
    const identify = root => {
      if (!visible(root) || root.closest(outside)) return '';
      const lines = (root.innerText || '').split(/\n/).map(s => s.trim()).filter(Boolean);
      for (const [i, line] of lines.entries()) {
        const email = line.match(/^(?:(?:邮箱|邮件地址|电子邮箱|email)\s*[:：]?\s*)?([\p{L}\p{N}._+*•…·＊×#＃-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)$/iu)?.[1];
        if (email && !/^(?:support|help|contact|admin|privacy|legal|security|noreply|no-reply|feedback|service|care|hello|info|team|billing|sales)@/i.test(email)) return email;
        const prefix = /^(?:绑定)?(?:手机(?:号码|号)?|电话|電話|phone(?: number)?|mobile|tel)\s*[:：]?\s*/i;
        const number = line.replace(prefix, '').replace(/[\s().-]/g, '');
        if (/^\+?\d{1,6}[*•…·＊×xX#＃]{1,16}\d{1,4}$/.test(number)) return number;
        if (/^\+?\d{8,15}$/.test(number) && (prefix.test(line) || prefix.test(lines[i - 1] || ''))) return number;
      }
      return '';
    };
    const readNickname = root => {
      if (!visible(root) || root.closest(outside)) return '';
      const lines = (root.innerText || '').split(/\n/).map(s => s.trim()).filter(Boolean);
      for (const line of lines) {
        if (/^(?:豆包号|ID)\s*[:：]?/i.test(line)) continue;
        if (/^(?:免费体验|标准套餐|加强套餐|高级套餐|订阅豆包|设置|账号管理|个人资料|更多)$/.test(line)) continue;
        if (/@|^\+?\d[\d*•…·＊×xX#＃\s().-]{5,20}\d$/.test(line)) continue;
        if (line.length <= 40) return line;
      }
      return '';
    };
    const readTierFromSidebar = () => {
      const footer = first(document, '[data-sidebar-footer-account-menu], [data-testid="sidebar_footer_user_info"]');
      const footerMatch = footer && (footer.innerText || '').match(tierRe);
      if (footerMatch) return footerMatch[1];
      return '';
    };
    if (!safePage() && (!${JSON.stringify(openMenu)} || !await wait(safePage, 3000))) return { stage: 'redirect' };
    const profile = () => first(document, '[data-testid="settings-category-user-profile"], [data-sidebar-footer-account-menu], [data-testid="user_info"], [data-testid="account-menu"], [data-testid="user-menu"], [aria-label="个人资料"]');
    const initial = identify(profile());
    const initialNickname = !muse ? readNickname(profile()) : '';
    const initialTier = !muse ? readTierFromSidebar() : '';
    if (!${JSON.stringify(openMenu)} || (initial && !${JSON.stringify(readUsage)} && (muse || (initialNickname && initialTier)))) {
      return { identity: initial, nickname: initialNickname, subscriptionLabel: initialTier };
    }
    const dock = muse
      ? '[data-testid="hatch-dock-more"]'
      : 'button[data-testid="sidebar_footer_setting_entry"], [data-sidebar-footer-account-menu], [data-testid="chat_header_setting_button"]';
    const account = 'button[data-testid="settings-category-account"]';
    const settingsDialog = () => [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog')].find(el => visible(el) && (/^(?:设置|設定|Settings)(?:\s|$)/i.test(el.innerText.trim()) || el.querySelector(account)) && !el.querySelector('input[type="password"]'));
    const panel = () => muse ? settingsDialog() : (first(document, account) || settingsDialog());
    let opened = false;
    if (!panel()) {
      const entry = await wait(() => first(document, dock) || (muse && pick(document, /^(设置|設定|settings)$/i)), 35000);
      if (!entry) return { identity: initial, nickname: initialNickname, subscriptionLabel: initialTier, stage: 'entryMissing' };
      if (visible(entry)) click(entry); else entry.click();
      opened = true;
      const next = await wait(() => panel() || [...document.querySelectorAll('[role="menuitem"], [role="menu"] button, [data-radix-popper-content-wrapper] button, button, [role="button"], div, span')].find(el => el !== entry && !entry.contains(el) && !el.contains(entry) && visible(el) && !el.closest(outside) && (el.matches('button,[role="menuitem"],[role="button"]') || getComputedStyle(el).cursor === 'pointer') && /^(设置|設定|settings)$/i.test(el.innerText?.trim())), 2700);
      if (!panel() && next) click(next);
    }
    const surface = await wait(panel, 4000);
    if (!surface) return { identity: initial, nickname: initialNickname, subscriptionLabel: initialTier, opened, stage: 'panelMissing' };
    let identity = initial || identify(profile());
    let nickname = initialNickname || (!muse ? readNickname(profile()) : '');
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
      return { identity, nickname, subscriptionLabel, opened, stage: 'account' };
    }
    await wait(() => /词元|詞元|tokens?/i.test(surface.innerText), 5800);
    identity ||= identify(surface);
    const usage = (surface.innerText || '').split(/\n/).filter(t => !/@/.test(t) && /词元|詞元|tokens?|余额|额度|使用|重置|套餐|额外|每周|本周|weekly|usage|plan|extra|reset|免费版|免費版|专业版|專業版|团队版|團隊版|企业版|企業版|高级版|高級版|基础版|基礎版|^([\d,.]+\s*%?|free|pro|plus|max|team|enterprise|basic|starter)$/i.test(t.trim())).join('\n');
    return { identity, usage, opened, stage: 'settings' };
  })()`, { awaitPromise: true, timeoutMs: 60000 }).catch(() => ({ stage: "pageUnavailable" } as AccountPanel));

  let identity = maskedLogin(result.identity ?? "");
  let nickname = cleanNickname(result.nickname);
  let subscriptionLabel = cleanSubscriptionLabel(result.subscriptionLabel);

  // 豆包 / Dola 账号管理页常通过独立或跨域 iframe 承载，在关闭设置弹窗前通过 CDP 跨 Frame 读取可见信息。
  if (openMenu && domain !== "muse.ai" && result.stage === "account" && (!identity || !subscriptionLabel || !nickname)) {
    const frameInfo = await inspectChildAccountFrames(page, domain, !identity, !subscriptionLabel).catch(() => null);
    if (frameInfo) {
      if (!identity && frameInfo.identity) identity = frameInfo.identity;
      if (!nickname && frameInfo.nickname) nickname = frameInfo.nickname;
      if (!subscriptionLabel && frameInfo.subscriptionLabel) subscriptionLabel = frameInfo.subscriptionLabel;
    }
  }

  if (result.opened) {
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" }).catch(() => {});
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" }).catch(() => {});
  }
  return { identity, nickname, subscriptionLabel, usage: result.usage ?? "" };
}

export async function visibleLogin(page: MuseCdpClient, domain: string, openMenu = false) {
  return (await readAccountPanel(page, domain, openMenu)).identity;
}

export async function accountPanelFromProfile(
  pages: { url: string; wsUrl: string }[],
  domain: string,
): Promise<{ identity: string; nickname: string; subscriptionLabel: string }> {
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
  if (!primary) return { identity: "", nickname: "", subscriptionLabel: "" };
  let best = { identity: "", nickname: "", subscriptionLabel: "" };
  for (const { target, priority } of candidates.slice(0, 3)) {
    if (priority === 2 && primary.priority !== 2) continue;
    const page = new MuseCdpClient();
    try {
      await page.connect(target.wsUrl, 3000);
      const panel = await readAccountPanel(page, domain, domain !== "muse.ai" && target === primary.target);
      if (panel.identity && !best.identity) best.identity = panel.identity;
      if (panel.nickname && !best.nickname) best.nickname = panel.nickname;
      if (panel.subscriptionLabel && !best.subscriptionLabel) best.subscriptionLabel = panel.subscriptionLabel;
      if (best.identity && (domain === "muse.ai" || (best.nickname && best.subscriptionLabel))) return best;
    } catch { /* 登录跳转可能关闭旧标签页。 */ }
    finally { page.close(); }
  }
  return best;
}

export async function loginFromProfile(pages: { url: string; wsUrl: string }[], domain: string) {
  return (await accountPanelFromProfile(pages, domain)).identity;
}
