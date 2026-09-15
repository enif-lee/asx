#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
check_dir=$(mktemp -d)
trap 'rm -rf "$check_dir"' EXIT
sed '/^let app = NSApplication.shared/,$d' desktop/main.swift > "$check_dir/main.swift"
cat >> "$check_dir/main.swift" <<'SWIFT'
let decoder = JSONDecoder()
func snapshot(active: Int = 0, status: String = "ok", http: Int = 200, at: Double = 100_000) -> GatewayHealth {
    let json = """
    {"status":"ok","service":"asx-gateway","activity":{"activeRequests":\(active),"lastResult":{"at":\(at),"status":"\(status)","httpStatus":\(http)}}}
    """
    return try! decoder.decode(GatewayHealth.self, from: Data(json.utf8))
}
assert(snapshot(active: 2).iconState(now: 100) == .active)
assert(snapshot().iconState(now: 101) == .success)
assert(snapshot().iconState(now: 103) == .idle)
assert(snapshot(status: "cancelled").iconState(now: 100) == .idle)
for code in [401, 403, 429] {
    assert(snapshot(status: "error", http: code).iconState(now: 107) == .warning)
}
assert(snapshot(status: "error", http: 500).iconState(now: 100) == .error)
assert(snapshot(status: "error", http: 500).iconState(now: 109) == .idle)
let oldGateway = try decoder.decode(GatewayHealth.self, from: Data(#"{"status":"ok","service":"asx-gateway"}"#.utf8))
assert(oldGateway.iconState() == .idle)
let wrongService = try decoder.decode(GatewayHealth.self, from: Data(#"{"status":"ok","service":"other"}"#.utf8))
assert(wrongService.iconState() == .offline)
let providers = ["claude", "codex", "grok", "cursor", "devin", "zai", "pi", "agy"]
let mixed = try decoder.decode(GatewayHealth.self, from: Data(#"{"status":"ok","service":"asx-gateway","activity":{"activeRequests":2,"providers":["claude","codex"],"lastResult":null}}"#.utf8))
assert(mixed.iconProvider(frame: 0) == "claude")
assert(mixed.iconProvider(frame: 35) == "claude")
assert(mixed.iconProvider(frame: 36) == "codex")
assert(mixed.iconProvider(frame: 72) == "claude")
assert(oldGateway.iconProvider(frame: 0) == nil)
let completed = try decoder.decode(GatewayHealth.self, from: Data(#"{"status":"ok","service":"asx-gateway","activity":{"activeRequests":0,"providers":[],"lastResult":{"at":100000,"status":"ok","httpStatus":200,"provider":"codex"}}}"#.utf8))
assert(completed.iconProvider(frame: 0) == "codex")

let controller = AppDelegate()
controller.health = snapshot(active: 1)
controller.updateStatusIcon()
assert(controller.iconState == .active)
assert((controller.animationTimer == nil) == NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
controller.health = oldGateway
controller.updateStatusIcon()
assert(controller.iconState == .idle && controller.animationTimer == nil)
controller.health = nil
controller.updateStatusIcon()
assert(controller.iconState == .offline && controller.animationTimer == nil)

let base = AppDelegate.loadStatusImage()!
func pixels(_ state: StatusIconState, phase: Double = 0, provider: String? = nil) -> Data {
    let icon = AppDelegate.statusImage(base: base, state: state, phase: phase, provider: provider)
    assert(icon.size == NSSize(width: 18, height: 18))
    assert(icon.isTemplate == (state == .idle || state == .offline))
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 36, pixelsHigh: 36, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    icon.draw(in: NSRect(x: 0, y: 0, width: 36, height: 36))
    NSGraphicsContext.restoreGraphicsState()
    if state != .active { assert(bitmap.colorAt(x: 0, y: 0)!.alphaComponent == 0) }
    return bitmap.representation(using: .png, properties: [:])!
}
assert(pixels(.active) != pixels(.active, phase: 0.25))
assert(pixels(.success) != pixels(.success, phase: 0.25))
assert(pixels(.warning) != pixels(.error))
assert(pixels(.idle) != pixels(.offline))
func ink(_ png: Data) -> Double {
    let bitmap = NSBitmapImageRep(data: png)!
    return (0..<36).reduce(0) { total, y in
        total + (0..<36).reduce(0) { $0 + bitmap.colorAt(x: $1, y: y)!.alphaComponent }
    }
}
let resting = pixels(.active)
assert(ink(pixels(.active, phase: 0.46)) < ink(resting) * 0.1)
assert(ink(pixels(.active, phase: 0.90)) > ink(resting) * 0.8)
assert(pixels(.active, phase: 1) == resting)
assert(Set(providers.map { pixels(.active, provider: $0) }).count == providers.count)
assert(pixels(.success, provider: "claude") != pixels(.success, provider: "codex"))
assert(pixels(.warning, provider: "claude") == pixels(.warning, provider: "codex"))
print("Desktop icon checks passed: state transitions, provider colors/cycling, disappearing/returning arrows and Reduce Motion.")
SWIFT
swiftc -framework Cocoa -framework WebKit "$check_dir/main.swift" -o "$check_dir/check"
"$check_dir/check"
