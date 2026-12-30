import SwiftUI

/// The message that a link, the inbox or an unread mark led to, and where in the chat it is drawn: by itself, or inside
/// the turn that brought it. Also the field inside a card that the owner writes in.
@Observable final class Landing {
    nonisolated static let space = "chat"

    private(set) var message: Int?
    private(set) var place: CGRect?
    fileprivate(set) var writing: CGRect?

    func look(for message: Int?) {
        guard message != self.message else { return }
        self.message = message
        place = nil
    }

    fileprivate func found(_ place: CGRect) { self.place = place }
}

extension View {
    /// Tells the chat where it drew this message, once somebody looks for it.
    func landmark(_ message: Int?) -> some View { modifier(Landmark(message: message)) }

    /// Keeps a field inside a card clear of the composer while it grows.
    func staysInView(isWriting: Bool) -> some View { modifier(WritingMark(isWriting: isWriting)) }
}

private struct WritingMark: ViewModifier {
    let isWriting: Bool
    @Environment(Landing.self) private var landing: Landing?

    func body(content: Content) -> some View {
        content
            .background { if isWriting { Color.clear.onGeometryChange(for: CGRect.self) { $0.frame(in: .named(Landing.space)) } action: { landing?.writing = $0 } } }
            .onChange(of: isWriting) { if !isWriting { landing?.writing = nil } }
            .onDisappear { if isWriting { landing?.writing = nil } }
    }
}

private struct Landmark: ViewModifier {
    let message: Int?
    @Environment(Landing.self) private var landing: Landing?

    func body(content: Content) -> some View {
        content.background {
            if let message, let landing, landing.message == message {
                Color.clear.onGeometryChange(for: CGRect.self) { $0.frame(in: .named(Landing.space)) } action: { landing.found($0) }
            }
        }
    }
}
