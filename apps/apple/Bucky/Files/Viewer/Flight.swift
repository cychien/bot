#if os(iOS)
import SwiftUI

/// Takes a file between its place in the chat and the middle of the screen. Nothing else moves: the ground fades.
/// The system's own zoom moves the whole screen as a card.
final class Flight: NSObject, UIViewControllerTransitioningDelegate, UIViewControllerAnimatedTransitioning {
    private unowned let viewer: ChatViewer
    private let isLeaving: Bool

    init(_ viewer: ChatViewer, isLeaving: Bool = false) { (self.viewer, self.isLeaving) = (viewer, isLeaving) }

    func animationController(forPresented presented: UIViewController, presenting: UIViewController, source: UIViewController) -> (any UIViewControllerAnimatedTransitioning)? { Flight(viewer) }
    func animationController(forDismissed dismissed: UIViewController) -> (any UIViewControllerAnimatedTransitioning)? { Flight(viewer, isLeaving: true) }

    func transitionDuration(using context: (any UIViewControllerContextTransitioning)?) -> TimeInterval { 0.38 }

    func animateTransition(using context: any UIViewControllerContextTransitioning) {
        let room = context.containerView
        if !isLeaving, let view = context.view(forKey: .to), let controller = context.viewController(forKey: .to) {
            view.frame = context.finalFrame(for: controller)
            room.addSubview(view)
            view.layoutIfNeeded()
            viewer.setGround(0)
        }
        guard let page = viewer.page else { return context.completeTransition(true) }
        let place = UIAccessibility.isReduceMotionEnabled ? nil : page.file.place
        place?.isAway = true
        page.take(in: room)
        if !isLeaving { UIView.performWithoutAnimation { page.shape(as: place, in: room) } }
        UIView.animate(springDuration: transitionDuration(using: context), bounce: isLeaving ? 0.12 : 0.08, options: .allowUserInteraction) { [viewer, isLeaving] in
            viewer.setGround(isLeaving ? 0 : 1)
            if isLeaving { page.shape(as: place, in: room) } else { page.shapeAsItself() }
        } completion: { [isLeaving] _ in
            place?.isAway = false
            guard isLeaving else {
                page.settle()
                return context.completeTransition(true)
            }
            // SwiftUI draws the card in the chat again with its next frame.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                page.settle()
                context.completeTransition(true)
            }
        }
    }
}
#endif
