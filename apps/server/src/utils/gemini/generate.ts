import type { Browser, ElementHandle, Page } from "puppeteer-core";
import { existsSync, mkdir, readFile, writeFile, unlink } from "@super-agent-tv/file";
import { mkdir as fsMkdir, readdir as fsReaddir, readFile as fsReadFile, rm as fsRm, stat as fsStat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { writeWorkspaceFile } from "@/utils/workspace/files";
import { account, accounts, pageCapabilities, refreshAccount, refreshQuota } from "./engine";
import { ensureProfile, saveAccount, type GeminiAccount } from "./accountStore";
import { withBrowser, navigate, readAccount, prepareHeadlessPage, injectCookiesToPage, harvestGoogleCookies, isProfileBrowserBusy } from "./browser";
import { openComposer, readComposer, ensureGeminiTemporaryChat, isGeminiTemporaryChatActive, deleteCurrentGeminiConversationIfNormal, isVideoToolSelected, isImageToolSelected, clickOption } from "./composer";
import { ensureEnglishPrompt } from "@/utils/media/promptEnglish";
import { resolveLiveProxy } from "@/utils/chatgpt/apiClient";
import { isPolicyRefusalText, matchPlatformQuotaText, matchTransientErrorText, sniffRasterImage } from "@/utils/media/platformReply";

type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };
export type MediaAsset = { mediaType: "image" | "video" | "audio"; type: "binary"; data: Uint8Array; mimeType: string; name?: string };
export type GeminiProgress = {
  stage: "preparing" | "submitting" | "queued" | "generating" | "downloading" | "saving";
  percent?: number;
  message?: string;
  exact?: boolean;
  replyText?: string;
};
const origin = "https://gemini.google.com";
// 生成与取回阶段不设时长上限：一旦提交被平台受理，持续轮询直至拿到成品、平台明确报错或用户主动取消。
const sleepAbortable = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason ?? new DOMException("生成已取消", "AbortError")); return; }
  const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new DOMException("生成已取消", "AbortError")); };
  signal?.addEventListener("abort", onAbort, { once: true });
});
const generationQueues = new Map<string, Promise<unknown>>();

function withGenerationLock<T>(id: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  // 同一 Gemini 账号的并发任务按先进先出串行排队，避免同账号网页状态冲突或直接 409 失败。
  // 排队或执行时响应取消信号：取消立即通知调用方，但队列尾部仍等实际 run 结束，避免下一任务与残留任务并发。
  const prev = generationQueues.get(id) ?? Promise.resolve();
  const execPromise = prev.then(
    () => { signal?.throwIfAborted(); return run(); },
    () => { signal?.throwIfAborted(); return run(); },
  );
  const settled = execPromise.then(() => undefined, () => undefined);
  generationQueues.set(id, settled);
  void settled.then(() => {
    if (generationQueues.get(id) === settled) generationQueues.delete(id);
  });
  if (!signal) return execPromise;
  return new Promise<T>((resolve, reject) => {
    let onAbort!: () => void;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    onAbort = () => { cleanup(); reject(signal.reason ?? new DOMException("生成已取消", "AbortError")); };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener("abort", onAbort, { once: true });
    execPromise.then(
      value => { cleanup(); resolve(value); },
      cause => { cleanup(); reject(cause); },
    );
  });
}

