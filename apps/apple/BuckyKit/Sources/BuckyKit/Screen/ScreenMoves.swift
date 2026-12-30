import CoreGraphics
import Foundation

/// The size a bot's screen should have for the device that shows it (services/chat/src/wire.ts).
public struct ScreenSize: Hashable, Sendable {
    public var width, height, scale: Int

    public init(width: Int, height: Int, scale: Int) { (self.width, self.height, self.scale) = (width, height, scale) }

    /// What the bot's programs run at while nobody asks for another.
    public static let ofBot = ScreenSize(width: 1280, height: 800, scale: 1)

    private static let sides = 320.0...3840
    /// As many as a 15-inch laptop has. More take the bot's machine too long to draw and to send.
    private static let mostPixels = 2880.0 * 1800
    private static let dense = 1.5

    /// Fills `box` on a device this dense, and stays readable: a page still looks right in Chrome at 500 points, and a
    /// pointer expects a desktop.
    public init?(filling box: CGSize, isTouch: Bool, density: Double) {
        guard box.width >= 1, box.height >= 1 else { return nil }
        let scale = density >= Self.dense ? 2.0 : 1
        let tall = box.height / box.width
        let width = min(max(box.width, isTouch ? 500 : 1024), (Self.mostPixels / tall).squareRoot() / scale)
        func side(_ length: Double) -> Int { Int(min(Self.sides.upperBound / scale, max(Self.sides.lowerBound, (length + 0.5).rounded(.down)))) }
        self.init(width: side(width), height: side(width * tall), scale: Int(scale))
    }
}

/// How the screen lies in its box: `zoom` times as large, its corner moved by `corner`.
public struct ScreenZoom: Hashable, Sendable {
    public var zoom = 1.0
    public var corner = CGPoint.zero

    public static let whole = ScreenZoom()
    private static let most = 5.0

    public init(zoom: Double = 1, corner: CGPoint = .zero) { (self.zoom, self.corner) = (zoom, corner) }

    /// Once two fingers have moved: what lay between them stays there, and the screen still fills `box`.
    public func pinched(in box: CGSize, from was: (CGPoint, CGPoint), to now: (CGPoint, CGPoint)) -> ScreenZoom {
        func apart(_ pair: (CGPoint, CGPoint)) -> Double { max(1, hypot(pair.0.x - pair.1.x, pair.0.y - pair.1.y)) }
        func middle(_ pair: (CGPoint, CGPoint)) -> CGPoint { CGPoint(x: (pair.0.x + pair.1.x) / 2, y: (pair.0.y + pair.1.y) / 2) }
        let next = min(Self.most, max(1, zoom * apart(now) / apart(was)))
        let (from, to) = (middle(was), middle(now))
        func filling(_ corner: Double, _ side: Double) -> Double { min(0, max(side - side * next, corner)) }
        return ScreenZoom(zoom: next, corner: CGPoint(
            x: filling(to.x - (from.x - corner.x) * next / zoom, box.width),
            y: filling(to.y - (from.y - corner.y) * next / zoom, box.height)))
    }
}

/// What a finger comes to, for the pointer on the screen.
public enum ScreenMove: Hashable, Sendable {
    case move(CGPoint), down(CGPoint), up(CGPoint)
    case wheel(at: CGPoint, by: Double)
}

/// One finger: a tap clicks, moving up or down scrolls, and moving sideways drags, as sliders want. A finger that stays
/// put holds the button, to drag any way or to select.
public struct ScreenFinger: Sendable {
    private enum Mode { case waiting, scrolling, dragging }

    /// How long it stays before it holds what is under it.
    public static let toHold = Duration.milliseconds(400)
    /// How far it drifts and still taps.
    private static let drift = 10.0

    private let start: CGPoint
    private var last: CGPoint
    private var mode = Mode.waiting

    public init(at start: CGPoint) { (self.start, last) = (start, start) }

    public mutating func moved(to at: CGPoint) -> [ScreenMove] {
        let (dx, dy) = (at.x - start.x, at.y - start.y)
        var moves: [ScreenMove] = []
        if mode == .waiting {
            if hypot(dx, dy) < Self.drift { return [] }
            if abs(dy) > abs(dx) { mode = .scrolling } else { moves += grab() }
        }
        moves.append(mode == .scrolling ? .wheel(at: start, by: last.y - at.y) : .move(at))
        last = at
        return moves
    }

