import SwiftUI

/// Whether the owner is at the app: in front, and used within the last minute.
@Observable final class Presence {
    private static let staysFor = 60.0

    var isInFront = true { didSet { if isInFront { used() } } }
    private(set) var isHere = true

    @ObservationIgnored private var lastUse = Date.now
    @ObservationIgnored private var check: Task<Void, Never>?
    #if os(macOS)
    @ObservationIgnored private var monitor: Any?
    #endif

    init() {
        #if os(macOS)
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown, .scrollWheel, .mouseMoved]) { [weak self] event in
            self?.used()
            return event
        }
        #endif
        used()
    }

    func used() {
        lastUse = .now
        if !isHere { isHere = true }
        check = check ?? Task { [weak self] in
            while let self, !Task.isCancelled {
                let left = Self.staysFor - Date.now.timeIntervalSince(lastUse)
                if left <= 0 { break }
                try? await Task.sleep(for: .seconds(left))
            }
            self?.isHere = false
            self?.check = nil
        }
    }
}

extension View {
    /// Counts every touch on this view as the owner being here.
    func notesUse(_ presence: Presence) -> some View {
        #if os(iOS)
        background(TouchWatcher(onTouch: presence.used))
        #else
        self
        #endif
    }
}

#if os(iOS)
private struct TouchWatcher: UIViewRepresentable {
    let onTouch: () -> Void

    func makeUIView(context: Context) -> Watcher { Watcher(onTouch: onTouch) }
    func updateUIView(_ view: Watcher, context: Context) {}

    final class Watcher: UIView, UIGestureRecognizerDelegate {
        private let onTouch: () -> Void
        private var recognizer: UIGestureRecognizer?

        init(onTouch: @escaping () -> Void) {
            self.onTouch = onTouch
            super.init(frame: .zero)
            isUserInteractionEnabled = false
        }

        required init?(coder: NSCoder) { fatalError("not made from a nib") }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if let recognizer { recognizer.view?.removeGestureRecognizer(recognizer) }
            guard let window else { return }
            let recognizer = UILongPressGestureRecognizer(target: self, action: #selector(touched))
            recognizer.minimumPressDuration = 0
            recognizer.cancelsTouchesInView = false
            recognizer.delaysTouchesEnded = false
            recognizer.delegate = self
            window.addGestureRecognizer(recognizer)
            self.recognizer = recognizer
        }

        @objc private func touched(_ recognizer: UIGestureRecognizer) { if recognizer.state == .began { onTouch() } }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
    }
}
#endif
