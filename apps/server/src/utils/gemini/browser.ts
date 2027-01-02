/// <reference lib="dom" />

import { tmpdir } from "node:os";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { existsSync, readFile, writeFile, unlink } from "@super-agent-tv/file";
import { join } from "node:path";
import { cleanBrowserEnv } from "@/utils/muse/browserSession";
import { buildHeadlessUserAgentOverride } from "@/utils/media/browserHeadless";
import { resolveLiveProxy } from "@/utils/chatgpt/apiClient";
import { ensureProfile, type GeminiAccount, type GeminiStoredCookie } from "./accountStore";

export const geminiOrigin = "https://gemini.google.com";
type BrowserEntry = { browser: Browser; refs: number; holds: number; closeRequested: boolean; owned: boolean; headless: boolean };
const browsers = new Map<string, BrowserEntry>();
const hookedBrowsers = new WeakSet<Browser>();
function attachHeadlessPageHook(browser: Browser) {
  if (hookedBrowsers.has(browser)) return;
  hookedBrowsers.add(browser);
  browser.on("targetcreated", target => {
    if (target.type() !== "page") return;
    void target.page().then(p => { if (p) return prepareHeadlessPage(p); }).catch(() => {});
  });
}

function markerPath(userDataDir: string) { return join(userDataDir, "SuperAgentTvGeminiBrowser.json"); }

export function geminiError(message: string, status = 409) {
  return Object.assign(new Error(message), { status });
}

export function executablePath() {
  const local = process.env.LOCALAPPDATA;
  const candidates = process.platform === "win32" ? [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    local && join(local, "Google", "Chrome", "Application", "chrome.exe"),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    local && join(local, "Microsoft", "Edge", "Application", "msedge.exe"),
  ] : process.platform === "darwin"
    ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
    : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
  const path = candidates.find(item => item && existsSync(item));
  if (!path) throw geminiError("未找到 Chrome 或 Edge，请先安装浏览器。");
  return path;
}

async function closeEntry(key: string, entry: BrowserEntry, force = false) {
  if (!force && (entry.refs > 0 || entry.holds > 0)) return;
  if (!force && !entry.closeRequested && !entry.owned) return;
  if (browsers.get(key) !== entry) return;
  browsers.delete(key);
  // browser.close() 在部分异常下会挂起：最多等 8 秒，超时强制结束本进程托管的 Chrome 子进程并断开 CDP。
  await Promise.race([
    entry.browser.close().catch(() => {}),
    new Promise<void>(resolve => setTimeout(resolve, 8000)).then(() => {
      try { entry.browser.process()?.kill(); } catch {}
    }),
  ]);
  try { entry.browser.disconnect(); } catch {}
  await unlink(markerPath(ensureProfile(key))).catch(() => {});
}

export function registerExternalBrowser(profileKey: string, browser: Browser): void {
  const prev = browsers.get(profileKey);
  if (prev && prev.browser !== browser) {
    prev.closeRequested = true;
    void closeEntry(profileKey, prev, true);
  }
  browsers.set(profileKey, { browser, refs: 0, holds: 1, closeRequested: false, owned: true, headless: false });
  browser.once("disconnected", () => {
    const cur = browsers.get(profileKey);
    if (cur?.browser === browser) browsers.delete(profileKey);
  });
}

export function unregisterExternalBrowser(profileKey: string, browser: Browser): void {
  const cur = browsers.get(profileKey);
  if (cur?.browser === browser) browsers.delete(profileKey);
}

export function isProfileBrowserBusy(profileKey: string | null | undefined): boolean {
  if (!profileKey) return false;
  const cur = browsers.get(profileKey);
  return Boolean(cur && cur.browser.connected && (cur.holds > 0 || cur.headless === false));
}

export async function closeBrowserForce(profileKey: string): Promise<void> {
  const cur = browsers.get(profileKey);
  if (!cur) return;
  cur.closeRequested = true;
  await closeEntry(profileKey, cur, true);
}

