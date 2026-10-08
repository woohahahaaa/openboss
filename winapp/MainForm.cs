// OpenBoss Windows 外壳：一个只打开本机 OpenBoss 控制台的窗口。
//
// 用系统自带的 WebView2 运行时（Win10/11 随 Edge 预装）而不是打包浏览器：
// 进程属于 OpenBoss 自己，任务栏/Alt-Tab 里显示的就是 OpenBoss 图标，窗口
// 没有浏览器工具栏。端口每次启动时从 %USERPROFILE%\.openboss\port 读取，
// 读不到退回 18799；后端没起来就每秒重试，最多 30 次。

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace OpenBoss
{
    internal sealed class MainForm : Form
    {
        private const int DefaultPort = 18799;
        private const int MaxRetries = 30;

        private static int _openForms;

        private readonly WebView2 _view = new WebView2();
        private readonly Timer _retryTimer = new Timer();
        private readonly string _initialUrl;
        private int _retries;

        public MainForm(string initialUrl = null)
        {
            _initialUrl = initialUrl;

            Text = "OpenBoss";
            ClientSize = new Size(1380, 880);
            MinimumSize = new Size(720, 480);
            StartPosition = FormStartPosition.CenterScreen;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            _view.Dock = DockStyle.Fill;
            Controls.Add(_view);

            _retryTimer.Interval = 1000;
            _retryTimer.Tick += (s, e) => { _retryTimer.Stop(); Navigate(ConsoleUrl()); };

            Load += async (s, e) => await InitAsync();
            FormClosed += (s, e) => { if (--_openForms <= 0) Application.Exit(); };
            _openForms++;
        }

        private static string ConsoleUrl()
        {
            var port = DefaultPort;
            try
            {
                var path = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                    ".openboss", "port");
                int parsed;
                if (int.TryParse(File.ReadAllText(path).Trim(), out parsed) && parsed > 0 && parsed < 65536)
                {
                    port = parsed;
                }
            }
            catch
            {
                // 没有 port 文件就退回默认端口
            }
            return "http://127.0.0.1:" + port + "/";
        }

        private static bool IsLocal(Uri uri)
        {
            return uri.Host == "127.0.0.1" || uri.Host == "localhost" || uri.Host == "::1";
        }

        private static void OpenInDefaultBrowser(string url)
        {
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
        }

        private async Task InitAsync()
        {
            try
            {
                var userData = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "OpenBoss", "webview2");
                var environment = await CoreWebView2Environment.CreateAsync(null, userData, null);
                await _view.EnsureCoreWebView2Async(environment);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "WebView2 初始化失败：\n" + ex.Message +
                    "\n\n请确认已安装 Microsoft Edge WebView2 Runtime（Win10/11 一般随 Edge 自带）。",
                    "OpenBoss", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            var core = _view.CoreWebView2;

            // window.open / target=_blank：本机页面开新窗口，外部链接交给默认浏览器。
            core.NewWindowRequested += (s, e) =>
            {
                e.Handled = true;
                Uri uri;
                if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out uri)) return;
                if (IsLocal(uri)) new MainForm(uri.ToString()).Show();
                else OpenInDefaultBrowser(e.Uri);
            };

            // 顶层导航到外部地址：也交给默认浏览器，外壳只服务本机控制台。
            core.NavigationStarting += (s, e) =>
            {
                Uri uri;
                if (Uri.TryCreate(e.Uri, UriKind.Absolute, out uri) &&
                    (uri.Scheme == "http" || uri.Scheme == "https") && !IsLocal(uri))
                {
                    e.Cancel = true;
                    OpenInDefaultBrowser(e.Uri);
                }
            };

            // 后端可能还没起来：加载失败就 1 秒后重试。
            core.NavigationCompleted += (s, e) =>
            {
                if (e.IsSuccess) _retries = 0;
                else Retry();
            };

            Navigate(_initialUrl ?? ConsoleUrl());
        }

        private void Navigate(string url)
        {
            try { _view.Source = new Uri(url); } catch { }
        }

        private void Retry()
        {
            if (_retries >= MaxRetries) return;
            _retries++;
            _retryTimer.Start();
        }
    }
}
