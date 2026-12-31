import type { Page } from "puppeteer-core";
import { checkOrigin, geminiError, navigate, readAccount, waitUntil } from "./browser";

export type Kind = "image" | "video" | "audio";

export async function isVideoToolSelected(page: Page): Promise<boolean> {
  checkOrigin(page);
  return page.evaluate(() => {
    if (location.origin !== "https://gemini.google.com") return false;
    const vis = (el: Element) => (el as HTMLElement).getClientRects().length > 0;
    // Gemini 新版视频工作台：选中「视频」工具时挂载零状态模板区或渐变标记
    if (document.querySelector("video-generation-zero-state, .video-zero-state-gradient")) return true;
    const scope = document.querySelector("input-area-v2, input-container") || document;
    const chips = [...scope.querySelectorAll('button, [role="button"], [role="chip"], input-companion-chip, [class*="chip"]')].filter(vis);
    const chipHit = chips.some(el => {
      const t = ((el as HTMLElement).innerText || "").trim().split("\n")[0]!.trim();
      const al = (el.getAttribute("aria-label") || "").trim();
      if (/^(视频|影片|Video|Create video|制作视频)$/i.test(t)) return true;
      return /视频|影片|video/i.test(al) && /已选中|selected|关闭|移除|取消|close|remove/i.test(al);
    });
    if (chipHit) return true;
    const eds = [...document.querySelectorAll('.ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"], [contenteditable="true"]')].filter(vis);
    const ph = eds.map(e => e.getAttribute("data-placeholder") || e.getAttribute("placeholder") || "").join(" ");
    return /描述视频|描述影片|描述你的视频|describe.{0,20}video/i.test(ph);
  }).catch(() => false);
}
export async function isImageToolSelected(page: Page): Promise<boolean> {
  checkOrigin(page);
  return page.evaluate(() => {
    if (location.origin !== "https://gemini.google.com") return false;
    if (location.pathname === "/image" || location.pathname.startsWith("/image/")) return true;
    const vis = (el: Element) => (el as HTMLElement).getClientRects().length > 0;
    const scope = document.querySelector("input-area-v2, input-container") || document;
    const chips = [...scope.querySelectorAll('button, [role="button"], [role="chip"], input-companion-chip, [class*="chip"]')].filter(vis);
    const chipHit = chips.some(el => {
      const t = ((el as HTMLElement).innerText || "").trim().split("\n")[0]!.trim();
      const al = (el.getAttribute("aria-label") || "").trim();
      if (/上传|upload/i.test(al)) return false;
      if (/^(?:图片|图像|制作图片|生成图片|Image|Images|Create image|Create images)$/i.test(t)) return true;
      return /图片|图像|image/i.test(al) && /已选中|selected|关闭|移除|取消|close|remove/i.test(al);
    });
    if (chipHit) return true;
    const eds = [...document.querySelectorAll('.ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"]')].filter(vis);
    const ph = eds.map(e => e.getAttribute("data-placeholder") || e.getAttribute("placeholder") || "").join(" ");
    return /描述你的图片|描述图片|描述要创作|describe.{0,24}image/i.test(ph);
  }).catch(() => false);
}

const toolNames = {
  image: /^(?:制作图片|生成图片|建立圖像|生成圖片|create images?|generate images?)$/i,
  video: /^(?:制作视频|生成视频|建立影片|生成影片|create videos?|generate videos?)$/i,
  audio: /^(?:制作音乐|生成音乐|創作音樂|製作音樂|create music|generate music)$/i,
};
export const editor = '.ql-editor[contenteditable="true"][role="textbox"],rich-textarea [contenteditable="true"]:not(.ql-clipboard),textarea[aria-label*="Gemini"]';
const tools = 'button[aria-label="上传和工具"],button[aria-label="上傳和工具"],button[aria-label*="Upload" i][aria-label*="tool" i],button[aria-label="Tools"],button[aria-label="工具"]';