export async function waitForProfileChromeExit(userDataDir: string, timeoutMs = 15000): Promise<void> {
  if (process.platform !== "win32") { await sleep(1200); return; }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await hasRunningProfileChrome(userDataDir))) return;
    await sleep(350);
  }
}

async function hasRunningProfileChrome(userDataDir: string): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const escaped = userDataDir.replace(/'/g, "''");
  const script = `(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${escaped}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -notmatch '--type=' } | Measure-Object).Count`;
  try {
    const proc = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { stdout: "pipe", stderr: "ignore", windowsHide: true });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return Number(out.trim() || "0") > 0;
  } catch {
    return false;
  }
}

export async function clearStaleProfileLocks(userDataDir: string): Promise<void> {
  if (await hasRunningProfileChrome(userDataDir)) return;
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie", "lockfile", "DevToolsActivePort"]) {
    await unlink(join(userDataDir, name)).catch(() => {});
  }
}

async function connectProfileBrowser(userDataDir: string, wantHeadless: boolean) {
  const activePort = await readFile(join(userDataDir, "DevToolsActivePort"), "utf8")
    .then(value => Number(value.trim().split(/\s+/)[0])).catch(() => 0);
  if (!Number.isInteger(activePort) || activePort <= 0 || activePort > 65535) return undefined;
  const connected = await puppeteer.connect({ browserURL: `http://127.0.0.1:${activePort}`, protocolTimeout: 60000 }).catch(() => undefined);
  if (!connected) return undefined;
  const session = await connected.target().createCDPSession().catch(() => undefined);
  const commandLine = await session?.send("Browser.getBrowserCommandLine").catch(() => undefined) as { arguments?: string[] } | undefined;
  await session?.detach().catch(() => {});
  const args = commandLine?.arguments ?? [];
  const expected = userDataDir.replaceAll("/", "\\").toLowerCase();
  const actual = args.find(value => /^--user-data-dir=/i.test(value))?.slice("--user-data-dir=".length).replaceAll("/", "\\").toLowerCase();
  const entryIsHeadless = args.some(value => /^--headless/i.test(value));
  if (!actual || actual !== expected || entryIsHeadless !== wantHeadless) {
    await connected.disconnect().catch(() => {});
    return undefined;
  }
  return connected;
}

export async function killStaleProfileChrome(userDataDir: string) {
  if (process.platform !== "win32") return;
  const escaped = userDataDir.replace(/'/g, "''");
  const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${escaped}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  try {
    const proc = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { stdout: "ignore", stderr: "ignore", windowsHide: true });
    await Promise.race([proc.exited, sleep(6000)]);
  } catch { /* ignore */ }
  await sleep(1200);
  await clearStaleProfileLocks(userDataDir);
}

export async function prepareHeadlessPage(page: Page) {
  await page.setViewport({ width: 1536, height: 940 });
  // 必须通过 Puppeteer 自身的持久 CDP 会话调用 page.setUserAgent：
  // 临时 createCDPSession() 里发送 Network.setUserAgentOverride 后一旦 detach，Chromium 会立即撤销 UA 覆盖，导致请求仍带 HeadlessChrome 被 Google 风控注销会话。
  try {
    const session = await page.createCDPSession();
    try {
      const ver = await session.send("Browser.getVersion") as { product?: string; userAgent?: string };
      const override = buildHeadlessUserAgentOverride(ver);
      if (override) await page.setUserAgent(override.userAgent, override.userAgentMetadata as never);
    } finally {
      await session.detach().catch(() => {});
    }
  } catch {
    // 读取浏览器版本失败时保留默认 UA，不阻塞页面流程
  }
}

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

