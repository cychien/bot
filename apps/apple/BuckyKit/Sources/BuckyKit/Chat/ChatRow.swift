import Foundation

/// One row of a conversation as it is drawn.
public struct ChatRow: Identifiable, Hashable, Sendable {
    public enum Content: Hashable, Sendable {
        case owner(Message)
        /// What the owner sent and the server has not said it has.
        case sending(Pending)
        case turn(TurnRow)
        /// The turn that runs, by its id. Its words change all the time, so its own view reads them.
        case live(String)
        /// A card, or words the server says on the bot's behalf.
        case card(Message)
        case note(Message)
        case task(Message)
    }

    public enum Side: Hashable, Sendable { case owner, bot, middle }

    /// The same before and after a message is saved, so its row is not drawn anew.
    public let id: String
    public let content: Content
    /// The run of an automation that this row is the first of.
    public var run: MessageRun?

    public var side: Side {
        switch content {
        case .owner, .sending: .owner
        case .note: .middle
        case .turn, .live, .card, .task: .bot
        }
    }

    /// The message it draws, where a link to one leads.
    public var message: Int? {
        switch content {
        case .owner(let m), .card(let m), .note(let m), .task(let m): m.id
        case .turn(let turn): turn.message
        case .sending, .live: nil
        }
    }

    public static func sent(_ clientId: String) -> String { "sent:\(clientId)" }
    public static func turn(_ id: String) -> String { "turn:\(id)" }
}

/// What a bot said and did in one turn.
public struct TurnRow: Hashable, Sendable {
    public var turn: String?
    public var message: Int?
    public var items: [TimelineItem]
    /// The messages that came into the chat during the turn, by id.
    public var inside: [Int: Message]
    public var work: Work?
    public var reply: String
    public var outcome: Outcome?
    public var mentions: [Mention]

    /// It used tools, so there is something to show of how it got there.
    public var hasWork: Bool { work?.steps.contains { if case .tool = $0 { true } else { false } } ?? false }

    public static func saved(_ message: Message, inside: [Int: Message], mentions: [Mention]) -> TurnRow {
        TurnRow(
            turn: message.turn, message: message.id,
            items: TurnTimeline.items(steps: message.process?.steps ?? [], reply: message.text, files: message.attachments),
            inside: inside, work: message.process, reply: message.text, outcome: message.outcome, mentions: mentions
        )
    }

    public static func live(_ live: LiveTurn, messages: [Message]) -> TurnRow {
        TurnRow(
            turn: live.id, items: TurnTimeline.items(steps: live.steps, draft: live.draft),
            inside: messages.named(in: live.steps), work: live.steps.isEmpty ? nil : Work(steps: live.steps), reply: "",
            mentions: messages.last { $0.turn == live.id && $0.mentions?.isEmpty == false }?.mentions ?? []
        )
    }
}

extension Message {
    /// A line about the chat, which neither side said.
    public var isNote: Bool { role != .owner && role != .bot && card == nil && spoken != true }
}

extension [Message] {
    func named(in steps: [Step]) -> [Int: Message] {
        let ids = steps.messages
        return ids.isEmpty ? [:] : Dictionary(uniqueKeysWithValues: filter { ids.contains($0.id) }.map { ($0.id, $0) })
    }

    /// The rows of these saved messages. `live`: those that a turn drawn below them holds.
    public func rows(live: Set<Int> = [], isReachable: Bool = true) -> [ChatRow] {
        let shown = filter(\.isShown)
        let inside = live.union(shown.compactMap(\.process).flatMap(\.steps).messages)
        var mentions: [String: [Mention]] = [:]
        for message in shown { if let turn = message.turn, let tags = message.mentions, !tags.isEmpty { mentions[turn] = tags } }
        var turns = Set<String>()
        var rows: [ChatRow] = []
        var run: MessageRun?
        for message in shown where !inside.contains(message.id) {
            if message.connectionNotice == true, isReachable || message.id != shown.last?.id { continue }
            var id = "message:\(message.id)"
            let content: ChatRow.Content
            switch message.role {
            case _ where message.task != nil: content = .task(message)
            case .owner:
                if let clientId = message.clientId { id = ChatRow.sent(clientId) }
                content = .owner(message)
            case .bot:
                if let turn = message.turn, turns.insert(turn).inserted { id = ChatRow.turn(turn) }
                content = .turn(.saved(message, inside: message.process.map { shown.named(in: $0.steps) } ?? [:], mentions: message.turn.flatMap { mentions[$0] } ?? []))
            default: content = message.isNote ? .note(message) : .card(message)
            }
            rows.append(ChatRow(id: id, content: content, run: message.run?.tab == run?.tab ? nil : message.run))
            run = message.run
        }
        return rows
    }
}

extension [Step] {
    /// The messages that came into the chat during these steps.
    var messages: Set<Int> { Set(compactMap { if case .message(let id, _) = $0 { id } else { nil } }) }
}
