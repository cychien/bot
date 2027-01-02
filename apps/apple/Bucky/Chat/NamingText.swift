import BuckyKit
import SwiftUI

extension EnvironmentValues {
    @Entry var namedBots = NamedBots()
}

/// Words in which every bot they name has its face, over the @ that was written. A picture among the words would push their
/// lines apart, and a text that draws itself cannot be selected on a Mac.
struct NamingText: View {
    let words: AttributedString
    let mentions: [Mention]

    @Environment(AppModel.self) private var app
    @Environment(\.namedBots) private var bots
    @Environment(\.displayScale) private var scale
    #if os(macOS)
    private let letters = Font.chatSize
    #else
    @ScaledMetric(relativeTo: .body) private var letters: CGFloat = 17
    #endif
    @State private var loaded = 0

    var body: some View {
        let side = (letters * 1.2).rounded()
        let faces = mentions.map { app.pictures.face(seed: bots.seed(of: $0), picture: bots.avatar(of: $0), side: side, scale: scale) }
        text(faces, side)
            .overlayPreferenceValue(Text.LayoutKey.self) { texts in
                GeometryReader { room in
                    ForEach(signs(in: texts, room), id: \.at) { sign in
                        faces[sign.at]?.position(x: sign.start.x + side / 2, y: sign.start.y - 0.35 * letters)
                    }
                }
                .allowsHitTesting(false).accessibilityHidden(true)
            }
            .task(id: missing) {
                for picture in missing { _ = await app.pictures.image(picture) }
                if !missing.isEmpty { loaded += 1 }
            }
    }

    private var missing: [String] {
        _ = loaded
        return mentions.compactMap { bots.avatar(of: $0) }.filter { !app.pictures.holds($0) }
    }

    /// The words with room for each face where its @ stands, which is still there to be copied.
    private func text(_ faces: [Image?], _ side: CGFloat) -> Text {
        var said = Text(verbatim: "")
        var from = words.startIndex
        for (at, mention) in mentions.enumerated() where faces[at] != nil {
            guard let sign = Range(NSRange(location: mention.start, length: 1), in: words), sign.lowerBound >= from else { continue }
            var before = AttributedString(words[from..<sign.lowerBound])
            if before.characters.last?.isWhitespace == false { before[before.index(beforeCharacter: before.endIndex)...].kern = 0.14 * letters }
            let room = Text(verbatim: "@").kerning(side - 0.66 * letters).foregroundStyle(.clear).customAttribute(Sign(at: at))
            said = Text("\(said)\(Text(writing: before))\(room)")
            from = sign.upperBound
        }
        return Text("\(said)\(Text(writing: AttributedString(words[from...])))")
    }

    private func signs(in texts: Text.LayoutKey.Value, _ room: GeometryProxy) -> [(at: Int, start: CGPoint)] {
        texts.flatMap { text in
            let origin = room[text.origin]
            return text.layout.flatMap { line in
                line.compactMap { run in run[Sign.self].map { ($0.at, CGPoint(x: origin.x + run.typographicBounds.origin.x, y: origin.y + run.typographicBounds.origin.y)) } }
            }
        }
    }

    private struct Sign: TextAttribute { let at: Int }
}
