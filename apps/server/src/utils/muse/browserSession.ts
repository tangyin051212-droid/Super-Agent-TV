import { spawn, spawnSync } from "node:child_process";
import net, { type AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { mkdir, rm } from "@super-agent-tv/file";
import conf from "@/utils/conf";
import { MuseCdpClient } from "./cdpClient";

export type DesktopVisibilityInfo = {
  visible: boolean;
  windowStation: string;
  desktopName: string;
  launcherScript: string;
};

export type ControlledBrowserPage = {
  id: string;
  title: string;
  url: string;
  wsUrl: string;
};

export type ControlledBrowserOptions = {
  executablePath: string;
  profileDir: string;
  port: number;
  startUrl: string;
  proxyServer?: string;
  windowSize?: string;
  headless?: boolean;
  privateWindow?: boolean;
  /** 使用浏览器原生持久目录，锁交给 Chromium 自己管理。 */
  nativeProfile?: boolean;
};

export type ControlledBrowserSession = {
  readonly pid: number;
  readonly port: number;
  readonly profileDir: string;
  readonly browserWsUrl: string;
  readonly exited: boolean;
  onExit: (listener: () => void) => void;
  listPages: () => Promise<ControlledBrowserPage[]>;
  readDomainCookies: (
    domainKeywords: string[],
    originUrls: string[],
  ) => Promise<{
    cookies: Record<string, string>;
    cookiesExp: Record<string, number>;
    pages: ControlledBrowserPage[];
  }>;
  focusWindow: (targetId?: string) => Promise<boolean>;
  close: () => Promise<void>;
};

const envKeysToStrip = [
  "__COMPAT_LAYER",
  "COMPAT_LAYER",
  "CHROME_HEADLESS",
  "ELECTRON_RUN_AS_NODE",
];

const staleProfileLocks = [
  "DevToolsActivePort",
  "SingletonLock",
  "SingletonCookie",
  "SingletonSocket",
];

let cachedDesktopVisibility: DesktopVisibilityInfo | null = null;

export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function getLauncherScriptPath(): string {
  return resolve(dirname(conf.path), "..", "startSuperAgentTv.bat");
}

export async function detectDesktopVisibility(): Promise<DesktopVisibilityInfo> {
  if (cachedDesktopVisibility) return { ...cachedDesktopVisibility };

  const launcherScript = getLauncherScriptPath();
  if (process.platform !== "win32") {
    cachedDesktopVisibility = {
      visible: true,
      windowStation: "",
      desktopName: "",
      launcherScript,
    };
    return { ...cachedDesktopVisibility };
  }

  const psScript = `
Add-Type -Namespace SuperAgentTvWin32 -Name DesktopQuery -MemberDefinition @"
[DllImport("user32.dll")] public static extern IntPtr GetProcessWindowStation();
[DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint dwThreadId);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, System.Text.StringBuilder pvBuffer, int nLength, out int lpnLengthNeeded);
"@
$len = 0
$ws = New-Object System.Text.StringBuilder 256
[void][SuperAgentTvWin32.DesktopQuery]::GetUserObjectInformation([SuperAgentTvWin32.DesktopQuery]::GetProcessWindowStation(), 2, $ws, 512, [ref]$len)
$desk = New-Object System.Text.StringBuilder 256
[void][SuperAgentTvWin32.DesktopQuery]::GetUserObjectInformation([SuperAgentTvWin32.DesktopQuery]::GetThreadDesktop([SuperAgentTvWin32.DesktopQuery]::GetCurrentThreadId()), 2, $desk, 512, [ref]$len)
Write-Output "$($ws.ToString())|$($desk.ToString())"
`.trim();

  const info = await new Promise<DesktopVisibilityInfo>(resolveInfo => {
    let stdout = "";
    const ps = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    const timer = setTimeout(() => {
      try { ps.kill(); } catch { /* ignore */ }
      resolveInfo({ visible: true, windowStation: "", desktopName: "", launcherScript });
    }, 4000);
    ps.stdout?.on("data", chunk => {
      stdout += String(chunk);
    });
    ps.once("error", () => {
      clearTimeout(timer);
      resolveInfo({ visible: true, windowStation: "", desktopName: "", launcherScript });
    });
    ps.once("exit", () => {
      clearTimeout(timer);
      const line = stdout.trim().split(/\r?\n/).pop() ?? "";
      const [windowStation = "", desktopName = ""] = line.split("|").map(part => part.trim());
      if (!windowStation && !desktopName) {
        resolveInfo({ visible: true, windowStation: "", desktopName: "", launcherScript });
        return;
      }
      const visible =
        windowStation.toLowerCase() === "winsta0"
        && desktopName.toLowerCase() === "default";
      resolveInfo({ visible, windowStation, desktopName, launcherScript });
    });
  });

  cachedDesktopVisibility = info;
  return { ...info };
}

export async function assertDesktopVisible(): Promise<DesktopVisibilityInfo> {
  const info = await detectDesktopVisibility();
  if (!info.visible) {
    throw Object.assign(
      new Error(
        `当前 Super-Agent-TV 服务运行在不可见的后台桌面（${info.desktopName || "非交互桌面"}），无法在您的屏幕上弹出 Chrome 登录窗口。请双击项目根目录的 startSuperAgentTv.bat 在桌面重新启动服务后再点击登录。`,
      ),
      { status: 409 },
    );
  }
  return info;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function cleanBrowserEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of envKeysToStrip) {
    delete env[key];
  }
  return env;
}

