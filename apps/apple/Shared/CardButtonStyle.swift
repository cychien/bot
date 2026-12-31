import SwiftUI

struct CardButtonStyle: ButtonStyle {
    enum Kind { case primary, secondary, ghost }

    let kind: Kind

    func makeBody(configuration: Configuration) -> some View { CardButton(kind: kind, configuration: configuration) }
}

#if os(macOS)
private struct CardButton: View {
    let kind: CardButtonStyle.Kind
    let configuration: ButtonStyleConfiguration
    @Environment(\.isEnabled) private var isEnabled
    /// Large ends a dialog.
    @Environment(\.controlSize) private var size
    @State private var isOver = false

    var body: some View {
        let isLarge = size == .large
        let shape = RoundedRectangle(cornerRadius: isLarge ? 8 : 6, style: .continuous)
        configuration.label
            .font((isLarge ? Font.detail : .note).weight(.medium)).lineLimit(1).fixedSize()
            .foregroundStyle(ink)
            .padding(.horizontal, isLarge ? 14 : 12).frame(minHeight: isLarge ? 36 : 30)
            .background { shape.fill(fill).shadow(color: .black.opacity(kind == .secondary ? 0.05 : 0), radius: 1, y: 1) }
            .overlay { if kind == .secondary { shape.strokeBorder(Color.ink.opacity(0.1)) } }
            .opacity(isEnabled || kind == .primary ? configuration.isPressed ? 0.8 : 1 : 0.45)
            .contentShape(shape)
            .onHover { isOver = $0 }
    }

    private var ink: Color {
        switch kind {
        case .primary: isEnabled ? .ownInk : .inkFaint
        case .secondary: .ink
        case .ghost: isOver ? .ink : .inkSoft
        }
    }

    private var fill: Color {
        let isLit = isOver && isEnabled
        return switch kind {
        case .primary: isEnabled ? .ownBubble.opacity(isLit ? 0.88 : 1) : .ink.opacity(0.075)
        case .secondary: isLit ? .canvas : .tile
        case .ghost: .ink.opacity(isLit ? 0.05 : 0)
        }
    }
}
#else
private struct CardButton: View {
    let kind: CardButtonStyle.Kind
    let configuration: ButtonStyleConfiguration
    @Environment(\.isEnabled) private var isEnabled
    /// A dark capsule in a chat's card would look like a message of the owner's.
    @Environment(\.isInCard) private var isInCard

    var body: some View {
        let isPrimary = kind == .primary
        let shape = isInCard ? AnyShape(.rect(cornerRadius: 11, style: .continuous)) : AnyShape(.capsule)
        configuration.label
            .font(.detail.weight(.semibold)).lineLimit(1).fixedSize()
            .foregroundStyle(isEnabled ? isPrimary ? Color.ownInk : .ink : .inkFaint.opacity(0.7))
            .padding(.horizontal, 16).frame(minHeight: 38)
            .background(isPrimary && isEnabled ? Color.ownBubble : .ink.opacity(0.07), in: shape)
            .opacity(configuration.isPressed ? 0.7 : 1)
            .contentShape(shape)
    }
}
#endif

extension ButtonStyle where Self == CardButtonStyle {
    static var cardPrimary: CardButtonStyle { CardButtonStyle(kind: .primary) }
    static var cardSecondary: CardButtonStyle { CardButtonStyle(kind: .secondary) }
    static var cardGhost: CardButtonStyle { CardButtonStyle(kind: .ghost) }
    static func card(isPrimary: Bool) -> CardButtonStyle { CardButtonStyle(kind: isPrimary ? .primary : .secondary) }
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
