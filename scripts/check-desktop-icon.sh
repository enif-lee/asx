#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
check_dir=$(mktemp -d)
trap 'rm -rf "$check_dir"' EXIT
sed '/^let app = NSApplication.shared/,$d' desktop/main.swift > "$check_dir/main.swift"
cat >> "$check_dir/main.swift" <<'SWIFT'
let decoder = JSONDecoder()

// --- payloads ---
let health = try! decoder.decode(GatewayHealth.self, from: Data(#"""
{"status":"ok","service":"asx-gateway","activity":{
"activeRequests":1,
"activeAccounts":[{"account":"a.codex","provider":"codex"}],
"accountResults":{"a.codex":{"at":100000,"status":"error","httpStatus":429,"provider":"codex"}}}}
"""#.utf8))
assert(health.online)
assert(health.activity?.activeAccounts?.map(\.account) == ["a.codex"])
let badService = try! decoder.decode(GatewayHealth.self, from: Data(#"{"status":"ok","service":"other"}"#.utf8))
assert(!badService.online)
let legacy = try! decoder.decode(GatewayHealth.self, from: Data(#"{"status":"ok","service":"asx-gateway"}"#.utf8))
assert(legacy.online && legacy.activity == nil)

let rows = try! decoder.decode([UsageRow].self, from: Data(#"""
[{"accountName":"a.codex","provider":"codex","windows":[{"usedPct":35},{"usedPct":90}]},
 {"accountName":"b.claude","provider":"claude","windows":[]},
 {"accountName":"c.zai","provider":"zai"}]
"""#.utf8))
assert(abs(rows[0].remaining! - 0.1) < 1e-9) // most constrained window wins
assert(!rows[0].exhausted)
assert(rows[1].remaining == nil && !rows[1].exhausted)
assert(rows[2].remaining == nil)
let spent = try! decoder.decode([UsageRow].self, from: Data(#"""
[{"accountName":"a.codex","provider":"codex","windows":[{"usedPct":100}]}]
"""#.utf8))
assert(spent[0].exhausted && spent[0].remaining == 0)

// --- ordering: stable under the cap, attention-first beyond it ---
let idle = (0..<7).map { BarState(name: "u\($0).codex", provider: "codex", remaining: 0.5, active: false, errorFlash: false, exhausted: false) }
assert(AppDelegate.orderedBars(idle).count == 6)
var mixed = idle
mixed[6] = BarState(name: "hot.codex", provider: "codex", remaining: 0.9, active: true, errorFlash: false, exhausted: false)
let ordered = AppDelegate.orderedBars(mixed)
assert(ordered.count == 6 && ordered[0].name == "hot.codex")
let stable = Array(idle.prefix(3))
assert(AppDelegate.orderedBars(stable).map(\.name) == ["u0.codex", "u1.codex", "u2.codex"])

// --- controller merge ---
let controller = AppDelegate()
controller.health = health
controller.usageRows = [UsageRow(accountName: "a.codex", provider: "codex", windows: [UsageRow.Window(usedPct: 35)])]
controller.usageLoaded = true
let bars = controller.currentBars(now: 101)!
assert(bars.count == 1 && bars[0].active && bars[0].errorFlash) // 429 error 1s old
assert(!controller.currentBars(now: 200)![0].errorFlash) // flash expires after 8s
assert(controller.linkState() == .online)
controller.health = nil
assert(controller.linkState() == .connecting)
controller.everOnline = true
assert(controller.linkState() == .offline)
// Active accounts missing from the usage snapshot still get a bar.
controller.health = health
controller.usageRows = []
let synth = controller.currentBars(now: 200)!
assert(synth.count == 1 && synth[0].name == "a.codex" && synth[0].remaining == nil)
controller.usageRows = []
controller.health = try! decoder.decode(GatewayHealth.self, from: Data(#"""
{"status":"ok","service":"asx-gateway","activity":{"activeRequests":0,"activeAccounts":[]}}
"""#.utf8))
assert(controller.currentBars()!.isEmpty) // online + zero accounts → asterisk path

// --- tooltips / animation gating ---
assert(AppDelegate.toolTip(link: .offline, bars: nil, activeRequests: 0) == "ASX — Gateway offline")
assert(AppDelegate.toolTip(link: .online, bars: [], activeRequests: 0).contains("No accounts"))
assert(AppDelegate.toolTip(link: .online, bars: [], activeRequests: 0, allHidden: true).contains("hidden in Settings"))
let one = [BarState(name: "a.codex", provider: "codex", remaining: 0.35, active: false, errorFlash: false, exhausted: false)]
assert(AppDelegate.toolTip(link: .online, bars: one, activeRequests: 0).contains("35% left"))
assert(AppDelegate.needsAnimation(nil))
assert(!AppDelegate.needsAnimation(one))
let activeBar = [BarState(name: "a.codex", provider: "codex", remaining: 0.35, active: true, errorFlash: false, exhausted: false)]
assert(AppDelegate.needsAnimation(activeBar))

// --- rendering ---
func png(_ image: NSImage) -> Data {
    let w = Int(image.size.width * 2), h = Int(image.size.height * 2)
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    image.draw(in: NSRect(x: 0, y: 0, width: w, height: h))
    NSGraphicsContext.restoreGraphicsState()
    return bitmap.representation(using: .png, properties: [:])!
}
func ink(_ image: NSImage) -> Double {
    let bitmap = NSBitmapImageRep(data: png(image))!
    let w = Int(image.size.width * 2), h = Int(image.size.height * 2)
    return (0..<h).reduce(0) { total, y in total + (0..<w).reduce(0) { $0 + bitmap.colorAt(x: $1, y: y)!.alphaComponent } }
}
func stripInk(_ image: NSImage, y0: Int, y1: Int, x0: Int, x1: Int) -> Double {
    let bitmap = NSBitmapImageRep(data: png(image))!
    var total = 0.0
    for y in y0..<y1 { for x in x0..<x1 { total += bitmap.colorAt(x: x, y: y)!.alphaComponent } }
    return total
}

let barImg = AppDelegate.statusImage(link: .online, bars: one, now: 100, animate: false)
assert(barImg.size == NSSize(width: 18, height: 18))
assert(!barImg.isTemplate)
let aster = AppDelegate.statusImage(link: .online, bars: [], now: 100, animate: false)
assert(aster.size == NSSize(width: 18, height: 18))
assert(aster.isTemplate)
assert(ink(aster) > 0)
// Static frames are deterministic; corners stay transparent.
assert(png(barImg) == png(AppDelegate.statusImage(link: .online, bars: one, now: 999, animate: false)))
assert(NSBitmapImageRep(data: png(barImg))!.colorAt(x: 0, y: 0)!.alphaComponent == 0)

// Active rotation moves over time: codex 35% → fill 6.3pt, cycle 24.3pt at 12pt/s.
// Loop ends sit fully off-track (phase 0/1 both blank), so the wrap is seamless.
let t0 = 1000.0
assert(png(AppDelegate.statusImage(link: .online, bars: activeBar, now: t0, animate: true))
    != png(AppDelegate.statusImage(link: .online, bars: activeBar, now: t0 + 0.5, animate: true)))
let w = max(2, min(18, 0.35 * 18))
let cyc = 18 + w
let k = ceil(t0 * 12 / cyc)
let blank = AppDelegate.statusImage(link: .online, bars: activeBar, now: k * cyc / 12, animate: true)
let mid = AppDelegate.statusImage(link: .online, bars: activeBar, now: (k + 0.5) * cyc / 12, animate: true)
assert(ink(blank) < ink(mid) * 0.9)
// A full bar has no room to travel — it pulses instead of moving.
let full = [BarState(name: "a.codex", provider: "codex", remaining: 1, active: true, errorFlash: false, exhausted: false)]
assert(png(AppDelegate.statusImage(link: .online, bars: full, now: 7, animate: true))
    != png(AppDelegate.statusImage(link: .online, bars: full, now: 7.3, animate: true)))

// Provider colors stay distinct; error and exhausted both render solid red.
let providers = ["claude", "codex", "grok", "cursor", "devin", "zai", "pi", "agy"]
let variants = Set(providers.map {
    png(AppDelegate.statusImage(link: .online, bars: [BarState(name: "a", provider: $0, remaining: 0.5, active: false, errorFlash: false, exhausted: false)], now: 5, animate: false))
})
assert(variants.count == providers.count)
let errBar = [BarState(name: "a", provider: "codex", remaining: 0.5, active: false, errorFlash: true, exhausted: false)]
let errImg = AppDelegate.statusImage(link: .online, bars: errBar, now: 5, animate: false)
let exhImg = AppDelegate.statusImage(link: .online, bars: [BarState(name: "a", provider: "codex", remaining: 0, active: false, errorFlash: false, exhausted: true)], now: 5, animate: false)
assert(png(errImg) == png(exhImg))
assert(png(errImg) != png(AppDelegate.statusImage(link: .online, bars: one, now: 5, animate: false)))
assert(png(AppDelegate.statusImage(link: .online, bars: errBar, now: 5, animate: true))
    != png(AppDelegate.statusImage(link: .online, bars: errBar, now: 5.25, animate: true)))

// Offline dims the bars and pins a minus badge at the bottom-right.
// Badge-zone strips are checked in both y-orientations to stay flip-proof.
let offImg = AppDelegate.statusImage(link: .offline, bars: one, now: 5, animate: false)
assert(png(offImg) != png(AppDelegate.statusImage(link: .online, bars: one, now: 5, animate: false)))
let offEmpty = AppDelegate.statusImage(link: .offline, bars: nil, now: 5, animate: false)
let conEmpty = AppDelegate.statusImage(link: .connecting, bars: nil, now: 5, animate: false)
let s0 = stripInk(offEmpty, y0: 0, y1: 10, x0: 20, x1: 36)
let s1 = stripInk(offEmpty, y0: 26, y1: 36, x0: 20, x1: 36)
assert(max(s0, s1) > 40 && min(s0, s1) < 5)
assert(stripInk(conEmpty, y0: 0, y1: 10, x0: 20, x1: 36) < 5)
assert(stripInk(conEmpty, y0: 26, y1: 36, x0: 20, x1: 36) < 5)

// Controller animation timer respects Reduce Motion and idles offline.
let ctl = AppDelegate()
ctl.health = health
ctl.usageRows = [UsageRow(accountName: "a.codex", provider: "codex", windows: [UsageRow.Window(usedPct: 35)])]
ctl.usageLoaded = true
ctl.updateStatusIcon()
assert((ctl.animationTimer == nil) == NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
ctl.health = nil
ctl.everOnline = true
ctl.updateStatusIcon()
assert(ctl.animationTimer == nil)
print("Desktop icon checks passed: bar payloads, ordering, rotation loop, red states, asterisk, offline badge and Reduce Motion.")
SWIFT
if swiftc -framework Cocoa -framework WebKit "$check_dir/main.swift" -o "$check_dir/check" 2>"$check_dir/err.log"; then
  :
else
  # Toolchain/SDK skew (e.g. CLT Swift 6.3 against a MacOSX27 SDK): retry with
  # the newest older SDK instead of failing the check on environment drift.
  compat_sdk=$(ls -d /Library/Developer/CommandLineTools/SDKs/MacOSX[0-9]*.[0-9]*.sdk 2>/dev/null | grep -v '27\.0' | sort | tail -1)
  if [ -z "${compat_sdk:-}" ]; then cat "$check_dir/err.log" >&2; exit 1; fi
  swiftc -sdk "$compat_sdk" -framework Cocoa -framework WebKit "$check_dir/main.swift" -o "$check_dir/check"
fi
"$check_dir/check"