export async function harvestGoogleCookies(page: Page): Promise<GeminiStoredCookie[]> {
  const client = await page.createCDPSession();
  try {
    const res = await client.send("Storage.getCookies") as unknown as { cookies?: Array<Record<string, unknown>> };
    return (res.cookies ?? [])
      .filter(c => /(?:^|\.)google\.com$|(?:^|\.)googleusercontent\.com$/i.test(String(c.domain || "")))
      .map(c => ({
        name: String(c.name),
        value: String(c.value ?? ""),
        ...(typeof c.domain === "string" ? { domain: c.domain } : {}),
        ...(typeof c.path === "string" ? { path: c.path } : {}),
        ...(typeof c.expires === "number" && c.expires > 0 ? { expires: c.expires } : {}),
        ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
        ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
        ...(typeof c.sameSite === "string" && ["Strict", "Lax", "None"].includes(c.sameSite) ? { sameSite: c.sameSite } : {}),
      }));
  } finally {
    await client.detach().catch(() => {});
  }
}

export function geminiCookieParams(cookies: GeminiStoredCookie[]) {
  const nowSec = Date.now() / 1000;
  return cookies
    .filter(c => c && c.name && typeof c.value === "string" && (!c.expires || c.expires === -1 || c.expires > nowSec + 5))
    .map(c => ({
      name: c.name,
      value: c.value,
      ...(c.domain ? { domain: c.domain } : { url: `${geminiOrigin}/` }),
      path: c.path || "/",
      ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
      ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
      ...(typeof c.expires === "number" && c.expires > 0 ? { expires: c.expires } : {}),
      ...(c.sameSite && ["Strict", "Lax", "None"].includes(c.sameSite) ? { sameSite: c.sameSite as "Strict" | "Lax" | "None" } : {}),
    }));
}

export async function injectCookiesToPage(page: Page, cookies: GeminiStoredCookie[] | undefined) {
  if (!cookies?.length) return;
  const list = geminiCookieParams(cookies);
  if (!list.length) return;
  const client = await page.createCDPSession();
  try {
    await client.send("Network.setCookies", { cookies: list });
  } catch {
    for (const item of list) {
      try { await client.send("Network.setCookie", item); } catch { /* 单条异常忽略 */ }
    }
  } finally {
    await client.detach().catch(() => {});
  }
}

export async function launchVisibleGeminiBrowser(userDataDir: string): Promise<Browser> {
  // 注意：@puppeteer/browsers 内部 childProcess.spawn 硬编码了 windowsHide: true，在 Windows 上会让 Chrome 首窗口继承 SW_HIDE，
  // 导致进程与标签页都存在（DOM 可访问）但用户桌面上根本没有可见窗口（MainWindowHandle=0）。
  // 这里改用与 Muse 相同的原生 spawn(windowsHide: false) + --new-window 启动可见窗口，再通过 puppeteer.connect 接管。
  const { spawn } = await import("node:child_process");
  const net = await import("node:net");
  const port = await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") { const p = addr.port; srv.close(() => resolve(p)); }
      else reject(new Error("无法分配本地调试端口"));
    });
  });

  const proxyUrl = await resolveLiveProxy().catch(() => "");
  const args = [
    "--new-window",
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--remote-allow-origins=*",
    ...(proxyUrl ? [`--proxy-server=${proxyUrl}`, "--proxy-bypass-list=localhost;127.0.0.1;<local>"] : []),
    "--disable-blink-features=AutomationControlled",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-mode",
    "--window-size=1280,860",
    "--window-position=80,40",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--autoplay-policy=no-user-gesture-required",
    `${geminiOrigin}/app`,
  ];
  const child = spawn(executablePath(), args, {
    stdio: "ignore",
    detached: false,
    windowsHide: false,
    env: cleanBrowserEnv(),
  });

  const deadline = Date.now() + 30000;
  let connected: Browser | undefined;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw geminiError(`Gemini 登录窗口浏览器提前退出（代码 ${child.exitCode}）。`, 500);
    try {
      connected = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, protocolTimeout: 60000, defaultViewport: null });
      break;
    } catch {
      await sleep(300);
    }
  }
  if (!connected) {
    try { child.kill(); } catch { /* ignore */ }
    throw geminiError("Gemini 登录窗口浏览器连接超时，请重试。", 500);
  }
  return connected;
}

