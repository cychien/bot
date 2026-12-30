import SwiftUI

/// Keeps what the owner looks at in its place when a page comes in above it. SwiftUI's own scroll anchors do nothing
/// while a finger moves the chat or its speed still carries it.
final class PagePlace {
    private weak var scroll: PlatformScrollView?
    private var watch: NSObjectProtocol?
    private var height: CGFloat?

    /// To be called right before the page joins the chat.
    func hold() { height = scroll?.fullHeight }

    fileprivate func follow(_ scroll: PlatformScrollView) {
        guard self.scroll !== scroll else { return }
        self.scroll = scroll
        watch = scroll.whenHeightChanges { [weak self] in self?.settle() }
    }

    private func settle() {
        guard let scroll, let height, scroll.fullHeight != height else { return }
        self.height = nil
        scroll.move(by: scroll.fullHeight - height)
    }
}

#if os(iOS)
private typealias PlatformScrollView = UIScrollView

private extension UIScrollView {
    var fullHeight: CGFloat { contentSize.height }
    /// Assigning the offset lets the scroll go on, unlike `setContentOffset(_:animated:)`.
    func move(by distance: CGFloat) { contentOffset.y += distance }
    func whenHeightChanges(_ act: @escaping @MainActor () -> Void) -> NSObjectProtocol {
        observe(\.contentSize) { _, _ in MainActor.assumeIsolated(act) }
    }
}

struct PagePlaceFinder: UIViewRepresentable {
    let place: PagePlace

    final class Finder: UIView {
        var onFound: ((UIScrollView) -> Void)?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            var view = superview
            while let above = view, !(above is UIScrollView) { view = above.superview }
            if let scroll = view as? UIScrollView { onFound?(scroll) }
        }
    }

    func makeUIView(context: Context) -> Finder {
        let finder = Finder()
        finder.isUserInteractionEnabled = false
        finder.onFound = place.follow
        return finder
    }

    func updateUIView(_ finder: Finder, context: Context) {}
}
#else
private typealias PlatformScrollView = NSScrollView

private extension NSScrollView {
    var fullHeight: CGFloat { documentView?.frame.height ?? 0 }
    func move(by distance: CGFloat) {
        contentView.scroll(to: NSPoint(x: contentView.bounds.minX, y: contentView.bounds.minY + distance))
        reflectScrolledClipView(contentView)
    }
    func whenHeightChanges(_ act: @escaping @MainActor () -> Void) -> NSObjectProtocol {
        documentView?.postsFrameChangedNotifications = true
        return NotificationCenter.default.addObserver(forName: NSView.frameDidChangeNotification, object: documentView, queue: nil) { _ in MainActor.assumeIsolated(act) }
    }
}

struct PagePlaceFinder: NSViewRepresentable {
    let place: PagePlace

    final class Finder: NSView {
        var onFound: ((NSScrollView) -> Void)?
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let scroll = enclosingScrollView { onFound?(scroll) }
        }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    func makeNSView(context: Context) -> Finder {
        let finder = Finder()
        finder.onFound = place.follow
        return finder
    }

    func updateNSView(_ finder: Finder, context: Context) {}
}
#endif
