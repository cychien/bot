import BuckyKit
import SwiftTerm
import SwiftUI

/// What the terminal's program draws, and where the owner types to it.
struct TerminalCanvas {
    let terminal: RemoteTerminal
    #if os(iOS)
    let typing: TerminalTyping
    #endif

    #if os(iOS)
    static let fontSize = 13.0
    #else
    static let fontSize = 12.5
    #endif
    static var font: PlatformFont { .monospacedSystemFont(ofSize: fontSize, weight: .regular) }

    /// About what fits, for a terminal that opens before it can be measured.
    static func size(filling room: CGSize) -> RemoteTerminal.Size {
        RemoteTerminal.Size(columns: Int(room.width / (0.62 * fontSize)), rows: Int(room.height / (1.2 * fontSize)))
    }

    func makeCoordinator() -> TerminalLine { TerminalLine(terminal: terminal) }

    fileprivate func make(_ line: TerminalLine) -> TerminalSurface {
        let view = TerminalSurface(frame: CGRect(x: 0, y: 0, width: 400, height: 300), font: Self.font, options: TerminalOptions(scrollback: 5000))
        view.nativeBackgroundColor = PlatformColor(hex: 0x1C1C1C)
        view.nativeForegroundColor = PlatformColor(hex: 0xF4F4F4)
        view.caretColor = PlatformColor(hex: 0xF4F4F4)
        view.selectedTextBackgroundColor = PlatformColor(hex: 0x525252)
        view.selectedTextForegroundColor = PlatformColor(hex: 0xF4F4F4)
        view.terminalDelegate = line
        terminal.onBytes = { [weak view] in view?.feed(byteArray: $0[...]) }
        return view
    }

    fileprivate func update(_ view: TerminalSurface) { view.isLive = terminal.state == .live }
}

/// Carries what the terminal says to the bot's computer.
final class TerminalLine: NSObject, TerminalViewDelegate {
    private let terminal: RemoteTerminal

    init(terminal: RemoteTerminal) { self.terminal = terminal }

    func send(source: TerminalView, data: ArraySlice<UInt8>) { terminal.send(data) }

    func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) { terminal.fit(RemoteTerminal.Size(columns: newCols, rows: newRows)) }

    func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
        guard let url = URL(string: link), ["http", "https"].contains(url.scheme?.lowercased()) else { return }
        #if os(iOS)
        UIApplication.shared.open(url)
        #else
        NSWorkspace.shared.open(url)
        #endif
    }

    func clipboardCopy(source: TerminalView, content: Data) {
        guard let text = String(data: content, encoding: .utf8) else { return }
        #if os(iOS)
        UIPasteboard.general.string = text
        #else
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #endif
    }

    func setTerminalTitle(source: TerminalView, title: String) {}
    func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
    func scrolled(source: TerminalView, position: Double) {}
    func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
}

#if os(iOS)
/// The terminal that the keyboard writes to, while it does.
@Observable final class TerminalTyping {
    fileprivate(set) var surface: TerminalSurface?
}

extension TerminalCanvas: UIViewRepresentable {
    func makeUIView(context: Context) -> TerminalSurface {
        let surface = make(context.coordinator)
        surface.onFocus = { [weak surface, typing] in typing.surface = $0 ? surface : nil }
        return surface
    }
    func updateUIView(_ view: TerminalSurface, context: Context) { update(view) }
}

final class TerminalSurface: TerminalView {
    /// The keyboard comes up as soon as there is something to type to.
    var isLive = false { didSet { if isLive, !oldValue { _ = becomeFirstResponder() } } }
    fileprivate var onFocus: (Bool) -> Void = { _ in }
    let control = ControlKey()

    override init(frame: CGRect, font: UIFont?, options: TerminalOptions) {
        super.init(frame: frame, font: font, options: options)
        keyboardAppearance = traitCollection.userInterfaceIdiom == .phone ? .dark : .default
        inputAccessoryView = nil
        control.onChange = { [weak self] in self?.controlModifier = $0 }
        NotificationCenter.default.addObserver(self, selector: #selector(controlUsed), name: .terminalViewControlModifierReset, object: self)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    override func becomeFirstResponder() -> Bool {
        defer { onFocus(isFirstResponder) }
        return super.becomeFirstResponder()
    }

    override func resignFirstResponder() -> Bool {
        defer { onFocus(isFirstResponder) }
        return super.resignFirstResponder()
    }

    @objc private func controlUsed() { control.isHeld = false }

    /// SwiftTerm goes by what the key says, which is "ㄏ" for "c" while Zhuyin is on.
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var others = presses
        for press in presses {
            guard markedTextRange == nil, let key = press.key, key.modifierFlags.contains(.control), !KeyPlace.isLatin(key.charactersIgnoringModifiers) else { continue }
            others.remove(press)
            controlModifier = true
            insertText(KeyPlace.latin(key.charactersIgnoringModifiers, usage: key.keyCode.rawValue))
        }
        if !others.isEmpty { super.pressesBegan(others, with: event) }
    }

    func press(_ key: UInt32) {
        let isApplication = getTerminal().applicationCursor
        switch key {
        case Keysym.escape: send([0x1B])
        case Keysym.tab: send([0x09])
        case Keysym.up: send(isApplication ? EscapeSequences.moveUpApp : EscapeSequences.moveUpNormal)
        case Keysym.down: send(isApplication ? EscapeSequences.moveDownApp : EscapeSequences.moveDownNormal)
        case Keysym.left: send(isApplication ? EscapeSequences.moveLeftApp : EscapeSequences.moveLeftNormal)
        case Keysym.right: send(isApplication ? EscapeSequences.moveRightApp : EscapeSequences.moveRightNormal)
        default: break
        }
    }

    /// What is pasted is one thing, whatever lines it has, where the program asked for that.
    func type(_ text: String) {
        let text = text.replacing("\u{1B}", with: "").replacing("\r\n", with: "\r").replacing("\n", with: "\r")
        send(txt: getTerminal().bracketedPasteMode ? "\u{1B}[200~\(text)\u{1B}[201~" : text)
    }
}
#else
extension TerminalCanvas: NSViewRepresentable {
    func makeNSView(context: Context) -> TerminalSurface { make(context.coordinator) }
    func updateNSView(_ view: TerminalSurface, context: Context) { update(view) }
}

final class TerminalSurface: TerminalView {
    var isLive = false { didSet { if isLive, !oldValue { window?.makeFirstResponder(self) } } }

    /// SwiftTerm goes by what the key says, which is "ㄏ" for "c" while Zhuyin is on.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard window?.firstResponder === self, event.modifierFlags.contains(.control), !KeyPlace.isLatin(event.charactersIgnoringModifiers ?? ""),
              let pressed = NSEvent.keyEvent(
                  with: .keyDown, location: event.locationInWindow, modifierFlags: event.modifierFlags, timestamp: event.timestamp, windowNumber: event.windowNumber, context: nil,
                  characters: event.characters ?? "", charactersIgnoringModifiers: event.latin, isARepeat: event.isARepeat, keyCode: event.keyCode
              ) else { return super.performKeyEquivalent(with: event) }
        keyDown(with: pressed)
        return true
    }
}

extension NSEvent {
    /// What the key of a shortcut writes, whatever script is on.
    var latin: String { KeyPlace.latin(charactersIgnoringModifiers ?? "", macKey: keyCode) }
}
#endif
