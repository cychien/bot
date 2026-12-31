#if os(iOS)
import SwiftUI

/// Takes a file between its place in the chat and the middle of the screen. Nothing else moves: the ground fades.
/// The system's own zoom moves the whole screen as a card, and drops every touch until it is over.
@MainActor final class Flight {
    private unowned let viewer: ChatViewer
    private var trip = 0
    private var onLanded: (() -> Void)?

    init(_ viewer: ChatViewer) { self.viewer = viewer }

    func come(in room: UIView, then onArrival: @escaping () -> Void) {
        guard let page = viewer.page else { return onArrival() }
        viewer.setGround(0)
        let place = reachable(page)
        place?.isAway = true
        page.take(in: room)
        UIView.performWithoutAnimation { page.shape(as: place, in: room) }
        fly(bounce: 0.08) { [viewer] in
            viewer.setGround(1)
            page.shapeAsItself()
        } then: {
            place?.isAway = false
            page.settle()
            onArrival()
        }
    }

    /// Goes on from where the file is, which may still be on its way.
    func leave(from room: UIView, then onGone: @escaping () -> Void) {
        guard let page = viewer.page else { return onGone() }
        let place = reachable(page)
        place?.isAway = true
        page.take(in: room)
        fly(bounce: 0.12, options: .beginFromCurrentState) { [viewer] in
            viewer.setGround(0)
            page.shape(as: place, in: room)
        } then: {
            place?.isAway = false
            // SwiftUI draws the card in the chat again with its next frame.
            Task {
                try? await Task.sleep(for: .milliseconds(50))
                onGone()
            }
        }
    }

    func land() {
        guard let onLanded else { return }
        self.onLanded = nil
        onLanded()
    }

    private func reachable(_ page: ViewerPage) -> FilePlace? { UIAccessibility.isReduceMotionEnabled ? nil : page.file.place }

    private func fly(bounce: CGFloat, options: UIView.AnimationOptions = [], _ change: @escaping () -> Void, then onLanded: @escaping () -> Void) {
        trip += 1
        self.onLanded = onLanded
        UIView.animate(springDuration: 0.38, bounce: bounce, options: options.union(.allowUserInteraction), animations: change) { [weak self, trip] _ in
            if self?.trip == trip { self?.land() }
        }
    }
}
#endif
