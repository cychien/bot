import Foundation
import Observation

/// A message this device sent that the server has not confirmed yet.
public struct Pending: Codable, Hashable, Sendable, Identifiable {
    public var clientId: String
    public var bot: String
    public var tab: String
    public var text: String
    public var attachments: [Attachment]
    public var mentions: [Mention]
    public var at: Milliseconds
    public var failed: String?
    /// Never written to disk, and gone with the app: a place shared for one question is not kept.
    public var position: SharedPosition?

    public var id: String { clientId }

    private enum CodingKeys: String, CodingKey { case clientId, bot, tab, text, attachments, mentions, at, failed }

    public init(clientId: String = UUID().uuidString.lowercased(), bot: String, tab: String, text: String, attachments: [Attachment] = [], mentions: [Mention] = [], at: Milliseconds = Date.now.milliseconds, position: SharedPosition? = nil) {
        self.clientId = clientId
        self.bot = bot
        self.tab = tab
        self.text = text
        self.attachments = attachments
        self.mentions = mentions
        self.at = at
        self.position = position
    }

    public var frame: ClientFrame {
        .send(bot: bot, session: tab, clientId: clientId, text: text, attachments: attachments, mentions: mentions, position: position)
    }
}

public struct LiveTurn: Codable, Hashable, Sendable, Identifiable {
    public var turn: Turn
    public var steps: [Step]
    public var draft: String

    public var id: String { turn.id }

    /// A message arrives as its throttled draft and as a step the wire may clip, in either order: one of them stays, with
    /// the most words.
    mutating func settleDraft() {
        guard !draft.isEmpty, let at = steps.lastIndex(where: { if case .text = $0 { true } else { false } }), case .text(let text, let answer) = steps[at] else { return }
        if text.utf8.starts(with: draft.utf8) {
            draft = ""
        } else if text.utf16.count >= TurnTimeline.textLimit, draft.utf16.starts(with: text.utf16.prefix(TurnTimeline.textLimit - 1)) {
            steps[at] = .text(draft, answer: answer)
            draft = ""
        }
    }
}

/// One session's messages and what runs in it.
@MainActor @Observable public final class Conversation: Identifiable {
    public nonisolated let id: String
    public nonisolated let bot: String
    public internal(set) var messages: [Message] = [] { didSet { drawn = nil } }
    /// Its oldest message is loaded.
    public internal(set) var isComplete = false
    public internal(set) var turns: [LiveTurn] = [] { didSet { settle() } }
    /// A turn that ended before its saved reply came: it stays drawn until then.
    public internal(set) var closing: LiveTurn? { didSet { settle() } }
    public private(set) var standing = Standing()
    public internal(set) var pending: [Pending] = []
    /// The newest message the owner saw; a later one of the bot's is unread.
    public internal(set) var seen: Int?

    /// What the turns come to that moves only now and then, unlike `turns`, which change with every word written.
    public struct Standing: Hashable, Sendable {
        /// The turn drawn below the messages.
        public var shown: String?
        /// The messages that came into the chat during it.
        var inside: Set<Int> = []
        /// A turn runs or waits.
        public var isBusy = false
        public var isStopping = false
        public var readsNothing = false
        /// When what runs began.
        public var since: Date?
        /// The turns that the owner's messages become if the running one, which has not read them, never does.
        public var unread: [String: Turn] = [:]
    }

    @ObservationIgnored private var drawn: (rows: [ChatRow], inside: Set<Int>, isReachable: Bool)?

    init(id: String, bot: String) {
        self.id = id
        self.bot = bot
    }

    /// Everything the chat draws, from the oldest message this device has to what the owner just sent.
    public func rows(isReachable: Bool) -> [ChatRow] {
        let saved = savedRows(inside: standing.inside, isReachable: isReachable)
        if let shown = standing.shown { return saved + [ChatRow(id: saved.contains { $0.id == ChatRow.turn(shown) } ? "live:\(shown)" : ChatRow.turn(shown), content: .live(shown))] }
        return saved + pending.map { ChatRow(id: ChatRow.sent($0.clientId), content: .sending($0)) }
    }

    private func savedRows(inside: Set<Int>, isReachable: Bool) -> [ChatRow] {
        let messages = messages
        if let drawn, drawn.inside == inside, drawn.isReachable == isReachable { return drawn.rows }
        let rows = messages.rows(live: inside, isReachable: isReachable)
        drawn = (rows, inside, isReachable)
        return rows
    }

    /// The turn drawn below the messages, with what it wrote so far.
    public var shown: LiveTurn? {
        if let closing { return closing }
        guard let live, live.turn.team != "waiting" else { return nil }
        return live
    }