export async function bringPageWindowToFront(page: Page) {
  await page.bringToFront().catch(() => {});
  let userDataDir = "";
  try {
    const client = await page.createCDPSession();
    const info = await client.send("Browser.getWindowForTarget").catch(() => undefined) as { windowId?: number } | undefined;
    if (info?.windowId) {
      await client.send("Browser.setWindowBounds", { windowId: info.windowId, bounds: { windowState: "normal", left: 80, top: 40, width: 1280, height: 860 } } as never).catch(() => {});
    }
    const cmd = await client.send("Browser.getBrowserCommandLine").catch(() => undefined) as { arguments?: string[] } | undefined;
    const uArg = cmd?.arguments?.find(a => /^--user-data-dir=/i.test(a));
    if (uArg) userDataDir = uArg.slice("--user-data-dir=".length).replace(/^"|"$/g, "");
    await client.detach().catch(() => {});
  } catch { /* ignore */ }
  await page.bringToFront().catch(() => {});

  // Windows 前台锁定/最小化下：用同步 SW_RESTORE + AttachThreadInput + SetForegroundWindow 真正拉到用户桌面最前。
  if (process.platform === "win32") {
    const ps1Path = join(tmpdir(), `satv-bring-front-${process.pid}.ps1`);
    const ps1Content = [
      "param([string]$TargetDir = '')",
      "Add-Type @\"",
      "using System;",
      "using System.Runtime.InteropServices;",
      "public class WinFgS {",
      "  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);",
      "  [DllImport(\"user32.dll\")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);",
      "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);",
      "  [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
      "  [DllImport(\"user32.dll\")] public static extern bool BringWindowToTop(IntPtr hWnd);",
      "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr lpdwProcessId);",
      "  [DllImport(\"user32.dll\")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);",
      "  [DllImport(\"kernel32.dll\")] public static extern uint GetCurrentThreadId();",
      "}",
      '"@',
      "$procs = Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' OR Name='msedge.exe'\" | Where-Object { $_.CommandLine -and $TargetDir -ne '' -and $_.CommandLine.IndexOf($TargetDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -notmatch '--type=' }",
      "foreach ($c in $procs) {",
      "  $p = Get-Process -Id $c.ProcessId -ErrorAction SilentlyContinue",
      "  if (!$p -or $p.MainWindowHandle -eq [IntPtr]::Zero) { continue }",
      "  $hwnd = $p.MainWindowHandle",
      "  $fg = [WinFgS]::GetForegroundWindow()",
      "  $fgT = if ($fg -ne [IntPtr]::Zero) { [WinFgS]::GetWindowThreadProcessId($fg, [IntPtr]::Zero) } else { 0 }",
      "  $myT = [WinFgS]::GetCurrentThreadId()",
      "  if ($fgT -ne 0 -and $fgT -ne $myT) { [WinFgS]::AttachThreadInput($myT, $fgT, $true) | Out-Null }",
      "  [WinFgS]::ShowWindow($hwnd, 9) | Out-Null",
      "  Start-Sleep -Milliseconds 120",
      "  [WinFgS]::SetWindowPos($hwnd, [IntPtr]::new(-1), 80, 40, 1280, 860, 0x0040) | Out-Null",
      "  [WinFgS]::BringWindowToTop($hwnd) | Out-Null",
      "  [WinFgS]::SetForegroundWindow($hwnd) | Out-Null",
      "  Start-Sleep -Milliseconds 200",
      "  [WinFgS]::SetWindowPos($hwnd, [IntPtr]::new(-2), 80, 40, 1280, 860, 0x0042) | Out-Null",
      "  if ($fgT -ne 0 -and $fgT -ne $myT) { [WinFgS]::AttachThreadInput($myT, $fgT, $false) | Out-Null }",
      "}",
    ].join("\n");
    try {
      await writeFile(ps1Path, ps1Content, "utf8");
      const proc = Bun.spawn(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1Path, userDataDir], { stdout: "ignore", stderr: "ignore", windowsHide: true });
      await Promise.race([proc.exited, sleep(4000)]);
      await unlink(ps1Path).catch(() => {});
    } catch { /* ignore */ }
  }
}

