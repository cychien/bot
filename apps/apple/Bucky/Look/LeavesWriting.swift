import SwiftUI

extension View {
    /// Puts the keyboard away as Messages does: at a tap on the chat, or a drag that comes down to the composer.
    func leavesWriting(composer height: CGFloat) -> some View {
        #if os(iOS)
        scrollDismissesKeyboard(.interactively)
            .onTapGesture(perform: Keyboard.hide)
            .background { DragReach(height: height) }
        #else
        self
        #endif
    }

    /// For a form, whose rows and buttons go on to act at the same tap.
    func leavesWritingAtTap() -> some View {
        #if os(iOS)
        gesture(TapOutside(act: Keyboard.hide))
        #else
        self
        #endif
    }

    /// For the composer itself, at a flick down.
    func leavesWritingAtFlick() -> some View {
        #if os(iOS)
        gesture(FlickDown(act: Keyboard.hide))
        #else
        self
        #endif
    }
}

#if os(iOS)
/// Lets the keyboard follow a finger from the composer's top on, not only from its own.
private struct DragReach: UIViewRepresentable {
    let height: CGFloat

    func makeUIView(context: Context) -> UIView { UIView() }
    func updateUIView(_ view: UIView, context: Context) { view.keyboardLayoutGuide.keyboardDismissPadding = height }
}

private struct TapOutside: UIGestureRecognizerRepresentable {
    let act: () -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizer(_ tap: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            !sequence(first: touch.view, next: { $0?.superview }).contains { $0 is any UITextInput }
        }

        func gestureRecognizer(_ tap: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UITapGestureRecognizer {
        let tap = UITapGestureRecognizer()
        tap.cancelsTouchesInView = false
        tap.delegate = context.coordinator
        return tap
    }

    func handleUIGestureRecognizerAction(_ tap: UITapGestureRecognizer, context: Context) { act() }
}

private struct FlickDown: UIGestureRecognizerRepresentable {
    let act: () -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        /// A long message scrolls first.
        func gestureRecognizer(_ flick: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard let text = sequence(first: touch.view, next: { $0?.superview }).first(where: { $0 is UITextView }) as? UITextView else { return true }
            return !text.isScrollEnabled || text.contentOffset.y <= 0
        }

        func gestureRecognizer(_ flick: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UISwipeGestureRecognizer {
        let flick = UISwipeGestureRecognizer()
        flick.direction = .down
        flick.delegate = context.coordinator
        return flick
    }

    func handleUIGestureRecognizerAction(_ flick: UISwipeGestureRecognizer, context: Context) { act() }
}
#endif
