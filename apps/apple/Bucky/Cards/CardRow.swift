import BuckyKit
import SwiftUI

/// What a bot shows or asks for in the chat.
struct CardRow: View {
    let message: Message
    let bot: Bot
    var joints = Joints()
    @Environment(\.chat) private var chat

    var body: some View {
        if let card = message.card {
            content(card)
                .environment(\.cardCorners, joints.corners(Radius.card, .bot))
                .frame(maxWidth: 420, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .contain)
        } else {
            ReplyBubble(text: message.text, joints: joints)
        }
    }

    @ViewBuilder private func content(_ card: Card) -> some View {
        switch (card.ability, card.card) {
        case (Card.builtIn, "question"): QuestionCard(card: card, bot: bot, said: chat?.conversation.saidAfter(message))
        case (Card.builtIn, "connect"): ConnectCard(card: card, bot: bot)
        case (Card.builtIn, "approval"): ApprovalCard(card: card)
        case (Card.builtIn, "automation"): AutomationCard(card: card, bot: bot)
        case ("coding", "change-ready"): PullRequestCard(card: card)
        default: OtherCard(card: card, bot: bot)
        }
    }
}

/// The chat a card is in, which takes the owner's answers.
final class ChatHost {
    let app: AppModel
    let session: Session
    let conversation: Conversation

    init(app: AppModel, session: Session) {
        self.app = app
        self.session = session
        conversation = app.store.conversation(session)
    }

    func answer(_ text: String, attachments: [Attachment] = [], position: SharedPosition? = nil) { app.say(text, attachments: attachments, position: position, in: session) }

    func dismiss(_ card: Card) async throws { try await app.client.act(card: card.id, action: "bucky.resolve", params: ["resolve": "dismissed"]) }
}

extension EnvironmentValues {
    @Entry var chat: ChatHost?
}

extension Card {
    func text(_ key: String) -> String { data[key]?.string ?? "" }
    func flag(_ key: String) -> Bool { data[key]?.bool ?? false }
    var isOpen: Bool { state == .open }
}

/// A card's first line: what it is of, and how it ended.
struct CardHead: View {
    let symbol: String
    var logo: Image?
    let title: String
    var detail = ""
    var tint = Color.inkSoft
    var state: String?
    var isGood = false

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            Group {
                if let logo { logo.resizable().scaledToFit().frame(width: 22, height: 22) } else { Image(systemName: symbol).font(.title3).foregroundStyle(tint) }
            }
                .frame(width: 40, height: 40)
                .background(Color.subtle, in: .rect(cornerRadius: 11, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
                if !detail.isEmpty { Text(detail).font(.footnote).foregroundStyle(Color.inkSoft).fixedSize(horizontal: false, vertical: true) }
            }
            Spacer(minLength: 0)
            if let state { CardState(text: state, isGood: isGood) }
        }
        .foregroundStyle(Color.ink)
    }
}

struct CardState: View {
    let text: String
    var isGood = false

    var body: some View {
        HStack(spacing: 4) {
            if isGood { Image(systemName: "checkmark").imageScale(.small) }
            Text(text)
        }
        .font(.footnote.weight(.medium)).foregroundStyle(isGood ? Color.good : Color.inkFaint)
    }
}

struct DismissButton: View {
    let card: Card
    var label = "Dismiss"
    @Environment(\.chat) private var chat
    @State private var isBusy = false
    @State private var problem: String?

    var body: some View {
        Button(label, systemImage: "xmark") {
            isBusy = true
            Task {
                do { try await chat?.dismiss(card) } catch { chat?.app.problem = error.localizedDescription }
                isBusy = false
            }
        }
        .labelStyle(.iconOnly).font(.footnote.weight(.semibold)).foregroundStyle(Color.inkFaint)
        .frame(width: 18, height: 18).contentShape(.rect.inset(by: -13))
        .buttonStyle(.plain)
        .disabled(isBusy)
    }
}

