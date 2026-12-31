import SwiftUI

/// The colors of Bucky. Its greys hold no hue, unlike the system's.
extension Color {
    static let ink = Color(light: 0x1C1C1C, dark: 0xF2F2F2)
    static let inkSoft = Color(light: 0x525252, dark: 0xB8B8B8)
    static let inkFaint = Color(light: 0x6D6D6D, dark: 0x969696)
    static let line = Color(light: 0xE8E8E8, dark: 0x303030)
    /// Where the page ends on the grey around it.
    static let edge = Color(light: 0xE4E4E4, dark: 0x2C2C2C)
    static let canvas = Color(light: 0xF9F9F9, dark: 0x1B1B1B)
    static let page = Color(light: 0xFFFFFF, dark: 0x111111)
    /// Behind the groups of a settings page. A Mac gives its groups a grey of their own.
    #if os(macOS)
    static let grouped = page
    #else
    static let grouped = Color(light: 0xF4F4F4, dark: 0x111111)
    #endif
    static let surface = Color(light: 0xF4F4F4, dark: 0x1B1B1B)
    static let raised = Color(light: 0xFFFFFF, dark: 0x1B1B1B)
    /// The chosen row of a sidebar.
    static let tile = Color(light: 0xFFFFFF, dark: 0x303030)
    static let subtle = Color(light: 0xF3F3F3, dark: 0x282828)
    /// What the owner chose in a list.
    static let chosen = Color(light: 0xE3E3E3, dark: 0x343434)
    /// What a row of a form lies on, over glass.
    static let field = Color(light: 0x1C1C1C, dark: 0xF2F2F2).opacity(0.055)
    static let bubble = Color(light: 0xF1F1F1, dark: 0x242424)
    static let ownBubble = Color(light: 0x1C1C1C, dark: 0xF2F2F2)
    static let ownInk = Color(light: 0xFFFFFF, dark: 0x1C1C1C)
    /// Behind the system's Paste, whose symbol is always white.
    static let paste = Color(light: 0x1C1C1C, dark: 0x4A4A4A)
    /// Something waits for the owner.
    static let attention = Color(light: 0xD10F4F, dark: 0xFF6C93)
    /// Work goes on; also Bucky's hat.
    static let hat = Color(light: 0xF4C539, dark: 0xF4C539)
    static let good = Color(light: 0x16A34A, dark: 0x3FCB72)
    static let bad = Color(light: 0xDC2626, dark: 0xFF7A70)
    /// Under white words, so the same in both modes.
    static let needsFill = Color(light: 0xD10F4F, dark: 0xD10F4F)
    static let newFill = Color(light: 0x15803D, dark: 0x15803D)

    /// SwiftUI also asks for a color away from the main thread.
    nonisolated init(light: UInt32, dark: UInt32) {
        #if os(macOS)
        self.init(nsColor: NSColor(name: nil) { look in
            NSColor(hex: look.bestMatch(from: [.aqua, .darkAqua, .vibrantLight, .vibrantDark]).map { $0 == .darkAqua || $0 == .vibrantDark } == true ? dark : light)
        })
        #else
        self.init(uiColor: UIColor { UIColor(hex: $0.userInterfaceStyle == .dark ? dark : light) })
        #endif
    }
}

#if os(macOS)
typealias PlatformColor = NSColor
typealias PlatformFont = NSFont
typealias PlatformImage = NSImage
typealias PlatformView = NSView
typealias PlatformViewRepresentable = NSViewRepresentable
#else
typealias PlatformColor = UIColor
typealias PlatformFont = UIFont
typealias PlatformImage = UIImage
typealias PlatformView = UIView
typealias PlatformViewRepresentable = UIViewRepresentable
#endif

extension PlatformColor {
    nonisolated convenience init(hex: UInt32) {
        func part(_ shift: UInt32) -> CGFloat { CGFloat((hex >> shift) & 0xFF) / 255 }
        self.init(red: part(16), green: part(8), blue: part(0), alpha: 1)
    }
}

enum Spacing {
    /// Between two messages of the same side.
    static let messages: CGFloat = 4
    /// Between the two sides of a conversation.
    static let sides: CGFloat = 16
    static let page: CGFloat = 16
    /// Between the last message and what stands below the chat.
    static let chatEnd: CGFloat = 14
}

enum Radius {
    static let bubble: CGFloat = 19
    static let card: CGFloat = 20
    static let file: CGFloat = 14
}

/// The sizes of the app's text. The Mac's own text styles are made for dense windows, far smaller than a chat, so the
/// Mac has its own sizes and no view names a system style.
extension Font {
    #if os(macOS)
    static let pageTitle = Font.system(size: 24, weight: .semibold)
    static let largeHeading = Font.system(size: 20)
    static let subtitle = Font.system(size: 18)
    static let heading = Font.system(size: 15, weight: .semibold)
    static let chatSize: CGFloat = 15
    static let chat = Font.system(size: chatSize)
    static let detail = Font.system(size: 14)
    static let note = Font.system(size: 13)
    static let small = Font.system(size: 12)
    static let tiny = Font.system(size: 11)
    static let code = Font.system(size: 13, design: .monospaced)
    static let row = Font.system(size: 14, weight: .medium)
    static let rowDetail = small
    #else
    static let pageTitle = Font.title2.weight(.bold)
    static let largeHeading = Font.title2
    static let subtitle = Font.title3
    static let heading = Font.headline
    static let chat = Font.body
    static let detail = Font.subheadline
    static let note = Font.footnote
    static let small = Font.caption
    static let tiny = Font.caption2
    static let code = Font.system(.subheadline, design: .monospaced)
    static let row = chat
    static let rowDetail = note
    #endif
}

#if os(macOS)
/// What the owner chose in the sidebar: a white tile on its grey.
struct ChosenTile: View {
    let isOn: Bool

    var body: some View {
        if isOn { RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.tile).strokeBorder(Color.ink.opacity(0.07)).shadow(color: .black.opacity(0.05), radius: 1, y: 1) }
    }
}
#endif

extension View {
    /// A flat card with a hairline, which holds what the owner decides or opens.
    func card(padding: CGFloat = 16) -> some View {
        modifier(CardSurface(padding: padding))
    }

    /// Fades out under a floating bar, softly on every system.
    func softEdges(_ edges: Edge.Set = .all) -> some View { scrollEdgeEffectStyle(.soft, for: edges) }
}

extension EnvironmentValues {
    @Entry var cardCorners = RectangleCornerRadii(all: Radius.card)
    @Entry var isInCard = false
}

private struct CardSurface: ViewModifier {
    let padding: CGFloat
    @Environment(\.cardCorners) private var corners

    func body(content: Content) -> some View {
        let shape = UnevenRoundedRectangle(cornerRadii: corners, style: .continuous)
        content.environment(\.isInCard, true)
            .padding(padding)
            .background(Color.raised, in: shape)
            .overlay { shape.strokeBorder(Color.line) }
    }
}

extension RectangleCornerRadii {
    init(all radius: CGFloat) { self.init(topLeading: radius, bottomLeading: radius, bottomTrailing: radius, topTrailing: radius) }
}
