import Foundation

// The shapes of services/chat/src/clientwire.ts. A newer server may say more than this app knows, so an unknown kind
// never fails a frame.

public struct Bot: Codable, Hashable, Sendable, Identifiable {
    public enum State: String, Lenient { case ready, making, failed, deleting; static let otherwise = ready }

    public var id: String
    public var name: String
    public var online: Bool
    public var state: State
    public var paused: Bool
    public var alone: Bool?
    public var aloneHours: Double?
    public var waiting: Int?
    public var queued: Bool?
    public var unreachable: Bool?
    public var job: String?
    public var specialty: String?
    public var model: String?
    public var efforts: [String: String]?
    public var harness: String
    public var harnesses: [String]?
    public var provider: String?
    public var avatar: String?
    /// Never changes, so it also tells this bot from a later one under its id.
    public var avatarSeed: String
    public var look: String?
    public var worktrees: [Worktree]?

    /// Draws the look it has now.
    public var seed: String { look ?? avatarSeed }
}

public struct Worktree: Codable, Hashable, Sendable, Identifiable {
    public struct Preview: Codable, Hashable, Sendable {
        public var url: String
        public var until: Milliseconds
    }

    public var id: String
    public var repo: String
    public var name: String
    public var tab: String?
    public var usedAt: Milliseconds
    public var changes: Int
    public var preview: Preview?
}

/// One conversation with a bot; the server calls it a tab.
public struct Session: Codable, Hashable, Sendable, Identifiable {
    public enum Mode: String, Lenient { case chat, terminal, returning; static let otherwise = chat }

    public struct Wait: Codable, Hashable, Sendable, Identifiable {
        public var id: String
        public var title: String
        public var on: String
        public var until: Milliseconds
    }

    public var id: String
    public var bot: String
    public var title: String
    public var main: Bool
    public var closedAt: Milliseconds?
    public var running: Bool
    public var queued: Bool
    public var lastActivityAt: Milliseconds
    public var model: String?
    public var effort: String?
    public var harness: String
    public var view: Mode?
    public var ticket: String?
    public var standalone: Bool?
    public var automation: String?
    public var joined: Bool?
    public var openedBy: String?
    public var seen: Int?
    public var waits: [Wait]?

    public static func mainID(of bot: String) -> String { "main:\(bot)" }
}

public struct Attachment: Codable, Hashable, Sendable, Identifiable {
    public var key: String
    public var name: String
    public var mime: String
    public var size: Int
    public var expired: Bool?

    public var id: String { key }

    public init(key: String, name: String, mime: String, size: Int, expired: Bool? = nil) {
        self.key = key
        self.name = name
        self.mime = mime
        self.size = size
        self.expired = expired
    }
}

public struct Mention: Codable, Hashable, Sendable {
    public var bot: String
    public var seed: String
    public var name: String
    /// Counted in UTF-16 units, as the server counts it.
    public var start: Int

    public init(bot: String, seed: String, name: String, start: Int) {
        self.bot = bot
        self.seed = seed
        self.name = name
        self.start = start
    }
}

public struct Card: Codable, Hashable, Sendable, Identifiable {
    public enum State: String, Lenient { case open, closed; static let otherwise = closed }

    public var id: String
    public var ability: String
    public var card: String
    public var data: [String: JSON]
    public var autoMerge: Bool?
    public var state: State
    public var outcome: String?

    public static let builtIn = "bucky"

    public init(id: String, ability: String, card: String, data: [String: JSON], autoMerge: Bool? = nil, state: State, outcome: String? = nil) {
        self.id = id
        self.ability = ability
        self.card = card
        self.data = data
        self.autoMerge = autoMerge
        self.state = state
        self.outcome = outcome
    }
}

public struct Outcome: Codable, Hashable, Sendable {
    public enum Recovery: String, Lenient { case available, resumed; static let otherwise = resumed }

    public var kind: String
    public var message: String?
    public var reason: String?
    public var by: String?
    public var lost: Bool?
    public var until: Milliseconds?
    public var recovery: Recovery?
    public var nativeUnavailable: Bool?

    public init(kind: String, message: String? = nil, reason: String? = nil, by: String? = nil, lost: Bool? = nil, until: Milliseconds? = nil, recovery: Recovery? = nil) {
        self.kind = kind
        self.message = message
        self.reason = reason
        self.by = by
        self.lost = lost
        self.until = until
        self.recovery = recovery
    }
}

