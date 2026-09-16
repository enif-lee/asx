import Cocoa
import WebKit

enum StatusIconState: String {
    case connecting, idle, active, success, warning, error, offline

    var animated: Bool { self == .connecting || self == .active || self == .success }
    var color: NSColor {
        switch self {
        case .connecting: return .systemPurple
        case .active: return NSColor(srgbRed: 0.02, green: 0.58, blue: 0.78, alpha: 1)
        case .success: return NSColor(srgbRed: 0.12, green: 0.67, blue: 0.40, alpha: 1)
        case .warning: return .systemOrange
        case .error: return .systemRed
        case .idle, .offline: return .black
        }
    }
}

struct GatewayHealth: Decodable {
    struct Activity: Decodable {
        struct Result: Decodable {
            let at: Double
            let status: String
            let httpStatus: Int
            let provider: String?
        }
        let activeRequests: Int
        let providers: [String]?
        let lastResult: Result?
    }
    let status: String
    let service: String
    let activity: Activity?

    func iconProvider(frame: Int) -> String? {
        if let activity, activity.activeRequests > 0 {
            guard let providers = activity.providers, !providers.isEmpty else { return nil }
            return providers[(frame / 36) % providers.count]
        }
        return activity?.lastResult?.provider
    }

    func iconState(now: TimeInterval = Date().timeIntervalSince1970) -> StatusIconState {
        guard status == "ok", service == "asx-gateway" else { return .offline }
        if let activity, activity.activeRequests > 0 { return .active }
        guard let result = activity?.lastResult else { return .idle }
        let age = now - result.at / 1000
        if result.status == "error", age >= 0, age < 8 {
            return [401, 403, 429].contains(result.httpStatus) ? .warning : .error
        }
        if result.status == "ok", age >= 0, age < 2 { return .success }
        return .idle
    }
}