async function inputBytes(input: MediaInput) {
  if (input.type === "binary") return input.data;
  if (input.type === "base64") return Uint8Array.from(Buffer.from(input.data.replace(/^data:[^;]+;base64,/, ""), "base64"));
  const response = await fetch(input.url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`读取参考素材失败：HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function writeReferences(inputs: MediaInput[], id: string, options: { maxImageDimension?: number } = {}) {
  const profile = account(id).profile;
  if (!profile) throw new Error("Gemini 账号尚未绑定独立 Profile");
  const root = ensureProfile(profile);
  const paths: string[] = [];
  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index]!;
    const extension = input.name?.match(/\.[a-z\d]+$/i)?.[0] ?? ({ "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "video/mp4": ".mp4", "video/quicktime": ".mov", "audio/mpeg": ".mp3", "audio/wav": ".wav" } as Record<string, string>)[input.mimeType ?? ""] ?? ".bin";
    const path = join(root, `.reference-${index}-${Date.now()}${extension}`);
    let bytes = await inputBytes(input);
    // Gemini Video's web uploader is considerably more reliable with a
    // compact reference image.  Keep the original canvas asset untouched and
    // downscale only the temporary upload copy when a caller requests it.
    if (options.maxImageDimension && /^image\//i.test(input.mimeType ?? "")) {
      try {
        const image = new Bun.Image(bytes, { maxPixels: 48_000_000 });
        const metadata = await image.metadata();
        const longest = Math.max(metadata.width, metadata.height);
        if (longest > options.maxImageDimension) {
          const scale = options.maxImageDimension / longest;
          bytes = await image.resize(
            Math.max(1, Math.round(metadata.width * scale)),
            Math.max(1, Math.round(metadata.height * scale)),
            { fit: "fill" },
          ).png({ compressionLevel: 6 }).bytes();
        }
      } catch {
        // Let Gemini receive the original bytes if an optional resize fails.
      }
    }
    await writeFile(path, bytes);
    paths.push(path);
  }
  return paths;
}

// Gemini keeps several hidden file inputs mounted at the same time.  The
// first one is often the generic document picker, while image/video creation
// uses the input whose accept attribute names the corresponding media.  Pick
// the media input explicitly so reference uploads do not silently go to the
// document picker.
async function mediaUploadInput(page: Page, media: "image" | "video" | "audio") {
  const patterns = media === "image" ? [
    'input[type="file"][accept*="image" i]',
  ] : media === "video" ? [
    'input[type="file"][accept*="video" i]',
    'input[type="file"][accept*="image" i][accept*="video" i]',
  ] : [
    'input[type="file"][accept*="audio" i]',
  ];
  for (const selector of patterns) {
    const input = await page.$(selector) as ElementHandle<HTMLInputElement> | null;
    if (input) return input;
  }
  // A few localized/older Gemini builds omit accept.  Keep a conservative
  // fallback only when there is a single file input, avoiding the document
  // picker when multiple inputs are present.
  const inputs = await page.$$('input[type="file"]') as ElementHandle<HTMLInputElement>[];
  return inputs.length === 1 ? inputs[0] : undefined;
}

async function closeComposerOverlays(page: Page) {
  for (let i = 0; i < 4; i++) {
    // 严禁按 Escape：在 Gemini 创作器中 Escape 会直接取消已选中的「视频/图片/音乐」工具 chip！
    // 仅在确有打开的菜单浮层时点击 backdrop 关闭菜单，不触碰已选工具 chip。
    await page.evaluate(() => {
      // 关闭仍展开的 Angular CDK 菜单浮层（避免遮罩拦截发送按钮点击）
      const backdrops = [...document.querySelectorAll('.cdk-overlay-backdrop-showing')] as HTMLElement[];
      for (const b of backdrops) { try { b.click(); } catch {} }
    }).catch(() => {});
    await new Promise(r => setTimeout(r, 300));
    const stillOpen = await page.evaluate(() => {
      return [...document.querySelectorAll('[role="menu"] button, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]')]
        .filter((e: any) => e.getClientRects().length > 0 && !e.closest('model-response, user-query')).length;
    }).catch(() => 0);
    if (!stillOpen) break;
  }
}

async function uploadMediaReferences(page: Page, paths: string[], media: "image" | "video" | "audio") {
  await closeComposerOverlays(page);
  const onlyImages = paths.every(p => /\.(jpe?g|png|webp|gif)$/i.test(p));
  const selectors = media === "image"
    ? ['input[type="file"][accept*="image" i]']
    : media === "video"
      ? (onlyImages
          ? ['input[type="file"][accept*="image" i][accept*="video" i]', 'input[type="file"][accept*="image" i]']
          : ['input[type="file"][accept*="image" i][accept*="video" i]', 'input[type="file"][accept*="video" i]'])
      : ['input[type="file"][accept*="audio" i]'];
  const candidates: ElementHandle<HTMLInputElement>[] = [];
  for (const selector of selectors) {
    for (const input of await page.$$(selector) as ElementHandle<HTMLInputElement>[]) {
      // 排除只接受 video/* 而不接受 image/* 的输入框来上传图片
      const accept = await input.evaluate((el: any) => String(el.accept || "").toLowerCase()).catch(() => "");
      if (onlyImages && media === "video" && accept && !accept.includes("image")) continue;
      if (!candidates.includes(input)) candidates.push(input);
    }
  }
  if (!candidates.length) {
    const fallback = await mediaUploadInput(page, media);
    if (fallback) candidates.push(fallback);
  }
  if (!candidates.length) throw new Error(`Gemini ${media === "image" ? "生图" : media === "video" ? "生视频" : "音乐"}未找到可用的媒体上传入口`);

  const beforeThumbs = await page.evaluate(() =>
    [...document.querySelectorAll('img')].filter((i: any) => !i.closest('aside,nav,model-response,user-query,chat-history') && (i.src.startsWith('blob:') || i.src.startsWith('data:image'))) .length
  ).catch(() => 0);

  let lastError: unknown;
  let uploadedOk = false;
  for (const input of candidates) {
    try {
      await input.uploadFile(...paths);
      uploadedOk = true;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!uploadedOk) throw new Error(`Gemini 参考上传失败，请检查文件后重试。${lastError ? ` ${String(lastError)}` : ""}`);

  // 关闭上传菜单，并等待参考图预览挂载完成
  await closeComposerOverlays(page);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 1200));
    const st = await page.evaluate(() => {
      const thumbs = [...document.querySelectorAll('img')].filter((i: any) => !i.closest('aside,nav,model-response,user-query,chat-history') && (i.src.startsWith('blob:') || i.src.startsWith('data:image'))).length;
      const progress = [...document.querySelectorAll('[role="progressbar"]')].filter((e: any) => e.getClientRects().length > 0).length;
      return { thumbs, progress };
    }).catch(() => ({ thumbs: 0, progress: 1 }));
    if (st.thumbs >= Math.min(paths.length, 1) && st.progress === 0) {
      // 再稳定 2 个周期确保所有文件上传完成
      await new Promise(r => setTimeout(r, 2500));
      await closeComposerOverlays(page);
      return;
    }
  }
  await closeComposerOverlays(page);
}

async function promptBox(page: Page) {
  const selectors = ['[aria-label="为 Gemini 输入提示"]', '[aria-label*="Gemini" i][contenteditable="true"]', '[data-test-id="chat-input"]', "textarea", '[contenteditable="true"]', '[role="textbox"]'];
  await page.waitForFunction(items => items.some((selector: string) => document.querySelector(selector)), { timeout: 30000 }, selectors).catch(() => {});
  for (const selector of selectors) {
    const handle = await page.$(selector);
    if (handle && await handle.boundingBox().catch(() => null)) return handle;
  }
  throw new Error("未找到 Gemini 提示词输入框");
}

async function fillGeminiEditor(box: ElementHandle<Element>, prompt: string): Promise<boolean> {
  const promptTail = prompt.trim().replace(/\s+/g, "").slice(-20);
  const promptHead = prompt.trim().replace(/\s+/g, "").slice(0, 20);
  for (let attempt = 0; attempt < 4; attempt++) {
    await box.click().catch(() => {});
    await box.focus().catch(() => {});
    await box.evaluate((element: any, text: string) => {
      const isInput = element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement;
      element.focus();
      if (isInput) {
        const setter = Object.getOwnPropertyDescriptor(element.constructor.prototype, "value")?.set;
        if (setter) setter.call(element, ""); else element.value = "";
        element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
        if (setter) setter.call(element, text); else element.value = text;
        element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
        return;
      }
      // Quill contenteditable：先全选清空，再单次 insertText。严禁 paste + insertText 双写造成正文重复/粘连。
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(element);
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand("delete", false);
      document.execCommand("insertText", false, text);
      if (!(element.innerText || "").replace(/\s+/g, "").includes(text.replace(/\s+/g, "").slice(-12))) {
        element.textContent = text;
      }
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    }, prompt).catch(() => {});
    await new Promise(r => setTimeout(r, 450));
    const ok = await page2EditorHas(box, promptHead, promptTail).catch(() => false);
    if (ok) return true;
  }
  return false;
}

async function page2EditorHas(box: ElementHandle<Element>, head: string, tail: string) {
  return box.evaluate((el: any, h: string, t: string) => {
    const actual = String(el.innerText ?? el.value ?? el.textContent ?? "").replace(/\s+/g, "");
    return h.length > 0 && t.length > 0 && actual.includes(h) && actual.includes(t);
  }, head, tail);
}

export async function submitPrompt(page: Page, prompt: string, beforeSend?: () => Promise<void>) {
  await page.evaluate(() => {
    const button = [...document.querySelectorAll<HTMLElement>('[role="dialog"] button, .cdk-overlay-pane button')]
      .find(item => item.getClientRects().length && /^(?:同意|agree|continue|立即体验)$/i.test((item.innerText || item.getAttribute("aria-label") || "").trim()));
    button?.click();
  }).catch(() => {});

  // 先确保工具 chip 处于选中态（已选中时 beforeSend 内部绝不重复点击），再填提示词，避免切工具清空草稿。
  if (beforeSend) await beforeSend();
  await closeComposerOverlays(page);

  const box = await promptBox(page);
  const filled = await fillGeminiEditor(box, prompt);
  if (!filled) {
    throw Object.assign(new Error("未能将完整提示词填入 Gemini 输入框，正在自动重试"), { code: "GEMINI_TRANSIENT", status: 503 });
  }

  const promptTail = prompt.trim().replace(/\s+/g, "").slice(-20);
  const baseline = await page.evaluate(() => ({
    userCount: document.querySelectorAll("user-query, user-query-container").length,
    path: location.pathname,
  })).catch(() => ({ userCount: 0, path: location.pathname }));

  const readSendState = () => page.evaluate((tail) => {
    const eds = [...document.querySelectorAll('.ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"], [contenteditable="true"], textarea')]
      .filter((e: any) => e.getClientRects().length > 0 && !e.classList.contains("ql-clipboard") && e.getAttribute("aria-hidden") !== "true") as HTMLElement[];
    const txt = eds.map(e => (e as any).innerText || (e as any).value || "").join(" ").replace(/\s+/g, "");
    const stillInEditor = tail ? txt.includes(tail) : txt.length > 0;
    return { stillInEditor, editorEmpty: txt.length === 0 };
  }, promptTail).catch(() => ({ stillInEditor: true, editorEmpty: false }));

  const clickSend = () => page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b: any) => {
      if (b.getClientRects().length === 0) return false;
      const al = (b.getAttribute("aria-label") || "").trim();
      const dt = (b.getAttribute("data-test-id") || "").toLowerCase();
      if (/停止|stop|cancel|取消/i.test(al + " " + dt)) return false;
      if (b.querySelector("mat-icon") && /^(stop|close)$/i.test((b.querySelector("mat-icon")?.textContent || "").trim())) return false;
      return /^(发送|发送消息|发送提示|Send|Send message|Send prompt)$/i.test(al) || /^(send|send-button|chat-send-button)$/i.test(dt);
    }) as HTMLButtonElement | undefined;
    if (btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
      btn.click();
      return true;
    }
    return false;
  }).catch(() => false);

  const sendDeadline = Date.now() + 90_000;
  let lastClickAt = 0;
  let emptySince = 0;
  const isSentConfirmed = async () => page.evaluate((baseCount, basePath) =>
    document.querySelectorAll("user-query, user-query-container").length > baseCount ||
    (location.pathname.startsWith("/app/") && location.pathname !== basePath) ||
    [...document.querySelectorAll("button[aria-label]")].some(b => /停止|stop generating|stop response/i.test(b.getAttribute("aria-label") || "") && b.getClientRects().length > 0),
    baseline.userCount, baseline.path,
  ).catch(() => false);

  while (Date.now() < sendDeadline) {
    const state = await readSendState();
    if (state.editorEmpty) {
      if (!emptySince) emptySince = Date.now();
      if (Date.now() - emptySince >= 1800) {
        if (await isSentConfirmed()) return;
        await fillGeminiEditor(box, prompt);
        emptySince = 0;
        lastClickAt = 0;
        continue;
      }
    } else {
      emptySince = 0;
      if (Date.now() - lastClickAt >= 2500) {
        lastClickAt = Date.now();
        const clicked = await clickSend();
        if (!clicked) await box.press("Enter").catch(() => {});
      }
    }
    await new Promise(r => setTimeout(r, 400));
  }

  throw Object.assign(new Error("Gemini 提示词未能成功发送（平台未确认新会话轮次，正在自动重试）"), { code: "GEMINI_TRANSIENT", status: 503 });
}

async function selectVideoRatio(page: Page, ratio?: string) {
  if (!ratio || !["16:9", "9:16"].includes(ratio)) return;
  await closeComposerOverlays(page);
  await page.evaluate(() => {
    const scope = document.querySelector("input-area-v2, input-container, chat-window") || document;
    const btn = [...scope.querySelectorAll<HTMLElement>("button, [role='button']")].find(e => {
      if (!e.getClientRects().length) return false;
      const al = e.getAttribute("aria-label") || "";
      const tx = (e.innerText || "").trim();
      return /宽高比|画面比例|比例|aspect/i.test(al) || /^(横向|纵向|16:9|9:16)$/.test(tx);
    });
    (btn as HTMLElement | undefined)?.click();
  }).catch(() => {});
  const pattern = ratio === "9:16" ? /纵向|portrait|9:16/i : /横向|landscape|16:9/i;
  await page.waitForFunction(source => [...document.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="option"]')].some((e: any) => new RegExp(source, "i").test(`${e.innerText} ${e.getAttribute("aria-label") ?? ""}`)), { timeout: 5000 }, pattern.source).catch(() => {});
  await page.evaluate(source => {
    const re = new RegExp(source, "i");
    const e = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"], [role="option"]')].find(x => x.getClientRects().length && re.test(`${x.innerText} ${x.getAttribute("aria-label") ?? ""}`));
    e?.click();
  }, pattern.source).catch(() => {});
  await closeComposerOverlays(page);
}

async function selectMusicDuration(page: Page, duration: "short" | "full") {
  await page.waitForFunction(() => [...document.querySelectorAll("button")].some((e: any) => /^(?:时长|Duration)$/i.test(e.innerText.trim())), { timeout: 12000 }).catch(() => {});
  await page.evaluate(() => { const b = [...document.querySelectorAll("button")].find((e: any) => /^(?:时长|Duration)$/i.test(e.innerText.trim())) as HTMLElement; b?.click(); });
  const pattern = duration === "full" ? /标准|完整|standard|full/i : /短版|短曲|short/i;
  await page.waitForFunction(source => [...document.querySelectorAll('[role="menuitemradio"]')].some((e: any) => new RegExp(source, "i").test(`${e.innerText} ${e.getAttribute("aria-label") ?? ""}`)), { timeout: 5000 }, pattern.source).catch(() => {});
  await page.evaluate(source => { const re = new RegExp(source, "i"); const e = [...document.querySelectorAll('[role="menuitemradio"]')].find((x: any) => re.test(`${x.innerText} ${x.getAttribute("aria-label") ?? ""}`)) as HTMLElement; e?.click(); }, pattern.source).catch(() => {});
}

async function mediaCandidates(page: Page, type: "image" | "video") {
  return page.evaluate(kind => {
    const items = kind === "image" ? [...document.images].map((x: any) => ({
      url: x.currentSrc || x.src,
      area: x.naturalWidth * x.naturalHeight,
      accountImage: !!x.closest('a[href*="accounts.google.com"], [aria-label*="Google 账号" i], [aria-label*="Google Account" i]'),
    })) : [...document.querySelectorAll("video")].map((x: any) => ({ url: x.currentSrc || x.src, area: (x.videoWidth || 1) * (x.videoHeight || 1), accountImage: false }));
    return items.filter(x => x.url
      && !x.accountImage
      && !/(?:googleusercontent\.com\/(?:a\/|ogw\/)|ssl\.gstatic\.com|logo|icon|avatar|profile|sparkle)/i.test(x.url)
      && (kind === "video" ? x.area > 10000 || /download|\.mp4(?:$|\?)/i.test(x.url) : x.area > 10000))
      .sort((a, b) => b.area - a.area).map(x => x.url);
  }, type);
}

async function allCandidates(browser: Browser, type: "image" | "video" | "music") {
  const output: Array<{ page: Page; url: string }> = [];
  for (const page of await browser.pages()) {
    try {
      if (type !== "music") for (const url of await mediaCandidates(page, type)) output.push({ page, url });
      const urls = await page.evaluate(kind => {
        const values = [...document.querySelectorAll("video,a,source,[data-download-url],[data-audio-url]")].flatMap((e: any) => [e.currentSrc, e.src, e.href, e.getAttribute("data-download-url"), e.getAttribute("data-audio-url")]).filter((x: any) => typeof x === "string" && /^(?:blob|https?):\/\//i.test(x));
        const text = document.documentElement?.outerHTML.match(/https?:\/\/[^"'\\s<>]+/g) ?? [];
        return [...values, ...text].map(x => x.replaceAll("\\u0026", "&").replaceAll("&amp;", "&")).filter(x => kind === "image" ? false : /usercontent\.google\.com\/download|\.mp4(?:$|[?&#])|^blob:/i.test(x));
      }, type);
      for (const url of urls) if (!output.some(x => x.page === page && x.url === url)) output.push({ page, url });
    } catch {}
  }
  return output;
}

/**
 * Gemini lazily hydrates older chat messages.  A URL that was absent when the
 * request was submitted can therefore appear later, which used to let a
 * historical image win the result race.  Keep a marker for the response list
 * and only accept media mounted in a response appended after submission.
 */
type ResponseMarker = { selector: string; count: number; pages?: Page[] };
const responseSelectors = ["model-response", "model-response-container", ".response-container", "message-content", "structured-content"];

async function responseMarker(page: Page): Promise<ResponseMarker> {
  return page.evaluate(selectors => {
    for (const selector of selectors) {
      const count = document.querySelectorAll(selector).length;
      if (count) return { selector, count };
    }
    return { selector: selectors[0]!, count: 0 };
  }, responseSelectors);
}

async function responseCandidates(page: Page, type: "image" | "video" | "music", marker: ResponseMarker) {
  return page.evaluate(({ type, marker }) => {
    const roots = [...document.querySelectorAll(marker.selector)].slice(marker.count);
    const urls: string[] = [];
    for (const root of roots) {
      const elements = type === "image"
        ? [...root.querySelectorAll<HTMLImageElement>("img")]
        : [...root.querySelectorAll<HTMLVideoElement>("video,source,a,[data-download-url],[data-audio-url]")];
      for (const element of elements as any[]) {
        const values = [element.currentSrc, element.src, element.href, element.getAttribute?.("data-download-url"), element.getAttribute?.("data-audio-url")];
        for (const value of values) {
          if (typeof value !== "string" || !/^(?:blob|https?):\/\//i.test(value)) continue;
          if (type === "image" && !(/^blob:/i.test(value) || /googleusercontent\.com/i.test(value))) continue;
          if (type === "image" && /(?:\/a\/|\/ogw\/|avatar|profile|icon|logo|sparkle)/i.test(value)) continue;
          if (type !== "image") {
            const okMediaUrl = /usercontent\.google\.com\/download|\.mp4(?:$|[?&#])|googlevideo\.com|videoplayback|\/video\/|download=|^blob:/i.test(value)
              || element.tagName === "VIDEO" || element.tagName === "SOURCE";
            if (!okMediaUrl) continue;
          }
          urls.push(value.replaceAll("\\u0026", "&").replaceAll("&amp;", "&"));
        }
      }
    }
    return [...new Set(urls)];
  }, { type, marker: { selector: marker.selector, count: marker.count } });
}

// File previews are inserted asynchronously after Puppeteer's uploadFile
// resolves.  Taking a single snapshot immediately after upload can therefore
// miss the reference image's blob URL and let download() mistake that preview
// for the newly generated result.  Collect a short, stable baseline so every
// preview URL that exists before submit is excluded from result discovery.
async function captureBaseline(browser: Browser, type: "image" | "video" | "music") {
  const urls = new Set<string>();
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const item of await allCandidates(browser, type)) urls.add(item.url);
    if (attempt < 2) await Bun.sleep(500);
  }
  return [...urls];
}

async function candidateBytes(page: Page, url: string, type: "image" | "video") {
  if (/^https?:\/\//i.test(url)) {
    const cookies = await page.cookies(url).catch(() => []);
    const cookieHeader = cookies.length ? cookies.map(x => `${x.name}=${x.value}`).join("; ") : undefined;
    const proxy = await resolveLiveProxy().catch(() => "");
    const proxiesToTry: Array<string | undefined> = proxy ? [proxy, undefined] : [undefined];
    for (const px of proxiesToTry) {
      try {
        const response = await fetch(url, {
          redirect: "follow",
          headers: { referer: page.url(), ...(cookieHeader ? { cookie: cookieHeader } : {}) },
          signal: AbortSignal.timeout(30000),
          ...(px ? { proxy: px } : {}),
        } as RequestInit);
        if (response.ok) return new Uint8Array(await response.arrayBuffer());
      } catch { /* 尝试下一路径 */ }
    }
  }
  const dataUrl = await page.evaluate(async (value, kind) => {
    if (value.startsWith("blob:") && kind === "image") {
      const image = [...document.images].find((x: any) => (x.currentSrc || x.src) === value) as any;
      if (image?.naturalWidth) { const canvas = document.createElement("canvas"); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight; canvas.getContext("2d")?.drawImage(image, 0, 0); return canvas.toDataURL("image/png"); }
    }
    const response = await fetch(value, { credentials: "include", signal: AbortSignal.timeout(30000) });
    const blob = await response.blob();
    return await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result ?? "")); reader.onerror = () => reject(reader.error); reader.readAsDataURL(blob); });
  }, url, type).catch(() => "");
  const base64 = dataUrl.split(",", 2)[1] ?? "";
  return base64 ? Uint8Array.from(Buffer.from(base64, "base64")) : undefined;
}

async function fetchVideoThroughChromeDownloader(page: Page, marker?: ResponseMarker, report?: (progress: GeminiProgress) => void, signal?: AbortSignal): Promise<Uint8Array | undefined> {
  const dlDir = join(tmpdir(), `gemini-vdl-${randomUUID()}`);
  await fsMkdir(dlDir, { recursive: true });
  const browserSession = await page.browser().target().createCDPSession().catch(() => null);
  let lastProgressBytes = 0;
  let lastProgressAt = Date.now();
  try {
    if (browserSession) {
      await browserSession.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir, eventsEnabled: true } as never).catch(() => {});
      browserSession.on("Browser.downloadProgress" as never, ((ev: { receivedBytes?: number }) => {
        const cur = Number(ev?.receivedBytes ?? 0);
        if (cur > lastProgressBytes) { lastProgressBytes = cur; lastProgressAt = Date.now(); }
      }) as never);
    }

    // 优先点击官方「下载视频」按钮（Gemini 自己的页面脚本会拉取原片并通过 blob 触发原生下载，绕过跨域 CORS 与直连重置）
    const clicked = await page.evaluate(({ sel, count }) => {
      const all = [...document.querySelectorAll(sel)];
      const scoped = count >= 0 && all.length > count ? all.slice(count) : all;
      const root = scoped.at(-1) || all.at(-1);
      if (!root) return false;
      const btn = [...root.querySelectorAll<HTMLElement>("button")].find(b =>
        /^(下载视频|下载影片|Download video)$/i.test((b.getAttribute("aria-label") || "").trim()) ||
        /^(下载视频|Download)$/i.test((b.innerText || "").trim()),
      );
      if (btn) { btn.click(); return true; }
      const gen = root.querySelector("generated-video") as HTMLElement | null;
      gen?.click();
      return false;
    }, { sel: marker?.selector || "model-response", count: marker ? marker.count : 0 }).catch(() => false);

    if (clicked) {
      // 按钮已点击，进入下载轮询
    } else {
      const videoUrl = await page.evaluate(({ sel, count }) => {
        const all = [...document.querySelectorAll(sel)];
        const scoped = count >= 0 && all.length > count ? all.slice(count) : all;
        const root = scoped.at(-1) || all.at(-1);
        const v = root?.querySelector("video") as HTMLVideoElement | null;
        return v ? (v.currentSrc || v.src || "") : "";
      }, { sel: marker?.selector || "model-response", count: marker ? marker.count : 0 }).catch(() => "");
      if (videoUrl) {
        await page.evaluate(url => {
          const a = document.createElement("a");
          a.href = url;
          a.download = "gemini_video.mp4";
          a.rel = "noopener";
          document.body.appendChild(a);
          a.click();
          a.remove();
        }, videoUrl).catch(() => {});
      } else {
        return undefined;
      }
    }

    const t0 = Date.now();
    while (Date.now() - t0 < 180_000) {
      signal?.throwIfAborted();
      const entries = await fsReaddir(dlDir).catch(() => [] as string[]);
      const downloading = entries.some(f => /\.(crdownload|download|part|tmp)$/i.test(f));
      const candidates = entries.filter(f => !/\.(crdownload|download|part|tmp)$/i.test(f));
      let best: { path: string; size: number } | undefined;
      for (const f of candidates) {
        const fp = join(dlDir, f);
        const st = await fsStat(fp).catch(() => null);
        if (st && st.size > (best?.size ?? 0)) best = { path: fp, size: st.size };
      }
      if (best && best.size >= 100_000 && !downloading) {
        const bytes = new Uint8Array(await fsReadFile(best.path));
        const ftyp = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(12, bytes.byteLength)).toString("ascii", 4, 8) === "ftyp";
        const webm = Buffer.from(bytes.buffer, bytes.byteOffset, 4).toString("hex") === "1a45dfa3";
        if (ftyp || webm || bytes.length >= 800_000) {
          report?.({ stage: "saving", percent: 97, message: "Gemini 视频原片已取回，正在保存…", exact: true });
          return bytes;
        }
      }
      // 若点击后 20 秒仍未产生任何下载文件，再尝试一次点按钮/菜单项（例如首次点击只展开了下载菜单）
      const elapsed = Date.now() - t0;
      if (!best && (elapsed === 20_000 || (elapsed > 20_000 && elapsed % 25_000 < 1200))) {
        await page.evaluate(() => {
          const menuItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"], .mat-mdc-menu-item, button')]
            .find(b => b.getClientRects().length > 0 && /^(下载|Download)$/.test((b.innerText || "").trim()));
          menuItem?.click();
        }).catch(() => {});
      }
      if (best && Date.now() - lastProgressAt > 150_000) break;
      await sleepAbortable(1200, signal);
    }
    return undefined;
  } finally {
    if (browserSession) {
      await browserSession.send("Browser.setDownloadBehavior", { behavior: "default" } as never).catch(() => {});
      await browserSession.detach().catch(() => {});
    }
    await fsRm(dlDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function downloadVideoLoop(page: Page, before: string[], report?: (progress: GeminiProgress) => void, marker?: ResponseMarker, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  let lastProgressAt = 0;
  let plainTextSince = 0;
  let noCardSince = Date.now();
  let reloadCount = 0;
  let downloadingStarted = false;

  while (true) {
    signal?.throwIfAborted();
    const state = await page.evaluate(({ sel, count }) => {
      const all = [...document.querySelectorAll(sel)];
      const scoped = count >= 0 && all.length > count ? all.slice(count) : all;
      const root = scoped.at(-1) || (count === 0 ? all.at(-1) : undefined);
      const vis = (el: Element | null | undefined): el is HTMLElement => {
        if (!el) return false;
        const r = (el as HTMLElement).getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const txt = root ? ((root as HTMLElement).innerText || root.textContent || "").trim() : "";
      const contentRoot = root?.querySelector("model-response-content, .collapsible-content-wrapper") || root;
      const contentTxt = contentRoot ? ((contentRoot as HTMLElement).innerText || contentRoot.textContent || "").trim() : "";
      const thinkingEl = root?.querySelector("thinking-dots-animation, [data-test-id='thinking-overlay-content'], .thinking-dots");
      const thinkingActive = Boolean(root && (vis(thinkingEl) || root.querySelector('.model-response-label-announcer[aria-busy="true"], [aria-busy="true"] .thinking-container')));
      const busy = [...document.querySelectorAll('button[aria-label], [role="progressbar"]')].some(el => {
        if (!vis(el)) return false;
        const al = el.getAttribute("aria-label") || "";
        if (el.getAttribute("role") === "progressbar") return !/加载 Gem/i.test(al);
        return /停止|stop generating|stop response/i.test(al);
      });
      const hasCard = Boolean(root?.querySelector("generated-video, video-player"));
      const video = root?.querySelector("video") as HTMLVideoElement | null;
      const hasVideoSrc = Boolean(video && (video.currentSrc || video.src || video.querySelector("source[src]")));
      const hasDownloadBtn = Boolean(root && [...root.querySelectorAll("button")].some(b => /^(下载视频|下载影片|Download video)$/i.test((b.getAttribute("aria-label") || "").trim())));
      return {
        txt: txt.slice(0, 2500),
        contentTxt: contentTxt.slice(0, 2500),
        thinkingActive,
        busy,
        hasCard,
        hasVideoSrc,
        hasDownloadBtn,
        path: location.pathname,
        userCount: document.querySelectorAll("user-query").length,
      };
    }, { sel: marker?.selector || "model-response", count: marker ? marker.count : 0 }).catch(() => ({
      txt: "", contentTxt: "", thinkingActive: false, busy: false, hasCard: false, hasVideoSrc: false, hasDownloadBtn: false, path: "", userCount: 0,
    }));

    const txt = state.txt;
    const hasRealCard = state.hasCard || state.hasVideoSrc || state.hasDownloadBtn;
    const canDownload = state.hasDownloadBtn || state.hasVideoSrc || /你的视频已准备就绪|视频已生成|your video is ready/i.test(txt);

    if (!hasRealCard) {
      const quotaMatch = /(?:视频|影片).{0,12}(?:次数|额度|上限).{0,12}(?:已用完|耗尽|已达|用完)|今日.{0,10}(?:视频|影片).{0,10}(?:已达上限|已用完)|已达到.{0,8}(?:视频|影片).{0,8}上限|(?:reached|hit|exceeded) (?:your |the )?(?:daily |video |generation )*(?:video )?limit|video generation limit|quota (?:exceeded|limit reached)/i.exec(txt);
      if (quotaMatch && !state.busy && !state.thinkingActive) {
        throw Object.assign(new Error(`Gemini 视频生成额度已达上限：${txt.slice(0, 140)}`), { code: "GEMINI_QUOTA_LIMIT", status: 429 });
      }
      if (/(?:我无法提供这方面的帮助|请恕我爱莫能助|爱莫能助|我是一个文本\s*AI|我只是一个语言模型|只是一个文本模型|超出了我的能力范围|无法提供帮助|没法提供帮助|无法生成视频|不能生成视频|没法生成视频|暂时无法生成视频|无法为您生成|无法为你生成|未能生成视频|我目前无法生成|无法处理和理解这个问题|I can't (?:create|generate|make) (?:a |this |any )?videos?|I cannot (?:create|generate) (?:a )?videos?|I'm unable to (?:create|generate)|I seem to be encountering an error|当前视频生成需求激增|需求激增|系统已达到容量上限|视频生成失败|generation failed|something went wrong)/i.test(txt)) {
        throw Object.assign(new Error(`Gemini 视频本轮未生成（自动重试/切换账号）：${txt.replace(/\s+/g, " ").slice(0, 140)}`), { code: "GEMINI_TRANSIENT", status: 503 });
      }
    }

    if (hasRealCard || canDownload) {
      plainTextSince = 0;
      noCardSince = Date.now();
      if (canDownload) {
        // 官方按钮下载（或已有成片视频源）就绪 -> 通过 Chrome 原生下载器取回完整 MP4
        const bytes = await fetchVideoThroughChromeDownloader(page, marker, report, signal);
        if (bytes?.length) return bytes;
        downloadingStarted = true;
        await sleepAbortable(3000, signal);
      } else {
        await sleepAbortable(3000, signal);
      }
      continue;
    }

    // 只有纯文字回复且已结束思考/流式输出（不是生成中的 thinking 状态）持续 25 秒：判定未创建视频任务，立即触发重试换号。
    const hasProse = (state.contentTxt || txt).replace(/Gemini 说|Gemini 思考|你的思考过程/g, "").trim().length > 6;
    if (!state.thinkingActive && !state.busy && hasProse && state.userCount > 0) {
      if (!plainTextSince) plainTextSince = Date.now();
      if (Date.now() - plainTextSince >= 25_000) {
        throw Object.assign(new Error(`Gemini 返回了文字回复而未创建视频任务，正在自动重试：${txt.replace(/\s+/g, " ").slice(0, 120)}`), { code: "GEMINI_TRANSIENT", status: 503 });
      }
    } else {
      plainTextSince = 0;
    }

    // 会话未真正建立（4 分钟仍停留在 /app 空路径且只有思考占位）或长时间卡在思考态：同步一次服务端会话或换号重试，绝不无限挂死在空占位上。
    if (Date.now() - noCardSince >= 240_000 && !downloadingStarted) {
      if (state.path === "/app" || !state.path.startsWith("/app/")) {
        throw Object.assign(new Error("Gemini 视频任务未在服务端建立持久会话，正在自动重试"), { code: "GEMINI_TRANSIENT", status: 503 });
      }
      reloadCount++;
      if (reloadCount > 3) {
        throw Object.assign(new Error("Gemini 视频任务多次同步仍未返回成片，正在自动重试"), { code: "GEMINI_TRANSIENT", status: 503 });
      }
      await page.goto(`https://gemini.google.com${state.path}`, { waitUntil: "domcontentloaded", timeout: 55000 }).catch(() => {});
      await sleepAbortable(8000, signal);
      noCardSince = Date.now();
      continue;
    }

    const isWorking = state.thinkingActive || state.busy || /正在生成视频|正在为你生成|视频生成中|generating\s+(?:your\s+)?video|creating\s+(?:your\s+)?video|check back/i.test(txt);
    const elapsedSec = (Date.now() - startedAt) / 1000;
    if (Date.now() - lastProgressAt >= 15_000) {
      lastProgressAt = Date.now();
      report?.({
        stage: "generating",
        percent: isWorking ? Math.min(90, Math.max(22, Math.round(22 + elapsedSec * 0.35))) : Math.min(60, Math.max(18, Math.round(18 + elapsedSec * 0.3))),
        exact: false,
        message: isWorking ? "Gemini 视频生成中…" : "Gemini 已接收视频任务，正在生成视频…",
      });
    }
    await sleepAbortable(3000, signal);
  }
}
export async function download(page: Page, type: "image" | "video" | "music", before: string[], report?: (progress: GeminiProgress) => void, marker?: ResponseMarker, signal?: AbortSignal) {
  if (type === "video") return downloadVideoLoop(page, before, report, marker, signal);
  return downloadImageOrMusic(page, type, before, report, marker, signal);
}

