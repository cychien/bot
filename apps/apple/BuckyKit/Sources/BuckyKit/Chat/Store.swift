import Foundation
import Observation

/// Everything this device knows of the owner's bots, kept up by the server's frames.
@MainActor @Observable public final class Store {
    /// The last event this device has, and the account whose log it counts in; nil until the server said.
    @ObservationIgnored public private(set) var seq: Int?
    public private(set) var account: String?
    public private(set) var isLoaded = false
    public private(set) var bots: [Bot] = []
    public private(set) var sessions: [String: Session] = [:]
    public private(set) var needs: [Need] = []
    /// How many the Inbox lists: what is unread, and what needs the owner, read or not.
    public private(set) var inboxUnread = 0
    /// Moves whenever the inbox changed, so an open one loads again.
    public private(set) var inboxRevision = 0
    /// Moves for each bot whenever its settings changed.
    public private(set) var infoRevision: [String: Int] = [:]
    public private(set) var commands: [String: [Command]] = [:]
    public private(set) var models: [String: [ModelOption]] = [:]
    public private(set) var catalogs: [String: Catalogs] = [:]
    public private(set) var computers: [Computer] = []
    /// The session this device last showed of each bot.
    public private(set) var lastOpened: [String: String] = [:]

    /// The sessions of each bot that lie side by side here, where the screen has room for that.
    private var tabs: [String: [String]] = [:]
    private let hasTabs: Bool

    private var conversations: [String: Conversation] = [:]

    public init(hasTabs: Bool = false) { self.hasTabs = hasTabs }

    // MARK: Reading

    public func bot(_ id: String) -> Bot? { bots.first { $0.id == id } }

    public func conversation(_ session: Session) -> Conversation { conversation(session.id, of: session.bot) }

    public func conversation(_ id: String, of bot: String) -> Conversation {
        if let known = conversations[id] { return known }
        let made = Conversation(id: id, bot: bot)
        conversations[id] = made
        return made
    }

    public func openSessions(of bot: String) -> [Session] {
        sessions.values.filter { $0.bot == bot && $0.closedAt == nil }
    }

    /// Whether History lists a session: the owner had a part in it, or the bot wrote there for them.
    public func isInHistory(_ session: Session) -> Bool {
        if session.automation != nil { return session.joined == true }
        return !session.title.isEmpty || session.view == .terminal || conversations[session.id]?.hasStarted == true
    }

    public func recentSessions(of bot: String) -> [Session] {
        openSessions(of: bot).filter(isInHistory).sorted { $0.lastActivityAt > $1.lastActivityAt }
    }

    /// The session a device opens a bot with: the one it showed last, or else the one used last.
    public func currentSession(of bot: String) -> Session? {
        if let last = lastOpened[bot].flatMap({ sessions[$0] }), last.closedAt == nil { return last }
        return openSessions(of: bot).filter { $0.automation == nil || $0.joined == true }.max { $0.lastActivityAt < $1.lastActivityAt }
    }

    public func tabs(of bot: String) -> [Session] { (tabs[bot] ?? []).compactMap { sessions[$0] } }

    public struct Place: Hashable, Sendable {
        public var session: String
        public var message: Int?
    }

    /// Where opening a bot leads: to what needs the owner, to its newest unread reply, or to where they were.
    public func landing(of bot: String) -> Place? {
        if let need = needs.first(where: { $0.bot == bot }) { return Place(session: need.tab, message: need.id) }
        return newestUnread(of: bot) ?? currentSession(of: bot).map { Place(session: $0.id) }
    }

    public enum Mark: Hashable, Sendable { case needs, running, queued, unread }

    public func mark(of session: Session) -> Mark? {
        if needs.contains(where: { $0.tab == session.id }) { return .needs }
        if session.running { return .running }
        if session.queued { return .queued }
        return unreadReply(in: session) == nil ? nil : .unread
    }

    /// The loudest mark among a bot's sessions other than `shown` and its tabs, which carry their own.
    public func markElsewhere(than shown: String?, of bot: String) -> Mark? {
        let marks = openSessions(of: bot).filter { $0.id != shown && tabs[bot]?.contains($0.id) != true && isInHistory($0) }.map(mark(of:))
        return marks.contains(.needs) ? .needs : marks.contains(.unread) ? .unread : nil
    }

