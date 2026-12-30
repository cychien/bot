#if os(iOS)
import BuckyKit
import SwiftUI

/// What the owner types on a bot's screen. It is seen only while an input method puts words together.
final class ScreenKeys: UITextView, UITextViewDelegate {
    private static let height = 44.0

    private let screen: RemoteScreen
    private let onFocus: (Bool) -> Void
    private var held: [UIPress: [UInt32]] = [:]

    init(screen: RemoteScreen, onFocus: @escaping (Bool) -> Void) {
        (self.screen, self.onFocus) = (screen, onFocus)
        super.init(frame: .zero, textContainer: nil)
        delegate = self
        font = .preferredFont(forTextStyle: .body)
        layer.cornerRadius = Self.height / 2
        textContainerInset = UIEdgeInsets(top: 11, left: 14, bottom: 11, right: 14)
        isScrollEnabled = false
        show(false)
        isUserInteractionEnabled = false
        autocapitalizationType = .none
        autocorrectionType = .no
        spellCheckingType = .no
        smartQuotesType = .no
        smartDashesType = .no
        smartInsertDeleteType = .no
        inlinePredictionType = .no
        // A code that comes by message is one tap away.
        textContentType = .oneTimeCode
        inputAssistantItem.leadingBarButtonGroups = []
        inputAssistantItem.trailingBarButtonGroups = []
        accessibilityLabel = "Type on the screen"
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func lie(in bounds: CGRect, above covered: Double) {
        frame = CGRect(x: 12, y: bounds.height - covered - Self.height - 8, width: max(0, bounds.width - 24), height: Self.height)
    }

    /// Clear rather than hidden, which would also hide it from VoiceOver.
    private func show(_ isSeen: Bool) {
        backgroundColor = isSeen ? UIColor(Color.raised) : .clear
        textColor = isSeen ? UIColor(Color.ink) : .clear
        tintColor = isSeen ? UIColor(Color.ink) : .clear
    }

    /// Undoing would bring back what was typed, and send it again.
    override var undoManager: UndoManager? { nil }

    // The delete key works, and repeats, though nothing is here to delete.

    override var hasText: Bool { true }

    override func deleteBackward() {
        if markedTextRange == nil, text.isEmpty { screen.press(Keysym.backspace) } else { super.deleteBackward() }
    }

    func textViewDidChange(_ textView: UITextView) {
        let isComposing = markedTextRange != nil
        show(isComposing)
        guard !isComposing, !text.isEmpty else { return }
        let typed = text ?? ""
        text = ""
        screen.type(typed)
    }

    func textViewDidBeginEditing(_ textView: UITextView) { onFocus(true) }

    func textViewDidEndEditing(_ textView: UITextView) {
        text = ""
        show(false)
        letGo()
        onFocus(false)
    }

    // A keyboard of its own: what writes nothing, and shortcuts.

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var others = presses
        for press in presses {
            guard markedTextRange == nil, let key = press.key else { continue }
            let usage = key.keyCode.rawValue
            guard let keys = Keysym.held(usage: usage, characters: KeyPlace.latin(key.charactersIgnoringModifiers, usage: usage), with: KeyModifiers(key.modifierFlags)) else { continue }
            others.remove(press)
            held[press] = keys
            for key in keys { screen.press(key, isDown: true) }
        }
        if !others.isEmpty { super.pressesBegan(others, with: event) }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) { release(presses) { super.pressesEnded($0, with: event) } }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) { release(presses) { super.pressesCancelled($0, with: event) } }

    private func release(_ presses: Set<UIPress>, others: (Set<UIPress>) -> Void) {
        var rest = presses
        for press in presses {
            guard let keys = held.removeValue(forKey: press) else { continue }
            rest.remove(press)
            for key in keys.reversed() { screen.press(key, isDown: false) }
        }
        if !rest.isEmpty { others(rest) }
    }

    /// Keys still held would repeat there for ever.
    private func letGo() {
        for key in held.values.flatMap({ $0.reversed() }) { screen.press(key, isDown: false) }
        held = [:]
    }
}

private extension KeyModifiers {
    init(_ flags: UIKeyModifierFlags) {
        self = []
        if flags.contains(.shift) { insert(.shift) }
        if flags.contains(.alternate) { insert(.option) }
        if flags.contains(.control) { insert(.control) }
        if flags.contains(.command) { insert(.command) }
    }
}
#endif
