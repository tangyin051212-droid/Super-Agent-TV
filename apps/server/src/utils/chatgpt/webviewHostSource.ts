// Windows 内置 csc.exe 编译的 WebView2 宿主源码。
// 使用原生 WebView2（无 --remote-debugging-port、无 --enable-automation），navigator.webdriver 为 false。
export const webviewHostCsSource = `
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

class SafeHiddenForm : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
}

class Program {
    static Form form;
    static CoreWebView2Controller controller;
    static string profileDir;
    static string proxyUrl;
    static string initialUrl;
    static StreamWriter writer;
    static object writeLock = new object();
    static readonly ConcurrentQueue<string> pendingLines = new ConcurrentQueue<string>();
    static System.Windows.Forms.Timer uiTimer;
    static bool handling = false;
    static bool hiddenMode = false;

    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int index);
    [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr hWnd, int index, int value);

    static void WriteLine(string s) {
        lock (writeLock) {
            writer.WriteLine(s);
            writer.Flush();
        }
    }

    static string B64Encode(string s) {
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(s ?? ""));
    }

    static string B64Decode(string s) {
        if (string.IsNullOrEmpty(s)) return "";
        return Encoding.UTF8.GetString(Convert.FromBase64String(s));
    }

    [STAThread]
    static void Main(string[] args) {
        writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
        IntPtr con = GetConsoleWindow();
        if (con != IntPtr.Zero) ShowWindow(con, 0);

        profileDir = args.Length > 0 ? args[0] : Path.Combine(Path.GetTempPath(), "chatgpt-webview2");
        proxyUrl = args.Length > 1 ? args[1] : "";
        initialUrl = args.Length > 2 ? args[2] : "https://chatgpt.com/";
        hiddenMode = args.Length > 3 && args[3] == "headless";

        Application.EnableVisualStyles();
        form = new SafeHiddenForm();
        form.Text = "ChatGPT 网页工作台";
        form.Width = 1280;
        form.Height = 880;
        form.StartPosition = FormStartPosition.Manual;
        form.Location = hiddenMode ? new Point(-32000, -32000) : new Point(120, 60);
        if (hiddenMode) form.Opacity = 0;
        bool taskWindow = hiddenMode;
        form.FormClosing += (s, e) => {
            // 用户关闭查看窗口时继续后台生成。应用退出仍由 quit 释放 WebView2。
            if (taskWindow && !hiddenMode &&
                (e.CloseReason == CloseReason.UserClosing || e.CloseReason == CloseReason.TaskManagerClosing)) {
                e.Cancel = true;
                SetTaskWindowVisible(false);
                return;
            }
            try { if (controller != null) controller.Close(); } catch {}
        };
        form.FormClosed += (s, e) => {
            Environment.Exit(0);
        };

        var inputThread = new Thread(() => {
            try {
                string line;
                while ((line = reader.ReadLine()) != null) {
                    if (!string.IsNullOrWhiteSpace(line)) pendingLines.Enqueue(line);
                }
            } catch {}
            Environment.Exit(0);
        }) { IsBackground = true };
        inputThread.Start();

        // 提前创建窗体句柄，但不立即显示；命令统一由 UI 线程 Timer 按序取出执行，避免 BeginInvoke 句柄未就绪竞态。
        IntPtr handle = form.Handle;
        if (hiddenMode) SetTaskbarStyle(false);
        uiTimer = new System.Windows.Forms.Timer { Interval = 40 };
        uiTimer.Tick += async (s, e) => {
            if (handling) return;
            string next;
            if (!pendingLines.TryDequeue(out next)) return;
            handling = true;
            try {
                await HandleAsync(next);
            } catch (Exception ex) {
                string[] p = next.Split(new char[] { '|' }, 3);
                string rid = p.Length > 1 ? p[1] : "";
                try { WriteLine("ERR|" + rid + "|" + B64Encode(ex.Message)); } catch {}
            } finally {
                handling = false;
            }
        };
        uiTimer.Start();

        Application.Run(form);
    }

    // 修改 WinForms 的 ShowInTaskbar 会重建句柄并销毁 WebView2。只切换原窗口的扩展样式。
    static void SetTaskbarStyle(bool visible) {
        const int exStyle = -20, toolWindow = 0x80, appWindow = 0x40000;
        int style = GetWindowLong(form.Handle, exStyle) & ~(toolWindow | appWindow);
        SetWindowLong(form.Handle, exStyle, style | (visible ? appWindow : toolWindow));
    }

    static void SetTaskWindowVisible(bool visible) {
        if (hiddenMode == !visible) return;
        form.Hide();
        hiddenMode = !visible;
        form.WindowState = FormWindowState.Normal;
        form.Opacity = visible ? 1 : 0;
        form.Location = visible ? new Point(120, 60) : new Point(-32000, -32000);
        SetTaskbarStyle(visible);
        form.Show();
    }

    static async System.Threading.Tasks.Task EnsureInitAsyncSafe() {
        var initTask = EnsureInitAsync();
        var done = await System.Threading.Tasks.Task.WhenAny(initTask, System.Threading.Tasks.Task.Delay(30000));
        if (!object.ReferenceEquals(done, initTask)) return;
        try { await initTask; } catch { try { if (controller != null) { controller.Close(); controller = null; } } catch {} }
    }

    static async System.Threading.Tasks.Task EnsureInitAsync() {
        if (controller != null) return;
        var opts = new CoreWebView2EnvironmentOptions();
        opts.AdditionalBrowserArguments = "--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows" + (string.IsNullOrEmpty(proxyUrl) ? "" : " --proxy-server=" + proxyUrl);
        var env = await CoreWebView2Environment.CreateAsync(null, profileDir, opts);
        controller = await env.CreateCoreWebView2ControllerAsync(form.Handle);
        controller.DefaultBackgroundColor = Color.White;
        controller.Bounds = new Rectangle(0, 0, form.ClientSize.Width, form.ClientSize.Height);
        form.Resize += (s, e) => {
            if (controller != null && form.WindowState != FormWindowState.Minimized) {
                controller.Bounds = new Rectangle(0, 0, form.ClientSize.Width, form.ClientSize.Height);
            }
        };
        controller.IsVisible = true;
        if (hiddenMode) {
            form.Opacity = 0;
            form.Location = new Point(-32000, -32000);
            form.Show();
        } else {
            form.ShowInTaskbar = true;
            form.Opacity = 1;
            form.Show();
            form.Activate();
        }
    }

    static void AddCookie(Microsoft.Web.WebView2.Core.CoreWebView2CookieManager cm, Dictionary<string, object> obj) {
        string name = Convert.ToString(obj["name"]);
        string value = Convert.ToString(obj["value"]);
        string domain = obj.ContainsKey("domain") && obj["domain"] != null ? Convert.ToString(obj["domain"]) : ".chatgpt.com";
        string path = obj.ContainsKey("path") && obj["path"] != null ? Convert.ToString(obj["path"]) : "/";
        bool httpOnly = obj.ContainsKey("httpOnly") && Convert.ToBoolean(obj["httpOnly"]);
        bool secure = !obj.ContainsKey("secure") || Convert.ToBoolean(obj["secure"]);
        string sameSite = obj.ContainsKey("sameSite") && obj["sameSite"] != null ? Convert.ToString(obj["sameSite"]) : "lax";

        if (name.StartsWith("__Host-", StringComparison.OrdinalIgnoreCase)) {
            domain = "chatgpt.com";
            path = "/";
            secure = true;
            httpOnly = httpOnly;
        }
        var cookie = cm.CreateCookie(name, value, domain, path);
        cookie.IsSecure = secure;
        cookie.IsHttpOnly = httpOnly;
        cookie.SameSite = sameSite.ToLowerInvariant() == "strict"
            ? CoreWebView2CookieSameSiteKind.Strict
            : sameSite.ToLowerInvariant() == "none"
                ? CoreWebView2CookieSameSiteKind.None
                : CoreWebView2CookieSameSiteKind.Lax;
        cm.AddOrUpdateCookie(cookie);
    }

    static async System.Threading.Tasks.Task HandleAsync(string line) {
        string[] parts = line.Split(new char[] { '|' }, 4);
        if (parts.Length < 2) return;
        string cmd = parts[0];
        string id = parts.Length > 1 ? parts[1] : "";
        string arg1 = parts.Length > 2 ? B64Decode(parts[2]) : "";
        string arg2 = parts.Length > 3 ? B64Decode(parts[3]) : "";

        if (cmd == "quit") {
            WriteLine("OK|" + id);
            try { if (controller != null) { controller.Close(); controller = null; } } catch {}
            Environment.Exit(0);
            return;
        }

        await EnsureInitAsyncSafe();
        if (controller == null) {
            WriteLine("ERR|" + id + "|" + B64Encode("WebView2 初始化超时，正在重试。"));
            return;
        }
        var core = controller.CoreWebView2;
        var ser = new System.Web.Script.Serialization.JavaScriptSerializer { MaxJsonLength = 100 * 1024 * 1024 };

        if (cmd == "ping") {
            WriteLine("OK|" + id);
        } else if (cmd == "setCookie") {
            var obj = ser.Deserialize<Dictionary<string, object>>(arg1);
            AddCookie(core.CookieManager, obj);
            WriteLine("OK|" + id);
        } else if (cmd == "clearCookies") {
            core.CookieManager.DeleteAllCookies();
            WriteLine("OK|" + id);
        } else if (cmd == "getCookies") {
            var list = new List<Dictionary<string, object>>();
            var seen = new HashSet<string>();
            string[] urls = new string[] { "https://chatgpt.com/", "https://auth.openai.com/" };
            foreach (string u in urls) {
                try {
                    var cookies = await core.CookieManager.GetCookiesAsync(u);
                    foreach (var c in cookies) {
                        string key = c.Domain + "|" + c.Name;
                        if (!seen.Add(key)) continue;
                        list.Add(new Dictionary<string, object> {
                            { "name", c.Name }, { "value", c.Value }, { "domain", c.Domain },
                            { "path", c.Path }, { "httpOnly", c.IsHttpOnly }, { "secure", c.IsSecure }
                        });
                    }
                } catch {}
            }
            WriteLine("RES|" + id + "|" + B64Encode(ser.Serialize(list)));
        } else if (cmd == "goto") {
            core.Navigate(arg1);
            WriteLine("OK|" + id);
        } else if (cmd == "eval") {
            string paramsJson = ser.Serialize(new Dictionary<string, object> {
                { "expression", arg1 },
                { "awaitPromise", true },
                { "returnByValue", true }
            });
            var evalTask = core.CallDevToolsProtocolMethodAsync("Runtime.evaluate", paramsJson);
            var doneEval = await System.Threading.Tasks.Task.WhenAny(evalTask, System.Threading.Tasks.Task.Delay(25000));
            if (!object.ReferenceEquals(doneEval, evalTask)) {
                WriteLine("ERR|" + id + "|" + B64Encode("ChatGPT 页面脚本执行超时（25s），已跳过该次挂起调用。"));
                return;
            }
            string res = await (System.Threading.Tasks.Task<string>)evalTask;
            WriteLine("RES|" + id + "|" + B64Encode(res ?? ""));
        } else if (cmd == "cdp") {
            var cdpTask = core.CallDevToolsProtocolMethodAsync(arg1, string.IsNullOrEmpty(arg2) ? "{}" : arg2);
            var doneCdp = await System.Threading.Tasks.Task.WhenAny(cdpTask, System.Threading.Tasks.Task.Delay(30000));
            if (!object.ReferenceEquals(doneCdp, cdpTask)) {
                WriteLine("ERR|" + id + "|" + B64Encode("CDP " + arg1 + " 执行超时（30s）。"));
                return;
            }
            string res = await (System.Threading.Tasks.Task<string>)cdpTask;
            WriteLine("RES|" + id + "|" + B64Encode(res ?? ""));
        } else if (cmd == "show") {
            if (arg1 == "1") {
                SetTaskWindowVisible(true);
            } else if (hiddenMode) {
                WriteLine("OK|" + id);
                return;
            }
            form.WindowState = FormWindowState.Normal;
            form.Opacity = 1;
            form.Show();
            form.Activate();
            controller.IsVisible = true;
            controller.Bounds = new Rectangle(0, 0, form.ClientSize.Width, form.ClientSize.Height);
            if (arg1 == "1" || !hiddenMode) controller.MoveFocus(CoreWebView2MoveFocusReason.Programmatic);
            WriteLine("OK|" + id);
        } else if (cmd == "hide") {
            SetTaskWindowVisible(false);
            WriteLine("OK|" + id);
        } else if (cmd == "minimize") {
            if (!hiddenMode) form.WindowState = FormWindowState.Minimized;
            WriteLine("OK|" + id);
        } else {
            WriteLine("ERR|" + id + "|" + B64Encode("未知命令: " + cmd));
        }
    }
}
`;
