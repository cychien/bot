#if os(macOS)
import AVFoundation
import BuckyKit
import SwiftUI

/// The bot's screen under this Mac's mouse and keyboard.
struct ScreenCanvas: NSViewRepresentable {
    let screen: RemoteScreen
    /// The owner has the screen, not the bot.
    let isControlled: Bool
    @Binding var isTyping: Bool
    let onRoom: (CGSize) -> Void

    func makeNSView(context: Context) -> MouseCanvas { MouseCanvas(screen: screen) }

    func updateNSView(_ canvas: MouseCanvas, context: Context) {
        canvas.onRoom = onRoom
        canvas.pixels = screen.pixels
        canvas.isControlled = isControlled
    }
}

final class MouseCanvas: NSView {
    var onRoom: (CGSize) -> Void = { _ in }
    var pixels: CGSize = .zero { didSet { if pixels != oldValue { place.pixels = pixels; needsLayout = true } } }
    var isControlled = false {
        didSet {
            guard isControlled != oldValue else { return }
            if isControlled { window?.makeFirstResponder(self) } else { letGo() }
        }
    }

    /// How far a wheel without fine steps scrolls at each.
    private static let line = 16.0
    /// Shortcuts that belong to this Mac, wherever the pointer is.
    private static let ownShortcuts: Set<String> = ["q", "w", "m", "h", ",", "`"]
    /// The keys that write nothing, by their number on a Mac and in USB's usage table.
    private static let usages: [UInt16: Int] = [
        53: 0x29, 48: 0x2B, 36: 0x28, 76: 0x58, 51: 0x2A, 115: 0x4A, 116: 0x4B, 117: 0x4C, 119: 0x4D, 121: 0x4E, 124: 0x4F, 123: 0x50, 125: 0x51, 126: 0x52,
        122: 0x3A, 120: 0x3B, 99: 0x3C, 118: 0x3D, 96: 0x3E, 97: 0x3F, 98: 0x40, 100: 0x41, 101: 0x42, 109: 0x43, 103: 0x44, 111: 0x45,
    ]

    private let screen: RemoteScreen
    private let picture = AVSampleBufferDisplayLayer()
    private let words = ComposedWords()
    private var place = ScreenPlace()
    private var held: [UInt16: [UInt32]] = [:]
    private var buttons: [Int: (button: UInt8, modifiers: [UInt32])] = [:]
    private var pressedAt = CGPoint.zero
    /// What an input method puts together, before it is typed.
    private var composing: String? { didSet { words.show(composing, near: pressedAt, in: bounds) } }

    init(screen: RemoteScreen) {
        self.screen = screen
        super.init(frame: .zero)
        wantsLayer = true
        layer?.masksToBounds = true
        picture.videoGravity = .resizeAspect
        layer?.addSublayer(picture)
        addSubview(words)
        if let last = screen.picture { picture.show(last) }
        screen.onPicture = { [weak picture] in picture?.show($0) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .activeInKeyWindow, .inVisibleRect], owner: self))
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        setAccessibilityLabel("The bot’s screen")
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { isControlled }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        NotificationCenter.default.removeObserver(self, name: NSWindow.didResignKeyNotification, object: nil)
        guard let window else { return }
        NotificationCenter.default.addObserver(self, selector: #selector(left), name: NSWindow.didResignKeyNotification, object: window)
        if isControlled { window.makeFirstResponder(self) }
    }

    @objc private func left() { letGo() }

    override func resignFirstResponder() -> Bool {
        letGo()
        return super.resignFirstResponder()
    }

    override func layout() {
        super.layout()
        if place.box != bounds.size {
            place.box = bounds.size
            onRoom(bounds.size)
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let fitted = place.fitted
        // A layer counts from below, and this view from above.
        picture.frame = CGRect(x: fitted.minX, y: layer?.isGeometryFlipped == true ? fitted.minY : bounds.height - fitted.maxY, width: fitted.width, height: fitted.height)
        CATransaction.commit()
    }

    /// Keys and buttons still held would repeat there for ever.
    private func letGo() {
        for key in held.values.flatMap({ $0.reversed() }) { screen.press(key, isDown: false) }
        held = [:]
        for number in buttons.keys { release(number, at: pressedAt) }
        inputContext?.discardMarkedText()
        composing = nil
    }

    // The mouse.

    private func point(_ event: NSEvent) -> CGPoint { convert(event.locationInWindow, from: nil) }

    private func act(_ moves: [ScreenMove]) { if isControlled { screen.act(place.inPixels(moves)) } }

    private func press(_ event: NSEvent, _ button: UInt8) {
        window?.makeFirstResponder(self)
        guard isControlled else { return }
        if composing != nil { unmarkText() }
        pressedAt = point(event)
        let modifiers = Keysym.held(with: KeyModifiers(event.modifierFlags).subtracting(button == 4 ? .control : []))
        for key in modifiers { screen.press(key, isDown: true) }
        buttons[event.buttonNumber] = (button, modifiers)
        screen.hold(button, isDown: true, at: place.pixel(under: pressedAt))
    }

    private func release(_ number: Int, at place: CGPoint) {
        guard let pressed = buttons.removeValue(forKey: number) else { return }
        screen.hold(pressed.button, isDown: false, at: self.place.pixel(under: place))
        for key in pressed.modifiers.reversed() { screen.press(key, isDown: false) }
    }

    override func mouseDown(with event: NSEvent) { press(event, event.modifierFlags.contains(.control) ? 4 : 1) }
    override func rightMouseDown(with event: NSEvent) { press(event, 4) }
    override func mouseUp(with event: NSEvent) { release(event.buttonNumber, at: point(event)) }
    override func rightMouseUp(with event: NSEvent) { release(event.buttonNumber, at: point(event)) }
    override func mouseMoved(with event: NSEvent) { act([.move(point(event))]) }
    override func mouseDragged(with event: NSEvent) { act([.move(point(event))]) }
    override func rightMouseDragged(with event: NSEvent) { act([.move(point(event))]) }

    override func scrollWheel(with event: NSEvent) {
        act([.wheel(at: point(event), by: -event.scrollingDeltaY * (event.hasPreciseScrollingDeltas ? 1 : Self.line))])
    }

    // The keyboard.

    private func keys(for event: NSEvent) -> [UInt32]? {
        Keysym.held(usage: Self.usages[event.keyCode] ?? 0, characters: event.latin, with: KeyModifiers(event.modifierFlags))
    }

    override func keyDown(with event: NSEvent) {
        guard isControlled else { return super.keyDown(with: event) }
        if composing == nil, let keys = keys(for: event) {
            if held[event.keyCode] == nil { for key in keys { screen.press(key, isDown: true) } } else if let last = keys.last { screen.press(last, isDown: true) }
            held[event.keyCode] = keys
        } else {
            interpretKeyEvents([event])
        }
    }

    override func keyUp(with event: NSEvent) {
        for key in held.removeValue(forKey: event.keyCode)?.reversed() ?? [] { screen.press(key, isDown: false) }
    }

    /// A Mac tells of no release while Command is down, so a shortcut is pressed and let go of at once.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let letter = event.latin.lowercased()
        guard isControlled, window?.firstResponder === self, event.modifierFlags.contains(.command), !Self.ownShortcuts.contains(letter) else { return super.performKeyEquivalent(with: event) }
        if composing != nil { unmarkText() }
        if letter == "v" {
            if let text = NSPasteboard.general.string(forType: .string) { screen.type(text) }
            return true
        }
        guard let keys = keys(for: event) else { return super.performKeyEquivalent(with: event) }
        for key in keys { screen.press(key, isDown: true) }
        for key in keys.reversed() { screen.press(key, isDown: false) }
        return true
    }
}

