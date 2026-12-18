import { readFile, readdir, stat } from "@super-agent-tv/file";
import { join } from "node:path";
import { withForeground, withNativeDownload } from "@/utils/media/taskTabs";
import type { MuseCdpClient } from "@/utils/muse/cdpClient";

// 豆包的图片、视频共用这个悬浮按钮。让网页按当前账号已保存的水印设置下载，绝不操作开关或确认弹窗。
export const officialControl = String.raw`((card, click) => {
  if (location.origin !== 'https://www.doubao.com' || !card?.isConnected || card.closest('[hidden],[inert],[aria-hidden=true],[aria-busy=true],[aria-disabled=true]')) return;
  if ([...document.querySelectorAll('[role=dialog],[aria-modal=true],dialog[open]')].some(n => n.getClientRects().length)) return;
  if (!click) {
    card.scrollIntoView({block:'center',inline:'center'});
    const r = card.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = r.width && r.height ? document.elementFromPoint(x, y) : null;
    if (hit && card.contains(hit)) {
      const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerType: 'mouse' };
      try {
        for (const target of [card, hit]) {
          target.dispatchEvent(new PointerEvent('pointerover', opts));
          target.dispatchEvent(new PointerEvent('pointerenter', { ...opts, bubbles: false }));
          target.dispatchEvent(new MouseEvent('mouseover', opts));
          target.dispatchEvent(new MouseEvent('mouseenter', { ...opts, bubbles: false }));
          target.dispatchEvent(new MouseEvent('mousemove', opts));
        }
      } catch {}
      return { x, y };
    }
    return;
  }
  // 卡片悬停时可能同时挂载可见按钮与隐藏副本，只取当前真正可点击的那一个。
  const buttons = [...card.querySelectorAll('[data-testid=edit_image_hover_tag_download_btn]')]
    .filter(n => n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden' && !n.closest('[disabled],[aria-disabled=true],[aria-busy=true],[hidden],[inert],[aria-hidden=true]'));
  if (buttons.length !== 1) return;
  const button = buttons[0];
  if (/付费|购买|授权|同意|承诺|开通|会员|消耗|积分|登录|验证|预览|封面|禁止下载|不可下载/.test([button.innerText,button.title,button.getAttribute('aria-label')].join(' '))) return;
  const r = button.getBoundingClientRect();
  if (!button.contains(document.elementFromPoint(r.left + r.width / 2,r.top + r.height / 2))) return;
  button.click();
  return { clicked: true };
})`;

export type OfficialAction = { x?: number; y?: number; clicked?: boolean };

export function downloadOfficialFile(page: MuseCdpClient, directory: string, locate: (click: boolean) => Promise<OfficialAction | undefined>, signal?: AbortSignal) {
  return withNativeDownload(page, directory, async () => {
    const before = new Set(await readdir(directory));
    const clicked = await withForeground(page, async () => {
      const point = await locate(false);
      if (point?.x == null || point.y == null) return false;
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
      // 悬停可能触发重绘，点击前必须重新核对原会话、回复和卡片。
      for (let i = 0; i < 8; i++) {
        await Bun.sleep(150);
        signal?.throwIfAborted();
        if ((await locate(true))?.clicked) return true;
      }
      return false;
    }, signal);
    if (!clicked) return;
    // 已点击后不重复触发。网页未启动下载或文件停止增长时释放账号下载锁，保留回执供复查。
    let lastProgress = Date.now();
    let received = 0;
    let previousSize = 0;
    while (true) {
      await Bun.sleep(200);
      signal?.throwIfAborted();
      if (!page.isOpen) throw new Error("豆包页面连接已断开，未取得完整下载文件");
      const fresh = (await readdir(directory)).filter(name => !before.has(name));
      const files = fresh.filter(name => !/\.(crdownload|tmp|part)$/i.test(name));
      for (const name of fresh) {
        const size = await stat(join(directory, name)).then(info => info.size, () => 0);
        if (size > received) {
          received = size;
          lastProgress = Date.now();
        }
      }
      if (Date.now() - lastProgress >= 90000) throw new Error("豆包官方下载未启动或已停滞，请复查原任务");
      if (files.length > 1) throw new Error("豆包官方下载结果不唯一，未写入画布");
      if (!files[0]) {
        if (await page.js(`Array.from(document.querySelectorAll('[role=dialog],[aria-modal=true],dialog[open]')).some(n => n.getClientRects().length)`)) {
          throw new Error("豆包官方下载需要确认，请在原对话检查「AI 生成水印设置」或授权提示，未自动同意");
        }
        continue;
      }
      const path = join(directory, files[0]);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile() || !info.size) continue;
      if (info.size > 100 * 1024 * 1024) throw new Error("豆包官方下载文件超过 100 MB");
      if (info.size === previousSize) return new Uint8Array(await readFile(path));
      previousSize = info.size;
    }
  });
}
