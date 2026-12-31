import SwiftUI

extension View {
    /// Lets the chat run out into the page behind the toolbar and the composer. The system's own edge effect turns dark
    /// over a dark bubble, and glass and the keyboard with it, so all of them would flicker as the owner's bubbles pass.
    /// Lines above the composer have no glass of their own, so the chat is gone before it reaches them.
    func fadesAtBars(underLines: Bool) -> some View { scrollEdgeEffectHidden(true, for: .vertical).overlay { Shores(underLines: underLines) } }
}

private struct Shores: View {
    let underLines: Bool

    private var stops: [Gradient.Stop] {
        underLines ? [.init(color: .page.opacity(0), location: 0), .init(color: .page.opacity(0.94), location: 0.24), .init(color: .page, location: 0.4)]
            : [.init(color: .page.opacity(0), location: 0), .init(color: .page.opacity(0.85), location: 0.5), .init(color: .page, location: 1)]
    }

    var body: some View {
        GeometryReader { place in
            let (top, bottom) = (place.safeAreaInsets.top, place.safeAreaInsets.bottom + (underLines ? Spacing.chatEnd : 0))
            VStack(spacing: 0) {
                // A Mac's chat ends under its bar by itself.
                #if os(iOS)
                LinearGradient(stops: [.init(color: .page, location: 0), .init(color: .page.opacity(0.88), location: 0.75), .init(color: .page.opacity(0), location: 1)], startPoint: .top, endPoint: .bottom)
                    .frame(height: top + 10)
                #endif
                Spacer(minLength: 0)
                VStack(spacing: 0) {
                    LinearGradient(stops: stops, startPoint: .top, endPoint: .bottom).frame(height: 76)
                    Color.page
                }
                .frame(height: max(76, bottom), alignment: .top)
            }
            .frame(width: place.size.width, height: place.size.height + top + place.safeAreaInsets.bottom)
            .offset(y: -top)
        }
        .allowsHitTesting(false)
    }
}