export async function clickOption(page: Page, selector: string, pattern: RegExp) {
  checkOrigin(page);
  return page.evaluate((selector, pattern) => {
    const matches = new RegExp(pattern, "i");
    if (location.origin !== "https://gemini.google.com") return false;
    const candidate = Array.from(document.querySelectorAll<HTMLElement>(selector)).find(item => {
      // Gemini's current toolbox uses role=menuitemcheckbox and places the
      // visible option inside an ancestor carrying aria-hidden from the
      // transition layer. Checking the option itself avoids rejecting the
      // active menu item during that animation.
      if (!item.getClientRects().length || item.matches(":disabled,[aria-disabled=true]")) return false;
      const label = item.getAttribute("aria-label") || "";
      return matches.test(label.trim()) || matches.test(item.innerText.trim().split("\n")[0]!.trim());
    });
    if (!candidate) return false;
    candidate.click();
    return true;
  }, selector, pattern.source);
}

// 仅读取当前创作区和展开的菜单，不检索侧栏、历史会话或模板卡片。
export async function readComposer(page: Page) {
  checkOrigin(page);
  return page.evaluate(selector => {
    const box = Array.from(document.querySelectorAll<HTMLElement>(selector)).find(el => el.getClientRects().length);
    const scope = box?.closest("input-area-v2,input-area,chat-window") ?? document.querySelector("#xap-skip-link-target");
    const describe = (el: HTMLElement) => ({
      text: (el.innerText ?? "").trim().slice(0, 68), label: el.getAttribute("aria-label") ?? "",
      id: el.getAttribute("data-test-id") ?? "", role: el.getAttribute("role") ?? "",
      disabled: el.matches(":disabled,[aria-disabled=true]"),
    });
    const controls = Array.from(scope?.querySelectorAll<HTMLElement>("button,[role=button],[role=combobox]") ?? [])
      .filter(el => el.getClientRects().length && !el.closest("media-gen-template-carousel,template-filter-chips,model-response,user-query")).map(describe);
    const menu = Array.from(document.querySelectorAll<HTMLElement>('[role^="menuitem"],[role=menu] button,[role=option],[role=dialog] button'))
      .filter(el => el.getClientRects().length).map(describe);
    const upload = Array.from(document.querySelectorAll<HTMLInputElement>('input[type=file]'))
      .filter(input => /image|video|audio|\.jpg|\.mp4|\.mp3/i.test(input.accept))
      .map(input => ({ accept: input.accept.slice(0, 150), multiple: input.multiple }));
    return { path: location.pathname, placeholder: box?.getAttribute("data-placeholder") ?? box?.getAttribute("placeholder"),
      editable: !!box, controls, menu, upload };
  }, editor);
}

export async function isGeminiTemporaryChatActive(page: Page): Promise<boolean> {
  checkOrigin(page);
  return page.evaluate(() => {
    if (location.origin !== "https://gemini.google.com") return false;
    const buttons = [...document.querySelectorAll<HTMLElement>("button, [role='button']")].filter(btn => btn.getClientRects().length);
    const hasToggle = buttons.some(btn => {
      const label = (btn.getAttribute("aria-label") || btn.innerText || "").trim();
      return /关闭临时对话|關閉臨時對話|结束临时对话|close temporary chat|turn off temporary chat|exit temporary chat/i.test(label);
    });
    if (hasToggle) return true;
    // 部分版本顶部横幅显示「临时对话不会显示在…」，但不提供「关闭临时对话」按钮。
    const text = (document.querySelector("main, chat-window, .content-container")?.textContent || document.body.textContent || "").slice(0, 6000);
    return /临时对话不会显示|臨時對話不會顯示|temporary chat.*(?:won't|will not|not appear)/i.test(text);
  }).catch(() => false);
}

/**
 * 开启 Gemini 官方「临时对话 / Temporary Chat」：
 * 轮询等待 Angular 水合挂载「开启临时对话」按钮并点击（绝不再次 navigate('/app')，否则临时对话模式会被刷新掉）。
 */
export async function ensureGeminiTemporaryChat(page: Page, signal?: AbortSignal): Promise<boolean> {
  checkOrigin(page);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    checkOrigin(page);
    if (await isGeminiTemporaryChatActive(page)) return true;
    // 必须在页内精确按 aria-label 匹配，避免 clickOption 的 innerText 首行空匹配到别的按钮。
    const clicked = await page.evaluate(() => {
      const patterns = [/开启临时对话/, /開啟臨時對話/, /start temporary chat/i, /^temporary chat$/i];
      const btn = [...document.querySelectorAll<HTMLElement>("button, [role='button']")].find(b => {
        if (!b.getClientRects().length || b.matches(":disabled,[aria-disabled='true']")) return false;
        const s = (b.getAttribute("aria-label") || b.innerText || "").trim();
        return patterns.some(re => re.test(s)) && !/关闭|關閉|close|turn off|exit/i.test(s);
      });
      if (!btn) return false;
      btn.click();
      return true;
    }).catch(() => false);
    if (clicked) {
      for (let i = 0; i < 10; i++) {
        await Bun.sleep(400);
        if (await isGeminiTemporaryChatActive(page)) return true;
      }
    } else {
      await Bun.sleep(600);
    }
  }
  return isGeminiTemporaryChatActive(page);
}

