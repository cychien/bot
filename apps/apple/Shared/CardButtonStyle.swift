import SwiftUI

struct CardButtonStyle: ButtonStyle {
    #if os(macOS)
    private static let (height, margin, radius) = (30.0, 13.0, 8.0)
    #else
    private static let (height, margin, radius) = (38.0, 16.0, 11.0)
    #endif

    let isPrimary: Bool
    @Environment(\.isEnabled) private var isEnabled
    /// A dark capsule in a chat's card would look like a message of the owner's.
    @Environment(\.isInCard) private var isInCard

    func makeBody(configuration: Configuration) -> some View {
        let shape = isInCard ? AnyShape(.rect(cornerRadius: Self.radius, style: .continuous)) : AnyShape(.capsule)
        configuration.label
            .font(.subheadline.weight(.semibold)).lineLimit(1).fixedSize()
            .foregroundStyle(isEnabled ? isPrimary ? Color.ownInk : .ink : .inkFaint.opacity(0.7))
            .padding(.horizontal, Self.margin).frame(minHeight: Self.height)
            .background(isPrimary && isEnabled ? Color.ownBubble : .ink.opacity(0.07), in: shape)
            .opacity(configuration.isPressed ? 0.7 : 1)
            .contentShape(shape)
    }
}

extension ButtonStyle where Self == CardButtonStyle {
    static var cardPrimary: CardButtonStyle { CardButtonStyle(isPrimary: true) }
    static var cardSecondary: CardButtonStyle { CardButtonStyle(isPrimary: false) }
    static func card(isPrimary: Bool) -> CardButtonStyle { CardButtonStyle(isPrimary: isPrimary) }
}

extension View {
    /// The one button that does what its page is for. A Mac's own loses its color, and with it its words, in a window
    /// behind others.
    func prominentButton() -> some View {
        #if os(macOS)
        buttonStyle(.cardPrimary)
        #else
        buttonStyle(.glassProminent)
        #endif
    }
}