/// One step of how a turn got to its reply.
public enum Step: Codable, Hashable, Sendable {
    case text(String, answer: Bool?)
    case tool(id: String?, name: String, summary: String, failed: Bool?)
    case result(id: String, failed: Bool)
    /// Words that the reply holds, from one of its UTF-16 units to another.
    case said(from: Int, to: Int)
    case file(Attachment, during: Bool)
    case message(Int, during: Bool)
    case unknown

    private enum Key: String, CodingKey { case kind, text, answer, id, name, summary, failed, from, to, file, during }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "text": self = .text(try c.decode(String.self, forKey: .text), answer: try c.decodeIfPresent(Bool.self, forKey: .answer))
        case "tool": self = .tool(id: try c.decodeIfPresent(String.self, forKey: .id), name: try c.decode(String.self, forKey: .name), summary: try c.decodeIfPresent(String.self, forKey: .summary) ?? "", failed: try c.decodeIfPresent(Bool.self, forKey: .failed))
        case "result": self = .result(id: try c.decode(String.self, forKey: .id), failed: try c.decode(Bool.self, forKey: .failed))
        case "said": self = .said(from: try c.decode(Int.self, forKey: .from), to: try c.decode(Int.self, forKey: .to))
        case "file": self = .file(try c.decode(Attachment.self, forKey: .file), during: try c.decodeIfPresent(Bool.self, forKey: .during) ?? false)
        case "message": self = .message(try c.decode(Int.self, forKey: .id), during: try c.decodeIfPresent(Bool.self, forKey: .during) ?? false)
        default: self = .unknown
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: Key.self)
        switch self {
        case .text(let text, let answer):
            try c.encode("text", forKey: .kind)
            try c.encode(text, forKey: .text)
            try c.encodeIfPresent(answer, forKey: .answer)
        case .tool(let id, let name, let summary, let failed):
            try c.encode("tool", forKey: .kind)
            try c.encodeIfPresent(id, forKey: .id)
            try c.encode(name, forKey: .name)
            try c.encode(summary, forKey: .summary)
            try c.encodeIfPresent(failed, forKey: .failed)
        case .result(let id, let failed):
            try c.encode("result", forKey: .kind)
            try c.encode(id, forKey: .id)
            try c.encode(failed, forKey: .failed)
        case .said(let from, let to):
            try c.encode("said", forKey: .kind)
            try c.encode(from, forKey: .from)
            try c.encode(to, forKey: .to)
        case .file(let file, let during):
            try c.encode("file", forKey: .kind)
            try c.encode(file, forKey: .file)
            if during { try c.encode(true, forKey: .during) }
        case .message(let id, let during):
            try c.encode("message", forKey: .kind)
            try c.encode(id, forKey: .id)
            if during { try c.encode(true, forKey: .during) }
        case .unknown:
            try c.encode("unknown", forKey: .kind)
        }
    }

    var isMark: Bool {
        switch self {
        case .file, .message: true
        default: false
        }
    }
}

public struct Work: Codable, Hashable, Sendable {
    public var steps: [Step]
    public var omitted: Int
    public var omittedFailures: Int?
    public var durationMs: Milliseconds?

    public init(steps: [Step], omitted: Int = 0, omittedFailures: Int? = nil, durationMs: Milliseconds? = nil) {
        self.steps = steps
        self.omitted = omitted
        self.omittedFailures = omittedFailures
        self.durationMs = durationMs
    }
}

/// A step with a tool call's input and output, loaded when its details open.
public struct TranscriptStep: Codable, Hashable, Sendable {
    public var kind: String
    public var text: String?
    public var id: String?
    public var name: String?
    public var summary: String?
    public var failed: Bool?
    public var detail: String?
    public var output: String?

    public var step: Step {
        switch kind {
        case "text": .text(text ?? "", answer: nil)
        case "tool": .tool(id: id, name: name ?? "", summary: summary ?? "", failed: failed)
        default: .unknown
        }
    }
}

public struct BotTask: Codable, Hashable, Sendable {
    public var bot: String
    public var name: String
    public var tab: String
    public var specialty: String?
}

public struct MessageRun: Codable, Hashable, Sendable {
    public var kind: String
    public var automation: String
    public var title: String
    public var tab: String
}

public struct Message: Codable, Hashable, Sendable, Identifiable {
    public enum Role: String, Lenient { case owner, bot, note, card; static let otherwise = note }