export async function prepareBrowserProfile(profileDir: string): Promise<void> {
  await mkdir(profileDir, { recursive: true });
  for (const fileName of staleProfileLocks) {
    await rm(join(profileDir, fileName), { force: true }).catch(() => {});
  }
}

async function fetchJson<T>(port: number, path: string, timeoutMs = 3000): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`CDP HTTP ${response.status} on ${path}`);
  return (await response.json()) as T;
}

function collectMatchingCookies(
  list: Array<Record<string, unknown>>,
  domainKeywords: string[],
  cookies: Record<string, string>,
  cookiesExp: Record<string, number>,
): void {
  const lowered = domainKeywords.map(item => item.replace(/^\./, "").toLowerCase()).filter(Boolean);
  for (const item of list) {
    const cleanDomain = String(item.domain ?? "").replace(/^\./, "").toLowerCase();
    if (
      lowered.length > 0
      && !lowered.some(kw => cleanDomain === kw || cleanDomain.endsWith(`.${kw}`))
    ) {
      continue;
    }
    const name = String(item.name ?? "").trim();
    const value = String(item.value ?? "");
    if (!name || !value) continue;
    cookies[name] = value;
    const expires = Number(item.expires ?? 0);
    if (Number.isFinite(expires) && expires > 0) {
      cookiesExp[name] = expires;
    }
  }
}

