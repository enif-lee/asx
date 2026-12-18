import Cocoa
import WebKit

// MARK: - Gateway payloads

/// Per-account usage snapshot from GET /api/usage?cached=1 (icon poll, every 30s).
struct UsageRow: Decodable {
    struct Headline: Decodable {
        let windowLabel: String
        let usedPct: Double
        let estimatePct: Double?
        let level: String
    }
    struct ResetCoupon: Decodable {
        let label: String?
        let remaining: Int
        let expiresAt: String?
    }
    let accountName: String
    let headline: Headline?
    let resets: [ResetCoupon]?
    let error: String?
    let fetchedAt: Double?
}

struct GatewayHealth: Decodable {
    struct ActiveAccount: Decodable {
        let account: String
        let provider: String
    }
    struct AccountResult: Decodable {
        let at: Double
        let status: String
        let httpStatus: Int
        let provider: String?
    }
    struct Activity: Decodable {
        let activeRequests: Int
        let activeAccounts: [ActiveAccount]?
        let accountResults: [String: AccountResult]?
    }
    let status: String
    let service: String
    let activity: Activity?

    var online: Bool { status == "ok" && service == "asx-gateway" }
}

enum LinkState { case connecting, online, offline }

/// One menubar bar: width encodes remaining quota, motion encodes activity.
struct BarState {
    let name: String
    let headline: UsageRow.Headline?
    let resets: [UsageRow.ResetCoupon]?
    let active: Bool
    let stale: Bool
    let fetchedAt: Double?

    var remaining: Double? { headline.map { max(0, 1 - $0.usedPct / 100) } }
    var exhausted: Bool { (headline?.usedPct ?? 0) >= 100 }
    var color: NSColor {
        switch headline?.level {
        case "danger": return .systemRed
        case "warn": return .systemYellow
        case "ok": return .systemGreen
        default: return .systemGray
        }
    }
}

