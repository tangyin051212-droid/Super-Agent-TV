import { Router } from "express";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath, stat } from "@super-agent-tv/file";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";
import { getRuntimePlatform } from "@/lib/platform";

const router = Router();
const runFile = promisify(execFile);
const resultMarker = "superAgentTvFolder:";
const nonInteractiveMarker = "superAgentTvNonInteractive";

// ACT: 同一后端进程的 Windows WindowStation/Desktop 在生命周期内不变；首次检测到处于非交互/隔离桌面后缓存，后续 0ms 降级，避免挂起转圈。
let cachedWindowsInteractive: boolean | null = null;

const windowsScript = `
$ErrorActionPreference = "Stop"
$InitialDir = $env:SUPER_AGENT_TV_PICKER_INITIAL_DIR
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()

$csharp = @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class SuperAgentTvFolderPicker {
  [DllImport("user32.dll")]
  private static extern IntPtr GetProcessWindowStation();

  [DllImport("user32.dll")]
  private static extern IntPtr GetThreadDesktop(uint threadId);

  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentThreadId();

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);

  public static bool IsInteractiveDefaultDesktop() {
    var station = new StringBuilder(256);
    var desktop = new StringBuilder(256);
    int needed;
    if (!GetUserObjectInformation(GetProcessWindowStation(), 2, station, station.Capacity, out needed)) return false;
    if (!GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2, desktop, desktop.Capacity, out needed)) return false;
    return string.Equals(station.ToString(), "WinSta0", StringComparison.OrdinalIgnoreCase)
      && string.Equals(desktop.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
  }

  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  private class FileOpenDialogRCW {}

  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, int alignment);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
  }

  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
  private static extern int SHCreateItemFromParsingName(string pszPath, IntPtr pbc, ref Guid riid, out IShellItem ppv);

  public static string Pick(IntPtr ownerHandle, string initialDir, string title) {
    var dialog = (IFileDialog)new FileOpenDialogRCW();
    try {
      uint options;
      dialog.GetOptions(out options);
      // FOS_PICKFOLDERS (0x20) | FOS_FORCEFILESYSTEM (0x40) | FOS_PATHMUSTEXIST (0x800)
      dialog.SetOptions(options | 0x20u | 0x40u | 0x800u);
      if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);
      if (!string.IsNullOrEmpty(initialDir)) {
        Guid shellItemGuid = typeof(IShellItem).GUID;
        IShellItem folder;
        if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, ref shellItemGuid, out folder) == 0 && folder != null) {
          dialog.SetFolder(folder);
          Marshal.ReleaseComObject(folder);
        }
      }
      int hr = dialog.Show(ownerHandle);
      if (hr != 0) return "";
      IShellItem item;
      dialog.GetResult(out item);
      try {
        string path;
        item.GetDisplayName(0x80058000u, out path);
        return path ?? "";
      } finally {
        if (item != null) Marshal.ReleaseComObject(item);
      }
    } finally {
      Marshal.ReleaseComObject(dialog);
    }
  }
}
"@

Add-Type -TypeDefinition $csharp -Language CSharp
if (-not [SuperAgentTvFolderPicker]::IsInteractiveDefaultDesktop()) {
  [Console]::Write("\`n${nonInteractiveMarker}\`n")
  exit 0
}

$owner = [System.Windows.Forms.Form]::new()
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.Size = [System.Drawing.Size]::new(1, 1)
$selected = ""
try {
  # ACT: 隐形置顶父窗口先显示，系统资源管理器弹窗才能稳稳弹到浏览器最前方。
  $owner.Show()
  $owner.TopMost = $true
  $owner.Activate()
  try {
    $selected = [SuperAgentTvFolderPicker]::Pick($owner.Handle, $InitialDir, "选择文件夹")
  } catch {
    $fallback = [System.Windows.Forms.FolderBrowserDialog]::new()
    $fallback.Description = "选择文件夹"
    if ($InitialDir -and (Test-Path -LiteralPath $InitialDir)) { $fallback.SelectedPath = $InitialDir }
    try {
      if ($fallback.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $selected = $fallback.SelectedPath }
    } finally { $fallback.Dispose() }
  }
} finally { $owner.Dispose() }

$encoded = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($selected))
[Console]::Write("\`n${resultMarker}$encoded\`n")
`;

const macScript = `on run argv
  try
    if (count of argv) > 0 and item 1 of argv is not "" then
      return POSIX path of (choose folder with prompt "选择文件夹" default location (POSIX file (item 1 of argv)))
    else
      return POSIX path of (choose folder with prompt "选择文件夹")
    end if
  on error number -128
    return ""
  end try
end run`;

function parseWindowsSelection(stdout: string) {
  const lines = stdout.split(/\r?\n/);
  if (lines.some(item => item.trim() === nonInteractiveMarker)) return { interactive: false, path: "" };
  const line = lines.find(item => item.startsWith(resultMarker));
  if (!line) return { interactive: true, path: "" };
  return { interactive: true, path: Buffer.from(line.slice(resultMarker.length), "base64").toString("utf8").trim() };
}

export default router.post("/", validateFields({
  initialDirectory: z.string().max(4096).optional(),
}), async (req, res) => {
  const platform = getRuntimePlatform();
  const native = platform.local && u.workspace.isLocalHostRequest(req);
  res.set("Cache-Control", "no-store");
  if (!native) return res.json(success({ native: false, directory: null }));

  if (!u.workspace.isLocalWorkspaceRequest(req)) {
    return res.status(403).json(error("仅允许本机页面打开资源管理器选择目录", null, 403));
  }

  if (process.platform === "win32" && cachedWindowsInteractive === false) {
    return res.json(success({ native: false, directory: null }));
  }

  let initialDirectory = "";
  if (typeof req.body?.initialDirectory === "string" && req.body.initialDirectory.trim()) {
    const candidate = await realpath(req.body.initialDirectory.trim()).catch(() => "");
    if (candidate && (await stat(candidate).catch(() => null))?.isDirectory()) {
      initialDirectory = candidate;
    }
  }

  const controller = new AbortController();
  const abortPicker = () => { if (!res.writableFinished) controller.abort(); };
  res.once("close", abortPicker);
  req.once("aborted", abortPicker);

  try {
    let selected = "";
    if (process.platform === "win32") {
      // ACT: 用 -EncodedCommand 传递脚本并经环境变量传初始路径，避免命令行引号转义与中文乱码。
      const encodedScript = Buffer.from(windowsScript, "utf16le").toString("base64");
      const { stdout } = await runFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encodedScript],
        { windowsHide: true, signal: controller.signal, env: { ...process.env, SUPER_AGENT_TV_PICKER_INITIAL_DIR: initialDirectory } },
      );
      const parsed = parseWindowsSelection(stdout);
      cachedWindowsInteractive = parsed.interactive;
      if (!parsed.interactive) {
        return res.json(success({ native: false, directory: null }));
      }
      selected = parsed.path;
    } else {
      const { stdout } = await runFile("/usr/bin/osascript", ["-e", macScript, initialDirectory], { signal: controller.signal });
      selected = stdout.replace(/\r?\n$/, "");
    }
    const directory = selected ? await realpath(selected) : null;
    res.json(success({ native: true, directory }));
  } catch {
    if (controller.signal.aborted) return;
    res.status(500).json(error("无法打开本机资源管理器，请重试", null, 500));
  } finally {
    res.off("close", abortPicker);
    req.off("aborted", abortPicker);
  }
});
