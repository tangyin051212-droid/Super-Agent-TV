import crypto from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import readline from "node:readline";
import { accounts, ensureProfile, normalizeProfileId, saveAccount, type ChatGptAccount } from "./accountStore";
import { resolveLiveProxy } from "./apiClient";
import { ensureWebView2Runtime } from "./webviewHost";

export const chatGptOrigin = "https://chatgpt.com";

type PendingItem = {
  resolve: (value: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export function chatGptError(message: string, status = 409, code?: string) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

export function parseCookiePairs(cookie?: string) {
  if (!cookie) return [];
  const pairs: Array<{ name: string; value: string }> = [];
  for (const part of cookie.split(";")) {
    const item = part.trim();
    if (!item) continue;
    const index = item.indexOf("=");
    if (index <= 0) continue;
    const name = item.slice(0, index).trim();
    const value = item.slice(index + 1).trim();
    if (!name) continue;
    pairs.push({ name, value });
  }
  return pairs;
}

export function hasSessionCookie(cookie?: string): boolean {
  if (!cookie) return false;
  return /(?:^|;\s*)(?:__Secure-next-auth\.session-token(?:\.\d+)?|__Secure-authjs\.session-token(?:\.\d+)?)=/i.test(cookie);
}

export class WebView2Session {
  readonly userDataDir: string;
  readonly proxyUrl: string;
  readonly headless: boolean;
  private proc: ChildProcess;
  private pending = new Map<string, PendingItem>();
  private seq = 0;
  private closed = false;

  constructor(proc: ChildProcess, userDataDir: string, proxyUrl: string, headless = false) {
    this.proc = proc;
    this.userDataDir = userDataDir;
    this.proxyUrl = proxyUrl;
    this.headless = headless;

    const rl = readline.createInterface({ input: proc.stdout! });
    rl.on("line", line => this.onLine(line));
    proc.stderr?.on("data", () => { /* 忽略运行日志，防止管道阻塞 */ });
    proc.once("exit", () => {
      rl.close();
      this.failAll(chatGptError("ChatGPT 网页窗口已被关闭或退出。", 503, "CHATGPT_WINDOW_CLOSED"));
    });
    proc.once("error", cause => {
      this.failAll(chatGptError(`ChatGPT 网页窗口启动失败：${cause.message}`, 503));
    });
  }

  get alive() {
    return !this.closed && this.proc.exitCode === null && !this.proc.killed;
  }

  private failAll(error: Error) {
    this.closed = true;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.pending.clear();
  }

  private onLine(line: string) {
    const p1 = line.indexOf("|");
    if (p1 <= 0) return;
    const kind = line.slice(0, p1);
    const p2 = line.indexOf("|", p1 + 1);
    const id = p2 > p1 ? line.slice(p1 + 1, p2) : line.slice(p1 + 1);
    const item = this.pending.get(id);
    if (!item) return;
    this.pending.delete(id);
    clearTimeout(item.timer);

    if (kind === "OK") {
      item.resolve("");
      return;
    }
    if (kind === "RES" && p2 > p1) {
      item.resolve(Buffer.from(line.slice(p2 + 1), "base64").toString("utf8"));
      return;
    }
    if (kind === "ERR") {
      const msg = p2 > p1 ? Buffer.from(line.slice(p2 + 1), "base64").toString("utf8") : "网页窗口操作失败";
      item.reject(chatGptError(msg, 502));
      return;
    }
    item.resolve("");
  }

  rpc(cmd: string, arg1 = "", arg2 = "", timeoutMs = 60000): Promise<string> {
    if (!this.alive) return Promise.reject(chatGptError("ChatGPT 网页窗口未在运行。", 503, "CHATGPT_WINDOW_CLOSED"));
    const id = `r${++this.seq}`;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(chatGptError(`ChatGPT 网页窗口响应超时（${cmd}）。`, 504));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const line = `${cmd}|${id}|${Buffer.from(arg1, "utf8").toString("base64")}|${Buffer.from(arg2, "utf8").toString("base64")}\n`;
      this.proc.stdin!.write(line, "utf8", error => {
        if (error) {
          const pending = this.pending.get(id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pending.delete(id);
            pending.reject(error);
          }
        }
      });
    });
  }

  async eval<T = unknown>(script: string, timeoutMs = 60000): Promise<T> {
    const raw = await this.rpc("eval", script, "", timeoutMs);
    const parsed = JSON.parse(raw || "{}") as {
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (parsed.exceptionDetails) {
      const detail = parsed.exceptionDetails.exception?.description || parsed.exceptionDetails.text || "脚本异常";
      throw chatGptError(`ChatGPT 网页脚本执行失败：${detail.slice(0, 260)}`, 502);
    }
    return parsed.result?.value as T;
  }

  async cdp<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const raw = await this.rpc("cdp", method, JSON.stringify(params));
    const parsed = JSON.parse(raw || "{}") as { error?: { message?: string } };
    if (parsed.error) throw chatGptError(`CDP ${method} 失败：${parsed.error.message || "未知错误"}`, 502);
    return parsed as T;
  }

  async navigate(url: string) {
    await this.rpc("goto", url);
  }

  async setCookieHeader(cookie?: string) {
    const map = new Map<string, string>();
    for (const pair of parseCookiePairs(cookie)) {
      // 不覆盖 WebView2 自身已获得的有效 Cloudflare Cookie，避免旧 cf_clearance 触发校验异常。
      if (/^(?:__cf|_cf|cf_clearance$|__cflb$|_cfuvid$)/i.test(pair.name) || !pair.value) continue;
      map.set(pair.name, pair.value);
    }
    for (const [name, value] of map) {
      const isHost = name.startsWith("__Host-");
      const httpOnly = name.startsWith("__Secure-") || isHost || /^(?:oai-client-auth-info|oai-client-session-epoch|_account|_puid)$/i.test(name);
      await this.rpc("setCookie", JSON.stringify({
        name,
        value,
        domain: isHost ? "chatgpt.com" : ".chatgpt.com",
        path: "/",
        httpOnly,
        secure: true,
        sameSite: "lax",
      }));
    }
  }

  async getCookieHeader(): Promise<string> {
    const raw = await this.rpc("getCookies");
    const list = JSON.parse(raw || "[]") as Array<{ name: string; value: string; domain?: string }>;
    const dedup = new Map<string, string>();
    for (const item of list) {
      if (!item?.name || item.value == null) continue;
      if (item.domain && !/(?:^|\.)chatgpt\.com$/i.test(item.domain)) continue;
      dedup.set(item.name, item.value);
    }
    return [...dedup.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  async show(force = false) {
    if (this.headless && !force) return;
    await this.rpc("show", force ? "1" : "0");
  }

  async hide() {
    if (this.headless && this.alive) await this.rpc("hide", "", "", 2500).catch(() => undefined);
  }

  async minimize() {
    if (this.headless) return;
    await this.rpc("minimize").catch(() => undefined);
  }

  private waitExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (proc.exitCode !== null) return Promise.resolve(true);
    return Promise.race([
      new Promise<boolean>(resolve => proc.once("exit", () => resolve(true))),
      Bun.sleep(timeoutMs).then(() => proc.exitCode !== null),
    ]);
  }

  async close() {
    const proc = this.proc;
    if (this.closed) {
      if (proc.exitCode === null && !proc.killed) await this.waitExit(proc, 800);
      return;
    }
    const wasAlive = proc.exitCode === null && !proc.killed;
    // 先发送原生 quit 指令，让 C# 宿主在 UI 线程关闭 WebView2 并退出进程，再标记 closed。
    if (wasAlive) {
      await this.rpc("quit", "", "", 1800).catch(() => undefined);
    }
    this.closed = true;
    try {
      proc.stdin?.end();
    } catch {
      // 忽略关闭管道异常。
    }
    const exited = wasAlive ? await this.waitExit(proc, 1800) : true;
    if (!exited && proc.exitCode === null) {
      // Windows 下按进程树强制清理，防止宿主被杀后残留 msedgewebview2 子进程或窗口。
      if (process.platform === "win32" && proc.pid) {
        try {
          spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
        } catch { /* 忽略 */ }
      }
      try { proc.kill(); } catch { /* 忽略 */ }
      await this.waitExit(proc, 1500);
    }
  }
}

type SessionEntry = { session: WebView2Session; profileId: string; proxyUrl: string };

const sessions = new Map<string, SessionEntry>();
const accountLocks = new Map<string, Promise<void>>();

function keyOf(rowOrProfile: ChatGptAccount | string): string {
  if (typeof rowOrProfile !== "string") {
    return normalizeProfileId(rowOrProfile.profile) || rowOrProfile.id;
  }
  // sessions 统一以 profile 归一化 ID（32 位 hex）为键；允许传入 profileId、profile 目录路径或账号 UUID。
  const direct = normalizeProfileId(rowOrProfile);
  if (direct && sessions.has(direct)) return direct;
  const byAccountId = accounts().find(item => item.id === rowOrProfile);
  const profileByAccountId = normalizeProfileId(byAccountId?.profile);
  if (profileByAccountId) return profileByAccountId;
  return direct || rowOrProfile;
}

export function getOpenSession(rowOrProfile: ChatGptAccount | string): WebView2Session | undefined {
  const key = keyOf(rowOrProfile);
  const entry = sessions.get(key);
  if (!entry || !entry.session.alive) {
    sessions.delete(key);
    return undefined;
  }
  return entry.session;
}

export async function getAccountSession(row: ChatGptAccount, options: { injectCookie?: boolean; headless?: boolean } = {}): Promise<WebView2Session> {
  const wantHeadless = options.headless !== false;
  const existingOpen = getOpenSession(row);
  const proxyUrl = await resolveLiveProxy(row.proxy);
  let profileId = normalizeProfileId(row.profile);

  if (existingOpen && existingOpen.proxyUrl === proxyUrl && existingOpen.headless === wantHeadless) {
    return existingOpen;
  }

  if (!profileId) {
    profileId = crypto.randomUUID().replaceAll("-", "");
    row = saveAccount({ ...row, profile: profileId }).find(item => item.id === row.id) ?? { ...row, profile: profileId };
  }

  const key = profileId;
  const current = sessions.get(key);
  if (current) {
    sessions.delete(key);
    await current.session.close().catch(() => undefined);
  }

  const userDataDir = join(ensureProfile(profileId), "webview2");
  const { exePath } = await ensureWebView2Runtime();
  const proc = spawn(exePath, [userDataDir, proxyUrl, `${chatGptOrigin}/`, wantHeadless ? "headless" : "visible"], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: wantHeadless,
  });
  const session = new WebView2Session(proc, userDataDir, proxyUrl, wantHeadless);
  sessions.set(key, { session, profileId: key, proxyUrl });

  try {
    await session.rpc("ping", "", "", 45000);
    if (options.injectCookie !== false && row.cookie) {
      await session.setCookieHeader(row.cookie);
    }
  } catch (error) {
    sessions.delete(key);
    await session.close().catch(() => undefined);
    throw error;
  }
  return session;
}

