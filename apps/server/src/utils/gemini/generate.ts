import type { Browser, ElementHandle, Page } from "puppeteer-core";
import { existsSync, mkdir, readFile, readdir, rm, stat, writeFile, unlink } from "@super-agent-tv/file";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { writeWorkspaceFile } from "@/utils/workspace/files";
import { account, accounts, pageCapabilities, refreshAccount, refreshQuota } from "./engine";
import { ensureProfile, saveAccount, type GeminiAccount } from "./accountStore";
import { withBrowser, navigate, readAccount, prepareHeadlessPage, harvestGoogleCookies, mergeGeminiCookies, isProfileBrowserBusy, executablePath, geminiCookieParams } from "./browser";
import { bindTaskAccount, bindTaskBrowser, type AccountPage } from "@/utils/media/taskAccount";
import { normalizeProxy } from "@/utils/muse/proxyRelay";
import { openComposer, readComposer, ensureGeminiTemporaryChat, isGeminiTemporaryChatActive, deleteCurrentGeminiConversationIfNormal, isVideoToolSelected, isImageToolSelected, clickOption } from "./composer";
import { ensureEnglishPrompt } from "@/utils/media/promptEnglish";
import { resolveLiveProxy } from "@/utils/chatgpt/apiClient";
import { isPolicyRefusalText, matchConnectionErrorText, matchPlatformQuotaText, matchTransientErrorText, sniffRasterImage } from "@/utils/media/platformReply";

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
// 等待期间响应取消信号，已提交的图片只在当前回复中取回。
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

export async function submitPrompt(page: Page, prompt: string, beforeSend?: () => Promise<void>, image?: { signal?: AbortSignal; onSend: (marker: ResponseMarker) => void }) {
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
  const baseline = await page.evaluate(selectors => ({
    userCount: document.querySelectorAll("user-query, user-query-container").length,
    responseCount: document.querySelectorAll(selectors.join(",")).length,
    path: location.pathname,
  }), responseSelectors);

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
  });

  const sendDeadline = Date.now() + 90_000;
  let lastClickAt = 0;
  let emptySince = 0;
  const isSentConfirmed = async () => page.evaluate((baseCount, basePath, responseCount, selectors) =>
    document.querySelectorAll("user-query, user-query-container").length > baseCount ||
    (responseCount >= 0 && document.querySelectorAll(selectors.join(",")).length > responseCount) ||
    (location.pathname.startsWith("/app/") && location.pathname !== basePath) ||
    [...document.querySelectorAll("button[aria-label]")].some(b => /停止|stop generating|stop response/i.test(b.getAttribute("aria-label") || "") && b.getClientRects().length > 0),
    baseline.userCount, baseline.path, image ? baseline.responseCount : -1, responseSelectors,
  ).catch(() => false);

  // 生图只允许一次发送。网页清空输入框、切换路由和挂载新回复的顺序不固定，确认延迟不能触发补发。
  if (image) {
    const marker = await responseMarker(page);
    image.signal?.throwIfAborted();
    image.onSend({ ...marker, userCount: baseline.userCount });
    if (!await clickSend()) await box.press("Enter");
    while (Date.now() < sendDeadline) {
      image.signal?.throwIfAborted();
      if (await isSentConfirmed()) return;
      if (page.isClosed()) break;
      await sleepAbortable(400, image.signal);
    }
    throw new Error("未能确认 Gemini 是否接收生图指令，请核对原会话。为避免重复生成，已停止发送。");
  }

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
type ResponseMarker = { selector: string; count: number; userCount?: number; pages?: Page[] };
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

