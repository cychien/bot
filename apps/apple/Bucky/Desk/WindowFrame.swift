#if os(macOS)
import SwiftUI

/// The window's own measures: a grey desk, on which what the owner reads lies as a sheet of paper.
enum DeskFrame {
    static let bar: CGFloat = 40
    static let side: CGFloat = 252
    /// Where the window's three buttons end, or the desk begins without them.
    static func inset(isFullScreen: Bool) -> CGFloat { isFullScreen ? 16 : 84 }
}

extension EnvironmentValues {
    /// What a page's bar leaves free at its start, beside a hidden sidebar.
    @Entry var barInset: CGFloat = 10
    @Entry var isSidebarHidden = false
}

/// What the owner reads: under a bar of its own on the desk, or up to the window's edge.
struct Paper<Bar: View, Content: View>: View {
    private let bar: Bar?
    private let content: Content
    @Environment(\.barInset) private var inset
    @Environment(\.isSidebarHidden) private var isAlone

    init(@ViewBuilder content: () -> Content) where Bar == EmptyView { (bar, self.content) = (nil, content()) }
    init(@ViewBuilder content: () -> Content, @ViewBuilder bar: () -> Bar) { (self.bar, self.content) = (bar(), content()) }

    var body: some View {
        let edge = UnevenRoundedRectangle(topLeadingRadius: isAlone ? 0 : 14, style: .continuous)
        VStack(spacing: 0) {
            Group { if let bar { bar.padding(.leading, inset).padding(.trailing, 10) } else { Color.clear } }
                .frame(maxWidth: .infinity).frame(height: bar == nil && !isAlone ? 8 : DeskFrame.bar)
                .background { BarHandle() }
                .background(bar == nil && isAlone ? Color.page : .clear)
            content.frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color.page)
                .overlay { Corner(radius: isAlone ? 0 : 14).fill(Color.surface).allowsHitTesting(false) }
                .overlay { if bar != nil || !isAlone { edge.stroke(Color.edge).padding([.trailing, .bottom], -2).padding(.leading, isAlone ? -2 : 0).allowsHitTesting(false) } }
                .clipped(antialiased: false)
        }
    }
}

/// What the paper's rounded corner leaves of the desk. Clipping the paper itself would draw every frame of a scroll twice.
private struct Corner: Shape {
    let radius: CGFloat

    func path(in box: CGRect) -> Path {
        Path(CGRect(x: 0, y: 0, width: radius, height: radius)).subtracting(UnevenRoundedRectangle(topLeadingRadius: radius, style: .continuous).path(in: box))
    }
}

/// Moves the window as its title bar would.
struct BarHandle: NSViewRepresentable {
    final class Handle: NSView {
        override func mouseDown(with event: NSEvent) {
            guard let window else { return }
            guard event.clickCount == 2 else { return window.performDrag(with: event) }
            switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
            case "None": break
            case "Minimize": window.performMiniaturize(nil)
            default: window.performZoom(nil)
            }
        }

        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    }

    func makeNSView(context: Context) -> Handle { Handle() }
    func updateNSView(_ view: Handle, context: Context) {}
}

/// Puts the window's three buttons in the middle of the desk's bar, which is higher than a title bar. AppKit puts them back
/// whenever it lays the window out.
struct WindowLights: NSViewRepresentable {
    @Binding var isFullScreen: Bool
    /// Whether what is typed goes to this window.
    @Binding var isInFront: Bool

    final class Keeper: NSView {
        var tell: (Bool) -> Void = { _ in }
        var tellFront: (Bool) -> Void = { _ in }
        private var watches: [any NSObjectProtocol] = []
        private var isPlacing = false
        private var isAwaited = false

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            watches.forEach(NotificationCenter.default.removeObserver)
            watches = []
            guard let window else { return }
            for name in [NSWindow.didResizeNotification, NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification, NSWindow.didExitFullScreenNotification, NSWindow.didEnterFullScreenNotification, NSWindow.willExitFullScreenNotification] {
                watches.append(NotificationCenter.default.addObserver(forName: name, object: window, queue: nil) { [weak self] note in
                    let isLeaving = note.name == NSWindow.willExitFullScreenNotification
                    let isInFront: Bool? = note.name == NSWindow.didBecomeKeyNotification ? true : note.name == NSWindow.didResignKeyNotification ? false : nil
                    MainActor.assumeIsolated {
                        if let isInFront { self?.tellFront(isInFront) }
                        self?.place(isLeaving: isLeaving)
                    }
                })
            }
            // The system puts them back whenever it lays out its title bar, as after a change of the title.
            for light in lights {
                light.postsFrameChangedNotifications = true
                watches.append(NotificationCenter.default.addObserver(forName: NSView.frameDidChangeNotification, object: light, queue: nil) { [weak self] _ in MainActor.assumeIsolated { self?.replace() } })
            }
            tellFront(window.isKeyWindow)
            place()
        }

        private var lights: [NSButton] { [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].compactMap { window?.standardWindowButton($0) } }

        /// It goes on laying out after this one, so they are placed once more when it is through.
        private func replace() {
            guard !isPlacing, !isAwaited else { return }
            isAwaited = true
            place()
            Task {
                place()
                isAwaited = false
            }
        }

        override func layout() {
            super.layout()
            place()
        }

        private func place(isLeaving: Bool = false) {
            guard let window else { return }
            let isFull = window.styleMask.contains(.fullScreen) && !isLeaving
            tell(isFull)
            let lights = lights
            guard !isFull, !isPlacing, let strip = lights.first?.superview?.superview else { return }
            isPlacing = true
            defer { isPlacing = false }
            let bar = CGRect(x: 0, y: window.frame.height - DeskFrame.bar, width: strip.frame.width, height: DeskFrame.bar)
            if strip.frame != bar { strip.frame = bar }
            for (at, light) in lights.enumerated() {
                let origin = CGPoint(x: 16 + CGFloat(at) * 20, y: (DeskFrame.bar - light.frame.height) / 2)
                if light.frame.origin != origin { light.setFrameOrigin(origin) }
            }
        }
    }

    func makeNSView(context: Context) -> Keeper { Keeper() }

    func updateNSView(_ view: Keeper, context: Context) {
        view.tell = { now in if now != isFullScreen { Task { isFullScreen = now } } }
        view.tellFront = { now in if now != isInFront { Task { isInFront = now } } }
        view.needsLayout = true
    }
}
#endif