    public var id: Int
    public var bot: String
    public var tab: String
    public var role: Role
    public var text: String
    public var turn: String?
    public var outcome: Outcome?
    public var clientId: String?
    public var attachments: [Attachment]
    public var card: Card?
    public var process: Work?
    public var run: MessageRun?
    public var spoken: Bool?
    public var connectionNotice: Bool?
    public var task: BotTask?
    public var mentions: [Mention]?
    public var at: Milliseconds

    public init(id: Int, bot: String, tab: String, role: Role, text: String, turn: String? = nil, outcome: Outcome? = nil, clientId: String? = nil, attachments: [Attachment] = [], card: Card? = nil, process: Work? = nil, at: Milliseconds) {
        self.id = id
        self.bot = bot
        self.tab = tab
        self.role = role
        self.text = text
        self.turn = turn
        self.outcome = outcome
        self.clientId = clientId
        self.attachments = attachments
        self.card = card
        self.process = process
        self.at = at
    }

    /// What a bot changed of its own settings is kept out of the chat, as on the web.
    public var isShown: Bool { card?.ability != Card.builtIn || card?.card != "change" }
}

public struct Turn: Codable, Hashable, Sendable, Identifiable {
    public enum State: String, Lenient { case queued, sent, accepted, started, finished; static let otherwise = started }

    public var id: String
    public var bot: String
    public var tab: String
    public var state: State
    public var team: String?
    public var startedAt: Milliseconds?
    public var steps: [Step]
    public var stalled: String?
    public var stopping: Bool?
    public var retrying: Bool?
    public var readsNothing: Bool?
    public var sendNow: Bool?

    /// The bot has begun it, so nothing but a broken link keeps it quiet.
    public var isTaken: Bool { state == .accepted || state == .started }
}

public struct ModelOption: Codable, Hashable, Sendable, Identifiable {
    public var value: String
    public var name: String
    public var description: String?
    public var efforts: [String]?
    public var id: String { value }
}

public struct Command: Codable, Hashable, Sendable, Identifiable {
    public var name: String
    public var description: String
    public var id: String { name }
}

/// One thing a bot cannot go on without the owner for.
public struct Need: Codable, Hashable, Sendable, Identifiable {
    public var id: Int
    public var bot: String
    public var tab: String
    public var kind: String
}

public struct InboxItem: Codable, Hashable, Sendable, Identifiable {
    public var id: Int
    public var bot: String
    public var tab: String
    public var title: String
    public var kind: String
    public var summary: String
    public var at: Milliseconds
    public var read: Bool

    static let requests: Set<String> = ["question", "approval", "review", "connection"]
    static let blockers: Set<String> = requests.union(["blocked", "native"])

    public var needsOwner: Bool { Self.blockers.contains(kind) }
    /// No card in the chat closes it, so the owner may dismiss it here.
    public var isDismissible: Bool { needsOwner && !Self.requests.contains(kind) }

    private static let sources = [
        "finished": "Finished", "routine": "Routine", "trigger": "Trigger", "question": "Question", "review": "Review requested", "pull": "Pull request", "approval": "Approval needed",
        "connection": "Connection request", "alert": "Alert", "error": "Run failed", "blocked": "Waiting for you", "native": "Native interaction",
    ]
    public var source: String { Self.sources[kind] ?? "Notification" }

    /// What keeps a bot from going on comes before the session it is about.
    public var headline: String { needsOwner && !summary.isEmpty ? summary : title.isEmpty ? source : title }
    public var detail: String { needsOwner && !summary.isEmpty ? title : summary }
}

public struct InboxPage: Decodable, Hashable, Sendable {
    public var items: [InboxItem]
    public var more: Bool

    private enum Key: String, CodingKey { case items, more }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        items = try c.readable(InboxItem.self, forKey: .items)
        more = try c.decode(Bool.self, forKey: .more)
    }
}

public struct SessionItem: Codable, Hashable, Sendable, Identifiable {
    public var tab: Session
    public var line: String
    public var message: Int?
    public var id: String { tab.id }
}

public struct SessionPage: Decodable, Hashable, Sendable {
    public var items: [SessionItem]
    public var next: String?

    private enum Key: String, CodingKey { case items, next }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        items = try c.readable(SessionItem.self, forKey: .items)
        next = try c.decodeIfPresent(String.self, forKey: .next)
    }
}

/// A computer of the owner that lends its bots something.
public struct Computer: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var lends: [String]
    /// It is there now.
    public var here: Bool
    public var seenAt: Milliseconds
}