class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    var statusItem: NSStatusItem?
    var popover = NSPopover()
    var webView: WKWebView!
    var health: GatewayHealth?
    var usageRows: [UsageRow] = []
    /// settings.json menubar.accounts: nil = every account, else only these names.
    var iconAccounts: Set<String>?
    var usageLoaded = false
    var usageFailed = false
    var nextRefreshAt: Double?
    var displayedBars: [BarState]?
    var everOnline = false
    var pollInFlight = false
    /// Bumped on a gateway switch: responses from the previous base are dropped.
    var gatewayGen = 0
    var usageInFlight = false
    var statusTimer: Timer?
    var usageTimer: Timer?
    var idleTimer: Timer?
    var animationTimer: Timer?
    /// Keeps the hidden dashboard's timers on schedule while the Mac is idle. Does not block system sleep.
    var usagePollActivity: NSObjectProtocol?
    var wakeObserver: NSObjectProtocol?

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem?.button {
            button.image = Self.statusImage(link: .connecting, bars: nil, now: Date().timeIntervalSince1970, animate: false)
            button.imagePosition = .imageOnly
            button.imageScaling = .scaleProportionallyDown
            button.title = ""
            button.toolTip = "asx"
            button.action = #selector(statusClicked)
            button.target = self
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        let container = NSView(frame: NSRect(x: 0, y: 0, width: 308, height: 810))

        let config = WKWebViewConfiguration()
        installUserScripts(config.userContentController)
        // Settings tab / offline page ⇄ client.json (which gateway this Mac uses).
        let bridge = ClientBridge()
        bridge.app = self
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "asxClient")
        webView = WKWebView(frame: container.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        // Transparent page: the popover's own material (light/dark, Reduce
        // Transparency) shows through the dashboard.
        webView.setValue(false, forKey: "drawsBackground")
        if #available(macOS 12.0, *) {
            webView.underPageBackgroundColor = .clear
        }
        container.addSubview(webView)

        let viewController = NSViewController()
        viewController.view = container
        popover.contentSize = NSSize(width: 308, height: 810)
        popover.contentViewController = viewController
        popover.behavior = .transient
        // Private NSPopover key (verified on macOS 27): drops the arrow, like
        // the system's own menu bar extras. Guarded so a macOS without it only
        // brings the arrow back.
        if popover.responds(to: Selector(("setShouldHideAnchor:"))) {
            popover.setValue(true, forKey: "shouldHideAnchor")
        }
        if popover.responds(to: Selector(("setHasFullSizeContent:"))) {
            popover.setValue(true, forKey: "hasFullSizeContent")
        }
        Self.installPopoverCornerRadius(10)
        applyPopoverCornerRadius(10)

        loadDashboard()
        pollGatewayStatus()
        pollUsage()
        usagePollActivity = ProcessInfo.processInfo.beginActivity(
            options: .userInitiatedAllowingIdleSystemSleep,
            reason: "Keep dashboard usage polling on schedule while the Mac is idle"
        )
        let statusTimer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            self?.pollGatewayStatus()
            self?.fitPopoverToContent() // no-op unless the popover is open
        }
        statusTimer.tolerance = 0.2
        RunLoop.main.add(statusTimer, forMode: .common)
        self.statusTimer = statusTimer
        let usageTimer = Timer(timeInterval: 30, repeats: true) { [weak self] _ in self?.pollUsage() }
        usageTimer.tolerance = 2
        RunLoop.main.add(usageTimer, forMode: .common)
        self.usageTimer = usageTimer
        let idleTimer = Timer(timeInterval: 5, repeats: true) { [weak self] _ in self?.publishIdleSeconds() }
        idleTimer.tolerance = 1
        RunLoop.main.add(idleTimer, forMode: .common)
        self.idleTimer = idleTimer
        publishIdleSeconds()
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.systemDidWake()
        }
    }

    // MARK: - Polling

    /// Fit the popover to the Accounts tab's content height (accounts grow
    /// it, few shrink it) instead of a fixed 810: the page measures its scroll
    /// container and we clamp between a minimum and the screen height, so the
    /// account list never scrolls until it can't fit the screen. Measured on
    /// the Accounts tab only — other tabs keep whatever size it settled on.
    func fitPopoverToContent() {
        guard popover.isShown else { return }
        let js = """
        (() => {
          const active = document.querySelector('[data-state="active"][role="tab"]');
          if (!active || active.textContent.trim() !== 'Accounts') return null;
          const sc = document.querySelector('.overflow-y-auto');
          if (!sc) return document.body.scrollHeight;
          const foot = document.querySelector('footer');
          return Math.ceil(sc.getBoundingClientRect().top + window.scrollY
            + sc.scrollHeight + (foot ? foot.offsetHeight : 0));
        })()
        """
        webView.evaluateJavaScript(js) { [weak self] result, _ in
            guard let self, self.popover.isShown, let h = result as? Double, h > 0 else { return }
            let maxH = max(320.0, (NSScreen.main?.visibleFrame.height ?? 900) - 40)
            let height = min(max(h, 320), maxH)
            if abs(self.popover.contentSize.height - height) > 1 {
                self.popover.contentSize = NSSize(width: 308, height: height)
            }
        }
    }

    func pollGatewayStatus() {
        guard !pollInFlight, let url = URL(string: "\(gatewayBase())/healthz") else { return }
        pollInFlight = true
        let gen = gatewayGen
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            let health = error == nil && (response as? HTTPURLResponse)?.statusCode == 200
                ? data.flatMap { try? JSONDecoder().decode(GatewayHealth.self, from: $0) } : nil
            DispatchQueue.main.async {
                guard let self, gen == self.gatewayGen else { return }
                self.pollInFlight = false
                self.health = health
                // Remote: the list lives on the gateway (fetched with the usage poll).
                if !self.isRemote() {
                    self.iconAccounts = (self.gatewayConfig()?["menubar"] as? [String: Any])?["accounts"]
                        .flatMap { $0 as? [String] }.map(Set.init)
                }
                if health?.online == true { self.everOnline = true }
                self.updateStatusIcon()
            }
        }.resume()
    }

    /// Seconds since the last keyboard, mouse, or trackpad event.
    static func hidIdleSeconds() -> CFTimeInterval {
        // ~0 is kCGAnyInputEventType: keyboard, mouse, and trackpad, not a named CGEventType case.
        CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: CGEventType(rawValue: ~UInt32(0))!)
    }

    func publishIdleSeconds() {
        let seconds = Self.hidIdleSeconds()
        guard seconds.isFinite, seconds >= 0 else { return }
        webView.evaluateJavaScript(
            "window.__asxIdleSeconds=\(seconds);window.__asxSetIdleSeconds&&window.__asxSetIdleSeconds(\(seconds))",
            completionHandler: nil
        )
    }

    func systemDidWake() {
        webView.evaluateJavaScript("window.__asxOnSystemWake&&window.__asxOnSystemWake()", completionHandler: nil)
        publishIdleSeconds()
    }

    func pollUsage() {
        guard !usageInFlight, let url = URL(string: "\(gatewayBase())/api/usage?cached=1") else { return }
        usageInFlight = true
        let gen = gatewayGen
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        if let key = gatewayKey() { request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            let rows = error == nil && (response as? HTTPURLResponse)?.statusCode == 200
                ? data.flatMap { try? JSONDecoder().decode([UsageRow].self, from: $0) } : nil
            DispatchQueue.main.async {
                guard let self, gen == self.gatewayGen else { return }
                self.usageInFlight = false
                self.usageFailed = rows == nil
                if let rows {
                    self.usageRows = rows
                    self.nextRefreshAt = (response as? HTTPURLResponse)?
                        .value(forHTTPHeaderField: "x-usage-next-refresh-at").flatMap(Double.init)
                    self.usageLoaded = true
                }
                self.updateStatusIcon()
            }
        }.resume()
        if isRemote() { pollRemoteIconAccounts() }
    }

    /// Remote gateway: menubar.accounts from GET /api/settings.
    func pollRemoteIconAccounts() {
        guard let url = URL(string: "\(gatewayBase())/api/settings") else { return }
        let gen = gatewayGen
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        if let key = gatewayKey() { request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            guard error == nil, (response as? HTTPURLResponse)?.statusCode == 200, let data,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let menubar = (obj["settings"] as? [String: Any])?["menubar"] as? [String: Any] else { return }
            let accounts = (menubar["accounts"] as? [String]).map(Set.init)
            DispatchQueue.main.async {
                guard let self, gen == self.gatewayGen else { return }
                self.iconAccounts = accounts
                self.updateStatusIcon()
            }
        }.resume()
    }

    // MARK: - Bar model

    func linkState() -> LinkState {
        guard let health else { return everOnline ? .offline : .connecting }
        return health.online ? .online : .offline
    }

    func isFreshError(_ name: String, now: TimeInterval) -> Bool {
        guard let r = health?.activity?.accountResults?[name], r.status == "error" else { return false }
        let age = now - r.at / 1000
        return age >= 0 && age < 8
    }

    /// Merged per-account bars, capped at maxBars. Nil while nothing is known yet.
    /// Active accounts missing from the usage snapshot still get a bar so activity
    /// is visible immediately at launch, before the first /api/usage lands.
    func currentBars(now: TimeInterval = Date().timeIntervalSince1970) -> [BarState]? {
        let actives = health?.activity?.activeAccounts ?? []
        let activeNames = Set(actives.map(\.account))
        var bars = usageRows.map { row in
            BarState(name: row.accountName, headline: row.headline, resets: row.resets,
                     active: activeNames.contains(row.accountName),
                     stale: usageFailed || row.error != nil || isFreshError(row.accountName, now: now),
                     fetchedAt: row.fetchedAt)
        }
        for name in activeNames.sorted() where !bars.contains(where: { $0.name == name }) {
            bars.append(BarState(name: name, headline: nil, resets: nil, active: true,
                                 stale: isFreshError(name, now: now), fetchedAt: nil))
        }
        if !usageLoaded && bars.isEmpty { return nil }
        if let shown = iconAccounts { bars = bars.filter { shown.contains($0.name) } }
        // The daemon already applies dashboard.accountOrder. Activity never reorders bars.
        return Array(bars.prefix(Self.maxBars))
    }

    static func needsAnimation(_ bars: [BarState]?) -> Bool {
        guard let bars else { return true } // connecting placeholder pulses
        return bars.contains { $0.active }
    }

    // MARK: - Status item

    func updateStatusIcon() {
        let link = linkState()
        let now = Date().timeIntervalSince1970
        let bars = link == .online ? currentBars(now: now) : (usageLoaded ? currentBars(now: now) : nil)
        displayedBars = bars
        let label = Self.toolTip(link: link, bars: bars, activeRequests: health?.activity?.activeRequests ?? 0,
                                 allHidden: iconAccounts != nil && !usageRows.isEmpty, nextRefreshAt: nextRefreshAt)
        statusItem?.button?.toolTip = label
        statusItem?.button?.setAccessibilityLabel(label)
        if Self.needsAnimation(bars) && link == .online && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            if animationTimer == nil {
                let timer = Timer(timeInterval: 1.0 / 12, repeats: true) { [weak self] _ in self?.drawStatusFrame() }
                timer.tolerance = 0.015
                RunLoop.main.add(timer, forMode: .common)
                animationTimer = timer
            }
        } else {
            animationTimer?.invalidate()
            animationTimer = nil
        }
        drawStatusFrame()
    }

    func drawStatusFrame() {
        let link = linkState()
        let bars = displayedBars
        statusItem?.button?.image = Self.statusImage(
            link: link, bars: bars,
            now: Date().timeIntervalSince1970,
            animate: !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
    }

    static func toolTip(link: LinkState, bars: [BarState]?, activeRequests: Int, allHidden: Bool = false, nextRefreshAt: Double? = nil) -> String {
        switch link {
        case .connecting: return "ASX — Connecting to gateway"
        case .offline: return "ASX — Gateway offline"
        case .online: break
        }
        guard let bars, !bars.isEmpty else {
            if allHidden { return "ASX — All accounts hidden in Settings" }
            return "ASX — No accounts configured. Run asx login to add one."
        }
        var lines = ["ASX · \(activeRequests) running"]
        for b in bars {
            var parts = [b.name]
            if let headline = b.headline, let rem = b.remaining {
                parts.append(headline.windowLabel)
                parts.append("\(Int(round(rem * 100)))% left")
            } else {
                parts.append("usage unknown")
            }
            if let resets = b.resets {
                let nowDate = Date()
                let expiringSoon: [(remaining: Int, exp: Date)] = resets.compactMap { r in
                    guard r.remaining > 0,
                          r.label?.range(of: "(paused)", options: .caseInsensitive) == nil,
                          let exp = r.expiresAt.flatMap(Self.parseISO8601) else { return nil }
                    let diff = exp.timeIntervalSince(nowDate)
                    return diff > 0 && diff <= 3 * 86400 ? (r.remaining, exp) : nil
                }
                let total = expiringSoon.reduce(0) { $0 + $1.remaining }
                if total > 0, let expDate = expiringSoon.map(\.exp).min() {
                    parts.append("\(total) reset\(total == 1 ? "" : "s") (\(Self.formatExpiryCountdown(expDate, now: nowDate)))")
                }
            }
            if b.exhausted { parts.append("exhausted") }
            if b.stale { parts.append("stale") }
            if b.active { parts.append("active") }
            lines.append(parts.joined(separator: " · "))
        }
        func clock(_ ms: Double) -> String {
            DateFormatter.localizedString(from: Date(timeIntervalSince1970: ms / 1000), dateStyle: .none, timeStyle: .medium)
        }
        var times = [String]()
        if let updated = bars.compactMap(\.fetchedAt).max() { times.append("Updated " + clock(updated)) }
        if let nextRefreshAt { times.append("Next " + clock(nextRefreshAt)) }
        if !times.isEmpty { lines.append(times.joined(separator: " · ")) }
        return lines.joined(separator: "\n")
    }

    private static let iso8601WithFrac: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let iso8601Plain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    static func parseISO8601(_ raw: String) -> Date? {
        iso8601WithFrac.date(from: raw) ?? iso8601Plain.date(from: raw)
    }

    static func formatExpiryCountdown(_ date: Date, now: Date = Date()) -> String {
        let diff = date.timeIntervalSince(now)
        if diff <= 0 { return "expired" }
        let mins = Int(diff / 60)
        let days = mins / 1440
        let hrs = (mins % 1440) / 60
        if days > 0 { return "exp \(days)d \(hrs)h" }
        if hrs > 0 { return "exp \(hrs)h \(mins % 60)m" }
        return "exp \(mins % 60)m"
    }

    // MARK: - Rendering

    static let maxBars = 6
    static let barCanvas = NSSize(width: 18, height: 18)
    static let trackX = 0.0
    static let trackW = 18.0

    static func barLayout(count: Int) -> (h: Double, gap: Double, top: Double) {
        let h: Double, gap: Double
        switch count {
        case 1: h = 6; gap = 0
        case 2: h = 5; gap = 2
        case 3: h = 4; gap = 2
        case 4: h = 3; gap = 1
        default: h = 2; gap = 1
        }
        return (h, gap, (18 - (Double(count) * h + Double(count - 1) * gap)) / 2)
    }

    /// - link: connection state. bars nil = nothing known yet (placeholder).
    /// - bars == [] while online renders the no-accounts asterisk.
    /// - animate false freezes all pulses at peak for Reduce Motion / static frames.
    static func statusImage(link: LinkState, bars: [BarState]?, now: TimeInterval, animate: Bool) -> NSImage {
        if link == .online, let bars, bars.isEmpty { return asteriskImage() }
        let shown = bars ?? []
        let image = NSImage(size: barCanvas, flipped: false) { _ in
            guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
            if shown.isEmpty {
                let pulse = animate ? 0.65 + 0.35 * sin(now * 4) : 0.8
                NSColor.gray.withAlphaComponent(0.6 * pulse).setFill()
                NSBezierPath(roundedRect: NSRect(x: trackX, y: 6, width: trackW, height: 6), xRadius: 2, yRadius: 2).fill()
            } else {
                let (h, gap, top) = barLayout(count: shown.count)
                for (i, bar) in shown.enumerated() {
                    drawBar(bar, index: i, h: h, gap: gap, top: top, now: now, animate: animate,
                            dim: link == .offline, ctx: ctx)
                }
            }
            if link == .offline { drawOfflineBadge(ctx: ctx) }
            return true
        }
        image.isTemplate = false
        return image
    }

    static func drawBar(_ bar: BarState, index i: Int, h: Double, gap: Double, top: Double,
                        now: TimeInterval, animate: Bool, dim: Bool, ctx: CGContext) {
        let y = 18 - top - Double(i) * (h + gap) - h
        let trackRect = NSRect(x: trackX, y: y, width: trackW, height: h)
        let rx = min(1.2, h / 2)
        ctx.saveGState()
        defer { ctx.restoreGState() }
        if dim { ctx.setAlpha(0.45) }
        let track = NSBezierPath(roundedRect: trackRect, xRadius: rx, yRadius: rx)
        (bar.exhausted ? NSColor.systemRed : NSColor.gray).withAlphaComponent(0.4).setFill()
        track.fill()
        let pulse = bar.active && animate ? 0.82 + 0.18 * sin(now * .pi) : 1
        if let rem = bar.remaining {
            // Apply the CLI's two tones on the icon's remaining-quota scale.
            func barWidth(_ fraction: Double) -> Double {
                max(2, min(trackW, fraction * trackW))
            }
            let width = barWidth(rem)
            let expected = bar.headline?.estimatePct.map { barWidth(1 - $0 / 100) } ?? width
            let alpha = pulse * (bar.stale ? 0.65 : 1)
            track.addClip()
            func segment(_ start: Double, _ end: Double, _ color: NSColor) {
                color.setFill()
                NSBezierPath(rect: NSRect(x: trackX + start, y: y, width: end - start, height: h)).fill()
            }
            if width - expected >= 0.5 {
                segment(0, expected, bar.color.withAlphaComponent(alpha * 0.45))
                segment(expected, width, bar.color.withAlphaComponent(alpha))
            } else {
                segment(0, width, bar.color.withAlphaComponent(alpha))
                if !bar.exhausted && expected - width >= 0.5 {
                    segment(width, expected, NSColor.gray.withAlphaComponent(0.55))
                }
            }
        }
        if bar.stale {
            NSColor.labelColor.setFill()
            NSBezierPath(rect: NSRect(x: trackX + trackW - 2, y: y, width: 2, height: h)).fill()
        }
    }

    static func drawOfflineBadge(ctx: CGContext) {
        ctx.clear(CGRect(x: 10, y: 0, width: 8, height: 8))
        NSColor.systemGray.setFill()
        NSBezierPath(ovalIn: NSRect(x: 10.5, y: 0.5, width: 7, height: 7)).fill()
        ctx.saveGState()
        ctx.setBlendMode(.clear)
        let mark = NSBezierPath()
        mark.lineWidth = 1.2
        mark.lineCapStyle = .round
        mark.move(to: NSPoint(x: 12, y: 4))
        mark.line(to: NSPoint(x: 16, y: 4))
        mark.stroke()
        ctx.restoreGState()
    }

    /// No accounts: circled asterisk, template so it adapts to light/dark.
    static func asteriskImage() -> NSImage {
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { _ in
            NSColor.black.setStroke()
            let circle = NSBezierPath(ovalIn: NSRect(x: 2.5, y: 2.5, width: 13, height: 13))
            circle.lineWidth = 1.6
            circle.stroke()
            let cx = 9.0, cy = 9.0, len = 3.1
            for deg in [90.0, 30.0, 150.0] {
                let t = deg * .pi / 180
                let line = NSBezierPath()
                line.lineCapStyle = .round
                line.lineWidth = 1.5
                line.move(to: NSPoint(x: cx - len * cos(t), y: cy - len * sin(t)))
                line.line(to: NSPoint(x: cx + len * cos(t), y: cy + len * sin(t)))
                line.stroke()
            }
            return true
        }
        image.isTemplate = true
        return image
    }

    // MARK: - Dashboard popover

    func isDashboardLoaded() -> Bool {
        guard let url = webView.url, let host = url.host else { return false }
        return host == URL(string: gatewayBase())?.host && url.path.hasPrefix("/dashboard")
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
        let openItem = NSMenuItem(title: "Open Web Dashboard", action: #selector(openWebDashboard), keyEquivalent: "o")
        openItem.target = self
        menu.addItem(openItem)
        menu.addItem(NSMenuItem.separator())
        menu.addItem(NSMenuItem(title: "Quit asx", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: button.bounds.height), in: button)
    }

    @objc func openWebDashboard() {
        guard let url = URL(string: "\(gatewayBase())/dashboard/") else { return }
        NSWorkspace.shared.open(url)
    }

    func isAllowedOrigin(_ origin: WKSecurityOrigin) -> Bool {
        if origin.host.isEmpty { return webView.url == nil || webView.url?.absoluteString == "about:blank" }
        guard let base = URL(string: gatewayBase()), let host = base.host else { return false }
        let port = base.port ?? (base.scheme == "https" ? 443 : 80)
        let originPort = origin.port == 0 ? (origin.protocol == "https" ? 443 : 80) : origin.port
        return origin.host.lowercased() == host.lowercased() && originPort == port
            && origin.protocol.lowercased() == (base.scheme ?? "").lowercased()
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard navigationAction.sourceFrame.isMainFrame,
              isAllowedOrigin(navigationAction.sourceFrame.securityOrigin),
              let url = navigationAction.request.url,
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = url.host, !host.isEmpty else {
            return nil
        }
        if NSWorkspace.shared.open(url), popover.isShown {
            popover.performClose(nil)
        }
        return nil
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
                applyPopoverCornerRadius(10)
                NSApp.activate(ignoringOtherApps: true)
            }
        }
    }

    /// Tightens macOS 26/27's 20pt popover bubble back to the standard 10pt window corner radius.
    static func installPopoverCornerRadius(_ radius: CGFloat) {
        let s = max(ceil(radius * 2 + 2), 4)
        let maskImg = NSImage(size: NSSize(width: s, height: s), flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
            return true
        }
        maskImg.capInsets = NSEdgeInsets(top: radius, left: radius, bottom: radius, right: radius)
        let maskImp = imp_implementationWithBlock({ (_: AnyObject) -> AnyObject in maskImg } as @convention(block) (AnyObject) -> AnyObject)
        let radImp = imp_implementationWithBlock({ (_: AnyObject) -> CGFloat in radius } as @convention(block) (AnyObject) -> CGFloat)
        for clsName in ["NSPopoverFrame", "_NSPopoverWindow"] {
            guard let cls = NSClassFromString(clsName) else { continue }
            if let m = class_getInstanceMethod(cls, Selector(("_cornerMask"))) { method_setImplementation(m, maskImp) }
            if let m = class_getInstanceMethod(cls, Selector(("_cornerRadius"))) { method_setImplementation(m, radImp) }
        }
    }

    func applyPopoverCornerRadius(_ radius: CGFloat) {
        if popover.responds(to: Selector(("_makePopoverWindowIfNeeded"))) {
            _ = popover.perform(Selector(("_makePopoverWindowIfNeeded")))
        }
        guard popover.responds(to: Selector(("_popoverFrame"))),
              let pf = popover.value(forKey: "_popoverFrame") as? NSView else { return }
        for sub in pf.subviews where sub.responds(to: Selector(("setCornerRadius:"))) {
            sub.setValue(radius, forKey: "cornerRadius")
        }
        pf.layoutSubtreeIfNeeded()
        pf.window?.invalidateShadow()
    }

    func gatewayPort() -> String {
        if let p = ProcessInfo.processInfo.environment["ASX_DAEMON_PORT"] ?? ProcessInfo.processInfo.environment["ASX_GATEWAY_PORT"], !p.isEmpty {
            return p
        }
        if let p = gatewayConfig()?["daemonPort"] as? Int {
            return String(p)
        }
        return "8080"
    }

    func jsonFile(env: String, _ name: String) -> [String: Any]? {
        let baseDir = ProcessInfo.processInfo.environment["ASX_HOME"]
            ?? (NSHomeDirectory() as NSString).appendingPathComponent(".asx")
        let path = ProcessInfo.processInfo.environment[env]
            ?? (baseDir as NSString).appendingPathComponent(name)
        guard let data = FileManager.default.contents(atPath: path) else { return nil }
        return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }

    func gatewayConfig() -> [String: Any]? { jsonFile(env: "ASX_SETTINGS_PATH", "settings.json") }

    func isRemote() -> Bool { false }

    /// Local ASX v2 background daemon (`127.0.0.1:<port>`).
    func gatewayBase() -> String {
        "http://127.0.0.1:\(gatewayPort())"
    }

    func gatewayKey() -> String? { nil }

    func localAdminKey() -> String? { nil }

    /// `asx-menubar` on <html> makes the dashboard's background transparent
    /// over the popover material; then the gateway key script.
    func installUserScripts(_ uc: WKUserContentController) {
        uc.addUserScript(WKUserScript(
            source: "document.documentElement.classList.add('asx-menubar')",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        installKeyScript(uc)
    }

    /// The dashboard reads its gateway key from localStorage; seed it here
    /// instead of a ?key= URL that would reach proxy logs on a remote gateway.
    func installKeyScript(_ uc: WKUserContentController) {
        guard let key = gatewayKey(), let json = try? JSONSerialization.data(withJSONObject: [key]),
              let arr = String(data: json, encoding: .utf8) else { return }
        uc.addUserScript(WKUserScript(
            source: "try{localStorage.setItem('asx-gateway-key',\(arr)[0])}catch(e){}",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    func clientConfigPath() -> String {
        ProcessInfo.processInfo.environment["ASX_CLIENT_CONFIG"]
            ?? (NSHomeDirectory() as NSString).appendingPathComponent("Library/Application Support/asx/client.json")
    }

    /// Same file `asx remote set` writes; nil removes it (back to the local vault).
    func writeClientConfig(_ obj: [String: Any]?) throws {
        let path = clientConfigPath()
        guard let obj else {
            try? FileManager.default.removeItem(atPath: path)
            return
        }
        let data = try JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
        try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: path, contents: data, attributes: [.posixPermissions: 0o600])
    }

    /// The target changed: new key script, fresh state, reload from the new base.
    func applyGatewayChange() {
        let uc = webView.configuration.userContentController
        uc.removeAllUserScripts()
        installUserScripts(uc)
        gatewayGen += 1
        pollInFlight = false
        usageInFlight = false
        health = nil
        usageRows = []
        usageLoaded = false
        usageFailed = false
        nextRefreshAt = nil
        iconAccounts = nil
        everOnline = false
        updateStatusIcon()
        loadDashboard()
        pollGatewayStatus()
        pollUsage()
    }

    func loadDashboard() {
        guard let url = URL(string: "\(gatewayBase())/dashboard") else { return }
        webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4))
    }

    func loadOfflinePage() {
        // client.json / env text goes into HTML: escape it.
        let base = gatewayBase()
            .replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
        let hint = "Run <code>asx service install</code> or <code>asx start</code> to launch the local background daemon."
        // Same macOS semantic colors as the dashboard (dashboard/src/index.css).
        let html = """
        <html><head><meta name="color-scheme" content="light dark"><style>
        :root { --fg: rgba(0,0,0,.92); --muted: rgba(0,0,0,.68); }
        @media (prefers-color-scheme: dark) { :root { --fg: rgba(255,255,255,.95); --muted: rgba(255,255,255,.74); } }
        html, body { background: transparent; }
        body { margin: 0; padding: 20px 16px; color: var(--fg); font: 12px -apple-system, sans-serif; -webkit-font-smoothing: antialiased; }
        h1 { font-size: 14px; font-weight: 600; margin: 0 0 6px; }
        p { color: var(--muted); margin: 0 0 6px; line-height: 1.4; }
        code { font: 11px ui-monospace, monospace; color: var(--fg); }
        </style></head><body>
        <h1>ASX Daemon offline</h1>
        <p>Nothing is answering <code>\(base)/dashboard</code>.</p>
        <p>\(hint)</p>
        </body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        publishIdleSeconds()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        loadOfflinePage()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        loadOfflinePage()
    }
}

/// window.webkit.messageHandlers.asxClient — the Settings tab and the offline
/// page read and change this Mac's gateway target (client.json). Only the
/// dashboard of the current gateway or the local offline page may call it.
final class ClientBridge: NSObject, WKScriptMessageHandlerWithReply {
    weak var app: AppDelegate?

    func userContentController(_ uc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let app, message.frameInfo.isMainFrame, allowed(message, app) else {
            replyHandler(nil, "not allowed from this page")
            return
        }
        guard let body = message.body as? [String: Any], let action = body["action"] as? String else {
            replyHandler(nil, "bad request")
            return
        }
        let saved = app.jsonFile(env: "ASX_CLIENT_CONFIG", "client.json") ?? [:]
        switch action {
        case "get":
            replyHandler([
                "url": app.gatewayBase(),
                "remote": app.isRemote(),
                "local": "http://127.0.0.1:\(app.gatewayPort())",
                "hasKey": !((saved["key"] as? String) ?? "").isEmpty,
                "envOverride": !(ProcessInfo.processInfo.environment["ASX_GATEWAY_URL"] ?? "").isEmpty,
            ], nil)
        case "test":
            let local = "http://127.0.0.1:\(app.gatewayPort())"
            let url = normalized(body["url"] as? String) ?? local
            // A saved key belongs to the saved URL only; the local vault uses gateway.json.
            let fallback = url == local ? app.localAdminKey() : (url == (saved["url"] as? String) ? saved["key"] as? String : nil)
            let key = (body["key"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fallback
            test(url: url, key: key) { result in replyHandler(result, nil) }
        case "set":
            guard let url = normalized(body["url"] as? String) else {
                replyHandler(nil, "URL must start with http:// or https://")
                return
            }
            var next: [String: Any] = ["url": url]
            // An omitted key keeps the saved one for the same URL (like re-running
            // `asx remote set`, a new URL starts without keys); "" removes it.
            let sameURL = url == (saved["url"] as? String)
            for field in ["key"] {
                let value = (body[field] as? String) ?? (sameURL ? saved[field] as? String : nil) ?? ""
                if !value.isEmpty { next[field] = value }
            }
            do { try app.writeClientConfig(next) } catch {
                replyHandler(nil, error.localizedDescription)
                return
            }
            replyHandler(["ok": true], nil)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { app.applyGatewayChange() }
        case "clear":
            try? app.writeClientConfig(nil)
            replyHandler(["ok": true], nil)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { app.applyGatewayChange() }
        case "openUrl":
            guard let raw = (body["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let parsed = URL(string: raw),
                  let scheme = parsed.scheme?.lowercased(),
                  (scheme == "http" || scheme == "https"),
                  let host = parsed.host, !host.isEmpty else {
                replyHandler(nil, "URL must start with http:// or https://")
                return
            }
            guard NSWorkspace.shared.open(parsed) else {
                replyHandler(nil, "Could not open URL")
                return
            }
            replyHandler(["ok": true], nil)
            DispatchQueue.main.async { [weak app] in
                if app?.popover.isShown == true { app?.popover.performClose(nil) }
            }
        default:
            replyHandler(nil, "unknown action \(action)")
        }
    }

    private func allowed(_ message: WKScriptMessage, _ app: AppDelegate) -> Bool {
        let origin = message.frameInfo.securityOrigin
        // The offline page is loaded from a string: no host.
        if origin.host.isEmpty { return app.webView.url == nil || app.webView.url?.absoluteString == "about:blank" }
        guard let base = URL(string: app.gatewayBase()), let host = base.host else { return false }
        let port = base.port ?? (base.scheme == "https" ? 443 : 80)
        let originPort = origin.port == 0 ? (origin.protocol == "https" ? 443 : 80) : origin.port
        return origin.host.lowercased() == host.lowercased() && originPort == port
            && origin.protocol.lowercased() == (base.scheme ?? "").lowercased()
    }

    private func normalized(_ raw: String?) -> String? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              raw.hasPrefix("http://") || raw.hasPrefix("https://"),
              let parsed = URL(string: raw), parsed.host != nil else { return nil }
        // Store what URL parsed (percent-encoded), never the raw text.
        var u = parsed.absoluteString
        while u.hasSuffix("/") { u.removeLast() }
        return u
    }

    /// /healthz must answer as an asx gateway; with a key, /api/accounts must accept it.
    private func test(url: String, key: String?, done: @escaping ([String: Any]) -> Void) {
        let finish = { (r: [String: Any]) in DispatchQueue.main.async { done(r) } }
        guard let health = URL(string: "\(url)/healthz") else { return finish(["ok": false, "error": "invalid URL"]) }
        URLSession.shared.dataTask(with: URLRequest(url: health, timeoutInterval: 6)) { data, response, error in
            let obj = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            guard error == nil, (response as? HTTPURLResponse)?.statusCode == 200, obj?["service"] as? String == "asx-gateway" else {
                return finish(["ok": false, "error": error?.localizedDescription ?? "not an asx gateway"])
            }
            guard let accounts = URL(string: "\(url)/api/accounts") else { return finish(["ok": true]) }
            var req = URLRequest(url: accounts, timeoutInterval: 6)
            if let key { req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
            URLSession.shared.dataTask(with: req) { _, response, error in
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                if status == 200 { return finish(["ok": true, "auth": key == nil ? "none" : "accepted"]) }
                finish(["ok": false, "error": status == 401 ? "API key rejected (401)" : (error?.localizedDescription ?? "HTTP \(status)")])
            }.resume()
        }.resume()
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
