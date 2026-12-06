#!/usr/bin/env swift
// Renders Keypool's Retina 1x (660x440) and 2x (1320x880) macOS DMG installer
// background using native CoreGraphics + AppKit typography (SF Pro + PingFang SC).
//
// Usage:
//   swift scripts/render-dmg-bg.swift <out_1x.png> <out_2x.png>

import AppKit
import CoreGraphics
import Foundation

guard CommandLine.arguments.count >= 3 else {
    fputs("Usage: swift scripts/render-dmg-bg.swift <out_1x.png> <out_2x.png>\n", stderr)
    exit(1)
}

let out1x = CommandLine.arguments[1]
let out2x = CommandLine.arguments[2]

let logicalWidth: CGFloat = 660
let logicalHeight: CGFloat = 440

func rgba(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1.0) -> CGColor {
    CGColor(srgbRed: r / 255.0, green: g / 255.0, blue: b / 255.0, alpha: a)
}

func nsColor(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1.0) -> NSColor {
    NSColor(srgbRed: r / 255.0, green: g / 255.0, blue: b / 255.0, alpha: a)
}

func drawRadialGlow(
    ctx: CGContext,
    center: CGPoint,
    radius: CGFloat,
    innerColor: CGColor,
    outerColor: CGColor
) {
    let space = CGColorSpaceCreateDeviceRGB()
    guard let gradient = CGGradient(
        colorsSpace: space,
        colors: [innerColor, outerColor] as CFArray,
        locations: [0.0, 1.0]
    ) else { return }
    ctx.drawRadialGradient(
        gradient,
        startCenter: center,
        startRadius: 0,
        endCenter: center,
        endRadius: radius,
        options: [.drawsAfterEndLocation]
    )
}

func drawRoundedRect(
    ctx: CGContext,
    rect: CGRect,
    radius: CGFloat,
    fill: CGColor? = nil,
    stroke: CGColor? = nil,
    lineWidth: CGFloat = 1.0,
    dash: [CGFloat]? = nil,
    shadowColor: CGColor? = nil,
    shadowOffset: CGSize = .zero,
    shadowBlur: CGFloat = 0
) {
    let path = CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
    ctx.saveGState()
    if let shadowColor = shadowColor {
        ctx.setShadow(offset: shadowOffset, blur: shadowBlur, color: shadowColor)
    }
    if let fill = fill {
        ctx.addPath(path)
        ctx.setFillColor(fill)
        ctx.fillPath()
    }
    ctx.restoreGState()

    if let stroke = stroke {
        ctx.saveGState()
        ctx.addPath(path)
        ctx.setStrokeColor(stroke)
        ctx.setLineWidth(lineWidth)
        if let dash = dash {
            ctx.setLineDash(phase: 0, lengths: dash)
        }
        ctx.strokePath()
        ctx.restoreGState()
    }
}

func drawText(
    _ text: String,
    at point: CGPoint,
    font: NSFont,
    color: NSColor,
    align: NSTextAlignment = .left,
    width: CGFloat? = nil,
    kern: CGFloat = 0
) {
    let style = NSMutableParagraphStyle()
    style.alignment = align
    let attrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .foregroundColor: color,
        .paragraphStyle: style,
        .kern: kern,
    ]
    let str = NSAttributedString(string: text, attributes: attrs)
    if let w = width {
        let size = str.boundingRect(
            with: CGSize(width: w, height: 120),
            options: [.usesLineFragmentOrigin, .usesFontLeading]
        ).size
        let rect = CGRect(x: point.x, y: point.y, width: w, height: ceil(size.height))
        str.draw(in: rect)
    } else {
        str.draw(at: point)
    }
}

