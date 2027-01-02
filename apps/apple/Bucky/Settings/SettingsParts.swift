import SwiftUI

/// A page of settings: rows in groups, on the app's own greys.
struct SettingsForm<Content: View>: View {
    /// How much room its first row keeps free above itself, which a row that moves needs inside.
    var headroom: CGFloat = 0
    @ViewBuilder let content: Content

    var body: some View {
        Form { Group { content }.listRowBackground(Color.raised) }
            .ownForm()
            .scrollContentBackground(.hidden)
            #if os(iOS)
            .contentMargins(.top, 12 - headroom, for: .scrollContent)
            .background(Color.grouped.ignoresSafeArea())
            #endif
            .softEdges()
    }
}

/// What a row is of, before its name.
struct RowMark: View {
    private enum Kind { case symbol(String), logo(Image) }
    private let kind: Kind

    init(_ symbol: String) { kind = .symbol(symbol) }
    init(logo: Image) { kind = .logo(logo) }

    #if os(macOS)
    private static let stones = ["clock": "routine", "bolt": "trigger", "sparkle": "skill", "arrow.triangle.branch": "worktree"]
    private static let glyphs: [String: Glyph] = ["key": .key, "envelope": .mail, "link": .link, "laptopcomputer": .laptop, "chevron.left.forwardslash.chevron.right": .code, "doc": .file]

    var body: some View {
        Group {
            switch kind {
            case .logo(let image): image.resizable().scaledToFit().frame(width: 19, height: 19).tile(side: 32, radius: 8)
            case .symbol(let name):
                if let stone = Self.stones[name] { Image("Stones/\(stone)").resizable().frame(width: 32, height: 32) } else {
                    Group { if let glyph = Self.glyphs[name] { GlyphView(glyph, size: 19) } else { Image(systemName: name).font(.system(size: 15)) } }
                        .foregroundStyle(Color.inkSoft).frame(width: 32, height: 32).background(Color.bubble, in: .rect(cornerRadius: 8, style: .continuous))
                }
            }
        }
        .accessibilityHidden(true)
    }
    #else
    var body: some View {
        Group {
            switch kind {
            case .symbol(let name): Image(systemName: name).symbolRenderingMode(.monochrome).font(.system(size: 15, weight: .medium))
            case .logo(let image): image.resizable().scaledToFit().frame(width: 18, height: 18)
            }
        }
        .foregroundStyle(Color.ink)
        .frame(width: 32, height: 32)
        .background(Color.subtle, in: .rect(cornerRadius: 9, style: .continuous))
        .accessibilityHidden(true)
    }
    #endif
}

/// One thing of a list: what it is, how it stands, and what can be done with it.
struct SettingsRow<Trail: View>: View {
    var mark: RowMark?
    let title: String
    var detail: String?
    var isProblem = false
    /// How much of the detail shows; nil for all of it, where the owner decides by it.
    var lines: Int? = 2
    @ViewBuilder var trail: Trail

    var body: some View {
        HStack(spacing: 12) {
            mark
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: title).font(.row).foregroundStyle(Color.ink).lineLimit(2)
                if let detail, !detail.isEmpty { Text(verbatim: detail).font(.rowDetail).foregroundStyle(isProblem ? Color.bad : .inkFaint).lineLimit(lines) }
            }
            .multilineTextAlignment(.leading)
            Spacer(minLength: 0)
            trail
        }
        .contentShape(.rect)
    }
}

extension SettingsRow where Trail == EmptyView {
    init(mark: RowMark? = nil, title: String, detail: String? = nil, isProblem: Bool = false, lines: Int? = 2) {
        self.init(mark: mark, title: title, detail: detail, isProblem: isProblem, lines: lines) { EmptyView() }
    }
}

