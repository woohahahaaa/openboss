// OpenBoss macOS 壳：确保后端在跑，然后开原生 WKWebView 窗口加载 PWA。
// 后端常驻（跟随 ~/.openboss/port 握手文件），窗口关闭只退出壳本身。
import AppKit
import WebKit

let defaultPort = "18799"

func readPort() -> String {
    let path = NSHomeDirectory() + "/.openboss/port"
    guard let s = try? String(contentsOfFile: path, encoding: .utf8) else { return "" }
    return s.trimmingCharacters(in: .whitespacesAndNewlines)
}

func backendReady(_ port: String) -> Bool {
    guard let url = URL(string: "http://127.0.0.1:\(port)/api/state") else { return false }
    var req = URLRequest(url: url)
    req.timeoutInterval = 2
    let sem = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var ok = false
    URLSession.shared.dataTask(with: req) { _, resp, _ in
        if let http = resp as? HTTPURLResponse, http.statusCode < 500 { ok = true }
        sem.signal()
    }.resume()
    sem.wait()
    return ok
}

// startBackend 拉起后端：`boss up` 自己会阻塞到后端健康（或 60s 超时），
// 所以这里 waitUntilExit 后拿到退出码即可；后台化与守护（崩了 1s 重拉）
// 全部由 up 负责，壳不需要懂任何 detach 细节。
func startBackend() -> Int32 {
    guard let res = Bundle.main.resourcePath else { return -1 }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: res + "/boss")
    proc.arguments = ["up"]
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    do {
        try proc.run()
    } catch {
        return -1
    }
    proc.waitUntilExit()
    return proc.terminationStatus
}

// ensureBackend 每次都调 `boss up`，不做「已健康就直通」的快路径：up 是幂等
// 的，后端健康且版本一致时几十毫秒就退出 0，代价可以忽略；而版本检查
// （后端版本与当前二进制不一致就重启）只有 up 会做，跳过快路径会让升级后
// 的用户一直连到旧后端。
func ensureBackend() -> (port: String, upFailed: Bool) {
    var port = readPort()
    if port.isEmpty { port = defaultPort }
    let status = startBackend()
    let p = readPort()
    if !p.isEmpty { port = p }
    // up 退出码非 0 不立刻判定失败：边缘失败（如重启竞态、探测抖动）时后端
    // 可能其实健康可用；只有「up 失败且确实不健康」才返回失败去弹窗。
    return (port, status != 0 && !backendReady(port))
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    let port: String
    let upFailed: Bool
    init(port: String, upFailed: Bool) {
        self.port = port
        self.upFailed = upFailed
    }

    func applicationDidFinishLaunching(_ note: Notification) {
        buildMenu()
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        win.title = "OpenBoss"
        // 深色标题栏：darkAqua 同时让 WKWebView 的 prefers-color-scheme
        // 变为 dark，前端 system 主题会自动切深色 UI。
        win.appearance = NSAppearance(named: .darkAqua)
        win.center()

        let wv = WKWebView(frame: win.contentView!.bounds)
        wv.autoresizingMask = [.width, .height]
        wv.navigationDelegate = navDelegate
        win.contentView?.addSubview(wv)
        if let url = URL(string: "http://127.0.0.1:\(port)/") {
            wv.load(URLRequest(url: url))
        }
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        if upFailed {
            // up 失败不能静默：日志路径是定位原因的唯一入口；窗口照旧打开，
            // 离线页会在后端恢复后自动重连。
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "OpenBoss 后端启动失败"
            alert.informativeText = "日志：\(NSHomeDirectory())/.openboss/log/center.log\n窗口保持打开，后端恢复后自动重连。"
            alert.runModal()
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    private func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu()
        appItem.submenu = appMenu
        appMenu.addItem(NSMenuItem(title: "关于 OpenBoss", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: ""))
        appMenu.addItem(.separator())
        appMenu.addItem(NSMenuItem(title: "退出 OpenBoss", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))

        let editItem = NSMenuItem()
        main.addItem(editItem)
        let editMenu = NSMenu(title: "编辑")
        editItem.submenu = editMenu
        editMenu.addItem(NSMenuItem(title: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))

        let viewItem = NSMenuItem()
        main.addItem(viewItem)
        let viewMenu = NSMenu(title: "显示")
        viewItem.submenu = viewMenu
        viewMenu.addItem(NSMenuItem(title: "重新加载", action: #selector(WKWebView.reload(_:)), keyEquivalent: "r"))

        NSApp.mainMenu = main
    }
}

// 后端掉线时显示提示页，恢复后自动刷新。
final class NavigationDelegate: NSObject, WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showOffline(webView)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showOffline(webView)
    }

    private func showOffline(_ webView: WKWebView) {
        webView.loadHTMLString(
            """
            <html><body style="font-family:-apple-system;display:flex;align-items:center;justify-content:center;height:100vh;color:#666">
            <div style="text-align:center">
            <h2>OpenBoss 后端未响应</h2>
            <p>窗口保持打开，后端恢复后自动重连…</p>
            </div>
            <script>
            setInterval(async () => {
              try {
                const r = await fetch('/api/state', {cache: 'no-store'});
                if (r.ok) location.href = '/';
              } catch (e) {}
            }, 2000);
            </script>
            </body></html>
            """,
            baseURL: URL(string: "http://127.0.0.1:\(port)/"))
    }

    private var port: String {
        var port = readPort()
        if port.isEmpty { port = defaultPort }
        return port
    }
}

let boot = ensureBackend()
let appDelegate = AppDelegate(port: boot.port, upFailed: boot.upFailed)
let navDelegate = NavigationDelegate()
let app = NSApplication.shared
app.setActivationPolicy(.regular)
app.delegate = appDelegate
app.run()