private struct ApprovalCard: View {
    let card: Card
    @Environment(\.chat) private var chat

    var body: some View {
        let title = card.text("title"), detail = card.text("detail")
        let page = URL(string: card.text("url")).flatMap { $0.scheme?.hasPrefix("http") == true ? $0 : nil }
        VStack(alignment: .leading, spacing: 12) {
            CardHead(symbol: "checkmark.shield", title: card.isOpen ? "Needs your OK" : title, detail: card.isOpen ? title : detail, state: card.outcome, isGood: card.outcome == "Approved" || card.outcome == "Allowed")
            if card.isOpen {
                if !detail.isEmpty { Text(detail).font(.subheadline).foregroundStyle(Color.inkSoft) }
                Text("Asked from \(card.text("machine"))").font(.footnote).foregroundStyle(Color.inkFaint)
                if let page { Button("Review") { Page.open(page) { [conversation = chat?.conversation, id = card.id] in conversation?.isDecided(card: id) == true } }.buttonStyle(.cardPrimary) }
            }
        }
        .card()
    }
}

private struct PullRequestCard: View {
    let card: Card
    @Environment(\.openURL) private var openURL

    var body: some View {
        let merged = card.outcome == "Merged"
        VStack(alignment: .leading, spacing: 14) {
            CardHead(symbol: merged ? "arrow.trianglehead.merge" : "arrow.trianglehead.pull", title: card.text("title"), detail: detail, tint: card.isOpen ? .good : .inkSoft, state: card.outcome, isGood: merged)
            HStack(spacing: 8) {
                if let url = pullRequest { Button("View PR") { openURL(url) }.buttonStyle(.card(isPrimary: !merged)) }
                if card.isOpen, let preview = URL(string: card.text("preview")), preview.scheme == "https" { Button("Preview") { Page.open(preview) }.buttonStyle(.cardSecondary) }
            }
        }
        .card()
    }

    private var number: Int { Int(card.data["number"]?.number ?? 0) }

    private var detail: String {
        let size = if let added = card.data["additions"]?.number, let removed = card.data["deletions"]?.number { " · +\(Int(added)) −\(Int(removed))" } else { "" }
        return "\(card.text("repo")) #\(number)\(size)"
    }

    private var pullRequest: URL? {
        let parts = card.text("repo").split(separator: "/")
        guard parts.count == 2, number > 0, parts.allSatisfy({ $0.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || "._-".contains($0)) } && $0 != "." && $0 != ".." }) else { return nil }
        return URL(string: "https://github.com/\(card.text("repo"))/pull/\(number)")
    }
}

private struct AutomationCard: View {
    let card: Card
    let bot: Bot
    @State private var isOpen = false

    var body: some View {
        Button { isOpen = true } label: {
            HStack {
                CardHead(symbol: card.text("on") == "event" ? "bolt" : "clock", title: card.text("title"), detail: line)
                if card.isOpen { Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(Color.inkFaint) }
            }
        }
        .buttonStyle(.plain)
        .disabled(!card.isOpen)
        .card(padding: 12)
        .sheet(isPresented: $isOpen) { AutomationView(bot: bot, key: card.text("key")) }
    }

    private var line: String {
        let state = card.outcome ?? (card.flag("paused") ? "Paused" : nil)
        return [state, AutomationLine.text(card.data)].compactMap(\.self).joined(separator: " · ")
    }
}

/// A card of an ability this app has no view of: the web has every one.
private struct OtherCard: View {
    let card: Card
    let bot: Bot
    @Environment(AppModel.self) private var app
    @Environment(\.chat) private var chat
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            CardHead(symbol: "square.stack", title: card.data["title"]?.string ?? "A card", detail: card.data["summary"]?.string ?? "", state: card.outcome)
            if card.isOpen, let chat { Button("Open on the web") { openURL(app.site.url("/bots/\(bot.id)/tabs/\(chat.session.id)")) }.buttonStyle(.cardSecondary) }
        }
        .card()
    }
}
