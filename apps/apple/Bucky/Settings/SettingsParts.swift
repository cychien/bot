import SwiftUI

/// A page of settings: rows in groups, on the app's own greys.
struct SettingsForm<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        Form { Group { content }.listRowBackground(Color.raised) }
            .ownForm()
            .scrollContentBackground(.hidden)
            .contentMargins(.top, 12, for: .scrollContent)
            .background(Color.grouped.ignoresSafeArea())
            .softEdges()
    }
}

/// What a row is of, before its name.
struct RowMark: View {
    private enum Kind { case symbol(String), logo(Image) }
    private let kind: Kind

    init(_ symbol: String) { kind = .symbol(symbol) }
    init(logo: Image) { kind = .logo(logo) }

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
                Text(verbatim: title).foregroundStyle(Color.ink).lineLimit(2)
                if let detail, !detail.isEmpty { Text(verbatim: detail).font(.footnote).foregroundStyle(isProblem ? Color.bad : .inkFaint).lineLimit(lines) }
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
                if let action { Text(verbatim: action).font(.subheadline.weight(.medium)).lineLimit(1).fixedSize().foregroundStyle(Color.ink).padding(.horizontal, 12).frame(minHeight: 30).background(Color.ink.opacity(0.07), in: .capsule) } else {
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Color.inkFaint.opacity(0.6)).accessibilityHidden(true)
                }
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

    var body: some View {
        Text(verbatim: text).font(.footnote.weight(.medium)).foregroundStyle(color)
            .padding(.horizontal, 9).padding(.vertical, 4).background(color.opacity(0.1), in: .capsule)
    }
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
            .rowButton().disabled(isLocked)
            .confirmationDialog(question, isPresented: $isAsking, titleVisibility: .visible) { Button(answer, role: .destructive, action: act) } message: { if let hint { Text(verbatim: hint) } }
    }
}

/// An empty list of a bot's settings, with words that would fill it.
struct ExampleRow: View {
    let words: String
    let say: (String) -> Void

    var body: some View {
        Button { say(words) } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text("Ask your bot, for example").font(.footnote).foregroundStyle(Color.inkFaint)
                Text(verbatim: "“\(words)”").foregroundStyle(Color.ink).multilineTextAlignment(.leading)
            }
            .frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityHint("Puts these words in the chat")
    }
}
