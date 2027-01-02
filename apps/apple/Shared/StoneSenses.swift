import SwiftUI

/// Tells a stone of the pointer, of fingers and of what is written near it. It reads them off the window, so a stone
/// takes no touch from what it lies on, such as a chat that scrolls.
struct StoneSenses: PlatformViewRepresentable {
    let actor: StoneActor
    let canBePoked: Bool

    #if os(macOS)
    func makeNSView(context: Context) -> Senses { Senses(actor: actor) }
    func updateNSView(_ view: Senses, context: Context) { view.canBePoked = canBePoked }
    static func dismantleNSView(_ view: Senses, coordinator: ()) { view.end() }
    #else
    func makeUIView(context: Context) -> Senses { Senses(actor: actor) }
    func updateUIView(_ view: Senses, context: Context) { view.canBePoked = canBePoked }
    static func dismantleUIView(_ view: Senses, coordinator: ()) { view.end() }
    #endif
}

private enum Sense {
    /// How far away the pointer still draws its eyes.
    static let noticesWithin = 460.0
    static let writingLasts = 2.6
    /// How far a finger may move and still poke.
    static let slack = 12.0
}

#if os(macOS)
final class Senses: NSView {
    private let actor: StoneActor
    var canBePoked = true
    private var monitor: Any?
    private var watching: [any NSObjectProtocol] = []

    init(actor: StoneActor) {
        self.actor = actor
        super.init(frame: .zero)
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDragged]) { [weak self] event in
            self?.take(event)
            return event
        }
        for name in [NSText.didChangeNotification, NSTextView.didChangeSelectionNotification] {
            watching.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                let text = note.object as? NSTextView
                MainActor.assumeIsolated { self?.read(text) }
            })
        }
    }

    required init?(coder: NSCoder) { fatalError("not made from a nib") }

    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func end() {
        monitor.map(NSEvent.removeMonitor)
        watching.forEach(NotificationCenter.default.removeObserver)
        (monitor, watching) = (nil, [])
    }

    private func take(_ event: NSEvent) {
        guard let window, event.window === window else { return }
        let place = convert(event.locationInWindow, from: nil)
        let isOver = bounds.contains(place)
        switch event.type {
        case .leftMouseDown: if isOver, canBePoked { actor.press() }
        case .leftMouseUp: actor.release(isPoke: isOver)
        default:
            let from = CGVector(dx: place.x - bounds.midX, dy: place.y - bounds.midY)
            actor.pet(isOver)
            actor.watch(hypot(from.dx, from.dy) < Sense.noticesWithin ? from : nil)
        }
    }

    private func read(_ text: NSTextView?) {
        guard let text, let window, text.window === window, window.firstResponder === text else { return }
        let caret = text.firstRect(forCharacterRange: NSRange(location: text.selectedRange().upperBound, length: 0), actualRange: nil)
        let place = convert(window.convertFromScreen(caret), from: nil)
        actor.watch(CGVector(dx: place.midX - bounds.midX, dy: place.midY - bounds.midY), for: Sense.writingLasts)
    }
}
#else
final class Senses: UIView, UIGestureRecognizerDelegate {
    private let actor: StoneActor
    var canBePoked = true
    private var recognizers: [UIGestureRecognizer] = []
    private var watching: [any NSObjectProtocol] = []
    private var start = CGPoint.zero

    init(actor: StoneActor) {
        self.actor = actor
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        for name in [UITextView.textDidChangeNotification, UITextField.textDidChangeNotification, UITextView.textDidBeginEditingNotification, UITextField.textDidBeginEditingNotification] {
            watching.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                let text = note.object as? UIView
                MainActor.assumeIsolated { self?.read(text as? any UIView & UITextInput) }
            })
        }
    }

    required init?(coder: NSCoder) { fatalError("not made from a nib") }

    func end() {
        leave()
        watching.forEach(NotificationCenter.default.removeObserver)
        watching = []
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        leave()
        guard let window else { return }
        let touch = UILongPressGestureRecognizer(target: self, action: #selector(touched))
        touch.minimumPressDuration = 0
        touch.allowableMovement = .greatestFiniteMagnitude
        recognizers = [touch, UIHoverGestureRecognizer(target: self, action: #selector(hovered))]
        for recognizer in recognizers {
            recognizer.cancelsTouchesInView = false
            recognizer.delaysTouchesEnded = false
            recognizer.delegate = self
            window.addGestureRecognizer(recognizer)
        }
    }

    private func leave() {
        for recognizer in recognizers { recognizer.view?.removeGestureRecognizer(recognizer) }
        recognizers = []
    }

    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

    /// A sheet over the stone keeps its touches.
    override func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
        var top = window?.rootViewController
        while let next = top?.presentedViewController, !next.isBeingDismissed { top = next }
        return top.map { isDescendant(of: $0.view) } ?? false
    }

    private func vector(to place: CGPoint) -> CGVector { CGVector(dx: place.x - bounds.midX, dy: place.y - bounds.midY) }

    @objc private func touched(_ touch: UIGestureRecognizer) {
        let place = touch.location(in: self)
        switch touch.state {
        case .began:
            start = place
            actor.watch(vector(to: place))
            if canBePoked, bounds.insetBy(dx: -6, dy: -6).contains(place) { actor.press() }
        case .changed:
            actor.watch(vector(to: place))
            if hypot(place.x - start.x, place.y - start.y) > Sense.slack { actor.release(isPoke: false) }
        case .ended: actor.release(isPoke: true)
        default: actor.release(isPoke: false)
        }
    }

    @objc private func hovered(_ pointer: UIHoverGestureRecognizer) {
        let place = pointer.location(in: self)
        let isHere = pointer.state == .began || pointer.state == .changed
        actor.pet(isHere && bounds.contains(place))
        actor.watch(isHere && hypot(place.x - bounds.midX, place.y - bounds.midY) < Sense.noticesWithin ? vector(to: place) : nil)
    }

    private func read(_ text: (any UIView & UITextInput)?) {
        guard let text, text.window === window, text.isFirstResponder, let end = text.selectedTextRange?.end else { return }
        let caret = convert(text.caretRect(for: end), from: text)
        guard caret.origin.x.isFinite, caret.origin.y.isFinite else { return }
        actor.watch(vector(to: CGPoint(x: caret.midX, y: caret.midY)), for: Sense.writingLasts)
    }
}
#endif