    public func newestUnread(of bot: String) -> Place? {
        openSessions(of: bot).filter(isInHistory).compactMap { session in unreadReply(in: session).map { Place(session: session.id, message: $0.id) } }.max { $0.message ?? 0 < $1.message ?? 0 }
    }

    private func unreadReply(in session: Session) -> Message? {
        guard let conversation = conversations[session.id], let seen = conversation.seen, conversation.messages.last?.id ?? 0 > seen else { return nil }
        return conversation.messages.last { message in
            guard message.id > seen, message.role != .owner, message.role != .note, message.isShown else { return false }
            if let turn = message.turn, turn.hasPrefix("d:") || (session.automation != nil && (turn.hasPrefix("r:") || turn.hasPrefix("e:"))) { return false }
            if message.outcome?.kind == "stopped" { return false }
            if message.outcome?.kind == "done", message.text.trimmed.isEmpty, message.attachments.isEmpty { return false }
            return !needs.contains { $0.id == message.id }
        }
    }

    public func runningCount(of bot: String) -> Int { sessions.values.count { $0.bot == bot && $0.running } }

    // MARK: Changes made here

    public func add(_ pending: Pending) {
        let conversation = conversation(pending.tab, of: pending.bot)
        // A place that could not be shared gives way to the next try for the same card.
        conversation.pending.removeAll { $0.clientId == pending.clientId || ($0.failed != nil && $0.position != nil && $0.position?.card == pending.position?.card) }
        conversation.pending.append(pending)
    }

    public func discard(_ pending: Pending) {
        conversations[pending.tab]?.pending.removeAll { $0.clientId == pending.clientId }
    }

    /// What was sent and never confirmed. The server takes each client id once, so all of it may go again.
    public var unconfirmed: [Pending] {
        conversations.values.flatMap(\.pending).filter { $0.failed == nil }.sorted { $0.at < $1.at }
    }

    public func isPending(_ clientId: String) -> Bool { conversations.values.contains { $0.pending.contains { $0.clientId == clientId } } }

    public func addOlder(_ messages: [Message], to id: String, of bot: String, complete: Bool) {
        let conversation = conversation(id, of: bot)
        conversation.merge(messages)
        conversation.isComplete = complete
    }

    public func take(_ session: Session) {
        sessions[session.id] = session
        if let seen = session.seen { conversation(session).see(seen) }
        if session.closedAt != nil { drop(session.id, of: session.bot) }
    }

    private func drop(_ id: String, of bot: String) {
        if lastOpened[bot] == id { lastOpened[bot] = nil }
        if tabs[bot]?.contains(id) == true { tabs[bot]?.removeAll { $0 == id } }
    }

    /// A session made here, shown before the server says so.
    public func addSession(of bot: Bot) -> Session {
        let session = Session(id: UUID().uuidString.lowercased(), bot: bot.id, title: "", main: false, running: false, queued: false, lastActivityAt: Date.now.milliseconds, model: bot.model, effort: bot.model.flatMap { bot.efforts?[$0] } ?? bot.efforts?["default"], harness: bot.harness)
        sessions[session.id] = session
        conversation(session).isComplete = true
        return session
    }

    public func take(_ bot: Bot) {
        if let at = bots.firstIndex(where: { $0.id == bot.id }) { bots[at] = bot } else { bots.append(bot) }
    }

    public func arrange(_ ids: [String]) {
        let place = Dictionary(ids.enumerated().map { ($1, $0) }) { first, _ in first }
        bots = bots.enumerated().sorted { (place[$0.element.id] ?? ids.count, $0.offset) < (place[$1.element.id] ?? ids.count, $1.offset) }.map(\.element)
    }

    public func show(_ session: Session) {
        if lastOpened[session.bot] != session.id { lastOpened[session.bot] = session.id }
        if hasTabs, tabs[session.bot]?.contains(session.id) != true { tabs[session.bot, default: []].append(session.id) }
    }

    /// Takes a session's tab away here and answers the one that takes its place: the next, or else the one before. The
    /// session itself stays in History.
    @discardableResult public func closeTab(_ session: Session) -> Session? {
        guard let at = tabs[session.bot]?.firstIndex(of: session.id) else { return nil }
        drop(session.id, of: session.bot)
        let left = tabs(of: session.bot)
        return left.indices.contains(at) ? left[at] : left.last
    }