async function downloadImageOrMusic(page: Page, type: "image" | "music", before: string[], report?: (progress: GeminiProgress) => void, marker?: ResponseMarker, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let reportedGenerating = false;
  // 无限时等待成品：只受用户取消信号与平台明确结果驱动，不再按分钟超时放弃。
  while (true) {
    signal?.throwIfAborted();
    const recentInfo = await page.evaluate((sel, count) => {
      const all = [...document.querySelectorAll(sel)];
      const scoped = count >= 0 && all.length > count ? all.slice(count) : [];
      const last = scoped.at(-1) || (count === 0 ? all.at(-1) : undefined);
      const txt = (last?.textContent || "").trim();
      const visible = (el: Element | null) => !!el && (el as HTMLElement).getClientRects().length > 0;
      const busy = [...document.querySelectorAll('button[aria-label], [role="progressbar"], [aria-busy="true"]')].some(el =>
        visible(el) && (/停止|stop generating|stop response/i.test(el.getAttribute("aria-label") || "") || el.getAttribute("aria-busy") === "true" || el.getAttribute("role") === "progressbar"));
      return { txt: txt.slice(0, 2000), busy, userCount: document.querySelectorAll("user-query").length };
    }, marker?.selector || "model-response", marker ? marker.count : 0).catch(() => ({ txt: "", busy: false, userCount: 0 }));
    const recent = recentInfo.txt;

    if (/(?:我无法提供这方面的帮助|请恕我爱莫能助|爱莫能助|我是一个文本\s*AI|我只是一个语言模型|只是一个文本模型|超出了我的能力范围|无法提供帮助|没法提供帮助|I can't (?:create|generate|make)|I cannot (?:create|generate)|I'm unable to)/i.test(recent)) {
      const err = new Error(`Gemini ${type === "image" ? "图片" : "音乐"}任务本轮未生成（正在切换账号或调整重试）：${recent.replace(/\s+/g, " ").slice(0, 140)}`) as Error & { code?: string; status?: number };
      err.code = "GEMINI_TRANSIENT";
      err.status = 503;
      throw err;
    }
    if (/(?:I seem to be encountering an error|抱歉，当前.{0,8}生成需求激增|需求激增|系统已达到容量上限|生成失败|generation failed|something went wrong|你已停止此任务|stopped this task)/i.test(recent)) {
      const err = new Error(`Gemini ${type === "image" ? "图片" : "音乐"}平台暂时性繁忙或工具异常：${recent.replace(/\s+/g, " ").slice(0, 140)}`) as Error & { code?: string };
      err.code = "GEMINI_TRANSIENT";
      throw err;
    }

    if (!reportedGenerating) {
      reportedGenerating = true;
      report?.({ stage: "generating", percent: type === "music" ? 28 : 24, message: type === "music" ? "Gemini Lyria 正在创作音乐…" : "Gemini 正在生成图片…" });
    }

    // 主路径：在提交后新增的回复节点中查找成品。
    const scoped = marker ? (await responseCandidates(page, type === "music" ? "video" : type, marker)).filter(url => !before.includes(url)) : [];
    let candidate = scoped.length
      ? { page, url: scoped[0]! }
      : (!marker || marker.count === 0)
        ? (await allCandidates(page.browser(), type === "music" ? "music" : type)).find(x => !before.includes(x.url) && !/media_gen_templates|bard-robin-zs\/.*\.webp/i.test(x.url))
        : undefined;
    if (!candidate && marker?.pages) {
      const known = new Set(marker.pages);
      for (const child of await page.browser().pages().catch(() => [])) {
        if (known.has(child) || child.isClosed()) continue;
        const childMarker = await responseMarker(child);
        const childUrls = (await responseCandidates(child, type === "music" ? "video" : type, { ...childMarker, count: 0 })).filter(url => !before.includes(url));
        if (childUrls.length) { candidate = { page: child, url: childUrls[0]! }; break; }
      }
    }
    if (candidate) {
      const bytes = await candidateBytes(candidate.page, candidate.url, "image");
      if (bytes?.length && type === "image" && bytes.length >= 80_000) {
        report?.({ stage: "downloading", percent: 92, message: "正在取回 Gemini 生成图片…" });
        return bytes;
      }
    }
    await sleepAbortable(2000, signal);
  }
}

