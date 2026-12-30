import BuckyKit
import SwiftUI

/// A bot's question: options to pick, words of one's own, or something the owner has to do or hand over first.
struct QuestionCard: View {
    let card: Card
    let bot: Bot
    /// What the owner said first after it.
    let said: String?

    @Environment(\.chat) private var chat
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.endWriting) private var endWriting
    @State private var chosen: [String] = []
    @State private var own = ""
    @FocusState private var isWriting: Bool

    private var options: [String] { card.data["options"]?.strings ?? [] }
    private var isMulti: Bool { card.flag("multi") }
    private var isWaiting: Bool { card.isOpen && said == nil }
    private var picked: [String]? { card.outcome == "Dismissed" ? nil : said.flatMap { PickedOptions.of(options, said: $0, multi: isMulti) } }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let place { CardHead(symbol: place.symbol, title: place.title, state: isWaiting ? nil : picked?.joined(separator: ", ") ?? card.outcome ?? "Answered", isGood: picked != nil) }
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                RichTextView(text: card.text("question")).fontWeight(.semibold)
                Spacer(minLength: 0)
                if isWaiting { DismissButton(card: card) }
            }
            if !explanation.isEmpty { RichTextView(text: explanation).foregroundStyle(Color.inkSoft).font(.subheadline) }
            if isWaiting { answer } else if place == nil { ended }
        }
        .card()
        .animation(.snappy(duration: 0.25), value: isWaiting)
    }

    private enum Place {
        case screen, chrome

        var symbol: String { self == .screen ? "macwindow" : "globe" }
        var title: String { self == .screen ? "Computer" : "Chrome on your Mac" }
    }

    private var place: Place? { card.flag("screen") ? .screen : card.flag("chrome") ? .chrome : nil }

    private var explanation: String {
        let context = card.text("context")
        guard context.isEmpty, isWaiting, let place else { return context }
        return place == .screen
            ? "You do this in the browser on your bot’s computer, and stay signed in there. What you type goes to the site, not into this chat."
            : "You do this in your bot’s own Chrome window on your Mac, and stay signed in there. What you type goes to the site, not into this chat."
    }

    @ViewBuilder private var ended: some View {
        if request == nil, let words = picked?.joined(separator: ", ") ?? said, card.outcome != "Dismissed" {
            Label { Text(words).lineLimit(2) } icon: { Image(systemName: "checkmark") }.font(.subheadline).foregroundStyle(Color.inkSoft)
        } else if let outcome = card.outcome { CardState(text: outcome) }
    }

    @ViewBuilder private var answer: some View {
        if place == .screen { Button("Open computer", systemImage: "macwindow") { chat?.app.route.isScreenOpen = true }.buttonStyle(.cardPrimary) }
        if place == .chrome { Text("Open this chat in the Bucky app on that Mac to go on.").font(.subheadline).foregroundStyle(Color.inkSoft) }
        if let request { ShareRequestView(request: request, card: card, bot: bot) }
        VStack(spacing: 0) {
            ForEach(Array(options.enumerated()), id: \.offset) { at, option in
                OptionRow(letter: Self.letter(at), text: option, isOn: chosen.contains(option)) { pick(option) }
                Divider().overlay(Color.line).padding(.leading, 40)
            }
            ownRow
        }
        .padding(.horizontal, -4).padding(.bottom, -6)
    }

    private var request: ShareRequest? { ShareRequest(card) }

    private var hint: String {
        if request == .location { return "Neighborhood or landmark" }
        return options.isEmpty ? "Type your answer" : "Something else"
    }

    private var ownRow: some View {
        let row = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 12)) : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
        return row {
            HStack(alignment: .top, spacing: 12) {
                LetterTile { Image(systemName: "pencil") }
                TextField(hint, text: $own, prompt: Text(hint).foregroundStyle(Color.inkFaint), axis: .vertical)
                    .focused($isWriting).lineLimit(1...6).font(.subheadline)
                    .textFieldStyle(.plain)
                    .submitLabel(.return)
                    .frame(minHeight: letterSide)
                    #if os(macOS)
                    .onSubmit(submit)
                    #endif
            }
            if isMulti || !own.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button("Submit", action: submit).buttonStyle(.cardPrimary).disabled(answers.isEmpty).frame(height: letterSide)
            }
        }
        .padding(.horizontal, 4).padding(.vertical, 10)
        .contentShape(.rect)
        .onTapGesture { isWriting = true }
        .staysInView(isWriting: isWriting)
    }

    private var answers: [String] {
        let written = own.trimmingCharacters(in: .whitespacesAndNewlines)
        return (isMulti ? options.filter(chosen.contains) : []) + (written.isEmpty ? [] : [written])
    }

    private func pick(_ option: String) {
        guard isMulti else { return send([option]) }
        if let at = chosen.firstIndex(of: option) { chosen.remove(at: at) } else { chosen.append(option) }
    }

    private func submit() {
        endWriting()
        if !answers.isEmpty { send(answers) }
    }

    private func send(_ words: [String]) {
        isWriting = false
        Haptics.tap()
        chat?.answer(words.joined(separator: ", "))
    }

    private static func letter(_ at: Int) -> String { at < 26 ? String(UnicodeScalar(65 + UInt8(at))) : String(at + 1) }
}

private struct OptionRow: View {
    let letter: String
    let text: String
    let isOn: Bool
    let onPick: () -> Void

    var body: some View {
        Button(action: onPick) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                LetterTile(isOn: isOn) { if isOn { Image(systemName: "checkmark") } else { Text(letter) } }
                Text(text).font(.subheadline).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 4).padding(.vertical, 9).frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

private let letterSide: CGFloat = 24

private struct LetterTile<Content: View>: View {
    var isOn = false
    @ViewBuilder let content: Content

    var body: some View {
        content.font(.caption.weight(.semibold)).foregroundStyle(isOn ? Color.ownInk : Color.inkSoft)
            .frame(width: letterSide, height: letterSide)
            .background(isOn ? Color.ownBubble : Color.subtle, in: .rect(cornerRadius: 7, style: .continuous))
            .accessibilityHidden(true)
    }
}
