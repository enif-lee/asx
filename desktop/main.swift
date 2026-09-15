import Cocoa
import WebKit

class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    var statusItem: NSStatusItem?
    var popover = NSPopover()
    var webView: WKWebView!

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem?.button {
            let image = Self.loadStatusImage() ?? Self.drawWordmarkImage()
            image.size = NSSize(width: 18, height: 18)
            button.image = image
            button.imagePosition = .imageOnly
            button.imageScaling = .scaleProportionallyDown
            button.title = ""
            button.toolTip = "asx"
            button.action = #selector(statusClicked)
            button.target = self
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        let container = NSView(frame: NSRect(x: 0, y: 0, width: 440, height: 540))
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor(white: 0.067, alpha: 1).cgColor

        webView = WKWebView(frame: container.bounds)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        webView.wantsLayer = true
        webView.layer?.backgroundColor = NSColor(calibratedWhite: 0.067, alpha: 1).cgColor
        if #available(macOS 12.0, *) {
            webView.underPageBackgroundColor = NSColor(calibratedWhite: 0.067, alpha: 1)
        }
        container.addSubview(webView)

        NSApp.appearance = NSAppearance(named: .darkAqua)
        let viewController = NSViewController()
        viewController.view = container
        popover.contentSize = NSSize(width: 440, height: 540)
        popover.contentViewController = viewController
        popover.behavior = .transient
        popover.appearance = NSAppearance(named: .darkAqua)

        loadDashboard()
    }

    func isDashboardLoaded() -> Bool {
        guard let url = webView.url, let host = url.host else { return false }
        return host == "127.0.0.1" && url.path.hasPrefix("/dashboard")
    }

    @objc func statusClicked() {
        guard let event = NSApp.currentEvent else {
            togglePopover()
            return
        }
        // Right-click (or Ctrl+click) opens the menu; left-click toggles the popover.
        if event.type == .rightMouseUp || event.modifierFlags.contains(.control) {
            showStatusMenu()
        } else {
            togglePopover()
        }
    }

    func showStatusMenu() {
        guard let button = statusItem?.button else { return }
        if popover.isShown {
            popover.performClose(nil)
        }
        let menu = NSMenu()
        menu.addItem(NSMenuItem(title: "Quit asx", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: button.bounds.height), in: button)
    }

    @objc func togglePopover() {
        if let button = statusItem?.button {
            if popover.isShown {
                popover.performClose(nil)
            } else {
                if isDashboardLoaded() {
                    webView.evaluateJavaScript("window.__asxRefresh&&window.__asxRefresh()", completionHandler: nil)
                } else {
                    loadDashboard()
                }
                popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
                NSApp.activate(ignoringOtherApps: true)
            }
        }
    }

    func gatewayPort() -> String {
        ProcessInfo.processInfo.environment["ASX_GATEWAY_PORT"] ?? "8080"
    }

    func loadDashboard() {
        let port = gatewayPort()
        guard let url = URL(string: "http://127.0.0.1:\(port)/dashboard") else { return }
        webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4))
    }

    func loadOfflinePage() {
        let port = gatewayPort()
        let html = """
        <html><body style="margin:0;background:#111;color:#c8c8c8;font:13px -apple-system,sans-serif;padding:24px;">
        <h1 style="font-size:15px;color:#f0f0f0;">ASX Gateway offline</h1>
        <p>Nothing is answering <code style="color:#e6e6e6;">http://127.0.0.1:\(port)/dashboard</code>.</p>
        <p>Start Docker Desktop, then run <code style="color:#e6e6e6;">asx start</code>.</p>
        </body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        loadOfflinePage()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        loadOfflinePage()
    }

    static func iconFileURL() -> URL {
        let arg = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        return arg.deletingLastPathComponent().appendingPathComponent("asx-menubar-icon.svg")
    }

    static let embeddedIconSVG = """
    <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18" role="img" aria-label="[asx]">
      <path fill="#000000" d="M2 2h4v1.4H3.4v11.2H6V16H2zM16 2h-4v1.4h2.6v11.2H12V16h4z"/>
      <text x="9" y="13" text-anchor="middle" font-family="SFMono-Regular, Menlo, Consolas, Liberation Mono, monospace" font-size="10" font-weight="800" fill="#000000">a</text>
    </svg>
    """

    static func loadStatusImage() -> NSImage? {
        let fromDisk = NSImage(contentsOf: iconFileURL())
        let fromEmbed = embeddedIconSVG.data(using: .utf8).flatMap { NSImage(data: $0) }
        guard let image = fromDisk ?? fromEmbed else { return nil }
        image.isTemplate = true
        image.size = NSSize(width: 18, height: 18)
        return image
    }

    static func drawWordmarkImage() -> NSImage {
        let mark = "[a]"
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedSystemFont(ofSize: 12, weight: .heavy),
            .foregroundColor: NSColor.black,
        ]
        let textSize = mark.size(withAttributes: attrs)
        let image = NSImage(size: NSSize(width: 18, height: 18))
        image.lockFocus()
        let origin = NSPoint(x: (18 - textSize.width) / 2, y: (18 - textSize.height) / 2)
        mark.draw(at: origin, withAttributes: attrs)
        image.unlockFocus()
        image.isTemplate = true
        return image
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
