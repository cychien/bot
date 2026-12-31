import SwiftUI

/// Where the owner types. The system's own text view, for what SwiftUI's lacks: files from the clipboard, the caret, keys
/// that act on the suggestions, and names that stand out while a message is written.
struct ComposerTextView {
    enum Key { case up, down, tab, enter, escape }

    @Binding var text: String
    /// Counted in UTF-16 units; nil while more than a caret is selected.
    @Binding var caret: Int?
    @Binding var isFocused: Bool
    /// Parts drawn as names.
    var marks: [Range<Int>] = []
    var isEnabled = true
    var lines = 8
    @Binding var isUnderFiles: Bool
    /// Whether a key did something, so that it writes nothing.
    var onKey: (Key) -> Bool
    var onFiles: (_ files: [URL], _ lostSome: Bool) -> Void
    /// Pasted text that needs a file of its own.
    var onLongText: (String) -> Bool

    static let font = PlatformFont.composer
    static let bold = PlatformFont.composer.semibold
}

#if os(iOS)

extension UIFont {
    static var composer: UIFont { .preferredFont(forTextStyle: .body) }
    var semibold: UIFont { UIFont(descriptor: fontDescriptor.addingAttributes([.traits: [UIFontDescriptor.TraitKey.weight: UIFont.Weight.semibold]]), size: pointSize) }
}

extension ComposerTextView: UIViewRepresentable {
    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> TextView {
        let view = TextView()
        view.delegate = context.coordinator
        view.coordinator = context.coordinator
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.font = Self.font
        view.textColor = UIColor(Color.ink)
        view.tintColor = UIColor(Color.ink)
        view.adjustsFontForContentSizeCategory = true
        view.isScrollEnabled = false
        view.accessibilityLabel = "Message"
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return view
    }

    func updateUIView(_ view: TextView, context: Context) {
        let coordinator = context.coordinator
        coordinator.parent = self
        view.isEditable = isEnabled
        // What an input method composes is the view's own, until the words change from outside, as when they were sent.
        if view.markedTextRange != nil, text != coordinator.told {
            view.delegate = nil
            view.unmarkText()
            view.delegate = coordinator
        }
        if view.markedTextRange == nil {
            if view.text != text {
                view.text = text
                view.selectedRange = NSRange(location: caret ?? text.utf16.count, length: 0)
                view.invalidateIntrinsicContentSize()
            } else if let caret, view.selectedRange != NSRange(location: caret, length: 0), coordinator.said != caret {
                view.selectedRange = NSRange(location: caret, length: 0)
            }
            coordinator.style(view)
        }
        if isFocused != view.isFirstResponder, coordinator.wasFocused != isFocused {
            coordinator.wasFocused = isFocused
            Task { @MainActor in _ = isFocused ? view.becomeFirstResponder() : view.resignFirstResponder() }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView view: TextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0, width.isFinite else { return nil }
        let needed = view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        let most = Self.font.lineHeight * CGFloat(lines)
        if view.isScrollEnabled != (needed > most) { view.isScrollEnabled = needed > most }
        return CGSize(width: width, height: min(needed, most))
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ComposerTextView
        var said: Int?
        var wasFocused: Bool?
        private(set) var told = ""

        init(_ parent: ComposerTextView) { self.parent = parent }

        func tell(_ text: String) {
            told = text
            parent.text = text
        }

        func style(_ view: UITextView) {
            let all = NSRange(location: 0, length: view.textStorage.length)
            let storage = view.textStorage
            storage.beginEditing()
            storage.setAttributes([.font: ComposerTextView.font, .foregroundColor: UIColor(Color.ink)], range: all)
            for mark in parent.marks where mark.upperBound <= all.length { storage.addAttribute(.font, value: ComposerTextView.bold, range: NSRange(mark)) }
            storage.endEditing()
            view.typingAttributes = [.font: ComposerTextView.font, .foregroundColor: UIColor(Color.ink)]
        }

        func textViewDidChange(_ view: UITextView) { tell(view.text) }

        func textViewDidChangeSelection(_ view: UITextView) {
            let range = view.selectedRange
            said = range.length == 0 ? range.location : nil
            if parent.caret != said { parent.caret = said }
        }

        func textViewDidBeginEditing(_ view: UITextView) { focus(true) }
        func textViewDidEndEditing(_ view: UITextView) { focus(false) }

        private func focus(_ isFocused: Bool) {
            wasFocused = isFocused
            if parent.isFocused != isFocused { parent.isFocused = isFocused }
        }

        func textView(_ view: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            !(text.utf16.count > 10_000 && parent.onLongText(text))
        }
    }

    final class TextView: UITextView {
        weak var coordinator: Coordinator?

        /// Takes the word that an input method offers first, as the system does when the keyboard goes.
        @objc func finishComposing() {
            guard markedTextRange != nil else { return }
            // The keyboard stays when another field takes it in between.
            let relay = UITextField()
            addSubview(relay)
            relay.becomeFirstResponder()
            becomeFirstResponder()
            relay.removeFromSuperview()
        }

        override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
            if action == #selector(paste(_:)), isEditable, UIPasteboard.general.itemProviders.contains(where: \.isFile) { return true }
            return super.canPerformAction(action, withSender: sender)
        }

        override func paste(_ sender: Any?) {
            let providers = UIPasteboard.general.itemProviders.filter(\.isFile)
            guard !providers.isEmpty else { return super.paste(sender) }
            Task { [weak self] in
                let files = await PickedFiles.files(of: providers)
                self?.coordinator?.parent.onFiles(files, files.count < providers.count)
            }
        }

        /// Only a keyboard with keys of its own sends with Return; the one on screen begins a new line.
        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            guard markedTextRange == nil, let pressed = presses.first?.key, let key = key(pressed), coordinator?.parent.onKey(key) == true else { return super.pressesBegan(presses, with: event) }
        }

