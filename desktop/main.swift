import Cocoa
import WebKit

class AppDelegate: NSObject, NSApplicationDelegate {
    var statusItem: NSStatusItem?
    var popover = NSPopover()

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem?.button {
            button.title = "⚡ ASX"
            button.action = #selector(togglePopover)
            button.target = self
        }

        let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 440, height: 540))
        webView.setValue(false, forKey: "drawsBackground") // dark transparent background
        
        let port = ProcessInfo.processInfo.environment["ASX_GATEWAY_PORT"] ?? "8080"
        if let url = URL(string: "http://127.0.0.1:\(port)/dashboard") {
            webView.load(URLRequest(url: url))
        }

        let viewController = NSViewController()
        viewController.view = webView
        popover.contentSize = NSSize(width: 440, height: 540)
        popover.contentViewController = viewController
        popover.behavior = .transient
    }

    @objc func togglePopover() {
        if let button = statusItem?.button {
            if popover.isShown {
                popover.performClose(nil)
            } else {
                popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
                NSApp.activate(ignoringOtherApps: true)
            }
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