async function candidateBytes(page: Page, url: string, type: "image" | "video", signal?: AbortSignal) {
  if (/^data:image\//i.test(url)) return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
  if (/^https?:\/\//i.test(url)) {
    const cookies = await page.cookies(url).catch(() => []);
    const cookieHeader = cookies.length ? cookies.map(x => `${x.name}=${x.value}`).join("; ") : undefined;
    const proxy = await resolveLiveProxy().catch(() => "");
    const proxiesToTry: Array<string | undefined> = proxy ? [proxy, undefined] : [undefined];
    for (const px of proxiesToTry) {
      signal?.throwIfAborted();
      try {
        const response = await fetch(url, {
          redirect: "follow",
          headers: { referer: page.url(), ...(cookieHeader ? { cookie: cookieHeader } : {}) },
          signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
          ...(px ? { proxy: px } : {}),
        } as RequestInit);
        if (response.ok) {
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (type !== "image" || sniffRasterImage(bytes).ok) return bytes;
        }
      } catch { /* 尝试下一路径 */ }
    }
  }
  signal?.throwIfAborted();
  const dataUrl = await page.evaluate(async (value, kind) => {
    const response = await fetch(value, { credentials: "include", signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (response?.ok) {
      const blob = await response.blob();
      return new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result ?? "")); reader.onerror = () => reject(reader.error); reader.readAsDataURL(blob); });
    }
    // Gemini 可在图片加载后释放对象 URL，此时仍能读取已解码的原尺寸像素。
    const image = [...document.images].find(img => (img.currentSrc || img.src) === value);
    if (kind !== "image" || !image?.naturalWidth) return "";
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext("2d")!.drawImage(image, 0, 0);
    return canvas.toDataURL("image/png");
  }, url, type).catch(() => "");
  const base64 = dataUrl.split(",", 2)[1] ?? "";
  return base64 ? Uint8Array.from(Buffer.from(base64, "base64")) : undefined;
}