    /// The newest message of a session that the owner saw, on any device.
    public func seen(in id: String) -> Int { max(conversations[id]?.seen ?? 0, sessions[id]?.seen ?? 0) }

    public func see(_ message: Int, in id: String) { conversations[id]?.see(message) }

    // MARK: Frames

    public func apply(_ frame: ServerFrame) {
        switch frame {
        case .snapshot(let snapshot): apply(snapshot)
        case .event(let seq, let event):
            self.seq = max(self.seq ?? 0, seq)
            apply(event)
        case .ready(let ready):
            seq = ready.seq
            account = ready.account ?? account
            inboxUnread = ready.inboxUnread
            if needs != ready.needs { needs = ready.needs }
            computers = ready.computers
            for turn in ready.turns { conversation(turn.tab, of: turn.bot).take(turn) }
            isLoaded = true
        case .sent(_, let message): take(message)
        case .made(_, let bot): take(bot)
        case .step(let turn, let tab, let steps): conversations[tab]?.fold(steps, into: turn)
        case .delta(let turn, let tab, let text): conversations[tab]?.draft(text, in: turn)
        case .computers(let computers): self.computers = computers
        case .refused(let clientId, let reason):
            for conversation in conversations.values {
                if let at = conversation.pending.firstIndex(where: { $0.clientId == clientId }) { conversation.pending[at].failed = reason }
            }
        case .view, .unknown: break
        }
    }

    private func take(_ message: Message) { conversation(message.tab, of: message.bot).take(message) }

    private func apply(_ snapshot: Snapshot) {
        if let account, let next = snapshot.account, next != account { forget() }
        seq = snapshot.seq
        account = snapshot.account ?? account
        bots = snapshot.bots
        let kept = Set(lastOpened.values).union(tabs.values.joined())
        let sent = Set(snapshot.tabs.map(\.id))
        let known = Set(bots.map(\.id))
        // A session open here that the snapshot had no room for stays.
        let leftOut = sessions.values.filter { kept.contains($0.id) && !sent.contains($0.id) && $0.closedAt == nil && known.contains($0.bot) }
        sessions = Dictionary((leftOut + snapshot.tabs).map { ($0.id, $0) }) { _, last in last }
        lastOpened = lastOpened.filter { sessions[$1] != nil }
        tabs = tabs.mapValues { $0.filter { sessions[$0].map { $0.closedAt == nil } == true } }
        needs = snapshot.needs
        inboxUnread = snapshot.inboxUnread
        inboxRevision += 1
        commands = snapshot.commands
        models = snapshot.models
        catalogs = snapshot.catalogs
        computers = snapshot.computers

        let messages = Dictionary(grouping: snapshot.messages, by: \.tab)
        let turns = Dictionary(grouping: snapshot.turns, by: \.tab)
        for id in Set(conversations.keys).union(messages.keys).union(turns.keys) {
            guard let bot = sessions[id]?.bot ?? messages[id]?.first?.bot ?? turns[id]?.first?.bot else {
                conversations[id] = nil
                continue
            }
            let conversation = conversation(id, of: bot)
            conversation.messages = (messages[id] ?? []).sorted { $0.id < $1.id }
            conversation.isComplete = false
            conversation.turns = []
            for turn in turns[id] ?? [] { conversation.take(turn) }
            let confirmed = Set(conversation.messages.compactMap(\.clientId))
            conversation.pending.removeAll { confirmed.contains($0.clientId) }
        }
        for session in sessions.values { if let seen = session.seen { conversation(session).see(seen) } }
        isLoaded = true
    }