export function mergeGeminiCookies(existing: GeminiStoredCookie[] | undefined, incoming: GeminiStoredCookie[]): GeminiStoredCookie[] {
  const map = new Map<string, GeminiStoredCookie>();
  for (const c of existing ?? []) map.set(c.name + "|" + (c.domain || "") + "|" + (c.path || "/"), c);
  for (const c of incoming) {
    if (!c?.name) continue;
    map.set(c.name + "|" + (c.domain || "") + "|" + (c.path || "/"), c);
  }
  return [...map.values()].slice(0, 600);
}

export async function withBrowser<T>(row: GeminiAccount, run: (browser: Browser) => Promise<T>, options: { headless?: boolean; keepAlive?: boolean } = {}) {
  if (!row.profile) throw geminiError("请先登录 Gemini。");
  const wantHeadless = options.headless !== false;
  const userDataDir = ensureProfile(row.profile);
  const key = row.profile;

  // 若当前存在相反模式的实例（例如用户正打开可见登录窗口，而后台任务需要无头），
  // 等待对方释放；空闲时立即关闭并重建匹配的模式，绝不混用可见窗口跑后台生成。
  for (let waitRound = 0; ; waitRound++) {
    let entry = browsers.get(key);
    if (entry && !entry.browser.connected) { browsers.delete(key); entry = undefined; }
    if (entry && entry.headless !== wantHeadless) {
      if (entry.refs === 0 && entry.holds === 0) {
        entry.closeRequested = true;
        await closeEntry(key, entry, true);
        continue;
      }
      if (waitRound > 120) throw geminiError(wantHeadless ? "Gemini 登录窗口长时间未关闭，请先关闭登录窗口后重试。" : "Gemini 后台任务正在运行，请稍后再打开登录窗口。", 409);
      await sleep(1000);
      continue;
    }
    if (entry) {
      entry.refs++;
      if (options.keepAlive) entry.holds++;
      if (wantHeadless) attachHeadlessPageHook(entry.browser);
      try { return await run(entry.browser); }
      finally {
        entry.refs--;
        if (options.keepAlive) entry.holds--;
        if (entry.closeRequested) await closeEntry(key, entry);
      }
    }

    let created = false;
    let nextEntry: BrowserEntry | undefined;
    const proxyUrl = await resolveLiveProxy().catch(() => "");
    const connected = proxyUrl ? undefined : await connectProfileBrowser(userDataDir, wantHeadless);
    if (connected) {
      nextEntry = { browser: connected, refs: 0, holds: 0, closeRequested: false, owned: false, headless: wantHeadless };
    } else {
      const executable = executablePath();
      const launchOnce = async () => puppeteer.launch({
        executablePath: executable,
        userDataDir,
        headless: wantHeadless ? true : false,
        defaultViewport: wantHeadless ? { width: 1536, height: 940 } : null,
        timeout: 30000,
        protocolTimeout: 60000,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        ignoreDefaultArgs: wantHeadless
          ? ["--enable-automation", "--password-store=basic", "--use-mock-keychain"]
          : ["--password-store=basic", "--use-mock-keychain"],
        args: [
          "--disable-background-mode",
          "--window-size=1536,940",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-background-timer-throttling",
          "--disable-backgrounding-occluded-windows",
          "--disable-renderer-backgrounding",
          "--disable-blink-features=AutomationControlled",
          "--autoplay-policy=no-user-gesture-required",
          ...(proxyUrl ? [`--proxy-server=${proxyUrl}`, "--proxy-bypass-list=localhost;127.0.0.1;<local>"] : []),
        ],
        env: cleanBrowserEnv(),
      });
      let browser: Browser;
      try {
        browser = await launchOnce();
      } catch {
        // Profile 目录可能被旧后端进程残留的 Chrome 单例占用：仅清理该 profile 的残留实例后重试一次。
        await killStaleProfileChrome(userDataDir);
        await unlink(markerPath(userDataDir)).catch(() => {});
        browser = await launchOnce().catch(() => {
          throw geminiError(wantHeadless ? "Gemini 无头浏览器启动失败，请稍后重试。" : "Gemini 浏览器启动失败。请关闭该账号的独立窗口后再试。");
        });
      }
      nextEntry = { browser, refs: 0, holds: 0, closeRequested: false, owned: true, headless: wantHeadless };
      created = true;
      await writeFile(markerPath(userDataDir), JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { mode: 0o600 }).catch(() => {});
    }
    // 再次确认没有并发方抢先放入了不同模式的实例
    const raced = browsers.get(key);
    if (raced && raced.browser.connected) {
      if (created) await nextEntry.browser.close().catch(() => {});
      continue;
    }
    nextEntry.refs = 1;
    if (options.keepAlive) nextEntry.holds = 1;
    browsers.set(key, nextEntry);
    if (wantHeadless) attachHeadlessPageHook(nextEntry.browser);
    try { return await run(nextEntry.browser); }
    finally {
      nextEntry.refs--;
      if (options.keepAlive) nextEntry.holds--;
      if (nextEntry.closeRequested || (!options.keepAlive && created)) await closeEntry(key, nextEntry);
    }
  }
}