export async function openControlledBrowser(
  options: ControlledBrowserOptions,
): Promise<ControlledBrowserSession> {
  if (!options.executablePath) {
    throw new Error("缺少 Chrome / Edge 可执行文件路径");
  }

  if (options.nativeProfile) await mkdir(options.profileDir, { recursive: true });
  else await prepareBrowserProfile(options.profileDir);

  const args = [
    ...(options.headless ? ["--headless=new"] : ["--new-window"]),
    ...(options.privateWindow ? [/msedge(?:\.exe)?$/i.test(options.executablePath) ? "--inprivate" : "--incognito"] : []),
    `--user-data-dir=${options.profileDir}`,
    `--remote-debugging-port=${options.port}`,
    "--remote-debugging-address=127.0.0.1",
    ...(options.nativeProfile ? [] : ["--remote-allow-origins=*", "--disable-blink-features=AutomationControlled"]),
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-mode",
    `--window-size=${options.windowSize ?? "1220,840"}`,
  ];
  if (options.proxyServer) {
    args.push(`--proxy-server=${options.proxyServer}`, "--proxy-bypass-list=<-loopback>");
  }
  args.push(options.startUrl || "about:blank");

  const child = spawn(options.executablePath, args, {
    stdio: "ignore",
    detached: false,
    windowsHide: Boolean(options.headless),
    env: cleanBrowserEnv(),
  });

  let isExited = false;
  let spawnError = "";
  const exitListeners = new Set<() => void>();
  const notifyExited = () => {
    if (isExited) return;
    isExited = true;
    for (const listener of exitListeners) {
      try {
        listener();
      } catch {
        // 忽略监听器异常
      }
    }
    exitListeners.clear();
  };

  child.once("error", error => {
    spawnError = error.message;
    notifyExited();
  });
  child.once("exit", () => {
    notifyExited();
  });

  const killChildTree = () => {
    if (isExited) return;
    try {
      if (process.platform === "win32" && child.pid) {
        spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      // 忽略结束进程失败
    }
  };

  // 等待 DevTools /json/version 就绪
  let browserWsUrl = "";
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (isExited) {
      throw new Error(
        spawnError
          ? `启动 Chrome / Edge 失败：${spawnError}`
          : "浏览器启动后提前退出，请检查浏览器路径或配置目录权限",
      );
    }
    try {
      const version = await fetchJson<{ webSocketDebuggerUrl?: string }>(options.port, "/json/version", 1500);
      if (version.webSocketDebuggerUrl) {
        browserWsUrl = version.webSocketDebuggerUrl;
        break;
      }
    } catch {
      // 等待调试端口就绪
    }
    await sleep(200);
  }

  if (!browserWsUrl) {
    killChildTree();
    throw new Error("等待浏览器调试端口就绪超时，请检查浏览器状态或重试");
  }

  let closed = false;
  let closingPromise: Promise<void> | null = null;

  const listPages = async (): Promise<ControlledBrowserPage[]> => {
    if (closed || isExited) return [];
    const raw = await fetchJson<Array<{ id?: string; type?: string; title?: string; url?: string; webSocketDebuggerUrl?: string }>>(
      options.port,
      "/json",
      3000,
    ).catch(() => []);
    return raw
      .filter(
        item =>
          item.type === "page"
          && typeof item.id === "string"
          && typeof item.webSocketDebuggerUrl === "string"
          && !String(item.url ?? "").startsWith("devtools://")
          && !String(item.url ?? "").startsWith("chrome://omnibox"),
      )
      .map(item => ({
        id: item.id!,
        title: String(item.title || item.url || "页面"),
        url: String(item.url || ""),
        wsUrl: item.webSocketDebuggerUrl!,
      }));
  };

  const getCurrentBrowserWsUrl = async (): Promise<string> => {
    try {
      const version = await fetchJson<{ webSocketDebuggerUrl?: string }>(options.port, "/json/version", 2000);
      if (version.webSocketDebuggerUrl) return version.webSocketDebuggerUrl;
    } catch {
      // 回退初始连接地址
    }
    return browserWsUrl;
  };

  const readDomainCookies = async (domainKeywords: string[], originUrls: string[]) => {
    const cookies: Record<string, string> = {};
    const cookiesExp: Record<string, number> = {};
    const pages = await listPages();

    const wsUrl = await getCurrentBrowserWsUrl();
    if (wsUrl) {
      const browserCdp = await new MuseCdpClient().connect(wsUrl, 4000).catch(() => null);
      if (browserCdp) {
        try {
          const result = await browserCdp.send("Storage.getCookies", {}, 4000);
          if (Array.isArray(result.cookies)) {
            collectMatchingCookies(
              result.cookies as Array<Record<string, unknown>>,
              domainKeywords,
              cookies,
              cookiesExp,
            );
          }
        } catch {
          // 部分浏览器版本可能需回退至 Page Target Network.getCookies
        } finally {
          browserCdp.close();
        }
      }
    }

    const lowered = domainKeywords.map(item => item.replace(/^\./, "").toLowerCase()).filter(Boolean);
    const matchingPage =
      pages.find(page => lowered.some(kw => page.url.toLowerCase().includes(kw))) ?? pages[0];
    if (matchingPage?.wsUrl) {
      const pageCdp = await new MuseCdpClient().connect(matchingPage.wsUrl, 4000).catch(() => null);
      if (pageCdp) {
        try {
          await pageCdp.send("Network.enable", {}, 3000).catch(() => {});
          const allResult = await pageCdp.send("Network.getAllCookies", {}, 4000).catch(() => ({} as Record<string, unknown>));
          if (Array.isArray(allResult.cookies)) {
            collectMatchingCookies(
              allResult.cookies as Array<Record<string, unknown>>,
              domainKeywords,
              cookies,
              cookiesExp,
            );
          }
          if (originUrls.length > 0) {
            const result = await pageCdp.send("Network.getCookies", { urls: originUrls }, 4000).catch(() => ({} as Record<string, unknown>));
            if (Array.isArray(result.cookies)) {
              collectMatchingCookies(
                result.cookies as Array<Record<string, unknown>>,
                domainKeywords,
                cookies,
                cookiesExp,
              );
            }
          }
        } catch {
          // 忽略页面跳转中的瞬时读取失败
        } finally {
          pageCdp.close();
        }
      }
    }

    return { cookies, cookiesExp, pages };
  };

  const focusWindow = async (targetId?: string): Promise<boolean> => {
    if (closed || isExited) return false;
    let focused = false;
    try {
      const pages = await listPages();
      const firstPage = targetId ? pages.find(page => page.id === targetId)
        : pages.find(page => page.url && page.url !== "about:blank") ?? pages[0];
      if (targetId && !firstPage) return false;
      if (firstPage) {
        const wsUrl = await getCurrentBrowserWsUrl();
        const browserCdp = wsUrl ? await new MuseCdpClient().connect(wsUrl, 3000).catch(() => null) : null;
        if (browserCdp) {
          try {
            const win = (await browserCdp
              .send("Browser.getWindowForTarget", { targetId: firstPage.id }, 2500)
              .catch(() => ({}))) as { windowId?: number };
            if (typeof win.windowId === "number") {
              await browserCdp
                .send("Browser.setWindowBounds", { windowId: win.windowId, bounds: { windowState: "normal" } }, 2500)
                .catch(() => {});
            }
          } finally {
            browserCdp.close();
          }
        }
        const pageCdp = await new MuseCdpClient().connect(firstPage.wsUrl, 3000).catch(() => null);
        if (pageCdp) {
          try {
            await pageCdp.send("Page.bringToFront", {}, 2500).catch(() => {});
            focused = true;
          } finally {
            pageCdp.close();
          }
        }
      }
    } catch {
      // 忽略 CDP 激活异常
    }

    if (process.platform === "win32") {
      try {
        const portArg = `--remote-debugging-port=${options.port}`;
        const pidHint = child.pid ?? 0;
        const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinBringFront {
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
$pids = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe' OR Name='brave.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*${portArg}*" } | Select-Object -ExpandProperty ProcessId)
if (${pidHint} -gt 0 -and ($pids -notcontains ${pidHint})) { $pids += ${pidHint} }
$hwnd = [IntPtr]::Zero
foreach ($p in $pids) {
  $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
  if ($proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero) { $hwnd = $proc.MainWindowHandle; break }
}
if ($hwnd -ne [IntPtr]::Zero) {
  [WinBringFront]::ShowWindowAsync($hwnd, 9) | Out-Null
  [WinBringFront]::SetForegroundWindow($hwnd) | Out-Null
}
`.trim();
        await new Promise<void>(resolve => {
          const ps = spawn(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
            { stdio: "ignore", windowsHide: true },
          );
          const timer = setTimeout(() => {
            try { ps.kill(); } catch { /* ignore */ }
            resolve();
          }, 3000);
          ps.once("error", () => {
            clearTimeout(timer);
            resolve();
          });
          ps.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        focused = true;
      } catch {
        // 忽略系统置顶异常
      }
    }

    return focused;
  };

  const close = async (): Promise<void> => {
    if (closingPromise) return closingPromise;
    closed = true;
    closingPromise = (async () => {
      if (!isExited) {
        try {
          const wsUrl = await getCurrentBrowserWsUrl();
          if (wsUrl) {
            const browserCdp = await new MuseCdpClient().connect(wsUrl, 1500).catch(() => null);
            if (browserCdp) {
              await browserCdp.send("Browser.close", {}, 1500).catch(() => {});
              browserCdp.close();
            }
          }
        } catch {
          // 忽略优雅关窗异常
        }

        const exitedPromise = isExited
          ? Promise.resolve()
          : new Promise<void>(resolve => {
              const timer = setTimeout(resolve, 1500);
              exitListeners.add(() => {
                clearTimeout(timer);
                resolve();
              });
            });
        await exitedPromise;
      }

      if (!isExited) {
        if (process.platform === "win32") {
          killChildTree();
        } else {
          try { child.kill("SIGTERM"); } catch { /* ignore */ }
          await sleep(800);
          if (!isExited) {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
          }
        }
      }

      await sleep(400);
    })();
    return closingPromise;
  };

  return {
    pid: child.pid ?? 0,
    port: options.port,
    profileDir: options.profileDir,
    browserWsUrl,
    get exited() {
      return isExited;
    },
    onExit(listener: () => void) {
      if (isExited) {
        listener();
        return;
      }
      exitListeners.add(listener);
    },
    listPages,
    readDomainCookies,
    focusWindow,
    close,
  };
}

/**
 * 安全向 CDP 页面注入账号 Cookie：
 * 1. 遵循 RFC 6265bis：`__Host-` 前缀 Cookie 严禁携带 `domain` 字段（须保持 host-only 且 secure=true、path=/），
 *    否则 Chrome CDP `Network.setCookies` 会抛出 `Invalid cookie fields` 并拒绝整批写入。
 * 2. 过滤包含控制字符或非法名称字符的脏 Cookie。
 * 3. 批量写入若因个别边缘字段失败，自动降级逐条 `Network.setCookie` 写入，确保核心会话凭证生效。
 */
export async function injectCdpCookies(
  page: Pick<MuseCdpClient, "send">,
  options: {
    cookies: Record<string, string>;
    cookiesExp?: Record<string, number>;
    origin: string;
    domain: string;
    httpOnlyNames?: string[];
  },
): Promise<void> {
  const nowSec = Date.now() / 1000;
  const httpOnlySet = new Set(options.httpOnlyNames ?? []);
  const cookiesToSet: Array<Record<string, unknown>> = [];

  for (const [rawName, rawValue] of Object.entries(options.cookies)) {
    const name = rawName.trim();
    const value = String(rawValue ?? "");
    if (!name || !value) continue;
    if (/[\r\n\0\s;=]/.test(name) || /[\r\n\0]/.test(value)) continue;

    const isHostPrefix = name.startsWith("__Host-");
    const exp = options.cookiesExp?.[rawName] ?? options.cookiesExp?.[name];
    const item: Record<string, unknown> = {
      name,
      value,
      url: options.origin,
      path: "/",
      secure: true,
      ...(httpOnlySet.has(name) ? { httpOnly: true } : {}),
      ...(exp && Number.isFinite(exp) && exp > nowSec ? { expires: exp } : {}),
    };
    if (!isHostPrefix && options.domain) {
      item.domain = options.domain;
    }
    cookiesToSet.push(item);
  }

  if (cookiesToSet.length === 0) return;

  try {
    await page.send("Network.setCookies", { cookies: cookiesToSet });
  } catch {
    for (const cookie of cookiesToSet) {
      await page.send("Network.setCookie", cookie).catch(() => {});
    }
  }
}
