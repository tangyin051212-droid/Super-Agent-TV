using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class startupLauncher
{
    [StructLayout(LayoutKind.Sequential)]
    private struct basicLimits
    {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minWorkingSet, maxWorkingSet;
        public uint activeProcesses;
        public UIntPtr affinity;
        public uint priority, scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct extendedLimits
    {
        public basicLimits basic;
        public ulong reads, writes, others, readBytes, writtenBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateJobObjectW", SetLastError = true)]
    private static extern IntPtr createJob(IntPtr attributes, IntPtr name);

    [DllImport("kernel32.dll", EntryPoint = "SetInformationJobObject", SetLastError = true)]
    private static extern bool setJobLimits(IntPtr job, int informationClass, ref extendedLimits limits, int size);

    [DllImport("kernel32.dll", EntryPoint = "AssignProcessToJobObject", SetLastError = true)]
    private static extern bool assignProcess(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", EntryPoint = "CloseHandle")]
    private static extern bool closeHandle(IntPtr handle);

    private static void ownProcessTree()
    {
        // 在下载器、SDK launcher 或兼容模式的 Bun 启动前加入私有 Job，子进程从创建时即受管。
        // 仅允许显式 breakaway，供更新助手在宿主退出后继续执行。
        const uint killOnJobClose = 0x2000, breakawayOk = 0x0800;
        const int jobObjectExtendedLimitInformation = 9;
        var limits = new extendedLimits();
        limits.basic.flags = killOnJobClose | breakawayOk;
        IntPtr job = createJob(IntPtr.Zero, IntPtr.Zero);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        using (Process current = Process.GetCurrentProcess())
        {
            if (!setJobLimits(job, jobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(limits))
                || !assignProcess(job, current.Handle))
            {
                int error = Marshal.GetLastWin32Error();
                closeHandle(job);
                throw new Win32Exception(error, "无法建立桌面进程组，已停止启动。");
            }
        }
        // 唯一的 Job 句柄不允许继承，由系统在本启动器退出或被强制终止时关闭。
        // 本启动器也是成员，提前关闭句柄会连同自己一起终止。
    }

    [STAThread]
    private static int Main(string[] args)
    {
        string bin = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "../../bin"));
        bool compatibility = Array.IndexOf(args, "--compatibility") >= 0;
        bool started = false;
        int exitCode;
        string detail;
        try
        {
            string key;
            using (var sha = SHA256.Create())
                key = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(bin.ToUpperInvariant()))).Replace("-", "");
            using (var instance = new Mutex(false, "Local\\SuperAgentTvStartup-" + key))
            {
                try { if (!instance.WaitOne(0)) return 0; }
                catch (AbandonedMutexException) { /* 前一个启动器异常退出，本线程已取得锁。 */ }
                try
                {
                    ownProcessTree();
                    if (!File.Exists(Path.Combine(bin, "bun.exe")) && !prepareRuntime(bin)) return 2;
                    exitCode = startApp(bin, compatibility, ref started);
                }
                finally { instance.ReleaseMutex(); }
            }
            if (exitCode == 0) return 0;
            detail = "退出码：" + exitCode + "（0x" + exitCode.ToString("X8") + "）";
        }
        catch (Exception error)
        {
            exitCode = error is Win32Exception ? ((Win32Exception)error).NativeErrorCode : error.HResult;
            if (exitCode == 0) exitCode = 1;
            detail = "错误码：0x" + exitCode.ToString("X8") + "\r\n" + error.Message;
        }

        try
        {
            File.AppendAllText(Path.Combine(bin, "app.log"), "\r\n[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss")
                + "] [startup] " + (compatibility ? "兼容" : "正常") + (started ? "模式异常退出。" : "启动失败。") + detail + "\r\n", new UTF8Encoding(false));
        }
        catch (Exception logError) { detail += "\r\n启动日志写入失败：" + logError.Message; }

        // 运行期间异常退出由桌面崩溃日志记录，避免弹窗阻塞进程组回收和更新交接。
        if (started || !String.IsNullOrEmpty(Environment.GetEnvironmentVariable("SUPER_AGENT_TV_UPDATE_TRANSACTION"))) return exitCode;
        if (!compatibility) detail += "\r\n\r\n可双击安装目录中的“闪退请双击我兼容运行.bat”尝试兼容运行。";
        MessageBox.Show((compatibility ? "兼容" : "正常") + "启动方式失败或程序异常退出。\r\n" + detail,
            "Super-Agent-TV", MessageBoxButtons.OK, MessageBoxIcon.Error);
        return exitCode;
    }

    private static bool prepareRuntime(string bin)
    {
        var options = new ProcessStartInfo(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runtimeDownloader.exe"))
        {
            Arguments = "\"" + bin + "\"",
            WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Normal
        };
        using (Process runtime = Process.Start(options))
        {
            if (runtime == null) throw new InvalidOperationException("无法启动必要运行时下载。");
            runtime.WaitForExit();
            if (runtime.ExitCode == 2) return false;
            if (runtime.ExitCode != 0 || !File.Exists(Path.Combine(bin, "bun.exe")))
                throw new InvalidOperationException("必要运行时尚未准备完成，请重新打开 Super-Agent-TV。");
            return true;
        }
    }

    private static int startApp(string bin, bool compatibility, ref bool started)
    {
        var options = new ProcessStartInfo(Path.Combine(bin, compatibility ? "bun.exe" : "launcher.exe"))
        {
            WorkingDirectory = bin,
            UseShellExecute = false,
            CreateNoWindow = !compatibility,
            WindowStyle = ProcessWindowStyle.Normal
        };
        if (compatibility)
            options.Arguments = "\"" + Path.GetFullPath(Path.Combine(bin, "../Resources/main.js")) + "\"";
        options.EnvironmentVariables.Remove("ELECTROBUN_LAUNCHER_PID");
        options.EnvironmentVariables.Remove("ELECTROBUN_INSTALL_ROOT_NAME");
        using (Process current = Process.GetCurrentProcess())
            options.EnvironmentVariables["SUPER_AGENT_TV_STARTUP_PID"] = current.Id.ToString();
        string runtime = Path.Combine(bin, "../Resources/desktopRuntime.json");
        DateTime previous = File.GetLastWriteTimeUtc(runtime);
        using (Process child = Process.Start(options))
        {
            if (child == null) throw new InvalidOperationException("无法取得 Super-Agent-TV 启动进程。");
            // 启动后本机服务发布新的端口记录。仅启动期间短暂观察，正常退出前可能已删除记录。
            while (!started)
            {
                bool exited = child.WaitForExit(250);
                started = File.Exists(runtime) && File.GetLastWriteTimeUtc(runtime) != previous;
                if (exited) break;
            }
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}
