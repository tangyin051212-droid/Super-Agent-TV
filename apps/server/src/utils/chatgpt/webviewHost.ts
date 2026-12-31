import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeAtomicSync } from "@super-agent-tv/file";
import conf from "@/utils/conf";
import { webviewHostCsSource } from "./webviewHostSource";

let cachedRuntime: Promise<{ exePath: string; runtimeDir: string }> | undefined;

function runtimeRoot() {
  return join(dirname(conf.path), "chatgpt", "runtime");
}

function findSdkDlls(runtimeDir: string) {
  const coreName = "Microsoft.Web.WebView2.Core.dll";
  const loaderName = "WebView2Loader.dll";
  const targetCore = join(runtimeDir, coreName);
  const targetLoader = join(runtimeDir, loaderName);
  if (existsSync(targetCore) && existsSync(targetLoader)) return { targetCore, targetLoader };

  const candidates: Array<{ core: string; loader: string }> = [];
  const addCandidateDir = (coreDir: string, loaderDir: string) => {
    const core = join(coreDir, coreName);
    const loader = join(loaderDir, loaderName);
    if (existsSync(core) && existsSync(loader)) candidates.push({ core, loader });
  };

  // 1. 随源码携带的原生依赖目录。
  const sourceNative = resolve(import.meta.dirname, "native", "win-x64");
  const parentNative = resolve(import.meta.dirname, "..", "native", "win-x64");
  addCandidateDir(sourceNative, sourceNative);
  addCandidateDir(parentNative, parentNative);
  addCandidateDir(resolve(import.meta.dirname, "native"), resolve(import.meta.dirname, "native"));

  // 2. 开发仓库中 NSIS 打包下载过的 WebView2 SDK。
  const roots = new Set<string>();
  roots.add(resolve(dirname(conf.path), ".."));
  roots.add(process.cwd());
  roots.add(resolve(process.cwd(), ".."));
  roots.add(resolve(process.cwd(), "../.."));
  for (const root of roots) {
    const nsisDir = join(root, "build", "desktop", "nsis");
    if (!existsSync(nsisDir)) continue;
    for (const entry of readdirSync(nsisDir)) {
      if (!/^webviewSdk/i.test(entry)) continue;
      const sdkDir = join(nsisDir, entry);
      addCandidateDir(join(sdkDir, "lib", "net462"), join(sdkDir, "runtimes", "win-x64", "native"));
    }
  }

  // 3. NuGet 全局缓存。
  const userProfile = process.env.USERPROFILE;
  if (userProfile) {
    const nugetRoot = join(userProfile, ".nuget", "packages", "microsoft.web.webview2");
    if (existsSync(nugetRoot)) {
      for (const ver of readdirSync(nugetRoot)) {
        const base = join(nugetRoot, ver);
        addCandidateDir(join(base, "lib", "net462"), join(base, "runtimes", "win-x64", "native"));
      }
    }
  }

  const found = candidates[0];
  if (!found) {
    throw Object.assign(new Error("未找到 WebView2 运行依赖（Microsoft.Web.WebView2.Core.dll / WebView2Loader.dll），请确认已安装 Microsoft Edge WebView2 Runtime。"), { status: 503 });
  }
  if (!existsSync(targetCore)) copyFileSyncCompat(found.core, targetCore);
  if (!existsSync(targetLoader)) copyFileSyncCompat(found.loader, targetLoader);
  return { targetCore, targetLoader };
}

function copyFileSyncCompat(from: string, to: string) {
  // csc 编译与同步复制前一次性准备运行目录文件。
  writeAtomicSync(to, copyFileBuffer(from));
}

function copyFileBuffer(from: string) {
  return readFileSync(from) as Uint8Array;
}

async function ensureRuntimeUncached() {
  if (process.platform !== "win32") {
    throw Object.assign(new Error("ChatGPT 网页生图依赖 Windows WebView2 浏览器组件，请在 Windows 环境中使用。"), { status: 501 });
  }
  const runtimeDir = runtimeRoot();
  mkdirSync(runtimeDir, { recursive: true });
  const sourceHash = createHash("sha256").update(webviewHostCsSource).digest("hex");
  const exePath = join(runtimeDir, `chatgptWebHost-${sourceHash.slice(0, 12)}.exe`);
  const csPath = join(runtimeDir, `chatgptWebHost-${sourceHash.slice(0, 12)}.cs`);

  // 确保核心 DLL 已就位。
  const { targetCore } = findSdkDlls(runtimeDir);
  if (!existsSync(exePath)) {
    writeAtomicSync(csPath, webviewHostCsSource, { mode: 0o600 });
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    const cscCandidates = [
      join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
      join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
    ];
    const csc = cscCandidates.find(item => existsSync(item));
    if (!csc) throw Object.assign(new Error("未找到 Windows 内置 C# 编译器 csc.exe，无法初始化 ChatGPT 网页窗口组件。"), { status: 503 });

    const result = spawnSync(csc, [
      "/nologo",
      "/target:exe",
      "/platform:x64",
      "/optimize+",
      `/out:${exePath}`,
      `/reference:${targetCore}`,
      "/reference:System.Windows.Forms.dll",
      "/reference:System.Drawing.dll",
      "/reference:System.Web.Extensions.dll",
      csPath,
    ], { encoding: "utf8", timeout: 60000, windowsHide: true });

    if (result.status !== 0 || !existsSync(exePath)) {
      throw Object.assign(new Error(`ChatGPT 网页窗口组件编译失败：${(result.stdout || result.stderr || result.error?.message || "").slice(0, 400)}`), { status: 500 });
    }
  }

  return { exePath, runtimeDir };
}

export function ensureWebView2Runtime() {
  if (!cachedRuntime) {
    cachedRuntime = ensureRuntimeUncached().catch(error => {
      cachedRuntime = undefined;
      throw error;
    });
  }
  return cachedRuntime;
}