export async function closeBrowsers() {
  const current = [...browsers.values()];
  browsers.clear();
  await Promise.allSettled(current.filter(entry => entry.owned).map(entry => entry.browser.close()));
}

export async function closeBrowser(row: GeminiAccount | string, force = false) {
  const key = typeof row === "string" ? row : row.profile;
  if (!key) return;
  const entry = browsers.get(key);
  if (!entry) return;
  entry.closeRequested = true;
  await closeEntry(key, entry, force);
}

export function holdBrowser(row: GeminiAccount | string) {
  const key = typeof row === "string" ? row : row.profile;
  if (!key) return;
  const entry = key ? browsers.get(key) : undefined;
  if (entry) { entry.holds++; entry.closeRequested = false; }
}

export async function releaseBrowser(row: GeminiAccount | string) {
  const key = typeof row === "string" ? row : row.profile;
  if (!key) return;
  const entry = key ? browsers.get(key) : undefined;
  if (!entry) return;
  entry.holds = Math.max(0, entry.holds - 1);
  entry.closeRequested = true;
  await closeEntry(key, entry);
}

export function getBrowser(row: GeminiAccount | string) {
  const key = typeof row === "string" ? row : row.profile;
  if (!key) return undefined;
  const entry = browsers.get(key);
  if (!entry?.browser.connected) {
    browsers.delete(key);
    return undefined;
  }
  return entry.browser;
}

export async function waitUntil<T>(read: () => Promise<T | undefined | false | null>, timeout: number, message: string, signal?: AbortSignal, interval = 400): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const value = await read().catch(cause => {
      if (/execution context was destroyed|cannot find context with specified id/i.test(String(cause))) return undefined;
      throw cause;
    });
    if (value != null && value !== false) return value as T;
    await Bun.sleep(interval);
  }
  signal?.throwIfAborted();
  throw geminiError(message, 504);
}

export function checkOrigin(page: Page) {
  const raw = page.url();
  if (/^(?:chrome-error|about):/i.test(raw)) throw geminiError("Gemini 网络问题，页面无法打开，请检查网络连接。", 503);
  const url = new URL(raw);
  if (url.origin === "https://accounts.google.com"
    || (/google\.com$/i.test(url.hostname) && /\/(?:signin|sign-in|ServiceLogin|accounts)/i.test(url.pathname))) {
    throw geminiError("Gemini 登录已失效，请在独立窗口重新登录。", 401);
  }
  if (url.origin !== geminiOrigin) throw geminiError("Gemini 网络问题，页面发生异常跳转，请检查网络连接。", 503);
}