    /// It stayed put for `toHold`.
    public mutating func held() -> [ScreenMove] { mode == .waiting ? grab() : [] }

    public func lifted() -> [ScreenMove] {
        switch mode {
        case .scrolling: []
        case .dragging: [.up(last)]
        case .waiting: [.move(start), .down(start), .up(start)]
        }
    }

    /// Another finger came: it was no tap after all.
    public func left() -> [ScreenMove] { mode == .dragging ? [.up(last)] : [] }

    private mutating func grab() -> [ScreenMove] {
        mode = .dragging
        return [.move(start), .down(start)]
    }
}

/// What typed text takes: keys, or the text itself where no key stands for it or it is long.
public enum Typing: Hashable, Sendable {
    case keys([UInt32])
    case text(String)

    private static let mostKeys = 64

    public init(_ text: String) {
        let lines = text.replacing("\r\n", with: "\n").replacing("\r", with: "\n")
        if lines == "\n" { self = .keys([Keysym.enter]) } else if lines.utf8.count <= Self.mostKeys, lines.utf8.allSatisfy({ (0x20...0x7E).contains($0) }) {
            self = .keys(lines.utf8.map(UInt32.init))
        } else { self = .text(lines) }
    }
}

/// The numbers that X gives keys which write nothing.
public enum Keysym {
    public static let backspace: UInt32 = 0xFF08
    public static let tab: UInt32 = 0xFF09
    public static let enter: UInt32 = 0xFF0D
    public static let escape: UInt32 = 0xFF1B
    public static let home: UInt32 = 0xFF50
    public static let left: UInt32 = 0xFF51
    public static let up: UInt32 = 0xFF52
    public static let right: UInt32 = 0xFF53
    public static let down: UInt32 = 0xFF54
    public static let pageUp: UInt32 = 0xFF55
    public static let pageDown: UInt32 = 0xFF56
    public static let end: UInt32 = 0xFF57
    public static let delete: UInt32 = 0xFFFF
    public static let shift: UInt32 = 0xFFE1
    public static let control: UInt32 = 0xFFE3
    public static let option: UInt32 = 0xFFE9
    /// F1, and the others follow it.
    public static let f1: UInt32 = 0xFFBE
}

public struct KeyModifiers: OptionSet, Hashable, Sendable {
    public let rawValue: Int
    public init(rawValue: Int) { self.rawValue = rawValue }

    public static let shift = KeyModifiers(rawValue: 1)
    public static let option = KeyModifiers(rawValue: 2)
    public static let control = KeyModifiers(rawValue: 4)
    public static let command = KeyModifiers(rawValue: 8)
}

extension Keysym {
    /// By the number a keyboard gives them (USB's usage table), those that no input method has a say in.
    private static let byUsage: [Int: UInt32] = {
        var all = [0x28: enter, 0x58: enter, 0x29: escape, 0x2A: backspace, 0x2B: tab, 0x4A: home, 0x4B: pageUp, 0x4C: delete, 0x4D: end, 0x4E: pageDown, 0x4F: right, 0x50: left, 0x51: down, 0x52: up]
        for number in 0..<12 { all[0x3A + number] = f1 + UInt32(number) }
        return all
    }()

    /// What to hold down on the bot's screen for a key of a keyboard, in this order. Nil for one that writes text, which
    /// an input method has a say in, and for pasting, which takes this device's own clipboard. Command is Control there.
    public static func held(usage: Int, characters: String, with modifiers: KeyModifiers) -> [UInt32]? {
        let isShortcut = !modifiers.isDisjoint(with: [.command, .control])
        let letter = characters.lowercased().unicodeScalars.first.map(\.value).flatMap { (0x20...0x7E).contains($0) ? $0 : nil }
        if isShortcut, letter == 0x76, modifiers.contains(.command) { return nil }
        guard let key = byUsage[usage] ?? (isShortcut ? letter : nil) else { return nil }
        return held(with: modifiers) + [key]
    }

    public static func held(with modifiers: KeyModifiers) -> [UInt32] {
        var held: [UInt32] = []
        if !modifiers.isDisjoint(with: [.command, .control]) { held.append(control) }
        if modifiers.contains(.option) { held.append(option) }
        if modifiers.contains(.shift) { held.append(shift) }
        return held
    }
}