func render(scale: CGFloat, to path: String) {
    let pxW = Int(logicalWidth * scale)
    let pxH = Int(logicalHeight * scale)

    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: pxW,
        pixelsHigh: pxH,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else {
        fputs("Failed to allocate bitmap\n", stderr)
        exit(1)
    }
    rep.size = NSSize(width: logicalWidth, height: logicalHeight)

    guard let baseCtx = NSGraphicsContext(bitmapImageRep: rep) else {
        fputs("Failed to create graphics context\n", stderr)
        exit(1)
    }

    let ctx = baseCtx.cgContext
    // Flip to top-left origin matching macOS Finder coordinates, and tell
    // AppKit's NSGraphicsContext it is flipped so text draws right-side up!
    ctx.translateBy(x: 0, y: logicalHeight)
    ctx.scaleBy(x: 1, y: -1)
    let graphicsCtx = NSGraphicsContext(cgContext: ctx, flipped: true)

    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = graphicsCtx

    // 1. Luminous macOS Liquid Glass ambient background gradient
    let space = CGColorSpaceCreateDeviceRGB()
    if let bgGrad = CGGradient(
        colorsSpace: space,
        colors: [
            rgba(245, 248, 255, 1.0),
            rgba(238, 243, 252, 1.0),
            rgba(243, 247, 254, 1.0),
        ] as CFArray,
        locations: [0.0, 0.52, 1.0]
    ) {
        ctx.drawLinearGradient(
            bgGrad,
            start: CGPoint(x: 0, y: 0),
            end: CGPoint(x: logicalWidth, y: logicalHeight),
            options: []
        )
    }

    // Soft atmospheric color washes (Keypool neural indigo + sky cyan)
    drawRadialGlow(
        ctx: ctx,
        center: CGPoint(x: 140, y: 80),
        radius: 300,
        innerColor: rgba(99, 102, 241, 0.14),
        outerColor: rgba(99, 102, 241, 0.0)
    )
    drawRadialGlow(
        ctx: ctx,
        center: CGPoint(x: 530, y: 120),
        radius: 290,
        innerColor: rgba(14, 165, 233, 0.13),
        outerColor: rgba(14, 165, 233, 0.0)
    )
    drawRadialGlow(
        ctx: ctx,
        center: CGPoint(x: 330, y: 410),
        radius: 260,
        innerColor: rgba(56, 189, 248, 0.09),
        outerColor: rgba(56, 189, 248, 0.0)
    )

    // Subtle top hairline highlight
    ctx.setFillColor(rgba(255, 255, 255, 0.85))
    ctx.fill(CGRect(x: 0, y: 0, width: logicalWidth, height: 1))

    // 2. Top Branding & Install Guidance
    let titleFont = NSFont.systemFont(ofSize: 22, weight: .bold)
    let subtitleFont = NSFont.systemFont(ofSize: 12.5, weight: .medium)

    drawText(
        "Keypool",
        at: CGPoint(x: 0, y: 24),
        font: titleFont,
        color: nsColor(15, 23, 42, 0.94),
        align: .center,
        width: logicalWidth,
        kern: -0.4
    )
    drawText(
        "将 Keypool 拖入右侧 Applications 文件夹完成安装",
        at: CGPoint(x: 0, y: 54),
        font: subtitleFont,
        color: nsColor(71, 85, 105, 0.92),
        align: .center,
        width: logicalWidth
    )

    // 3. Hero Dual Frosted Pedestals (Left: Keypool.app @ 180,180 | Right: Applications @ 480,180)
    let leftCard = CGRect(x: 98, y: 102, width: 164, height: 164)
    let rightCard = CGRect(x: 398, y: 102, width: 164, height: 164)

    // Left pedestal (solid glass card)
    drawRoundedRect(
        ctx: ctx,
        rect: leftCard,
        radius: 28,
        fill: rgba(255, 255, 255, 0.72),
        stroke: rgba(148, 163, 184, 0.28),
        lineWidth: 1.0,
        shadowColor: rgba(15, 23, 42, 0.08),
        shadowOffset: CGSize(width: 0, height: 8),
        shadowBlur: 22
    )
    // Specular inner rim on left pedestal
    drawRoundedRect(
        ctx: ctx,
        rect: leftCard.insetBy(dx: 1, dy: 1),
        radius: 27,
        stroke: rgba(255, 255, 255, 0.92),
        lineWidth: 1.0
    )

    // Right pedestal (drop-target glass card with subtle dashed invitation ring)
    drawRoundedRect(
        ctx: ctx,
        rect: rightCard,
        radius: 28,
        fill: rgba(255, 255, 255, 0.64),
        stroke: rgba(14, 165, 233, 0.34),
        lineWidth: 1.25,
        dash: [5.5, 4.5],
        shadowColor: rgba(14, 165, 233, 0.08),
        shadowOffset: CGSize(width: 0, height: 8),
        shadowBlur: 22
    )
    drawRoundedRect(
        ctx: ctx,
        rect: rightCard.insetBy(dx: 1.5, dy: 1.5),
        radius: 26.5,
        stroke: rgba(255, 255, 255, 0.85),
        lineWidth: 1.0
    )

    // 4. Center Glowing Drag Arrow (x: 282..378, y: 184)
    let pillRect = CGRect(x: 288, y: 164, width: 84, height: 40)
    drawRoundedRect(
        ctx: ctx,
        rect: pillRect,
        radius: 20,
        fill: rgba(255, 255, 255, 0.78),
        stroke: rgba(148, 163, 184, 0.24),
        lineWidth: 1.0,
        shadowColor: rgba(15, 23, 42, 0.06),
        shadowOffset: CGSize(width: 0, height: 4),
        shadowBlur: 12
    )

    // Draw sleek gradient arrow inside pill
    ctx.saveGState()
    let arrowPath = CGMutablePath()
    let cy: CGFloat = 184
    arrowPath.move(to: CGPoint(x: 309, y: cy))
    arrowPath.addLine(to: CGPoint(x: 350, y: cy))
    arrowPath.move(to: CGPoint(x: 339, y: cy - 8.5))
    arrowPath.addLine(to: CGPoint(x: 350.5, y: cy))
    arrowPath.addLine(to: CGPoint(x: 339, y: cy + 8.5))

    ctx.addPath(arrowPath)
    ctx.setLineWidth(2.6)
    ctx.setLineCap(.round)
    ctx.setLineJoin(.round)
    ctx.replacePathWithStrokedPath()
    ctx.clip()

    if let arrowGrad = CGGradient(
        colorsSpace: space,
        colors: [
            rgba(99, 102, 241, 0.95),
            rgba(14, 165, 233, 0.95),
        ] as CFArray,
        locations: [0.0, 1.0]
    ) {
        ctx.drawLinearGradient(
            arrowGrad,
            start: CGPoint(x: 306, y: cy),
            end: CGPoint(x: 354, y: cy),
            options: []
        )
    }
    ctx.restoreGState()

    // 5. Bottom Helper Dock aligned flush with the two hero pedestals (x: 98..562)
    //    `安装说明.txt` icon is centered at (180, 344) — aligned vertically under Keypool.app!
    let helperCard = CGRect(x: 98, y: 290, width: 464, height: 122)
    drawRoundedRect(
        ctx: ctx,
        rect: helperCard,
        radius: 20,
        fill: rgba(255, 255, 255, 0.62),
        stroke: rgba(148, 163, 184, 0.24),
        lineWidth: 1.0,
        shadowColor: rgba(15, 23, 42, 0.05),
        shadowOffset: CGSize(width: 0, height: 4),
        shadowBlur: 14
    )
    drawRoundedRect(
        ctx: ctx,
        rect: helperCard.insetBy(dx: 1, dy: 1),
        radius: 19,
        stroke: rgba(255, 255, 255, 0.86),
        lineWidth: 1.0
    )

    // Subtle vertical divider separating icon slot from guidance text
    ctx.setFillColor(rgba(148, 163, 184, 0.22))
    ctx.fill(CGRect(x: 262, y: 310, width: 1, height: 82))

    // Guidance copy on the right half of helperCard (x: 282..546)
    drawText(
        "安装说明与常见问题",
        at: CGPoint(x: 282, y: 312),
        font: NSFont.systemFont(ofSize: 13.5, weight: .semibold),
        color: nsColor(15, 23, 42, 0.92),
        width: 260
    )
    drawText(
        "双击左侧「安装说明.txt」查看详细步骤",
        at: CGPoint(x: 282, y: 336),
        font: NSFont.systemFont(ofSize: 11.5, weight: .regular),
        color: nsColor(71, 85, 105, 0.94),
        width: 260
    )
    drawText(
        "Universal 通用包 · Apple Silicon & Intel",
        at: CGPoint(x: 282, y: 358),
        font: NSFont.systemFont(ofSize: 11, weight: .medium),
        color: nsColor(100, 116, 139, 0.92),
        width: 260
    )

    // Crisp pill badge for system requirement
    let badgeRect = CGRect(x: 282, y: 380, width: 88, height: 20)
    drawRoundedRect(
        ctx: ctx,
        rect: badgeRect,
        radius: 10,
        fill: rgba(99, 102, 241, 0.11),
        stroke: rgba(99, 102, 241, 0.22),
        lineWidth: 0.8
    )
    drawText(
        "macOS 13.0+",
        at: CGPoint(x: 282, y: 383),
        font: NSFont.monospacedSystemFont(ofSize: 10, weight: .semibold),
        color: nsColor(79, 70, 229, 0.92),
        align: .center,
        width: 88
    )

    NSGraphicsContext.restoreGraphicsState()

    guard let pngData = rep.representation(using: .png, properties: [:]) else {
        fputs("Failed to encode PNG\n", stderr)
        exit(1)
    }
    do {
        try pngData.write(to: URL(fileURLWithPath: path))
        print("Rendered \(pxW)x\(pxH) -> \(path)")
    } catch {
        fputs("Failed to write \(path): \(error)\n", stderr)
        exit(1)
    }
}

render(scale: 1.0, to: out1x)
render(scale: 2.0, to: out2x)