export async function navigate(page: Page, path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const target = new URL(path, geminiOrigin);
  if (target.origin !== geminiOrigin || !/^\/(?:app(?:\/[a-z0-9_-]+)?|usage|image|video|music)$/i.test(target.pathname)) throw geminiError("Gemini 页面地址无效。");
  let response: Awaited<ReturnType<Page["goto"]>> = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: 55000, signal });
      break;
    } catch (err) {
      signal?.throwIfAborted();
      if (/aborted/i.test(String((err as Error)?.message || err))) {
        throw geminiError("无法连接 Gemini，请检查网络。", 503);
      }
      if (attempt === 1) throw geminiError(`无法连接 Gemini，请检查网络（${String((err as Error)?.message || err).slice(0, 120)}）。`, 503);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  checkOrigin(page);
  if (!response?.ok()) throw geminiError("Gemini 页面加载失败，请稍后再试。", 503);
}

export async function readAccount(page: Page, expectedEmail?: string, signal?: AbortSignal) {
  const started = Date.now();
  const identity = await waitUntil(async () => {
    checkOrigin(page);
    const state = await page.evaluate(() => {
      if (location.origin !== "https://gemini.google.com") return;
      const account = Array.from(document.querySelectorAll<HTMLElement>('a[href*="accounts.google.com/SignOutOptions"],[aria-label^="Google 账号"],[aria-label^="Google Account"],[aria-label^="Google 帳戶"]'))
        .find(item => /@/.test([item.getAttribute("aria-label"), item.textContent].join(" ")));
      const label = [account?.getAttribute("aria-label"), account?.innerText, account?.textContent].filter(Boolean).join("\n");
      const avatar = Array.from(account?.querySelectorAll("img") ?? []).map(img => img.currentSrc || img.src)
        .find(src => /^https:\/\/lh\d+\.googleusercontent\.com\//i.test(src));
      const guest = Array.from(document.querySelectorAll<HTMLElement>("button,a")).some(el =>
        el.getBoundingClientRect().width > 0 && /^(登录|登入|sign in|log in)$/i.test(el.innerText.trim()));
      const unavailable = /目前不支持你所在的地区|isn.t currently supported in your country|isn't available in your country/i.test(document.querySelector("main, #xap-skip-link-target")?.textContent ?? "");
      const subscriptionEnded = /你的\s*Google\s*AI\s*(?:Pro|Ultra)\s*订阅已到期|Your\s+Google\s+AI\s+(?:Pro|Ultra)\s+subscription\s+(?:has\s+)?ended/i.test(document.body?.innerText || "");
      return { label, avatar, guest, unavailable, subscriptionEnded };
    });
    if (!state) return;
    if (state.unavailable) throw geminiError("Gemini 官网提示当前地区不可用。", 503);
    const normalizedLabel = String(state.label || "").replace(/\s+/g, " ").trim();
    const match = /Google\s*(?:账号|帐号|帳戶|帳號|Account)\s*[:：]?\s*([^()（）]*?)\s*[(（]\s*([^()（）\s]+@[^()（）\s]+)\s*[)）]/i.exec(normalizedLabel);
    if (!match) {
      if (state.guest && Date.now() - started > 5000) throw geminiError("Gemini 当前未登录，请在独立窗口完成登录。", 401);
      return;
    }
    const email = match[2]!;
    if (expectedEmail && email.toLowerCase() !== expectedEmail.toLowerCase()) throw geminiError("Gemini 账号已更换，为避免误用额度，请重新登录原账号。", 401);
    const plan = state.subscriptionEnded ? "Free" : (/(?:^|\s|\))(Google AI\s+)?(Pro|Ultra|Plus|Free)\b/i.exec(normalizedLabel.replace(/Google One 会员/g, "Pro"))?.[2]);
    if (!expectedEmail && (!plan || !state.avatar) && Date.now() - started < 5500) return;
    return { email, name: match[1]!.trim() || undefined, avatar: state.avatar, plan, checkedAt: Date.now() };
  }, 35000, "无法核实 Gemini 账号，请在设置中重新读取账号信息。", signal);
  return identity;
}