    /// The last thing either side said, not an automation's or a note.
    public var latest: Message? { messages.last { $0.role == .owner || ($0.role == .bot && $0.run == nil) } }

    /// Anything but the server's notes, such as "X is ready.".
    public var hasStarted: Bool { messages.contains { $0.role != .note } }

    /// Nothing was said, nothing is on its way, and no older message is missing on this device.
    public var isFresh: Bool { standing.shown == nil && pending.isEmpty && !hasStarted && (isComplete || !messages.isEmpty) }

    /// The running reply stays on screen while the bot considers a queued follow-up.
    public var live: LiveTurn? {
        turns.last { $0.turn.state == .started } ?? turns.last { $0.turn.state != .queued } ?? turns.first { $0.turn.team == "waiting" } ?? turns.last
    }

    private func settle() {
        let shown = shown
        let live = live?.turn
        let now = Standing(shown: shown?.id, inside: shown?.steps.messages ?? [], isBusy: !turns.isEmpty, isStopping: live?.stopping == true, readsNothing: live?.readsNothing == true, since: live?.startedAt.map(Date.init(milliseconds:)), unread: unreadTurns)
        if standing != now { standing = now }
    }

    private var unreadTurns: [String: Turn] {
        guard let live, live.turn.isTaken, live.turn.stopping != true else { return [:] }
        var waits: [String: Turn] = [:]
        for turn in turns.map(\.turn) where turn.id != live.id && !turn.isTaken {
            if turn.team != nil { break }
            waits[turn.id] = turn
        }
        return waits
    }

    /// The question that still waits for the owner: a message of theirs answers every open one.
    public var openQuestion: Card? {
        guard let asked = messages.last(where: { $0.card?.ability == Card.builtIn && $0.card?.card == "question" && $0.card?.state == .open }) else { return nil }
        return saidAfter(asked) == nil ? asked.card : nil
    }

    /// Whether what a card asked for was decided, here or anywhere else.
    public func isDecided(card: String) -> Bool { messages.contains { $0.card?.id == card && $0.card?.state != .open } }

    /// What the owner said first after a card, sent or on its way.
    public func saidAfter(_ card: Message) -> String? {
        messages.first { $0.role == .owner && $0.id > card.id }?.text ?? pending.first { $0.failed == nil }?.text
    }

    func merge(_ added: [Message]) {
        if let one = added.first, added.count == 1, one.id > messages.last?.id ?? 0 {
            messages.append(one)
            return
        }
        var byID = Dictionary(messages.map { ($0.id, $0) }) { _, last in last }
        for message in added { byID[message.id] = message }
        messages = byID.values.sorted { $0.id < $1.id }
    }

    func take(_ message: Message) {
        if let card = message.card?.id, messages.contains(where: { $0.card?.id == card && $0.id != message.id }) {
            messages.removeAll { $0.card?.id == card && $0.id != message.id }
        }
        let previous = messages.last { $0.id != message.id }?.id ?? 0
        if message.role == .bot, seen == nil, message.id > previous { seen = previous }
        merge([message])
        if message.role == .bot, closing?.id == message.turn { closing = nil }
        if let clientId = message.clientId, pending.contains(where: { $0.clientId == clientId }) { pending.removeAll { $0.clientId == clientId } }
    }

    func take(_ turn: Turn) {
        let at = turns.firstIndex { $0.id == turn.id }
        if turn.state == .finished {
            guard let at else { return }
            let ended = turns.remove(at: at)
            if ended.turn.isTaken, !ended.steps.isEmpty || !ended.draft.isEmpty, !messages.contains(where: { $0.role == .bot && $0.turn == turn.id }) { closing = ended }
            return
        }
        let last = at.map { turns[$0] }
        let next = LiveTurn(turn: turn, steps: turn.steps.isEmpty ? last?.steps ?? [] : turn.steps, draft: turn.state == .started ? last?.draft ?? "" : "")
        if let at { turns[at] = next } else { turns.append(next) }
    }

    func fold(_ steps: [Step], into turn: String) {
        guard let at = turns.firstIndex(where: { $0.id == turn }) else { return }
        var next = turns[at]
        next.steps = next.steps.folding(steps)
        next.settleDraft()
        if steps.contains(where: { if case .text = $0 { true } else { false } }) { next.draft = "" }
        turns[at] = next
    }

    func draft(_ text: String, in turn: String) {
        guard let at = turns.firstIndex(where: { $0.id == turn }) else { return }
        var next = turns[at]
        next.draft = text
        next.settleDraft()
        if next != turns[at] { turns[at] = next }
    }

    /// The saved reply of a turn that ended is overdue.
    public func giveUpClosing() { closing = nil }

    func see(_ id: Int?) {
        if let id, id > seen ?? -1 { seen = id }
    }
}
