// 安装器独立 WebView2 检测程序（无 Visual Studio C++ 生成工具时的 .NET Framework 4.x 回退构建）。
// 内嵌经 SHA-256 校验的微软官方 Microsoft.Web.WebView2.Core.dll 与 WebView2Loader.dll，行为与 checkWebView2.cpp 保持一致。
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;

internal static class checkWebView2
{
    private const string minimumVersion = "120.0.0.0";
    private const string coreResourceName = "Microsoft.Web.WebView2.Core.dll";
    private const string loaderResourceName = "WebView2Loader.dll";

    private static volatile string stage = "version";
    private static string runtimeVersion = "<none>";
    private static string userDataFolder = "<none>";
    private static string account = "<unknown>";
    private static bool elevated;

    private static string loaderDirectory;

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            readIdentity();
            AppDomain.CurrentDomain.AssemblyResolve += resolveEmbeddedAssembly;
            loaderDirectory = prepareLoaderDirectory();
            return runWithWebView2(args);
        }
        catch (Exception error)
        {
            log("Unhandled exception: " + error.Message, error.HResult);
            return 2;
        }
    }

    private static Assembly resolveEmbeddedAssembly(object sender, ResolveEventArgs args)
    {
        var requested = new AssemblyName(args.Name);
        if (!string.Equals(requested.Name, "Microsoft.Web.WebView2.Core", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(coreResourceName))
        {
            if (stream == null) return null;
            var bytes = new byte[stream.Length];
            int offset = 0;
            while (offset < bytes.Length)
            {
                int read = stream.Read(bytes, offset, bytes.Length - offset);
                if (read <= 0) break;
                offset += read;
            }
            return Assembly.Load(bytes);
        }
    }

    private static string prepareLoaderDirectory()
    {
        byte[] loaderBytes;
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(loaderResourceName))
        {
            if (stream == null) throw new InvalidOperationException("缺少内嵌的 WebView2Loader.dll 资源。");
            loaderBytes = new byte[stream.Length];
            int offset = 0;
            while (offset < loaderBytes.Length)
            {
                int read = stream.Read(loaderBytes, offset, loaderBytes.Length - offset);
                if (read <= 0) break;
                offset += read;
            }
        }
        string expectedHash;
        using (var sha = SHA256.Create())
        {
            expectedHash = BitConverter.ToString(sha.ComputeHash(loaderBytes)).Replace("-", "");
        }

        // ACT: NSIS 运行在 $PLUGINSDIR 下，卸载/安装结束后自动清理该目录；若当前目录不可写则回退到临时缓存目录。
        string exeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location) ?? "";
        string[] candidates =
        {
            exeDir,
            Path.Combine(Path.GetTempPath(), "superAgentTvWebView2Loader-" + expectedHash.Substring(0, 12))
        };
        foreach (string dir in candidates)
        {
            if (string.IsNullOrEmpty(dir)) continue;
            try
            {
                Directory.CreateDirectory(dir);
                string target = Path.Combine(dir, "WebView2Loader.dll");
                if (!fileMatchesBytes(target, loaderBytes.Length, expectedHash))
                {
                    string temp = Path.Combine(dir, "WebView2Loader." + Guid.NewGuid().ToString("N") + ".tmp");
                    try
                    {
                        File.WriteAllBytes(temp, loaderBytes);
                        if (File.Exists(target)) File.Replace(temp, target, null);
                        else File.Move(temp, target);
                    }
                    catch
                    {
                        if (File.Exists(temp)) try { File.Delete(temp); } catch { }
                        if (!fileMatchesBytes(target, loaderBytes.Length, expectedHash)) throw;
                    }
                }
                return dir;
            }
            catch
            {
                // 尝试下一个可写目录。
            }
        }
        throw new IOException("无法释放 WebView2Loader.dll 到可写目录。");
    }

    private static bool fileMatchesBytes(string path, int expectedLength, string expectedHash)
    {
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists || info.Length != expectedLength) return false;
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            using (var sha = SHA256.Create())
            {
                string actual = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
                return string.Equals(actual, expectedHash, StringComparison.OrdinalIgnoreCase);
            }
        }
        catch
        {
            return false;
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static int runWithWebView2(string[] args)
    {
        CoreWebView2Environment.SetLoaderDllFolderPath(loaderDirectory);
        string argument = args.Length == 1 ? args[0] : "";
        if (argument == "--repair" || argument == "--repair-info")
        {
            return repairRuntime(argument == "--repair-info");
        }
        if (args.Length > 1 || (args.Length == 1 && argument != "--version-only"))
        {
            log("Unsupported arguments", 0);
            return 2;
        }
        int versionResult = checkVersion();
        if (versionResult != 0 || args.Length == 1) return versionResult;
        return probeRuntime();
    }

    [DllImport("kernel32.dll")]
    private static extern uint GetConsoleOutputCP();

    [DllImport("kernel32.dll")]
    private static extern uint GetOEMCP();

    private static void writeLine(string text)
    {
        uint codePage = GetConsoleOutputCP();
        if (codePage == 0) codePage = GetOEMCP();
        Encoding encoding;
        try { encoding = Encoding.GetEncoding((int)codePage); }
        catch { encoding = Encoding.Default; }
        byte[] bytes = encoding.GetBytes(text + "\r\n");
        using (var stdout = Console.OpenStandardOutput())
        {
            stdout.Write(bytes, 0, bytes.Length);
            stdout.Flush();
        }
    }

    private static void log(string message, int hresult)
    {
        writeLine("WebView2 " + message + "; stage=" + stage + "; HRESULT=0x" + ((uint)hresult).ToString("X8")
            + "; version=" + runtimeVersion + "; account=" + account + "; elevated=" + (elevated ? "True" : "False")
            + "; profile=" + userDataFolder);
    }

    private static void readIdentity()
    {
        try
        {
            using (var identity = WindowsIdentity.GetCurrent())
            {
                if (identity != null)
                {
                    account = identity.Name ?? "<unknown>";
                    elevated = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
                }
            }
        }
        catch { }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static int checkVersion()
    {
        try
        {
            string version = CoreWebView2Environment.GetAvailableBrowserVersionString();
            runtimeVersion = string.IsNullOrEmpty(version) ? "<none>" : version;
        }
        catch (WebView2RuntimeNotFoundException error)
        {
            runtimeVersion = "<none>";
            log("Runtime unavailable; required>=" + minimumVersion, error.HResult);
            return 1;
        }
        catch (Exception error)
        {
            runtimeVersion = "<none>";
            log("Runtime unavailable; required>=" + minimumVersion, error.HResult);
            return 1;
        }

        try
        {
            if (CoreWebView2Environment.CompareBrowserVersions(runtimeVersion, "0.0.0.0") <= 0)
            {
                log("Runtime unavailable; required>=" + minimumVersion, 0);
                return 1;
            }
            if (CoreWebView2Environment.CompareBrowserVersions(runtimeVersion, minimumVersion) < 0)
            {
                log("Runtime outdated; required>=" + minimumVersion, 0);
                return 3;
            }
        }
        catch (Exception error)
        {
            log("Runtime version comparison failed; required>=" + minimumVersion, error.HResult);
            return 1;
        }

        log("Runtime version available", 0);
        return 0;
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static int probeRuntime()
    {
        stage = "temporaryProfile";
        string tempRoot;
        try
        {
            tempRoot = Path.GetTempPath();
            userDataFolder = Path.Combine(tempRoot, "superAgentTvWebView2-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(userDataFolder);
            userDataFolder = Path.GetFullPath(userDataFolder).TrimEnd('\\');
        }
        catch (Exception error)
        {
            log("Temporary profile creation failed", error.HResult);
            return 2;
        }
        Environment.SetEnvironmentVariable("WEBVIEW2_USER_DATA_FOLDER", userDataFolder);

        stage = "window";
        using (var watchdogCancel = new ManualResetEventSlim(false))
        {
            var watchdogThread = new Thread(() =>
            {
                if (!watchdogCancel.Wait(30000))
                {
                    log("Startup probe timed out after 30 seconds", unchecked((int)0x800705B4));
                    Environment.Exit(5);
                }
            }) { IsBackground = true };
            watchdogThread.Start();

            using (var form = new probeForm(userDataFolder, watchdogCancel))
            {
                Application.Run(form);
                return form.probeResult;
            }
        }
    }

    private sealed class probeForm : Form
    {
        private readonly string isolatedFolder;
        private readonly ManualResetEventSlim watchdogCancel;
        private readonly string nonce = Guid.NewGuid().ToString("N");
        private readonly System.Windows.Forms.Timer cleanupTimer = new System.Windows.Forms.Timer { Interval = 3000 };
        private CoreWebView2Environment environment;
        private CoreWebView2Controller controller;
        private bool navigationCompleted;
        private bool scriptCompleted;
        private bool completed;
        private bool browserExited;
        private bool cleanedUp;
        public int probeResult = 2;

        public probeForm(string folder, ManualResetEventSlim cancel)
        {
            isolatedFolder = folder;
            watchdogCancel = cancel;
            ShowInTaskbar = false;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            Location = new Point(-32000, -32000);
            Size = new Size(16, 16);
            Opacity = 0;
            cleanupTimer.Tick += delegate { finishCleanup(); };
            Load += delegate { startProbe(); };
        }

        private async void startProbe()
        {
            try
            {
                stage = "environment";
                environment = await CoreWebView2Environment.CreateAsync(null, isolatedFolder, null);
                environment.BrowserProcessExited += delegate
                {
                    browserExited = true;
                    if (completed && !IsDisposed)
                    {
                        try { BeginInvoke((Action)finishCleanup); } catch { }
                    }
                };
                runtimeVersion = string.IsNullOrEmpty(environment.BrowserVersionString) ? "<none>" : environment.BrowserVersionString;
                if (CoreWebView2Environment.CompareBrowserVersions(runtimeVersion, minimumVersion) < 0)
                {
                    log("Created Runtime does not meet minimum version " + minimumVersion, 0);
                    finish(4);
                    return;
                }

                stage = "profileIsolation";
                string actual = string.IsNullOrEmpty(environment.UserDataFolder)
                    ? ""
                    : Path.GetFullPath(environment.UserDataFolder).TrimEnd('\\');
                if (!string.Equals(actual, isolatedFolder, StringComparison.OrdinalIgnoreCase))
                {
                    log("Runtime redirected the isolated profile; probe stopped", 0);
                    finish(2);
                    return;
                }

                stage = "controller";
                controller = await environment.CreateCoreWebView2ControllerAsync(Handle);
                controller.Bounds = new Rectangle(0, 0, 16, 16);
                controller.IsVisible = false;
                var webView = controller.CoreWebView2;
                webView.NavigationCompleted += (sender, args) =>
                {
                    if (!args.IsSuccess)
                    {
                        log("Local navigation failed: " + ((int)args.WebErrorStatus), 0);
                        finish(4);
                        return;
                    }
                    navigationCompleted = true;
                    if (scriptCompleted) finish(0);
                };
                webView.WebMessageReceived += (sender, args) =>
                {
                    try
                    {
                        string message = args.TryGetWebMessageAsString();
                        if (!string.Equals(message, nonce, StringComparison.Ordinal)) return;
                        scriptCompleted = true;
                        if (navigationCompleted) finish(0);
                    }
                    catch (Exception error)
                    {
                        log("Script response failed", error.HResult);
                        finish(4);
                    }
                };
                webView.ProcessFailed += (sender, args) =>
                {
                    log("WebView2 process failed: " + ((int)args.ProcessFailedKind), 0);
                    finish(4);
                };
                stage = "navigationAndScript";
                webView.NavigateToString("<!doctype html><meta charset=\"utf-8\"><script>window.chrome.webview.postMessage(\"" + nonce + "\");</script>");
            }
            catch (Exception error)
            {
                log(stage + " failed: " + error.Message, error.HResult);
                finish(stage == "profileIsolation" ? 2 : 4);
            }
        }

        private void finish(int code)
        {
            if (completed) return;
            completed = true;
            probeResult = code;
            if (code == 0) log("Runtime startup, local navigation and JavaScript passed", 0);
            watchdogCancel.Set();
            stage = "cleanup";
            try { if (controller != null) controller.Close(); } catch { }
            controller = null;
            if (environment == null)
            {
                Close();
                return;
            }
            if (browserExited) finishCleanup();
            else cleanupTimer.Start();
        }

        private void finishCleanup()
        {
            if (cleanedUp) return;
            cleanedUp = true;
            cleanupTimer.Stop();
            cleanupTimer.Dispose();
            try
            {
                if (Directory.Exists(isolatedFolder))
                {
                    var attributes = File.GetAttributes(isolatedFolder);
                    if (browserExited && (attributes & FileAttributes.ReparsePoint) == 0)
                    {
                        try { Directory.Delete(isolatedFolder, true); }
                        catch (Exception error) { log("Temporary profile retained: delete failed", error.HResult); }
                    }
                    else
                    {
                        log("Temporary profile retained: browser exit not confirmed", 0);
                    }
                }
            }
            catch { }
            Close();
        }
    }

    private static int repairRuntime(bool infoOnly)
    {
        stage = "repairDiscovery";
        checkVersion();
        string repairPath = "";
        string repairArguments = "";
        bool machineScope = false;
        bool matchedVersion = false;
        bool policyBlocked = false;
        var commandPattern = new Regex(
            @"^""([^""]+)"" (/install appguid=\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5\}&appname=Microsoft%20Edge%20WebView&needsadmin=(true|false)&repairtype=windowsonlinerepair /installsource [a-zA-Z0-9]+)$",
            RegexOptions.IgnoreCase);

        foreach (var hive in new[] { RegistryHive.LocalMachine, RegistryHive.CurrentUser })
        {
            try
            {
                using (var baseKey = RegistryKey.OpenBaseKey(hive, RegistryView.Registry32))
                using (var key = baseKey.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Microsoft EdgeWebView"))
                {
                    if (key == null) continue;
                    bool isMachine = hive == RegistryHive.LocalMachine;
                    string hiveName = isMachine ? "LocalMachine" : "CurrentUser";
                    string displayVersion = Convert.ToString(key.GetValue("DisplayVersion")) ?? "";
                    bool matches = string.Equals(displayVersion, runtimeVersion, StringComparison.OrdinalIgnoreCase);
                    if (!string.IsNullOrEmpty(repairPath) && (!matches || matchedVersion)) continue;

                    object noModify = key.GetValue("NoModify");
                    if (noModify != null && (Convert.ToString(noModify) == "1"))
                    {
                        policyBlocked = true;
                        log("Runtime repair disabled by registered policy: " + hiveName, 0);
                        if (matches) return 2;
                        continue;
                    }

                    string command = Convert.ToString(key.GetValue("ModifyPath")) ?? "";
                    if (string.IsNullOrWhiteSpace(command)) continue;
                    var parsed = commandPattern.Match(command);
                    string rootFolder = Environment.GetFolderPath(isMachine
                        ? Environment.SpecialFolder.ProgramFilesX86
                        : Environment.SpecialFolder.LocalApplicationData);
                    string expectedPath = Path.Combine(rootFolder, @"Microsoft\EdgeUpdate\MicrosoftEdgeUpdate.exe");
                    if (!parsed.Success || !Path.IsPathRooted(parsed.Groups[1].Value)
                        || !string.Equals(Path.GetFullPath(parsed.Groups[1].Value), Path.GetFullPath(expectedPath), StringComparison.OrdinalIgnoreCase)
                        || !string.Equals(parsed.Groups[3].Value, isMachine ? "true" : "false", StringComparison.OrdinalIgnoreCase))
                    {
                        log("Unsupported registered repair command: " + hiveName, 0);
                        continue;
                    }
                    repairPath = expectedPath;
                    repairArguments = parsed.Groups[2].Value;
                    machineScope = isMachine;
                    matchedVersion = matches;
                }
            }
            catch { }
        }

        if (string.IsNullOrEmpty(repairPath))
        {
            log("No supported registered repair entry", 0);
            return policyBlocked ? 2 : 1;
        }

        stage = "repairSignature";
        writeLine("Repair scope=" + (machineScope ? "machine" : "user") + "; path=" + repairPath + "; arguments=" + repairArguments);
        if (!File.Exists(repairPath))
        {
            log("Registered repair executable is missing", 0);
            return 1;
        }
        if (!machineScope && elevated)
        {
            log("User-scope repair must run without administrator elevation", 0);
            return 2;
        }
        int signature = verifyMicrosoftSignature(repairPath);
        if (signature != 0)
        {
            log("Microsoft signature verification failed", signature);
            return 2;
        }
        writeLine("Microsoft signature valid");
        if (infoOnly)
        {
            log("Supported Microsoft repair entry verified; no repair started", 0);
            return 0;
        }

        stage = "repairExecution";
        try
        {
            var startInfo = new ProcessStartInfo
            {
                FileName = repairPath,
                Arguments = repairArguments,
                UseShellExecute = true,
                WindowStyle = ProcessWindowStyle.Normal
            };
            if (machineScope && !elevated) startInfo.Verb = "runas";
            using (var process = Process.Start(startInfo))
            {
                if (process == null)
                {
                    log("Microsoft repair process handle unavailable", 0);
                    return 2;
                }
                process.WaitForExit();
                log("Microsoft repair process exited: " + process.ExitCode + "; run a new startup probe to verify", 0);
                return 0;
            }
        }
        catch (Exception error)
        {
            log("Microsoft repair start failed: " + error.Message, error.HResult);
            return 2;
        }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WINTRUST_FILE_INFO
    {
        public uint cbStruct;
        public string pcwszFilePath;
        public IntPtr hFile;
        public IntPtr pgKnownSubject;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WINTRUST_DATA
    {
        public uint cbStruct;
        public IntPtr pPolicyCallbackData;
        public IntPtr pSIPClientData;
        public uint dwUIChoice;
        public uint fdwRevocationChecks;
        public uint dwUnionChoice;
        public IntPtr pFile;
        public uint dwStateAction;
        public IntPtr hWVTStateData;
        public string pwszURLReference;
        public uint dwProvFlags;
        public uint dwUIContext;
        public IntPtr pSignatureSettings;
    }

    [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = false, CharSet = CharSet.Unicode)]
    private static extern int WinVerifyTrust(IntPtr hwnd, [MarshalAs(UnmanagedType.LPStruct)] Guid pgActionID, ref WINTRUST_DATA pWVTData);

    private static int verifyMicrosoftSignature(string path)
    {
        var fileInfo = new WINTRUST_FILE_INFO
        {
            cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)),
            pcwszFilePath = path
        };
        IntPtr fileInfoPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)));
        try
        {
            Marshal.StructureToPtr(fileInfo, fileInfoPtr, false);
            var data = new WINTRUST_DATA
            {
                cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_DATA)),
                dwUIChoice = 2, // WTD_UI_NONE
                fdwRevocationChecks = 0, // WTD_REVOKE_NONE
                dwUnionChoice = 1, // WTD_CHOICE_FILE
                pFile = fileInfoPtr,
                dwStateAction = 1 // WTD_STATEACTION_VERIFY
            };
            var action = new Guid("{00AAC56B-CD44-11d0-8CC2-00C04FC295EE}");
            int result = WinVerifyTrust(IntPtr.Zero, action, ref data);
            data.dwStateAction = 2; // WTD_STATEACTION_CLOSE
            WinVerifyTrust(IntPtr.Zero, action, ref data);
            if (result != 0) return result;
            var cert = System.Security.Cryptography.X509Certificates.X509Certificate.CreateFromSignedFile(path);
            var cert2 = new System.Security.Cryptography.X509Certificates.X509Certificate2(cert);
            string simpleName = cert2.GetNameInfo(System.Security.Cryptography.X509Certificates.X509NameType.SimpleName, false);
            return string.Equals(simpleName, "Microsoft Corporation", StringComparison.Ordinal) ? 0 : unchecked((int)0x800B0004);
        }
        finally
        {
            Marshal.FreeHGlobal(fileInfoPtr);
        }
    }
}
