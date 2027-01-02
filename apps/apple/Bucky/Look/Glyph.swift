#if os(macOS)
import SwiftUI

/// The icons of the web client, which `scripts/icons.mjs` draws into the assets.
enum Glyph: String {
    case activity, add, approval, audio, back, bell, billing, brain, browser, camera, clock, close, code, computer, delete, diagram, document, down, download, edit
    case file, folder, forward, history, image, inbox, info, key, laptop, link, logout, mail, merge, more, pdf, person, play, pullRequest, question, readAll, search, send
    case session, settings, shuffle, sidebar, sliders, slides, table, terminal, tick, worktree
}

struct GlyphView: View {
    let glyph: Glyph
    let size: CGFloat

    init(_ glyph: Glyph, size: CGFloat = 18) { (self.glyph, self.size) = (glyph, size) }

    var body: some View { Image("Glyphs/\(glyph.rawValue)").resizable().frame(width: size, height: size).accessibilityHidden(true) }
}

/// A small button that is only an icon. Its name shows where the pointer rests.
struct GlyphButton: View {
    let title: String
    let glyph: Glyph
    var size: CGFloat = 18
    let act: () -> Void

    init(_ title: String, _ glyph: Glyph, size: CGFloat = 18, act: @escaping () -> Void) { (self.title, self.glyph, self.size, self.act) = (title, glyph, size, act) }

    var body: some View {
        Button(action: act) { GlyphView(glyph, size: size) }.buttonStyle(.glyph).accessibilityLabel(title).help(title)
    }
}

extension EnvironmentValues {
    /// What shades a control on its ground, such as a glyph button under the pointer.
    @Entry var glyphLight = AnyShapeStyle(Color.ink.opacity(0.05))
}

struct GlyphButtonStyle: ButtonStyle {
    static let side: CGFloat = 26
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.glyphLight) private var light
    @State private var isOver = false

    func makeBody(configuration: Configuration) -> some View {
        let isLit = isEnabled && (isOver || configuration.isPressed)
        configuration.label.foregroundStyle(isLit ? Color.ink : .inkFaint).opacity(isEnabled ? 1 : 0.4)
            .frame(width: Self.side, height: Self.side)
            .background(isLit ? light : AnyShapeStyle(.clear), in: .rect(cornerRadius: 6, style: .continuous))
            .background(isLit && configuration.isPressed ? light : AnyShapeStyle(.clear), in: .rect(cornerRadius: 6, style: .continuous))
            .contentShape(.rect)
            .onHover { isOver = $0 }
    }
}

extension ButtonStyle where Self == GlyphButtonStyle {
    static var glyph: GlyphButtonStyle { GlyphButtonStyle() }
}
#endif