async function fetchThroughChromeDownloader(page: Page, type: "image" | "video", marker?: ResponseMarker, report?: (progress: GeminiProgress) => void, signal?: AbortSignal): Promise<Uint8Array | undefined> {
  const dlDir = join(tmpdir(), `geminiDownload${randomUUID()}`);
  await mkdir(dlDir, { recursive: true });
  const browserSession = await page.browser().target().createCDPSession().catch(() => null);
  let lastProgressBytes = 0;
  let lastProgressAt = Date.now();
  try {
    if (!browserSession && type === "image") return;
    if (browserSession) {
      const configured = await browserSession.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir, eventsEnabled: true }).then(() => true, () => false);
      if (!configured && type === "image") return;
      browserSession.on("Browser.downloadProgress" as never, ((ev: { receivedBytes?: number }) => {
        const cur = Number(ev?.receivedBytes ?? 0);
        if (cur > lastProgressBytes) { lastProgressBytes = cur; lastProgressAt = Date.now(); }
      }) as never);
    }

    signal?.throwIfAborted();
    // 官方下载按钮可在图片未暴露可读 src 或受跨域限制时取回原图。
    const clicked = type === "image" ? !!marker && (await readGeminiImageReply(page, marker, true))?.canDownload : await page.evaluate(({ sel, count }) => {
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

    if (!clicked && type === "image") return;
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
    while (Date.now() - t0 < (type === "image" ? 30_000 : 180_000)) {
      signal?.throwIfAborted();
      const entries = await readdir(dlDir).catch(() => [] as string[]);
      const downloading = entries.some(f => /\.(crdownload|download|part|tmp)$/i.test(f));
      const candidates = entries.filter(f => !/\.(crdownload|download|part|tmp)$/i.test(f));
      let best: { path: string; size: number } | undefined;
      for (const f of candidates) {
        const fp = join(dlDir, f);
        const st = await stat(fp).catch(() => null);
        if (st && st.size > (best?.size ?? 0)) best = { path: fp, size: st.size };
      }
      if (type === "image") {
        if (best && !downloading) return new Uint8Array(await readFile(best.path));
        await sleepAbortable(800, signal);
        continue;
      }
      if (best && best.size >= 100_000 && !downloading) {
        const bytes = new Uint8Array(await readFile(best.path));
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
    await rm(dlDir, { recursive: true, force: true }).catch(() => {});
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
        const bytes = await fetchThroughChromeDownloader(page, "video", marker, report, signal);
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

async function geminiImageAsset(bytes?: Uint8Array): Promise<MediaAsset | undefined> {
  if (!bytes) return;
  const { ok, mimeType } = sniffRasterImage(bytes);
  if (!ok || !mimeType) return;
  const meta = await new Bun.Image(bytes).metadata().catch(() => undefined);
  if (!meta || Math.max(meta.width, meta.height) < 256) return;
  const ext = mimeType === "image/jpeg" ? "jpg" : mimeType.slice(6);
  return { mediaType: "image", type: "binary", data: bytes, mimeType, name: `gemini-${Date.now()}.${ext}` };
}

async function readGeminiImageReply(page: Page, marker: ResponseMarker, clickDownload = false) {
  return page.evaluate(async ({ selector, count, userCount, selectors, clickDownload }) => {
    if (location.origin !== "https://gemini.google.com") return null;
    const users = [...document.querySelectorAll("user-query, user-query-container")];
    const anchor = users.length > userCount ? users.at(-1) : undefined;
    // 同轮可能先挂图片卡，再追加独立文字段。只选本次用户消息后的回复，未识别消息时按发送前的计数隔离。
    const sel = count ? selector : selectors.find(s => document.querySelector(s)) || selector;
    const roots = anchor
      ? [...document.querySelectorAll<HTMLElement>(selectors.join(","))].filter(el =>
          (anchor.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) && !el.closest("user-query, user-query-container"))
      : [...document.querySelectorAll<HTMLElement>(sel)].slice(count);
    const outer = roots.filter(el => !roots.some(other => other !== el && other.contains(el)));
    const visible = (el: Element) => el.getClientRects().length > 0;
    const txt = outer.map(el => el.innerText || el.textContent || "").join("\n").replace(/^\s*Gemini\s*(?:说|said)[:：]?\s*/i, "").trim().slice(0, 1800);
    const busy = [...document.querySelectorAll("button[aria-label]")].some(el => visible(el) && /停止|stop generating|stop response/i.test(el.getAttribute("aria-label") || ""))
      || outer.some(root => [...root.querySelectorAll('thinking-dots-animation, [data-test-id="thinking-overlay-content"], .thinking-dots, [aria-busy="true"], [role="progressbar"], mat-progress-spinner')].some(visible));
    const cards = outer.flatMap(root => [...root.querySelectorAll("generated-image, single-image")]);
    const downloadLabel = (el: HTMLElement) => (el.getAttribute("aria-label") || el.title || el.innerText || "").trim();
    const isDownload = (label: string) => /^(?:下载|下載|download)(?:\s*(?:完整尺寸|原始大小|原始|原尺寸|full[- ]size|original))?(?:的)?\s*(?:图片|圖片|图像|原图|image)?$/i.test(label);
    const button = outer.flatMap(root => [...root.querySelectorAll<HTMLButtonElement>("button")]).find(b => {
      const label = downloadLabel(b);
      return !b.disabled && b.getAttribute("aria-disabled") !== "true" && isDownload(label)
        && (cards.length || /图片|圖片|图像|原图|image|full[- ]size/i.test(label));
    });
    if (clickDownload && button && !busy) {
      const menuSelector = '[role="menuitem"], .mat-mdc-menu-item, [role="menu"] button';
      const existing = new Set([...document.querySelectorAll(menuSelector)].filter(visible));
      button.click();
      // 有的下载按钮先展开菜单。只允许点击本次新弹出的下载项。
      for (let i = 0; i < 5; i++) {
        await new Promise(resolve => setTimeout(resolve, 200));
        const item = [...document.querySelectorAll<HTMLElement>(menuSelector)]
          .find(el => visible(el) && !existing.has(el) && isDownload(downloadLabel(el)));
        if (item) { item.click(); break; }
      }
    }
    const urls: string[] = [];
    for (const img of (cards.length ? cards : outer).flatMap(el => [...el.querySelectorAll("img")])) {
      if (img.closest("user-query, user-query-container, input-area-v2, input-container, nav, aside, form, media-gen-template-carousel")) continue;
      const url = img.currentSrc || img.src;
      if (!url || !/^(?:blob:|data:image\/(?:png|jpeg|webp|avif);base64,|https:\/\/(?:[\w-]+\.)*googleusercontent\.com\/)/i.test(url)) continue;
      if (/^https:/i.test(url) && /\/(?:a\/|ogw\/|avatar|profile|icon|logo|sparkle|media_gen_templates)/i.test(new URL(url).pathname)) continue;
      if (img.naturalWidth && Math.max(img.naturalWidth, img.naturalHeight) < 256) continue;
      if (!cards.length && !img.naturalWidth) continue;
      urls.push(url);
    }
    const banners = [...document.querySelectorAll<HTMLElement>('[role="alert"], .error-banner, bard-error-banner, error-banner, cdk-banner, .cdk-overlay-pane')].filter(visible);
    const banner = banners.map(e => e.innerText).join(" ").trim().slice(0, 500);
    return { txt, busy, banner, card: !!cards.length, canDownload: !!button && !busy, urls: [...new Set(urls)] };
  }, { selector: marker.selector, count: marker.count, userCount: marker.userCount ?? 0, selectors: responseSelectors, clickDownload }).catch(() => null);
}

// 文字、图片卡片和原图分别到达。只轮询刚刚提交的这一轮，不追发、不从整页或其它会话捡图。
async function pollGeminiImageTurn(
  page: Page,
  before: string[],
  report: ((progress: GeminiProgress) => void) | undefined,
  marker: ResponseMarker,
  signal?: AbortSignal,
): Promise<MediaAsset> {
  const beforeSet = new Set(before);
  let lastReportAt = 0;
  let plainTextSince = 0;
  let lastPlainText = "";
  let lastReportedReply = "";
  let evalFailCount = 0;
  let connectionBannerSince = 0;
  let imageSeenAt = 0;
  let downloadAttempts = 0;
  let nextDownloadAt = 0;
  let lastProgressAt = Date.now();
  let lastProgress = "";

  while (true) {
    signal?.throwIfAborted();
    if (page.isClosed()) throw new Error("Gemini 生成页面意外关闭，无法继续取图，未重复提交。");

    const state = await readGeminiImageReply(page, marker);

    if (!state) {
      if (++evalFailCount >= 5) throw new Error("Gemini 页面无响应，无法继续取图，未重复提交。");
      await sleepAbortable(2500, signal);
      continue;
    }
    evalFailCount = 0;

    const candidates = state.urls.filter(u => !beforeSet.has(u)).slice(0, 4);
    const ready = /(?:图片|圖像|圖片|图像).{0,12}(?:准备就绪|準備就緒|已生成|已完成|生成成功)|(?:已生成|已为你生成).{0,12}(?:图片|图像)|(?:image|picture).{0,20}(?:ready|generated|created)|here(?:'s| is) your image/i.test(state.txt);
    const progress = [state.txt, state.busy, state.card, candidates.length].join("|");
    if (progress !== lastProgress) {
      lastProgress = progress;
      lastProgressAt = Date.now();
    }
    if (ready || candidates.length || (state.card && !state.busy) || state.canDownload) {
      if (!imageSeenAt) {
        imageSeenAt = Date.now();
        report?.({ stage: "downloading", percent: 85, message: "正在取回 Gemini 生成图片…", replyText: "" });
      }
      for (const url of candidates) {
        const asset = await geminiImageAsset(await candidateBytes(page, url, "image", signal));
        signal?.throwIfAborted();
        if (asset) return asset;
      }
      if (downloadAttempts < 2 && state.canDownload && Date.now() >= nextDownloadAt && Date.now() - imageSeenAt >= 5000) {
        downloadAttempts++;
        const bytes = await fetchThroughChromeDownloader(page, "image", marker, report, signal);
        nextDownloadAt = Date.now() + 5000;
        signal?.throwIfAborted();
        const asset = await geminiImageAsset(bytes);
        if (asset) return asset;
      }
    }

    if (!imageSeenAt && (matchPlatformQuotaText(state.txt) || matchPlatformQuotaText(state.banner))) {
      const message = matchPlatformQuotaText(state.txt) ? state.txt : state.banner;
      throw Object.assign(new Error(message), { code: "GEMINI_QUOTA_LIMIT", status: 429, replyText: message });
    }

    if (matchConnectionErrorText(state.banner)) {
      connectionBannerSince ||= Date.now();
      if (Date.now() - connectionBannerSince >= 35_000) throw new Error("Gemini 连接中断，暂时无法取回图片，未重复提交。");
    } else {
      connectionBannerSince = 0;
    }

    const placeholder = /^(?:正在思考|思考中|思考片刻|正在生成图片|正在为你生成图片|正在创作图片|generating(?:\s+your)?\s+image|creating(?:\s+your)?\s+image)[.…。]*$/i.test(state.txt);
    if (!imageSeenAt && !state.busy && state.txt && !placeholder) {
      if (state.txt !== lastPlainText || !plainTextSince) {
        lastPlainText = state.txt;
        plainTextSince = Date.now();
      }
      const stableMs = Date.now() - plainTextSince;
      const policy = isPolicyRefusalText(state.txt);
      if (stableMs >= (policy || matchTransientErrorText(state.txt) ? 6000 : 60_000)) {
        throw Object.assign(new Error(state.txt), { code: policy ? "GEMINI_CONTENT_POLICY" : "GEMINI_IMAGE_REFUSAL", status: 422, replyText: state.txt });
      }
    } else {
      plainTextSince = 0;
    }

    // 只限制连续无变化的等待时间。图片就绪后取回失败要如实提示，不得把成功文案当成拒绝或再发一个任务。
    const stalled = Date.now() - lastProgressAt;
    if (stalled >= (state.busy || placeholder ? 10 * 60_000 : 120_000)) {
      const message = imageSeenAt ? "Gemini 提示已出图，但未能取回有效图片，未重复提交。" : "Gemini 长时间未返回可用图片，未重复提交。";
      throw Object.assign(new Error(message), { code: "GEMINI_IMAGE_RESULT_UNAVAILABLE", status: 504 });
    }
    const replyText = placeholder ? "" : state.txt;
    if (!imageSeenAt && (replyText !== lastReportedReply || Date.now() - lastReportAt >= 15_000)) {
      lastReportedReply = replyText;
      lastReportAt = Date.now();
      report?.({ stage: "generating", percent: state.busy ? 32 : 42, message: "Gemini 正在生成图片…", replyText });
    }
    await sleepAbortable(2500, signal);
  }
}

export async function geminiTaskPage(id: string, page?: Page, temporary = false): Promise<AccountPage> {
  const row = account(id);
  const current = page && !page.isClosed() ? new URL(page.url()) : undefined;
  const path = !temporary && current?.origin === origin && /^\/app\/[a-z0-9_-]+$/i.test(current.pathname) ? current.pathname : "/app";
  // 只在已核验的实时页读取站点登录态。页面已关闭时使用同一账号的本地记录，不启动或抢占生成用 profile。
  const scoped = await page?.cookies(origin + "/").catch(() => undefined)
    ?? row.cookies?.filter(cookie => !cookie.domain || /^\.?(?:gemini\.)?google\.com$/i.test(cookie.domain)) ?? [];
  const cookies = geminiCookieParams(scoped.map(cookie => cookie.name.startsWith("__Host-")
    ? { ...cookie, domain: undefined } : cookie));
  if (!cookies.length) throw Object.assign(new Error("Gemini 登录已失效，请重新登录"), { status: 409 });
  return {
    executablePath: executablePath(),
    proxy: normalizeProxy(await resolveLiveProxy()),
    url: origin + path,
    async prepare(viewer) { await viewer.send("Network.setCookies", { cookies }); },
  };
}

async function runPage<T>(id: string, run: (page: Page, browser: Browser, temporaryActive: boolean) => Promise<T>, signal?: AbortSignal, options?: { allowTemporary?: boolean; keepConversation?: boolean }) {
  const row = account(id);
  const email = row.identity?.email;
  if (!row.profile || !email) throw new Error("请先完成 Gemini 登录并读取账号信息");
  const allowTemporary = options?.allowTemporary !== false;
  const result = await withBrowser(row, async browser => {
    const pagesBefore = new Set(await browser.pages());
    const page = await browser.newPage();
    let tempActive = false;
    let verified = false;
    let unbind: (() => void) | undefined;
    try {
      await prepareHeadlessPage(page);
      await navigate(page, "/app", signal);
      await readAccount(page, email, signal);
      // 登录入口会关闭占用该 profile 的浏览器。查看任务仅复用通过身份核验的 Gemini 站点会话。
      unbind = bindTaskBrowser(signal, id, () => geminiTaskPage(id, page, tempActive));
      // 视频生成需要服务端持久会话与媒体库写入，临时对话会导致官方视频任务卡在思考态不出片，因此视频走普通会话并在取回成片后清理。
      tempActive = allowTemporary ? await ensureGeminiTemporaryChat(page, signal) : false;
      if (!tempActive && !page.url().startsWith("https://gemini.google.com/app")) await navigate(page, "/app", signal);
      await readAccount(page, email, signal);
      verified = true;
      return await run(page, browser, tempActive);
    } finally {
      unbind?.();
      // 清理只限总预算（最多 22 秒），绝不让菜单点击/goto/关页挂起拖累下一次切号或取消。
      const cleanupAll = async () => {
        // 未登录或账号不匹配时，不把当前页面的会话写回已绑定的账号，也不操作其历史。
        if (!verified) return;
        try {
          const harvested = await Promise.race([harvestGoogleCookies(page), Bun.sleep(6000).then(() => null)]);
          if (harvested?.length) {
            const cur = account(id);
            if (cur.profile === row.profile && cur.identity?.email === email) {
              saveAccount({ ...cur, cookies: mergeGeminiCookies(cur.cookies, harvested) });
            }
          }
        } catch { /* cookie 同步失败不影响主流程 */ }
        // 图片可能已经生成但尚未取回，保留平台的普通会话供用户核对。临时对话随页面关闭。
        if (options?.keepConversation) return;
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

function isGeminiInputParamError(message: string): boolean {
  return /最多支持|时长须为|只有 AI Ultra|请输入(?:图片|视频|音乐)?生成提示词|参数无效|需要绑定工作区/.test(message || "");
}

const quotaCooldownUntil = new Map<string, number>();

function geminiPoolCandidates(excludeIds: ReadonlySet<string>): GeminiAccount[] {
  const now = Date.now();
  const all = accounts().filter(row => row.enabled && row.profile && row.identity?.email && !isProfileBrowserBusy(row.profile));
  const ready = all.filter(row => row.health === "ready" && !excludeIds.has(row.id));
  const list = ready.length ? ready : all.filter(row => !excludeIds.has(row.id) && row.health !== "expired");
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
  imageSent?: () => boolean,
): Promise<T> {
  const excludeIds = new Set<string>();
  let idleRound = 0;
  for (;;) {
    signal?.throwIfAborted();
    let row: GeminiAccount;
    try {
      if (imageSent) {
        const enabled = accounts().filter(r => r.enabled && (!accountId || r.id === accountId));
        if (!enabled.some(r => r.profile && r.identity?.email && r.health !== "expired")) {
          const expired = enabled.some(r => r.health === "expired");
          const message = expired ? "Gemini 账号登录已过期，请在设置中重新登录。" : "没有可用的 Gemini 账号，请在设置中添加并登录。";
          throw Object.assign(new Error(message), { code: "GEMINI_NO_AVAILABLE_ACCOUNT", status: 401 });
        }
      }
      row = selectedAccount(excludeIds, accountId);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (imageSent && ((error as { code?: string }).code !== "GEMINI_TRANSIENT" || idleRound >= 3)) {
        if (idleRound >= 3) throw new Error("Gemini 账号窗口一直处于占用状态，请关闭登录窗口后再提交。");
        throw error;
      }
      idleRound++;
      const delayMs = Math.min(60_000, 12_000 + idleRound * 4_000);
      onProgress?.({ stage: "queued", percent: 12, message: `正在等待可用 Gemini 账号自动重试…` });
      await sleepAbortable(delayMs, signal);
      if (!imageSent) excludeIds.clear();
      continue;
    }
    idleRound = 0;
    bindTaskAccount(signal, row.id);
    saveAccount({ ...account(row.id), lastUsedAt: Date.now() });
    try {
      if (imageSent && generationQueues.has(row.id)) onProgress?.({ stage: "queued", percent: 8, message: "正在等待同一 Gemini 账号的上一项任务结束…" });
      return await withGenerationLock(row.id, async () => {
        onProgress?.({ stage: "submitting", percent: 8, message: `正在使用 Gemini 账号提交${kindLabel}任务…` });
        return run(row);
      }, signal);
    } catch (err) {
      if (signal?.aborted || (err as { name?: string })?.name === "AbortError") throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (isGeminiInputParamError(msg)) throw err;
      const code = (err as { code?: string })?.code;
      const status = (err as { status?: number })?.status;
      if (imageSent) {
        // 已尝试点击发送就不能再切号，确认信号丢失也不能证明平台没有收到。
        if (imageSent()) throw err;
        if (status === 401) {
          const current = account(row.id);
          saveAccount({ ...current, health: "expired", message: msg.slice(0, 500), checkedAt: Date.now() });
        }
        excludeIds.add(row.id);
        if (accountId || !accounts().some(r => r.enabled && r.profile && r.identity?.email && r.health !== "expired" && !excludeIds.has(r.id))) {
          if (status === 401) throw Object.assign(new Error("Gemini 账号登录已过期，请在设置中重新登录。"), { code: "GEMINI_LOGIN_EXPIRED", status });
          throw err;
        }
        onProgress?.({ stage: "preparing", percent: 8, message: "当前 Gemini 账号暂不可用，正在检查其它账号…" });
        continue;
      }
      console.warn(`[Gemini ${kindLabel}自动重试] account=${row.id.slice(0, 8)} code=${code || ""} reason=${msg.replace(/\s+/g, " ").slice(0, 220)}`);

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
        }
        continue;
      }

      excludeIds.add(row.id);
      const enabledCount = accounts().filter(r => r.enabled).length || 1;
      const allTried = excludeIds.size >= enabledCount;
      const delayMs = allTried ? Math.min(30_000, 8_000 + excludeIds.size * 2_000) : 3_000;
      if (allTried) {
        excludeIds.clear();
      }
      const errReply = (err as { replyText?: string })?.replyText;
      onProgress?.({
        stage: "queued",
        percent: 10,
        message: `正在自动重试${kindLabel}生成…`,
        ...(errReply ? { replyText: errReply } : {}),
      });
      await sleepAbortable(delayMs, signal);
    }
  }
}

export async function generateImage(params: { accountId?: string; prompt: string; images?: MediaInput[]; ratio?: string; signal?: AbortSignal; onProgress?: (progress: GeminiProgress) => void }): Promise<MediaAsset[]> {
  const images = params.images ?? [];
  if (images.length > 10) throw new Error("Gemini 生图最多支持 10 张参考图");
  let sent = false;
  return rotateGeminiAccounts(params.accountId, params.signal, params.onProgress, "图片", async row => {
    const email = row.identity?.email!;
    return runPage(row.id, async page => {
      params.onProgress?.({ stage: "preparing", percent: 5, message: "正在打开 Gemini 图片创作器…" });
      await openComposer(page, "image", email, params.signal, { skipNavigate: true });

      const ensureImageChip = async () => {
        if (await isImageToolSelected(page)) return;
        await openComposer(page, "image", email, params.signal, { skipNavigate: true }).catch(() => {});
        if (!(await isImageToolSelected(page))) {
          if (images.length) throw new Error("Gemini 图片创作模式未就绪，为避免丢失参考图，未提交任务。");
          await navigate(page, "/image", params.signal);
          await sleepAbortable(1500, params.signal);
        }
      };
      await ensureImageChip();

      if (images.length) {
        const paths = await writeReferences(images, row.id);
        await uploadMediaReferences(page, paths, "image");
        await sleepAbortable(1500, params.signal);
      }
      await closeComposerOverlays(page);
      await ensureImageChip();

      const ratioHint = params.ratio && params.ratio !== "auto" ? `Aspect ratio: ${params.ratio}. ` : "";
      const rawPrompt = `Please generate an image directly using the image generation tool (do not reply with text only). ${ratioHint}${params.prompt.trim()}`;
      const prompt = await ensureEnglishPrompt(rawPrompt, params.signal);
      const before = await captureBaseline(page.browser(), "image");
      let marker: ResponseMarker | undefined;
      params.onProgress?.({ stage: "submitting", percent: 10, message: "正在提交 Gemini 生图指令…" });
      await submitPrompt(page, prompt, ensureImageChip, { signal: params.signal, onSend: current => { sent = true; marker = current; } });
      if (!marker) throw new Error("无法确认 Gemini 当前回复，未重复提交。");
      params.onProgress?.({ stage: "generating", percent: 20, message: "Gemini 已接收指令，正在生成图片…" });
      return [await pollGeminiImageTurn(page, before, params.onProgress, marker, params.signal)];
    }, params.signal, { keepConversation: true });
  }, () => sent);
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