type GeminiImagePollOutcome =
  | { kind: "image"; bytes: Uint8Array; mimeType: string }
  | { kind: "policy"; text: string }
  | { kind: "text"; text: string };

// 模式 A 生图轮询：有图优先返回；纯文字稳定后分类为政策拒绝或非政策纯文字；识别额度、断流横幅和页面假死并抛给外层换号。
async function pollGeminiImageTurn(
  page: Page,
  before: string[],
  report: ((progress: GeminiProgress) => void) | undefined,
  marker: ResponseMarker | undefined,
  signal?: AbortSignal,
): Promise<GeminiImagePollOutcome> {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  const beforeSet = new Set(before);
  const sel = "model-response";
  const baseCount = marker ? Math.max(0, marker.count) : 0;
  let lastReportAt = 0;
  let plainTextSince = 0;
  let lastPlainText = "";
  let lastReportedReply = "";
  let lastReplyReportAt = 0;
  let evalFailCount = 0;
  let connectionBannerSince = 0;
  let reloadClicked = false;
  let sawNewResp = false;

  while (true) {
    signal?.throwIfAborted();
    if (page.isClosed()) {
      throw Object.assign(new Error("Gemini 生成页面已意外关闭，正在自动切换账号重试"), { code: "GEMINI_TRANSIENT", status: 503 });
    }

    const state = await page.evaluate(({ sel, count }) => {
      const all = [...document.querySelectorAll(sel)];
      const scoped = all.length > count ? all.slice(count) : [];
      const root = scoped.at(-1) || all.at(-1) || null;
      const vis = (el: Element | null | undefined): el is HTMLElement => !!el && (el as HTMLElement).getClientRects().length > 0;
      const rawTxt = root ? (root as HTMLElement).innerText || root.textContent || "" : "";
      const txt = String(rawTxt).replace(/^\s*Gemini\s*(?:说|said)[:：]?\s*/i, "").replace(/Gemini\s+is\s+AI[\s\S]*$/i, "").trim();
      const stopBtn = [...document.querySelectorAll("button[aria-label]")].some(el => vis(el) && /停止|stop generating|stop response/i.test(el.getAttribute("aria-label") || ""));
      const thinkingEl = root?.querySelector("thinking-dots-animation, [data-test-id='thinking-overlay-content'], .thinking-dots");
      const thinkingActive = Boolean(root && ((thinkingEl && vis(thinkingEl)) || root.querySelector('[aria-busy="true"]')));
      const progressInRoot = root ? [...root.querySelectorAll('[role="progressbar"], mat-progress-spinner')].some(vis) : false;
      const busy = Boolean(stopBtn || thinkingActive || progressInRoot);

      const urls: string[] = [];
      const pushImg = (i: HTMLImageElement) => {
        const u = i.currentSrc || i.src || "";
        if (!u || !/^(?:blob|https?):\/\//i.test(u)) return;
        if (/(?:googleusercontent\.com\/(?:a\/|ogw\/)|gstatic\.com|logo|icon|avatar|profile|sparkle|media_gen_templates)/i.test(u)) return;
        urls.push(u);
      };
      const rootsToScan = scoped.length ? scoped : (count === 0 && all.length ? [all.at(-1)!] : []);
      for (const r of rootsToScan) {
        for (const i of r.querySelectorAll("img")) {
          const img = i as HTMLImageElement;
          if ((img.naturalWidth || img.width || 0) >= 256 || /^blob:/i.test(img.currentSrc || img.src || "")) pushImg(img);
        }
      }
      // 兜底扫描主区域新挂载的大图（兼容图片挂在独立预览容器而不在 model-response 内的版本）
      for (const i of document.querySelectorAll("main img, chat-window img")) {
        if (i.closest('user-query, user-query-container, input-area-v2, input-container, aside, nav, bard-sidenav, form')) continue;
        if (((i as HTMLImageElement).naturalWidth || (i as HTMLImageElement).width || 0) >= 384) pushImg(i as HTMLImageElement);
      }

      const bannerEls = [...document.querySelectorAll('[role="alert"], [role="banner"], .error-banner, bard-error-banner, error-banner, cdk-banner, .cdk-overlay-pane')].filter(vis);
      const bannerTexts = bannerEls.map(e => (e.innerText || "").trim()).filter(t => t && t.length < 500);
      const bodyHead = (document.body?.innerText || "").slice(0, 1600);
      const connRe = /couldn['’]?t\s+connect|could\s+not\s+connect|unable\s+to\s+connect|无法连接|连接已断开|网络连接(?:失败|中断)/i;
      const connectionBanner = bannerTexts.some(t => connRe.test(t)) || connRe.test(bodyHead);
      const canReload = [...document.querySelectorAll("button")].some(b => vis(b) && /^(?:reload|重新加载|刷新|重试|try\s*again)$/i.test((b.innerText || "").trim()));

      return {
        txt: txt.slice(0, 2500),
        busy,
        thinkingActive,
        newRespCount: scoped.length,
        urls: [...new Set(urls)],
        connectionBanner,
        canReload,
        bannerText: (bannerTexts.find(t => connRe.test(t) || /error|错误|失败/i.test(t)) || "").slice(0, 400),
        href: location.href || "",
        path: location.pathname || "",
      };
    }, { sel, count: baseCount }).catch(() => null);

    if (!state) {
      evalFailCount++;
      if (evalFailCount >= 4) {
        throw Object.assign(new Error("Gemini 页面连续无响应，正在自动切换账号重试"), { code: "GEMINI_TRANSIENT", status: 503 });
      }
      await sleepAbortable(2500, signal);
      continue;
    }
    evalFailCount = 0;

    if (!/^https:\/\/gemini\.google\.com\//i.test(state.href)) {
      throw Object.assign(new Error(`Gemini 页面地址异常（${state.href.slice(0, 60)}），正在自动切换账号重试`), { code: "GEMINI_TRANSIENT", status: 503 });
    }
    if (state.newRespCount > 0 || state.busy) sawNewResp = true;

    // 1. 有图优先：只接受提交后新出现的真实位图（排除基线参考图与图标）
    const candidates = state.urls.filter(u => !beforeSet.has(u)).slice(0, 4);
    for (const url of candidates) {
      const bytes = await candidateBytes(page, url, "image");
      signal?.throwIfAborted();
      if (!bytes || bytes.length < 12_000) continue;
      const sniffed = sniffRasterImage(bytes);
      if (!sniffed.ok) continue;
      try {
        const meta = await new Bun.Image(bytes).metadata();
        if (Math.max(meta.width, meta.height) < 256) continue;
      } catch { /* Bun.Image 读取失败但魔数已匹配时仍接受 */ }
      report?.({ stage: "downloading", percent: 92, message: "正在取回 Gemini 生成图片…", replyText: "" });
      return { kind: "image", bytes, mimeType: sniffed.mimeType || "image/png" };
    }

    // 2. 额度/频率限制：抛给外层冷却切号（绝不算作政策拒绝，也不终态停止）
    if (matchPlatformQuotaText(state.txt) || matchPlatformQuotaText(state.bannerText)) {
      const qText = (state.txt || state.bannerText).trim().slice(0, 600);
      report?.({ stage: "queued", percent: 12, message: "当前 Gemini 账号额度已达上限，正在切换账号…", replyText: qText });
      throw Object.assign(new Error(qText || "Gemini 图片生成额度已达上限"), { code: "GEMINI_QUOTA_LIMIT", status: 429, replyText: qText });
    }

    // 3. Couldn't connect / 无法连接 断流横幅：尝试点击 Reload 一次，持续断流则抛错切号重建
    if (state.connectionBanner) {
      if (!connectionBannerSince) connectionBannerSince = Date.now();
      if (!reloadClicked && (state.canReload || Date.now() - connectionBannerSince > 8000) && Date.now() - connectionBannerSince >= 6000) {
        reloadClicked = true;
        await page.evaluate(() => {
          const btn = [...document.querySelectorAll<HTMLButtonElement>("button")]
            .find(b => b.getClientRects().length > 0 && /^(?:reload|重新加载|刷新|重试|try\s*again)$/i.test((b.innerText || "").trim()));
          btn?.click();
        }).catch(() => {});
        await sleepAbortable(8000, signal);
        continue;
      }
      if (Date.now() - connectionBannerSince >= 35_000) {
        throw Object.assign(new Error("Gemini 页面网络连接中断（Couldn't connect），正在自动切换账号重试"), { code: "GEMINI_TRANSIENT", status: 503 });
      }
    } else {
      connectionBannerSince = 0;
    }

    const cleanProse = state.txt.replace(/Gemini\s*(?:说|思考)|你的思考过程/g, "").trim();
    const isThinkingPlaceholder = /^(?:正在思考|思考中|思考片刻|正在生成图片|正在为你生成图片|正在创作图片|generating(?:\s+your)?\s+image|creating(?:\s+your)?\s+image)$/i.test(cleanProse);

    // 实时同步文字原文到卡片
    if (cleanProse.length >= 2 && !isThinkingPlaceholder && !state.thinkingActive
      && cleanProse !== lastReportedReply && (Date.now() - lastReplyReportAt >= 4000 || !state.busy)) {
      lastReportedReply = cleanProse;
      lastReplyReportAt = Date.now();
      report?.({
        stage: "generating",
        percent: state.busy ? 28 : 42,
        message: state.busy ? "Gemini 正在回复…" : "收到 Gemini 文字回复…",
        replyText: cleanProse.slice(0, 1800),
      });
    }

    // 4. 纯文字完结分类（非忙碌、非思考中且文本稳定）
    if (!state.busy && !state.thinkingActive && cleanProse.length >= 2 && !isThinkingPlaceholder) {
      if (cleanProse !== lastPlainText) { lastPlainText = cleanProse; plainTextSince = Date.now(); }
      const stableMs = Date.now() - plainTextSince;
      if (isPolicyRefusalText(cleanProse) && stableMs >= 4500) {
        const cleanText = cleanProse.slice(0, 1800);
        report?.({ stage: "generating", percent: 45, message: "Gemini 返回内容限制说明", replyText: cleanText });
        return { kind: "policy", text: cleanText };
      }
      if (matchTransientErrorText(cleanProse) && stableMs >= 6000) {
        throw Object.assign(new Error(cleanProse.slice(0, 800)), { code: "GEMINI_TRANSIENT", status: 503, replyText: cleanProse.slice(0, 1800) });
      }
      const turnEstablished = sawNewResp || state.path.startsWith("/app/") || Date.now() - startedAt >= 20_000;
      if (!isPolicyRefusalText(cleanProse) && !matchTransientErrorText(cleanProse) && stableMs >= 10_000 && turnEstablished) {
        const cleanText = cleanProse.slice(0, 1800);
        report?.({ stage: "generating", percent: 45, message: "Gemini 返回了纯文字回复…", replyText: cleanText });
        return { kind: "text", text: cleanText };
      }
    } else {
      plainTextSince = 0;
    }

    // 5. 空页静默假死保护：无任何输出、未忙碌且长时间无进展时换号重试（真正的生成态 busy=true 不受此限，持续等待）。
    if (Date.now() - startedAt > 90_000 && !sawNewResp && !state.busy && cleanProse.length < 2) {
      throw Object.assign(new Error("Gemini 会话长时间未产生任何回复，正在自动切换账号重试"), { code: "GEMINI_TRANSIENT", status: 503 });
    }

    if (Date.now() - lastReportAt >= 15_000) {
      lastReportAt = Date.now();
      report?.({
        stage: "generating",
        percent: state.busy ? 32 : 24,
        message: state.busy ? "Gemini 正在生成图片…" : "Gemini 已接收指令，正在确认结果…",
        ...(lastReportedReply ? { replyText: lastReportedReply.slice(0, 1800) } : {}),
      });
    }
    await sleepAbortable(2500, signal);
  }
}

async function runPage<T>(id: string, run: (page: Page, browser: Browser, temporaryActive: boolean) => Promise<T>, signal?: AbortSignal, options?: { allowTemporary?: boolean }) {
  const row = account(id);
  const email = row.identity?.email;
  if (!row.profile || !email) throw new Error("请先完成 Gemini 登录并读取账号信息");
  const allowTemporary = options?.allowTemporary !== false;
  const result = await withBrowser(row, async browser => {
    const pagesBefore = new Set(await browser.pages());
    const page = await browser.newPage();
    let tempActive = false;
    try {
      await prepareHeadlessPage(page);
      await navigate(page, "/app", signal);
      await readAccount(page, email, signal);
      // 视频生成需要服务端持久会话与媒体库写入，临时对话会导致官方视频任务卡在思考态不出片，因此视频走普通会话并在取回成片后清理。
      tempActive = allowTemporary ? await ensureGeminiTemporaryChat(page, signal) : false;
      if (!tempActive) {
        if (!page.url().startsWith("https://gemini.google.com/app")) await navigate(page, "/app", signal).catch(() => {});
        await readAccount(page, email, signal).catch(() => {});
      } else {
        await readAccount(page, email, signal);
      }
      return await run(page, browser, tempActive);
    } finally {
      // 清理只限总预算（最多 22 秒），绝不让菜单点击/goto/关页挂起拖累下一次切号或取消。
      const cleanupAll = async () => {
        try {
          const harvested = await Promise.race([harvestGoogleCookies(page), Bun.sleep(6000).then(() => null)]);
          if (harvested?.length) {
            const cur = account(id);
            saveAccount({ ...cur, cookies: mergeCookieLists(cur.cookies, harvested) });
          }
        } catch { /* cookie 同步失败不影响主流程 */ }
        const openNow = await browser.pages().catch(() => [page]);
        const toInspect = openNow.filter(p => !pagesBefore.has(p) || p === page);
        for (const p of toInspect) {
          if (p.isClosed()) continue;
          const convPath = await Promise.race([
            p.evaluate(() => {
              if (location.origin !== "https://gemini.google.com") return "";
              const m = location.pathname.match(/^(\/app\/[a-z0-9_-]+)$/i);
              return m ? m[1] : "";
            }).catch(() => ""),
            Bun.sleep(4000).then(() => ""),
          ]);
          if (convPath) {
            await Promise.race([
              deleteCurrentGeminiConversationIfNormal(p, false, convPath).catch(() => {}),
              Bun.sleep(10_000),
            ]);
          }
          if (p !== page) await Promise.race([p.close().catch(() => {}), Bun.sleep(3000)]).catch(() => {});
        }
        if (!page.isClosed()) {
          await Promise.race([
            deleteCurrentGeminiConversationIfNormal(page, tempActive).catch(() => {}),
            Bun.sleep(10_000),
          ]);
        }
      };
      await Promise.race([cleanupAll(), Bun.sleep(22_000)]).catch(() => {});
      await Promise.race([page.close().catch(() => {}), Bun.sleep(4000)]).catch(() => {});
    }
  }, { headless: true });
  // 生成浏览器关闭后再异步复查账号整套资料与额度，避免与页面清理争抢同一浏览器实例。
  void refreshAccount(id).catch(() => refreshQuota(id, true).catch(() => {}));
  return result;
}

function mergeCookieLists(existing: GeminiAccount["cookies"], incoming: NonNullable<GeminiAccount["cookies"]>) {
  const map = new Map<string, NonNullable<GeminiAccount["cookies"]>[number]>();
  for (const c of existing ?? []) map.set(c.name + "|" + (c.domain || "") + "|" + (c.path || "/"), c);
  for (const c of incoming) map.set(c.name + "|" + (c.domain || "") + "|" + (c.path || "/"), c);
  return [...map.values()].slice(0, 600);
}

function isGeminiInputParamError(message: string): boolean {
  return /最多支持|时长须为|只有 AI Ultra|请输入(?:图片|视频|音乐)?生成提示词|参数无效|需要绑定工作区/.test(message || "");
}

const quotaCooldownUntil = new Map<string, number>();

function geminiPoolCandidates(excludeIds: ReadonlySet<string>): GeminiAccount[] {
  const now = Date.now();
  const all = accounts().filter(row => row.enabled && row.identity?.email && !isProfileBrowserBusy(row.profile));
  const ready = all.filter(row => row.health === "ready" && !excludeIds.has(row.id));
  const list = ready.length || excludeIds.size === 0 ? ready : all.filter(row => !excludeIds.has(row.id) && row.health !== "expired");
  return list.sort((a, b) => {
    const ca = (quotaCooldownUntil.get(a.id) ?? 0) > now ? 1 : 0;
    const cb = (quotaCooldownUntil.get(b.id) ?? 0) > now ? 1 : 0;
    if (ca !== cb) return ca - cb;
    return (a.lastUsedAt || 0) - (b.lastUsedAt || 0);
  });
}

function selectedAccount(excludeIds: ReadonlySet<string> = new Set(), accountId?: string): GeminiAccount {
  if (accountId) {
    const row = account(accountId);
    if (!row.enabled) throw new Error("该 Gemini 账号已停用");
    return row;
  }
  const pool = geminiPoolCandidates(excludeIds);
  if (!pool.length) {
    const enabled = accounts().filter(row => row.enabled);
    if (!enabled.length) throw new Error("没有已添加的 Gemini 账号，请在设置中添加并登录");
    throw Object.assign(new Error("所有 Gemini 账号本轮暂不可用，正在自动排队重试"), { code: "GEMINI_TRANSIENT", status: 503 });
  }
  return pool[0]!;
}

async function rotateGeminiAccounts<T>(
  accountId: string | undefined,
  signal: AbortSignal | undefined,
  onProgress: ((progress: GeminiProgress) => void) | undefined,
  kindLabel: string,
  run: (row: GeminiAccount) => Promise<T>,
  options?: { modeAImage?: boolean },
): Promise<T> {
  const excludeIds = new Set<string>();
  const policyIds = new Set<string>();
  let lastPolicyText = "";
  let idleRound = 0;
  for (;;) {
    signal?.throwIfAborted();
    if (options?.modeAImage && policyIds.size >= 2) {
      throw Object.assign(new Error(lastPolicyText || "Gemini 拒绝了本次图片生成"), { code: "GEMINI_CONTENT_POLICY", status: 422, replyText: lastPolicyText });
    }
    let row: GeminiAccount;
    try {
      row = selectedAccount(excludeIds, accountId);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (options?.modeAImage && policyIds.size > 0) {
        const remaining = accounts().filter(r => r.enabled && r.identity?.email && !policyIds.has(r.id) && r.health !== "expired").length;
        if (remaining === 0) {
          throw Object.assign(new Error(lastPolicyText || "Gemini 拒绝了本次图片生成"), { code: "GEMINI_CONTENT_POLICY", status: 422, replyText: lastPolicyText });
        }
      }
      idleRound++;
      const delayMs = Math.min(60_000, 12_000 + idleRound * 4_000);
      onProgress?.({ stage: "queued", percent: 12, message: `正在等待可用 Gemini 账号自动重试…` });
      await sleepAbortable(delayMs, signal);
      for (const id of [...excludeIds]) if (!policyIds.has(id)) excludeIds.delete(id);
      continue;
    }
    idleRound = 0;
    saveAccount({ ...account(row.id), lastUsedAt: Date.now() });
    try {
      onProgress?.({ stage: "submitting", percent: 8, message: `正在使用 Gemini 账号提交${kindLabel}任务…` });
      return await withGenerationLock(row.id, async () => run(row), signal);
    } catch (err) {
      if (signal?.aborted || (err as { name?: string })?.name === "AbortError") throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (isGeminiInputParamError(msg)) throw err;
      const code = (err as { code?: string })?.code;
      const status = (err as { status?: number })?.status;
      console.warn(`[Gemini ${kindLabel}自动重试] account=${row.id.slice(0, 8)} code=${code || ""} reason=${msg.replace(/\s+/g, " ").slice(0, 220)}`);

      // 模式 A：内容政策拒绝 -> 换下一个账号验证，最多 2 个账号；仍被拒绝则终态抛出官方原文。
      if (options?.modeAImage && code === "GEMINI_CONTENT_POLICY") {
        policyIds.add(row.id);
        excludeIds.add(row.id);
        lastPolicyText = ((err as { replyText?: string })?.replyText || msg).trim();
        if (policyIds.size >= 2) {
          throw Object.assign(new Error(lastPolicyText), { code: "GEMINI_CONTENT_POLICY", status: 422, replyText: lastPolicyText });
        }
        onProgress?.({ stage: "queued", percent: 12, message: "正在换号验证内容限制…", replyText: lastPolicyText });
        await sleepAbortable(3000, signal);
        continue;
      }

      // 额度限制：本账号本地冷却 5 分钟并立即切其它账号；全部冷却时自动等待恢复后重试。
      if (code === "GEMINI_QUOTA_LIMIT" || status === 429) {
        quotaCooldownUntil.set(row.id, Date.now() + 5 * 60_000);
        excludeIds.add(row.id);
        const errReply = (err as { replyText?: string })?.replyText;
        onProgress?.({
          stage: "queued",
          percent: 10,
          message: "账号额度暂时不足，正在切换可用账号…",
          ...(errReply ? { replyText: errReply } : {}),
        });
        await sleepAbortable(4000, signal);
        if (excludeIds.size >= (accounts().filter(r => r.enabled && r.identity?.email).length || 1)) {
          excludeIds.clear();
          for (const pid of policyIds) excludeIds.add(pid);
        }
        continue;
      }

      excludeIds.add(row.id);
      const enabledCount = accounts().filter(r => r.enabled).length || 1;
      const allTried = excludeIds.size >= enabledCount;
      const delayMs = allTried ? Math.min(30_000, 8_000 + excludeIds.size * 2_000) : 3_000;
      if (allTried) {
        excludeIds.clear();
        for (const pid of policyIds) excludeIds.add(pid);
      }
      const errReply = (err as { replyText?: string })?.replyText;
      onProgress?.({
        stage: "queued",
        percent: 10,
        message: code === "GEMINI_IMAGE_TEXT_ONLY" ? "Gemini 未返回图片，正在自动换号重试…" : `正在自动重试${kindLabel}生成…`,
        ...(errReply ? { replyText: errReply } : {}),
      });
      await sleepAbortable(delayMs, signal);
    }
  }
}

const geminiImageFollowUpPrompt = "请直接调用图片生成工具，根据上面的要求立即生成并输出最终图片，不要只回复文字。(Please generate the image directly using the image generation tool now. Do not reply with text only.)";

export async function generateImage(params: { accountId?: string; prompt: string; images?: MediaInput[]; ratio?: string; signal?: AbortSignal; onProgress?: (progress: GeminiProgress) => void }): Promise<MediaAsset[]> {
  const images = params.images ?? [];
  if (images.length > 10) throw new Error("Gemini 生图最多支持 10 张参考图");
  return rotateGeminiAccounts(params.accountId, params.signal, params.onProgress, "图片", async row => {
    const email = row.identity?.email!;
    return runPage(row.id, async page => {
      params.onProgress?.({ stage: "preparing", percent: 5, message: "正在打开 Gemini 图片创作器（后台无头）…" });
      await openComposer(page, "image", email, params.signal, { skipNavigate: true });

      const ensureImageChip = async () => {
        if (await isImageToolSelected(page)) return;
        await openComposer(page, "image", email, params.signal, { skipNavigate: true }).catch(() => {});
        if (!(await isImageToolSelected(page))) {
          await navigate(page, "/image", params.signal).catch(() => {});
          await sleepAbortable(1500, params.signal);
        }
      };
      await ensureImageChip();

      if (images.length) {
        const paths = await writeReferences(images, row.id);
        await uploadMediaReferences(page, paths, "image");
        await new Promise(r => setTimeout(r, 1500));
      }
      await closeComposerOverlays(page);
      // 上传参考图与关闭浮层后再确认一次图片工具 chip，未选中才补选，绝不重复点已选中的工具。
      await ensureImageChip();

      const before = await captureBaseline(page.browser(), "image");
      const countModels = () => page.evaluate(() => document.querySelectorAll("model-response").length).catch(() => 0);
      const marker: ResponseMarker = { selector: "model-response", count: await countModels(), pages: await page.browser().pages() };
      const ratioHint = params.ratio && params.ratio !== "auto" ? `Aspect ratio: ${params.ratio}. ` : "";
      const rawPrompt = `Please generate an image directly using the image generation tool (do not reply with text only). ${ratioHint}${params.prompt.trim()}`;
      const prompt = await ensureEnglishPrompt(rawPrompt, params.signal);
      params.onProgress?.({ stage: "submitting", percent: 10, message: "正在提交 Gemini 生图指令…" });
      await submitPrompt(page, prompt, ensureImageChip);
      params.onProgress?.({ stage: "queued", percent: 15, message: "Gemini 已接收图片任务，正在确认回复…" });

      for (let turn = 0; ; turn++) {
        const outcome = await pollGeminiImageTurn(page, before, params.onProgress, marker, params.signal);
        if (outcome.kind === "image") {
          return [{ mediaType: "image", type: "binary", data: outcome.bytes, mimeType: outcome.mimeType, name: `gemini-${Date.now()}.png` }];
        }
        if (outcome.kind === "policy") {
          throw Object.assign(new Error(outcome.text), { code: "GEMINI_CONTENT_POLICY", status: 422, replyText: outcome.text });
        }

        // 非政策类纯文字：同会话追发一次生图指令，仍纯文字则抛可重试错误换号重试。
        if (turn === 0) {
          params.onProgress?.({ stage: "generating", percent: 32, message: "Gemini 仅返回文字，正在自动追发生图指令…", replyText: outcome.text });
          for (const item of await allCandidates(page.browser(), "image").catch(() => [] as { page: Page; url: string }[])) {
            if (!before.includes(item.url)) before.push(item.url);
          }
          marker.count = await countModels();
          await submitPrompt(page, geminiImageFollowUpPrompt, ensureImageChip);
          params.onProgress?.({ stage: "queued", percent: 25, message: "已追发生图指令，正在等待图片…", replyText: outcome.text });
          continue;
        }
        throw Object.assign(new Error(outcome.text), { code: "GEMINI_IMAGE_TEXT_ONLY", status: 503, replyText: outcome.text });
      }
    }, params.signal);
  }, { modeAImage: true });
}

export async function generateVideo(params: { accountId?: string; prompt: string; images?: MediaInput[]; videos?: MediaInput[]; duration?: number; ratio?: string; signal?: AbortSignal; onProgress?: (progress: GeminiProgress) => void }): Promise<MediaAsset[]> {
  const images = params.images ?? []; const videos = params.videos ?? [];
  return rotateGeminiAccounts(params.accountId, params.signal, params.onProgress, "视频", async row => {
    const email = row.identity?.email!;
    const caps = pageCapabilities(row);
    if (images.length > (caps.videoReferenceImageCount ?? 5)) throw Object.assign(new Error(`Gemini 生视频最多支持 ${caps.videoReferenceImageCount ?? 5} 张参考图`), { status: 400 });
    if (videos.length > (caps.videoReferenceVideoCount ?? 1)) throw Object.assign(new Error("Gemini 生视频最多支持 1 个参考视频"), { status: 400 });
    const duration = Math.min(caps.videoMaxSeconds ?? 10, Math.max(caps.videoMinSeconds ?? 3, Math.round(params.duration ?? caps.videoMaxSeconds ?? 10)));
    return runPage(row.id, async page => {
      params.onProgress?.({ stage: "preparing", percent: 5, message: "正在打开 Gemini 视频创作器…" });
      await openComposer(page, "video", email, params.signal, { skipNavigate: true });
      // 一次性引导弹窗（非绑定介绍页）：存在才点，绝不重复开关「视频」工具菜单。
      await clickOption(page, '[role="dialog"] button, .cdk-overlay-pane button', /^(?:立即体验|try it|got it|同意|agree|continue)$/i).catch(() => false);

      const ensureVideoChip = async () => {
        if (await isVideoToolSelected(page)) return;
        await openComposer(page, "video", email, params.signal, { skipNavigate: true });
      };

      await selectVideoRatio(page, params.ratio);
      await closeComposerOverlays(page);
      const refs = [...images, ...videos];
      if (refs.length) {
        const paths = await writeReferences(refs, row.id, { maxImageDimension: 512 });
        await uploadMediaReferences(page, paths, videos.length ? "video" : "image");
        await new Promise(r => setTimeout(r, 2500));
      }
      await closeComposerOverlays(page);
      // 上传参考图可能短暂切换面板状态，上传后再校验一次工具 chip，但未选中才重选，绝不重复点已选中的工具。
      await ensureVideoChip();
      const before = await captureBaseline(page.browser(), "video");
      const marker = { ...(await responseMarker(page)), pages: await page.browser().pages() };
      const cleanBody = sanitizeGeminiVideoBody(params.prompt, images.length, videos.length, duration, params.ratio);
      const ratioText = params.ratio === "9:16" ? "9:16" : params.ratio && params.ratio !== "auto" ? params.ratio : "16:9";
      const bodyEn = await ensureEnglishPrompt(cleanBody, params.signal);
      // 使用 Gemini 官方视频工具实测稳定的提示格式（不堆叠工具名元指令，避免模型把指令当文本问答处理）。
      const prompt = `生成一条约 ${duration} 秒的视频，画面比例 ${ratioText}。\n${bodyEn}`;
      params.onProgress?.({ stage: "submitting", percent: 10, message: "正在提交 Gemini 生视频指令…" });
      await submitPrompt(page, prompt, ensureVideoChip);
      params.onProgress?.({ stage: "queued", percent: 16, message: "Gemini 已接收视频任务，正在排队…" });
      return [{ mediaType: "video", type: "binary", data: await download(page, "video", before, params.onProgress, marker, params.signal), mimeType: "video/mp4", name: `gemini-${Date.now()}.mp4` }];
    }, params.signal, { allowTemporary: false });
  });
}

function sanitizeGeminiVideoBody(prompt: string, imageCount: number, videoCount: number, duration: number, ratio?: string): string {
  let out = (prompt || "").trim();
  out = out.replace(/\{\{\s*ref\s*(\d+)\s*\}\}/gi, (_m, raw) => {
    const n = Number(raw);
    return n >= 1 && n <= imageCount ? `Image ${n}` : imageCount > 0 ? "the reference image" : "the scene subject";
  });
  out = out.replace(/\[?\bImage\s+(\d+)\b\]?/gi, (m, raw) => {
    const n = Number(raw);
    if (n >= 1 && n <= imageCount) return m.startsWith("[") ? `[Image ${n}]` : `Image ${n}`;
    return imageCount > 0 ? "the reference image" : "the main scene subject";
  });
  out = out.replace(/参考图\s*(\d+)/g, (_m, raw) => {
    const n = Number(raw);
    return n >= 1 && n <= imageCount ? `参考图${n}` : imageCount > 0 ? "参考图" : "画面主体";
  });
  out = out.replace(/\bVideo\s+(\d+)\b/gi, (m, raw) => {
    const n = Number(raw);
    return videoCount > 0 && n >= 1 && n <= videoCount ? m : "the motion reference";
  });
  const words: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30 };
  out = out.replace(/\b([a-z]+|\d+)\s*[- ]\s*second(?:s)?\b/gi, (m, w) => {
    const key = String(w).toLowerCase();
    if (!(key in words) && !/^\d+$/.test(key)) return m;
    return `${duration}-second`;
  });
  if (ratio && ratio !== "auto") {
    out = out.replace(/(?<![\d:])(?:16:9|9:16|4:3|3:4|1:1)(?![\d:])/g, ratio);
  }
  return out.replace(/[ \t]{2,}/g, " ").trim();
}

async function extractMusic(bytes: Uint8Array, directory: string, signal?: AbortSignal): Promise<MediaAsset> {
  const token = randomUUID().replaceAll("-", ""); const input = join(directory, `.gemini-music-${token}.mp4`); const output = join(directory, `.gemini-music-${token}.mp3`);
  try { await mkdir(directory, { recursive: true }); await writeWorkspaceFile(input, bytes, true); const ffmpeg = await createWorkspaceFfmpeg(directory, signal); await new Promise<void>((resolve, reject) => ffmpeg(input).noVideo().audioCodec("libmp3lame").format("mp3").on("end", () => resolve()).on("error", reject).save(output)); return { mediaType: "audio", type: "binary", data: new Uint8Array(await readFile(output)), mimeType: "audio/mpeg", name: `gemini-music-${Date.now()}.mp3` }; }
  finally { await unlink(input).catch(() => {}); await unlink(output).catch(() => {}); }
}

export async function generateAudio(params: { accountId?: string; prompt: string; images?: MediaInput[]; videos?: MediaInput[]; audios?: MediaInput[]; duration?: "short" | "full"; directory?: string; signal?: AbortSignal; onProgress?: (progress: GeminiProgress) => void }): Promise<MediaAsset[]> {
  const visual = (params.images?.length ?? 0) + (params.videos?.length ?? 0);
  if (visual > 10) throw new Error("Gemini 音乐最多支持 10 个图片或视频上下文文件");
  if (!params.directory) throw new Error("Gemini 音乐结果需要绑定工作区才能提取音频");
  return rotateGeminiAccounts(params.accountId, params.signal, params.onProgress, "音乐", async row => {
    const email = row.identity?.email!;
    if ((params.audios?.length ?? 0) && !row.identity?.plan?.toLowerCase().includes("ultra")) throw new Error("Gemini 网页版只有 AI Ultra 账号支持上传音频作为音乐参考，当前账号不支持音频参考");
    return runPage(row.id, async page => {
      params.onProgress?.({ stage: "preparing", percent: 5, message: "正在打开 Gemini 音乐创作器…" });
      await openComposer(page, "audio", email, params.signal, { skipNavigate: true });
      await selectMusicDuration(page, params.duration ?? "short");
      await closeComposerOverlays(page);
      const refs = [...(params.images ?? []), ...(params.videos ?? []), ...(params.audios ?? [])];
      if (refs.length) {
        const paths = await writeReferences(refs, row.id);
        const inputType = params.videos?.length ? "video" : params.images?.length ? "image" : "audio";
        await uploadMediaReferences(page, paths, inputType);
      }
      await closeComposerOverlays(page);
      const before = await captureBaseline(page.browser(), "music");
      const marker = { ...(await responseMarker(page)), pages: await page.browser().pages() };
      params.onProgress?.({ stage: "submitting", percent: 10, message: "正在提交 Gemini 英文音乐指令…" });
      const rawPrompt = `Create a ${params.duration === "full" ? "full-length (2-3 minute)" : "short (about 1 minute)"} piece of music. ${params.prompt.trim()}`;
      const prompt = await ensureEnglishPrompt(rawPrompt, params.signal);
      await submitPrompt(page, prompt);
      params.onProgress?.({ stage: "queued", percent: 16, message: "Gemini 已接收音乐任务，正在排队…" });
      const bytes = await download(page, "music", before, params.onProgress, marker, params.signal);
      params.onProgress?.({ stage: "saving", percent: 97, message: "正在提取并转码音乐音频…" });
      return [await extractMusic(bytes, params.directory!, params.signal)];
    }, params.signal);
  });
}