export async function withAccountLock<T>(accountId: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const previous = accountLocks.get(accountId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  accountLocks.set(accountId, current);
  let acquired = false;
  try {
    // 等待前序任务释放锁时也响应取消信号；不破坏锁链完整性。
    if (signal) {
      let onAbort!: () => void;
      try {
        await Promise.race([
          previous.catch(() => undefined),
          new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(signal.reason ?? new DOMException("生成已取消", "AbortError"));
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      signal.throwIfAborted();
    } else {
      await previous.catch(() => undefined);
    }
    acquired = true;
    return await run();
  } finally {
    if (acquired) {
      release();
      if (accountLocks.get(accountId) === current) accountLocks.delete(accountId);
    } else {
      // 未获取锁便取消/退出：等前序释放后再释放本次占位，避免后续任务与仍在运行的前序并发。
      void previous.catch(() => undefined).then(() => release());
    }
  }
}

export async function closeBrowser(rowOrProfile: ChatGptAccount | string) {
  const key = keyOf(rowOrProfile);
  const entry = sessions.get(key);
  sessions.delete(key);
  if (entry) await entry.session.close().catch(() => undefined);
}

export async function closeBrowsers() {
  const current = [...sessions.values()];
  sessions.clear();
  await Promise.allSettled(current.map(entry => entry.session.close()));
}

export async function waitUntil<T>(
  read: () => Promise<T | undefined | false | null>,
  timeout: number,
  message: string,
  interval = 500,
): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read().catch(cause => {
      if (/execution context was destroyed|cannot find context with specified id/i.test(String(cause))) return undefined;
      throw cause;
    });
    if (value != null && value !== false) return value as T;
    await Bun.sleep(interval);
  }
  throw chatGptError(message, 504);
}