/// What an input method makes of the keys.
extension MouseCanvas: @preconcurrency NSTextInputClient {
    private func plain(_ words: Any) -> String { (words as? NSAttributedString)?.string ?? words as? String ?? "" }

    func insertText(_ string: Any, replacementRange: NSRange) {
        composing = nil
        screen.type(plain(string))
    }

    func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) { composing = plain(string).nonEmpty }

    func unmarkText() {
        inputContext?.discardMarkedText()
        if let composing { screen.type(composing) }
        composing = nil
    }

    func hasMarkedText() -> Bool { composing != nil }
    func markedRange() -> NSRange { composing.map { NSRange(location: 0, length: $0.utf16.count) } ?? NSRange(location: NSNotFound, length: 0) }
    func selectedRange() -> NSRange { NSRange(location: composing?.utf16.count ?? 0, length: 0) }
    func attributedSubstring(forProposedRange range: NSRange, actualRange: NSRangePointer?) -> NSAttributedString? { nil }
    func validAttributesForMarkedText() -> [NSAttributedString.Key] { [] }
    func characterIndex(for point: NSPoint) -> Int { 0 }

    /// Where the candidates show: under the words.
    func firstRect(forCharacterRange range: NSRange, actualRange: NSRangePointer?) -> NSRect {
        let at = composing == nil ? CGRect(origin: pressedAt, size: CGSize(width: 1, height: 20)) : words.frame
        return window?.convertToScreen(convert(at, to: nil)) ?? .zero
    }

    /// Keys that write nothing go to the screen before they get here.
    override func doCommand(by selector: Selector) {}
}

/// The words that an input method puts together, where the owner last clicked.
private final class ComposedWords: NSVisualEffectView {
    private let label = NSTextField(labelWithString: "")

    init() {
        super.init(frame: .zero)
        (material, blendingMode, state) = (.popover, .withinWindow, .active)
        wantsLayer = true
        layer?.cornerRadius = 7
        isHidden = true
        label.font = .systemFont(ofSize: 15)
        addSubview(label)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func show(_ text: String?, near point: CGPoint, in bounds: CGRect) {
        isHidden = text == nil
        guard let text else { return }
        label.attributedStringValue = NSAttributedString(string: text, attributes: [.underlineStyle: NSUnderlineStyle.single.rawValue, .font: NSFont.systemFont(ofSize: 15), .foregroundColor: NSColor(Color.ink)])
        label.sizeToFit()
        let size = CGSize(width: label.frame.width + 16, height: label.frame.height + 10)
        label.setFrameOrigin(CGPoint(x: 8, y: 5))
        frame = CGRect(origin: CGPoint(x: max(0, min(point.x, bounds.width - size.width)), y: max(0, min(point.y + 4, bounds.height - size.height))), size: size)
    }
}

private extension KeyModifiers {
    init(_ flags: NSEvent.ModifierFlags) {
        self = []
        if flags.contains(.shift) { insert(.shift) }
        if flags.contains(.option) { insert(.option) }
        if flags.contains(.control) { insert(.control) }
        if flags.contains(.command) { insert(.command) }
    }
}
#endif