/**
 * 兜底清理意外产生的普通会话（例如临时对话未生效或会话跳转产生 /app/<id>）：
 * 通过官方内部删除 RPC（Batchexecute bard/com.… 或侧边栏菜单）删除本次新建的会话，确保历史记录干净。
 */
export async function deleteCurrentGeminiConversationIfNormal(page: Page, _tempActive: boolean, targetPath?: string): Promise<void> {
  try {
    let convPath = targetPath || "";
    if (!convPath) {
      const isTempNow = await isGeminiTemporaryChatActive(page).catch(() => false);
      if (isTempNow) return;
      convPath = await page.evaluate(() => {
        const m = location.pathname.match(/^(\/app\/[a-z0-9_-]+)$/i);
        return m ? m[1] : "";
      }).catch(() => "");
    }
    if (!convPath) return;

    if (!page.url().includes(convPath)) {
      await page.goto(`https://gemini.google.com${convPath}`, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => null);
      await Bun.sleep(6000);
    } else {
      await Bun.sleep(1500);
    }

    const tryDeleteViaMenu = async () => {
      // 1) 点击对话右上角「打开对话操作菜单。」（绝不能点侧边栏「更多选项」，那是展开分组的按钮）
      const openedMenu = await page.evaluate(() => {
        const all = [...document.querySelectorAll<HTMLElement>("button[aria-label], [role='button'][aria-label]")].filter(b => b.getClientRects().length);
        const btn = all.find(b => /打开对话操作菜单|對話操作選單|open conversation actions|conversation options menu|chat options menu/i.test(b.getAttribute("aria-label") || ""));
        if (!btn) return false;
        btn.click();
        return true;
      }).catch(() => false);

      if (!openedMenu) {
        // 退路：侧边栏该会话项的「“<标题>”的更多选项」按钮
        const openedSide = await page.evaluate((path) => {
          const anchor = [...document.querySelectorAll<HTMLAnchorElement>("a[href]")].find(a => {
            try { return new URL(a.href, location.origin).pathname === path; } catch { return false; }
          });
          if (!anchor) return false;
          const item = anchor.closest("gem-nav-list-item, li, [role='listitem']") || anchor.parentElement;
          if (!item) return false;
          const btn = item.querySelector<HTMLElement>("button[aria-label*='更多选项'], button[aria-label*='more options' i]");
          if (!btn) return false;
          btn.click();
          return true;
        }, convPath).catch(() => false);
        if (!openedSide) return false;
      }

      await Bun.sleep(1200);

      // 2) 点击菜单里的「删除」
      const clickedDelete = await page.evaluate(() => {
        const candidates = [...document.querySelectorAll<HTMLElement>("[role='menuitem'], [role='menuitemcheckbox'], [role='menu'] button, mat-menu button, .mat-mdc-menu-panel button, .mat-mdc-menu-panel [role='menuitem'], button")]
          .filter(e => e.getClientRects().length);
        // 优先菜单容器内的项，其次文本恰为「删除」的按钮（排除带「的更多选项」的侧栏按钮）
        const item = candidates.find(e => {
          const t = (e.innerText || "").trim();
          const a = (e.getAttribute("aria-label") || "").trim();
          return /^[【\[]?删除$|^(删除|刪除|Delete)$/i.test(t) || /^删除$/i.test(a);
        }) || candidates.find(e => /^删除/i.test((e.innerText || "").trim()) && (e.innerText || "").trim().length <= 6);
        if (!item) return false;
        item.click();
        return true;
      }).catch(() => false);

      if (!clickedDelete) {
        await page.keyboard.press("Escape").catch(() => {});
        return false;
      }

      await Bun.sleep(1200);

      // 3) 确认弹窗里的「删除」
      await page.evaluate(() => {
        const dialogs = [...document.querySelectorAll<HTMLElement>("[role='dialog'], mat-dialog-container, .mat-mdc-dialog-container, .cdk-dialog-container")].filter(d => d.getClientRects().length);
        const scope = dialogs.length ? dialogs : [document];
        for (const root of scope) {
          const btns = [...root.querySelectorAll<HTMLElement>("button")].filter(b => b.getClientRects().length);
          const confirm = btns.find(b => /^(删除|刪除|Delete)$/i.test((b.innerText || "").trim()));
          if (confirm) { confirm.click(); break; }
        }
      }).catch(() => {});

      await Bun.sleep(3500);
      // 4) 检查对话是否已从侧边栏/页面消失
      const gone = await page.evaluate((path) => {
        const inSidebar = [...document.querySelectorAll<HTMLAnchorElement>("gem-nav-list-item a[href], bard-sidenav a[href], side-navigation-v2 a[href]")]
          .some(a => { try { return new URL(a.href, location.origin).pathname === path; } catch { return false; } });
        return !inSidebar;
      }, convPath).catch(() => false);
      return gone;
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      if (await tryDeleteViaMenu()) return;
      await Bun.sleep(1500);
    }
  } catch {
    // best-effort cleanup only
  }
}

export async function openComposer(page: Page, kind: Kind, email: string, signal?: AbortSignal, options?: { skipNavigate?: boolean }) {
  if (!options?.skipNavigate) {
    await navigate(page, "/app", signal);
    await readAccount(page, email, signal);
  }
  const menu = '[role="menu"] button,[role^="menuitem"],[role="menu"] [role=button]';
  await waitUntil(() => clickOption(page, tools, /.+/), 24000, "未找到 Gemini 的上传和工具菜单。", signal);
  // Select the tool exactly once.  Retrying the click while waiting for the
  // composer to hydrate can open duplicate Gemini media windows for one task.
  // The menu is transient, so a later poll must only inspect the composer.
  let selectedOnce = await clickOption(page, menu, toolNames[kind]);
  if (!selectedOnce) {
    selectedOnce = await page.evaluate(pattern => {
      const re = new RegExp(pattern, "i");
      const candidate = [...document.querySelectorAll<HTMLElement>('button,[role="menuitem"],[role="menuitemcheckbox"],[role="option"]')]
        .find(item => item.getClientRects().length && re.test(item.innerText.trim().split("\n")[0] ?? ""));
      if (!candidate) return false;
      candidate.click();
      return true;
    }, toolNames[kind].source).catch(() => false);
  }
  if (!selectedOnce) {
    // Some builds nest the option below “More tools”. Open that submenu once,
    // then perform one final selection.
    await clickOption(page, menu, /^(更多工具|more tools)$/i);
    await waitUntil(() => clickOption(page, menu, toolNames[kind]), 8000, "未找到 Gemini 创作模式。", signal);
  }
  return waitUntil(async () => {
    // New Gemini accounts may show a one-time Omni onboarding dialog after
    // selecting video. It blocks the composer while leaving the selected tool
    // mounted underneath. Dismiss only this non-binding introduction.
    await clickOption(page, '[role="dialog"] button, .cdk-overlay-pane button', /^(?:立即体验|try it|got it|同意|agree|continue)$/i).catch(() => false);
    const state = await readComposer(page);
    const hint = [state.placeholder, ...state.controls.map(item => item.label)].join(" ");
    const selected = kind === "image" ? /图片|圖像|圖片|image/i : kind === "video" ? /视频|影片|video/i : /音乐|音樂|music|track|song/i;
    // Gemini keeps its upload menu mounted after selecting a media tool. The editable
    // placeholder and selected chip are authoritative, so ignore that still-mounted menu.
    const openToolMenu = state.menu.filter(item => /上传|云端硬盘|Google 相册|Google Photos|文件|Drive|立即体验/i.test(`${item.text} ${item.label}`));
    const videoWorkspace = kind === "video" ? await isVideoToolSelected(page) : false;
    if (state.editable && ((selected.test(hint) && (openToolMenu.length < state.menu.length || /^(?:描述视频|描述要创作的音乐|描述你的图片|问问 Gemini)/i.test(state.placeholder ?? ""))) || videoWorkspace)) return state;
    return;
  }, 30000, "未能确认 Gemini 创作模式，未提交任务。", signal);
}