        private func key(_ pressed: UIKey) -> Key? {
            switch pressed.keyCode {
            case .keyboardUpArrow: .up
            case .keyboardDownArrow: .down
            case .keyboardTab: .tab
            case .keyboardEscape: .escape
            case .keyboardReturnOrEnter, .keypadEnter: pressed.modifierFlags.isDisjoint(with: [.shift, .alternate]) ? .enter : nil
            default: nil
            }
        }
    }
}
#else

extension NSFont {
    static var composer: NSFont { .systemFont(ofSize: Font.chatSize) }
    var semibold: NSFont { .systemFont(ofSize: pointSize, weight: .semibold) }
}

extension ComposerTextView: NSViewRepresentable {
    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        let view = TextView(frame: .zero)
        view.delegate = context.coordinator
        view.coordinator = context.coordinator
        view.drawsBackground = false
        view.isRichText = false
        view.allowsUndo = true
        view.font = Self.font
        view.textColor = NSColor(Color.ink)
        view.insertionPointColor = NSColor(Color.ink)
        view.textContainerInset = .zero
        view.textContainer?.lineFragmentPadding = 0
        view.textContainer?.widthTracksTextView = true
        view.isVerticallyResizable = true
        view.autoresizingMask = [.width]
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.setAccessibilityLabel("Message")
        view.registerForDraggedTypes([.fileURL])
        scroll.documentView = view
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let view = scroll.documentView as? TextView else { return }
        let coordinator = context.coordinator
        coordinator.parent = self
        view.isEditable = isEnabled
        if view.hasMarkedText(), text != coordinator.told {
            view.inputContext?.discardMarkedText()
            view.delegate = nil
            view.unmarkText()
            view.delegate = coordinator
        }
        if !view.hasMarkedText() {
            if view.string != text {
                view.string = text
                view.setSelectedRange(NSRange(location: caret ?? text.utf16.count, length: 0))
            } else if let caret, view.selectedRange() != NSRange(location: caret, length: 0), coordinator.said != caret {
                view.setSelectedRange(NSRange(location: caret, length: 0))
            }
            coordinator.style(view)
        }
        if coordinator.wasFocused != isFocused {
            coordinator.wasFocused = isFocused
            Task { @MainActor in
                guard let window = view.window else { return }
                if isFocused { window.makeFirstResponder(view) } else if window.firstResponder === view { window.makeFirstResponder(nil) }
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView scroll: NSScrollView, context: Context) -> CGSize? {
        guard let view = scroll.documentView as? NSTextView, let width = proposal.width, width > 0, width.isFinite else { return nil }
        let line = NSLayoutManager().defaultLineHeight(for: Self.font)
        let needed = NSAttributedString(string: view.string.isEmpty || view.string.hasSuffix("\n") ? view.string + " " : view.string, attributes: [.font: Self.font])
            .boundingRect(with: CGSize(width: width, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading]).height
        return CGSize(width: width, height: min(max(line, ceil(needed)), line * CGFloat(lines)))
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: ComposerTextView
        var said: Int?
        var wasFocused: Bool?
        private(set) var told = ""

        init(_ parent: ComposerTextView) { self.parent = parent }

        func tell(_ text: String) {
            told = text
            parent.text = text
        }

        func style(_ view: NSTextView) {
            guard let storage = view.textStorage else { return }
            let all = NSRange(location: 0, length: storage.length)
            storage.beginEditing()
            storage.setAttributes([.font: ComposerTextView.font, .foregroundColor: NSColor(Color.ink)], range: all)
            for mark in parent.marks where mark.upperBound <= all.length { storage.addAttribute(.font, value: ComposerTextView.bold, range: NSRange(mark)) }
            storage.endEditing()
            view.typingAttributes = [.font: ComposerTextView.font, .foregroundColor: NSColor(Color.ink)]
        }

        func textDidChange(_ notification: Notification) {
            if let view = notification.object as? NSTextView { tell(view.string) }
        }

        func textViewDidChangeSelection(_ notification: Notification) {
            guard let range = (notification.object as? NSTextView)?.selectedRange() else { return }
            said = range.length == 0 ? range.location : nil
            if parent.caret != said { parent.caret = said }
        }

        func textView(_ view: NSTextView, doCommandBy selector: Selector) -> Bool {
            switch selector {
            case #selector(NSResponder.moveUp(_:)): parent.onKey(.up)
            case #selector(NSResponder.moveDown(_:)): parent.onKey(.down)
            case #selector(NSResponder.insertTab(_:)): parent.onKey(.tab)
            case #selector(NSResponder.cancelOperation(_:)): parent.onKey(.escape)
            case #selector(NSResponder.insertNewline(_:)):
                NSApp.currentEvent?.modifierFlags.isDisjoint(with: [.shift, .option]) == true ? parent.onKey(.enter) : { view.insertNewlineIgnoringFieldEditor(nil); return true }()
            default: false
            }
        }
    }

    final class TextView: NSTextView {
        weak var coordinator: Coordinator?

        override func becomeFirstResponder() -> Bool {
            let became = super.becomeFirstResponder()
            if became { focus(true) }
            return became
        }

        override func resignFirstResponder() -> Bool {
            let resigned = super.resignFirstResponder()
            if resigned { focus(false) }
            return resigned
        }

        private func focus(_ isFocused: Bool) {
            coordinator?.wasFocused = isFocused
            Task { @MainActor [coordinator] in if coordinator?.parent.isFocused != isFocused { coordinator?.parent.isFocused = isFocused } }
        }

        /// The system tells of no change while an input method composes.
        override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
            super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
            coordinator?.tell(self.string)
        }

        override func paste(_ sender: Any?) {
            if take(.general) { return }
            if let text = NSPasteboard.general.string(forType: .string), text.utf16.count > 10_000, coordinator?.parent.onLongText(text) == true { return }
            pasteAsPlainText(sender)
        }

        // The chat around takes files too, but the system asks the innermost view only.
        override func draggingEntered(_ dragged: any NSDraggingInfo) -> NSDragOperation {
            guard isEditable, hasFiles(dragged) else { return super.draggingEntered(dragged) }
            coordinator?.parent.isUnderFiles = true
            return .copy
        }

        override func draggingUpdated(_ dragged: any NSDraggingInfo) -> NSDragOperation { isEditable && hasFiles(dragged) ? .copy : super.draggingUpdated(dragged) }

        override func draggingExited(_ dragged: (any NSDraggingInfo)?) {
            coordinator?.parent.isUnderFiles = false
            super.draggingExited(dragged)
        }

        override func prepareForDragOperation(_ dragged: any NSDraggingInfo) -> Bool { hasFiles(dragged) || super.prepareForDragOperation(dragged) }

        override func performDragOperation(_ dragged: any NSDraggingInfo) -> Bool {
            coordinator?.parent.isUnderFiles = false
            return take(dragged.draggingPasteboard) || super.performDragOperation(dragged)
        }

        override func concludeDragOperation(_ dragged: (any NSDraggingInfo)?) {
            if dragged.map(hasFiles) != true { super.concludeDragOperation(dragged) }
        }

        private func hasFiles(_ dragged: any NSDraggingInfo) -> Bool { dragged.draggingPasteboard.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) }

        private func take(_ board: NSPasteboard) -> Bool {
            if let files = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !files.isEmpty {
                Task { [weak self] in
                    let copies = await PickedFiles.copies(of: files)
                    self?.coordinator?.parent.onFiles(copies, copies.count < files.count)
                }
                return true
            }
            guard board.string(forType: .string) == nil, let image = NSImage(pasteboard: board), let file = PickedFiles.png(image) else { return false }
            coordinator?.parent.onFiles([file], false)
            return true
        }
    }
}
#endif