    private func apply(_ event: Event) {
        switch event {
        case .info(let bot): infoRevision[bot, default: 0] += 1
        case .inbox(let unread, let needs):
            inboxUnread = unread
            if self.needs != needs { self.needs = needs }
            inboxRevision += 1
        case .message(let message): take(message)
        case .filesExpired(let keys):
            let gone = Set(keys)
            for conversation in conversations.values where conversation.messages.contains(where: { $0.attachments.contains { gone.contains($0.key) } }) {
                for m in conversation.messages.indices {
                    for a in conversation.messages[m].attachments.indices where gone.contains(conversation.messages[m].attachments[a].key) { conversation.messages[m].attachments[a].expired = true }
                }
            }
        case .unsent(let message, _): conversations[message.tab]?.messages.removeAll { $0.id == message.id }
        case .turn(let turn): conversation(turn.tab, of: turn.bot).take(turn)
        case .bot(let bot): take(bot)
        case .session(let session): take(session)
        case .sessionGone(let bot, let id):
            sessions[id] = nil
            conversations[id] = nil
            drop(id, of: bot)
        case .commands(let bot, let commands): self.commands[bot] = commands
        case .models(let bot, let models): self.models[bot] = models
        case .catalog(let bot, let harness, let models): catalogs[bot, default: [:]][harness] = models
        case .order(let ids): arrange(ids)
        case .botGone(let id):
            bots.removeAll { $0.id == id }
            for session in sessions.values where session.bot == id { conversations[session.id] = nil }
            sessions = sessions.filter { $1.bot != id }
            lastOpened[id] = nil
            tabs[id] = nil
        case .unknown: break
        }
    }

    public func forget() {
        seq = nil
        account = nil
        isLoaded = false
        bots = []
        sessions = [:]
        needs = []
        inboxUnread = 0
        infoRevision = [:]
        commands = [:]
        models = [:]
        catalogs = [:]
        computers = []
        lastOpened = [:]
        tabs = [:]
        conversations = [:]
    }

    // MARK: On disk

    /// What is worth keeping on the device: the latest messages of each bot's recent sessions, as a snapshot brings them.
    public struct Saved: Codable, Sendable {
        static let format = 1
        static let messages = 50
        static let conversations = 12

        var format: Int
        var seq: Int?
        var account: String?
        var bots: [Bot]
        var sessions: [Session]
        var messages: [String: [Message]]
        var complete: [String]
        var turns: [LiveTurn]
        var pending: [Pending]
        var seen: [String: Int]
        var needs: [Need]
        var inboxUnread: Int
        var commands: [String: [Command]]
        var models: [String: [ModelOption]]
        var catalogs: [String: Catalogs]
        var lastOpened: [String: String]
        var tabs: [String: [String]]?
    }

    public var saved: Saved {
        var kept = Set(lastOpened.values).union(tabs.values.joined())
        for bot in bots {
            let recent = openSessions(of: bot.id).filter { conversations[$0.id]?.messages.isEmpty == false }.sorted { $0.lastActivityAt > $1.lastActivityAt }
            kept.formUnion(recent.prefix(Saved.conversations).map(\.id))
        }
        let written = conversations.filter { kept.contains($0.key) }
        return Saved(
            format: Saved.format, seq: seq, account: account, bots: bots, sessions: Array(sessions.values),
            messages: written.mapValues { Array($0.messages.suffix(Saved.messages)) },
            complete: written.filter { $1.isComplete && $1.messages.count <= Saved.messages }.map(\.key),
            turns: conversations.values.flatMap(\.turns).map { LiveTurn(turn: $0.turn, steps: $0.steps, draft: "") },
            pending: conversations.values.flatMap(\.pending).filter { $0.position == nil },
            seen: conversations.compactMapValues(\.seen),
            needs: needs, inboxUnread: inboxUnread, commands: commands, models: models, catalogs: catalogs, lastOpened: lastOpened, tabs: tabs
        )
    }

    public func restore(_ saved: Saved) {
        guard saved.format == Saved.format, seq == nil else { return }
        seq = saved.account == nil ? nil : saved.seq
        account = saved.account
        bots = saved.bots
        sessions = Dictionary(saved.sessions.map { ($0.id, $0) }) { _, last in last }
        needs = saved.needs
        inboxUnread = saved.inboxUnread
        commands = saved.commands
        models = saved.models
        catalogs = saved.catalogs
        lastOpened = saved.lastOpened
        tabs = saved.tabs ?? [:]
        for (id, messages) in saved.messages {
            guard let bot = sessions[id]?.bot ?? messages.first?.bot else { continue }
            let conversation = conversation(id, of: bot)
            conversation.messages = messages
            conversation.isComplete = saved.complete.contains(id)
        }
        for turn in saved.turns { conversation(turn.turn.tab, of: turn.turn.bot).turns.append(turn) }
        for pending in saved.pending { conversation(pending.tab, of: pending.bot).pending.append(pending) }
        for (id, seen) in saved.seen { if let bot = sessions[id]?.bot { conversation(id, of: bot).see(seen) } }
        isLoaded = !bots.isEmpty
    }
}
