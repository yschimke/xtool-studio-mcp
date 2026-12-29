// Draws AppIcon.icns. Run from this folder: swift make-icon.swift
import AppKit

func draw(_ pixels: Int) -> Data {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
                                  hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    let scale = NSAffineTransform()
    scale.scale(by: CGFloat(pixels) / 1024)
    scale.concat()

    let tile = NSBezierPath(roundedRect: NSRect(x: 100, y: 100, width: 824, height: 824), xRadius: 185, yRadius: 185)
    NSGradient(starting: NSColor(srgbRed: 0.10, green: 0.55, blue: 0.60, alpha: 1),
               ending: NSColor(srgbRed: 0.06, green: 0.20, blue: 0.34, alpha: 1))!.draw(in: tile, angle: -90)

    NSColor.white.setStroke()
    let ring = NSBezierPath(ovalIn: NSRect(x: 302, y: 302, width: 420, height: 420))
    ring.lineWidth = 52
    ring.stroke()
    for (dx, dy) in [(1.0, 0.0), (-1.0, 0.0), (0.0, 1.0), (0.0, -1.0)] {
        let tick = NSBezierPath()
        tick.lineWidth = 52
        tick.lineCapStyle = .round
        tick.move(to: NSPoint(x: 512 + dx * 130, y: 512 + dy * 130))
        tick.line(to: NSPoint(x: 512 + dx * 300, y: 512 + dy * 300))
        tick.stroke()
    }
    NSColor(srgbRed: 1, green: 0.62, blue: 0.20, alpha: 1).setFill()
    NSBezierPath(ovalIn: NSRect(x: 464, y: 464, width: 96, height: 96)).fill()
    NSGraphicsContext.restoreGraphicsState()
    return bitmap.representation(using: .png, properties: [:])!
}

let set = FileManager.default.temporaryDirectory.appendingPathComponent("AppIcon-\(getpid()).iconset")
try FileManager.default.createDirectory(at: set, withIntermediateDirectories: true)
for size in [16, 32, 128, 256, 512] {
    try draw(size).write(to: set.appendingPathComponent("icon_\(size)x\(size).png"))
    try draw(size * 2).write(to: set.appendingPathComponent("icon_\(size)x\(size)@2x.png"))
}
let tool = Process()
tool.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
tool.arguments = ["-c", "icns", set.path, "-o", "AppIcon.icns"]
try tool.run()
tool.waitUntilExit()
try FileManager.default.removeItem(at: set)
exit(tool.terminationStatus)