class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    var statusItem: NSStatusItem?
    var popover = NSPopover()
    var webView: WKWebView!
    lazy var baseStatusImage = Self.loadStatusImage() ?? Self.drawWordmarkImage()
    var health: GatewayHealth?
    var iconState = StatusIconState.connecting
    var pollInFlight = false
    var statusTimer: Timer?
    var animationTimer: Timer?
    var animationFrame = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem?.button {
            button.image = Self.statusImage(base: baseStatusImage, state: .connecting)
            button.imagePosition = .imageOnly
            button.imageScaling = .scaleProportionallyDown
            button.title = ""
            button.toolTip = "asx"
            button.action = #selector(statusClicked)
            button.target = self
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        let container = NSView(frame: NSRect(x: 0, y: 0, width: 308, height: 810))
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
        popover.contentSize = NSSize(width: 308, height: 810)
        popover.contentViewController = viewController
        popover.behavior = .transient
        popover.appearance = NSAppearance(named: .darkAqua)

        loadDashboard()
        pollGatewayStatus()
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.pollGatewayStatus() }
        timer.tolerance = 0.2
        RunLoop.main.add(timer, forMode: .common)
        statusTimer = timer
    }

    func pollGatewayStatus() {
        guard !pollInFlight, let url = URL(string: "http://127.0.0.1:\(gatewayPort())/healthz") else { return }
        pollInFlight = true
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            let health = error == nil && (response as? HTTPURLResponse)?.statusCode == 200
                ? data.flatMap { try? JSONDecoder().decode(GatewayHealth.self, from: $0) } : nil
            DispatchQueue.main.async {
                guard let self else { return }
                self.pollInFlight = false
                self.health = health
                self.updateStatusIcon()
            }
        }.resume()
    }

    func updateStatusIcon() {
        let state = health?.iconState() ?? .offline
        if iconState != state {
            iconState = state
            animationFrame = 0
        }
        let label: String
        switch state {
        case .connecting: label = "Connecting to gateway"
        case .idle: label = "Ready"
        case .active:
            let providers = health?.activity?.providers?.joined(separator: ", ") ?? ""
            label = "\(health?.activity?.activeRequests ?? 0) request(s) in progress\(providers.isEmpty ? "" : " · " + providers)"
        case .success: label = "Request completed\(health?.activity?.lastResult?.provider.map { " · " + $0 } ?? "")"
        case .warning:
            label = health?.activity?.lastResult?.httpStatus == 429 ? "Rate limited — retry later" : "Sign-in or permission required"
        case .error: label = "Last request failed"
        case .offline: label = "Gateway offline"
        }
        statusItem?.button?.toolTip = "ASX — \(label)"
        statusItem?.button?.setAccessibilityLabel("ASX — \(label)")
        if state.animated && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            if animationTimer == nil {
                let timer = Timer(timeInterval: 1.0 / 24, repeats: true) { [weak self] _ in
                    guard let self else { return }
                    let providers = max(self.health?.activity?.providers?.count ?? 0, 1)
                    self.animationFrame = (self.animationFrame + 1) % (36 * providers)
                    self.drawStatusFrame()
                }
                timer.tolerance = 0.015
                RunLoop.main.add(timer, forMode: .common)
                animationTimer = timer
            }
        } else {
            animationTimer?.invalidate()
            animationTimer = nil
            animationFrame = 0
        }
        drawStatusFrame()
    }

    func drawStatusFrame() {
        statusItem?.button?.image = Self.statusImage(
            base: baseStatusImage, state: iconState, phase: Double(animationFrame % 36) / 36,
            provider: health?.iconProvider(frame: animationFrame)
        )
    }

    static func providerColor(_ provider: String?) -> NSColor {
        let rgb: UInt32
        switch provider {
        case "claude": rgb = 0xD97757
        case "codex", "openai": rgb = 0x10A37F
        case "grok": rgb = 0x38BDF8
        case "cursor": rgb = 0xA78BFA
        case "devin": rgb = 0x3B82F6
        case "zai": rgb = 0xEAB308
        case "pi": rgb = 0xEC4899
        case "agy": rgb = 0x6366F1
        default: return StatusIconState.active.color
        }
        return NSColor(srgbRed: Double((rgb >> 16) & 255) / 255, green: Double((rgb >> 8) & 255) / 255,
                       blue: Double(rgb & 255) / 255, alpha: 1)
    }

    static func statusImage(base: NSImage, state: StatusIconState, phase: Double = 0, provider: String? = nil) -> NSImage {
        if state == .idle { return base }
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { rect in
            if state == .active {
                let context = NSGraphicsContext.current!.cgContext
                context.clip(to: rect)
                for lane in 0...1 {
                    // Hold the X, fly out along the arrow, then return from its tail.
                    let t = (phase + Double(lane) * 0.12).truncatingRemainder(dividingBy: 1)
                    var offset = 0.0
                    var opacity = 1.0
                    if t >= 0.18 && t < 0.48 {
                        let p = (t - 0.18) / 0.30
                        let eased = p * p * (3 - 2 * p)
                        offset = 18 * eased
                        opacity = 1 - eased
                    } else if t >= 0.48 && t < 0.58 {
                        continue
                    } else if t >= 0.58 && t < 0.90 {
                        let p = (t - 0.58) / 0.32
                        let eased = 1 - pow(1 - p, 3)
                        offset = -18 * (1 - eased)
                        opacity = eased
                    }
                    let arrow = NSBezierPath()
                    arrow.lineCapStyle = .round
                    arrow.lineJoinStyle = .round
                    if lane == 0 {
                        arrow.move(to: NSPoint(x: 3, y: 3))
                        arrow.line(to: NSPoint(x: 15, y: 15))
                        arrow.move(to: NSPoint(x: 11, y: 15))
                        arrow.line(to: NSPoint(x: 15, y: 15))
                        arrow.line(to: NSPoint(x: 15, y: 11))
                    } else {
                        arrow.move(to: NSPoint(x: 3, y: 15))
                        arrow.line(to: NSPoint(x: 7, y: 11))
                        arrow.move(to: NSPoint(x: 11, y: 7))
                        arrow.line(to: NSPoint(x: 15, y: 3))
                        arrow.move(to: NSPoint(x: 11, y: 3))
                        arrow.line(to: NSPoint(x: 15, y: 3))
                        arrow.line(to: NSPoint(x: 15, y: 7))
                    }
                    context.saveGState()
                    context.translateBy(x: offset, y: lane == 0 ? offset : -offset)
                    let color = providerColor(provider)
                    color.withAlphaComponent(opacity * 0.18).setStroke()
                    arrow.lineWidth = 3.5
                    arrow.stroke()
                    color.withAlphaComponent(opacity).setStroke()
                    arrow.lineWidth = 2
                    arrow.stroke()
                    context.restoreGState()
                }
            } else {
                let pulse = state == .success || state == .connecting ? 0.8 + 0.2 * sin(phase * .pi * 2) : 1
                base.draw(in: rect, from: .zero, operation: .sourceOver, fraction: state == .offline ? 0.45 : pulse)
                (state == .success && provider != nil ? providerColor(provider) : state.color).setFill()
                rect.fill(using: .sourceAtop)
            }
            if state == .warning || state == .error || state == .offline {
                let context = NSGraphicsContext.current!.cgContext
                context.clear(CGRect(x: 10, y: 0, width: 8, height: 8))
                state.color.setFill()
                let badge = NSBezierPath()
                if state == .warning {
                    badge.move(to: NSPoint(x: 14, y: 8))
                    badge.line(to: NSPoint(x: 10, y: 1))
                    badge.line(to: NSPoint(x: 18, y: 1))
                    badge.close()
                } else {
                    badge.appendOval(in: NSRect(x: 10.5, y: 0.5, width: 7, height: 7))
                }
                badge.fill()
                context.saveGState()
                context.setBlendMode(.clear)
                let mark = NSBezierPath()
                mark.lineWidth = 1.2
                mark.lineCapStyle = .round
                if state == .offline {
                    mark.move(to: NSPoint(x: 12, y: 4))
                    mark.line(to: NSPoint(x: 16, y: 4))
                } else {
                    mark.move(to: NSPoint(x: 14, y: 5.7))
                    mark.line(to: NSPoint(x: 14, y: 3.9))
                    NSBezierPath(ovalIn: NSRect(x: 13.4, y: 1.9, width: 1.2, height: 1.2)).fill()
                }
                mark.stroke()
                context.restoreGState()
            }
            return true
        }
        image.isTemplate = state == .offline
        return image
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
      <g fill="none" stroke="#000000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 3l4 4m4 4 4 4M11 15h4v-4"/>
        <path d="M3 15 15 3m-4 0h4v4"/>
      </g>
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