/// Something that opens in a sheet looks like any other row that leads on.
struct OpensRow: View {
    var mark: RowMark?
    let title: String
    var detail: String?
    var isProblem = false
    /// What the owner has to do there; nil when there is nothing.
    var action: String?
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            SettingsRow(mark: mark, title: title, detail: detail, isProblem: isProblem) {
                #if os(macOS)
                if let action { Text(verbatim: action).font(.note.weight(.medium)).lineLimit(1).fixedSize().foregroundStyle(Color.ink) } else { Chevron() }
                #else
                if let action { Text(verbatim: action).font(.detail.weight(.medium)).lineLimit(1).fixedSize().foregroundStyle(Color.ink).padding(.horizontal, 12).frame(minHeight: 30).background(Color.ink.opacity(0.07), in: .capsule) } else {
                    Chevron()
                }
                #endif
            }
        }
        .buttonStyle(.plain)
    }
}

/// A row that opens, with a switch of its own beside it.
struct SwitchRow: View {
    var mark: RowMark?
    let title: String
    var detail: String?
    var isProblem = false
    let isOn: Bool
    let isLocked: Bool
    let open: () -> Void
    let set: (Bool) -> Void

    var body: some View {
        HStack(spacing: 8) {
            Button(action: open) { SettingsRow(mark: mark, title: title, detail: detail, isProblem: isProblem) }.buttonStyle(.plain)
            Toggle(title, isOn: Binding { isOn } set: { set($0) }).labelsHidden().disabled(isLocked)
        }
    }
}

struct Pill: View {
    let text: String
    var color = Color.inkSoft

    #if os(macOS)
    var body: some View {
        Text(verbatim: text).font(.tiny.weight(.medium)).foregroundStyle(color).padding(.horizontal, 7).frame(height: 20).background(color.opacity(0.1), in: .rect(cornerRadius: 6, style: .continuous))
    }
    #else
    var body: some View {
        Text(verbatim: text).font(.note.weight(.medium)).foregroundStyle(color)
            .padding(.horizontal, 9).padding(.vertical, 4).background(color.opacity(0.1), in: .capsule)
    }
    #endif
}

/// Asks the owner once more, then does it.
struct DangerButton: View {
    let title: String
    let question: String
    var hint: String?
    var answer = "Remove"
    var isLocked = false
    let act: () -> Void
    @State private var isAsking = false

    var body: some View {
        Button(role: .destructive) { isAsking = true } label: { Text(title).foregroundStyle(isLocked ? Color.inkFaint : .bad) }
            #if os(macOS)
            .buttonStyle(.textAction).font(.detail.weight(.medium))
            #endif
            .disabled(isLocked)
            .confirmationDialog(question, isPresented: $isAsking, titleVisibility: .visible) { Button(answer, role: .destructive, action: act) } message: { if let hint { Text(verbatim: hint) } }
            .containerValue(\.isDanger, true)
    }
}

/// An empty list of a bot's settings, with words that would fill it.
struct ExampleRow: View {
    let words: String
    let say: (String) -> Void

    #if os(macOS)
    var body: some View {
        HStack(alignment: .bottom, spacing: 16) {
            VStack(alignment: .leading, spacing: 3) {
                Text("Example").font(.small.weight(.medium)).foregroundStyle(Color.inkFaint)
                Text(verbatim: "“\(words)”").font(.note).foregroundStyle(Color.ink)
            }
            Spacer(minLength: 0)
            Button("Try it") { say(words) }.buttonStyle(.cardSecondary).help("Puts these words in the chat")
        }
        .padding(14).background(Color.canvas, in: .rect(cornerRadius: 14, style: .continuous)).bareOnMac()
    }
    #else
    var body: some View {
        Button { say(words) } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text("Ask your bot, for example").font(.note).foregroundStyle(Color.inkFaint)
                Text(verbatim: "“\(words)”").foregroundStyle(Color.ink).multilineTextAlignment(.leading)
            }
            .frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityHint("Puts these words in the chat")
    }
    #endif
}

#if os(macOS)
/// A part of a page with nothing in it yet, and what fills it.
struct Blank: View {
    let words: String
    let action: String
    let act: () -> Void

    var body: some View {
        HStack(spacing: 16) {
            Text(verbatim: words).font(.note).foregroundStyle(Color.inkSoft)
            Spacer(minLength: 0)
            Button(action, action: act).buttonStyle(.cardSecondary)
        }
        .padding(14).background(Color.canvas, in: .rect(cornerRadius: 14, style: .continuous)).bareOnMac()
    }
}
#endif
