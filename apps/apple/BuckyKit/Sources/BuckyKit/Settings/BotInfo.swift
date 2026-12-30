import Foundation

/// One setting of a bot. Its body stays as the server sent it, so that saving it keeps what this app does not know.
public struct BotItem: Codable, Hashable, Sendable, Identifiable {
    public enum Kind: String, Lenient {
        case profile, role, skill, memory, automation, ability, unknown
        static let otherwise = Kind.unknown
    }

    public var kind: Kind
    public var key: String
    public var body: [String: JSON]
    public var id: String { "\(kind.rawValue)/\(key)" }

    public init(kind: Kind, key: String, body: [String: JSON]) {
        self.kind = kind
        self.key = key
        self.body = body
    }

    public func text(_ field: String) -> String { body[field]?.string ?? "" }

    var json: JSON { ["kind": .string(kind.rawValue), "key": .string(key), "body": .object(body)] }
}

/// A change in a bot's settings that can be taken back.
public struct BotChange: Decodable, Hashable, Sendable, Identifiable {
    public var id: Int
    public var kind: BotItem.Kind
    public var key: String
    public var version: Int
    public var at: Milliseconds
    public var removed: Bool
    public var undoes: Int?
    public var author: String
    public var memoryTitle: String?
    public var automationTitle: String?
    public var ran: Bool?
    public var rule: Bool?
    public var roleOnly: Bool?
    public var added: Bool?
    public var fixed: Bool?
    public var toggle: Toggle?

    public struct Toggle: Decodable, Hashable, Sendable { public var name: String; public var enabled: Bool }

    private static let kinds: [BotItem.Kind: String] = [.profile: "Profile", .role: "Role", .skill: "Skill", .memory: "Memory", .automation: "Routine", .ability: "Ability"]

    /// What it was made to, as the owner knows it.
    public var name: String { automationTitle ?? memoryTitle ?? toggle?.name ?? (key.isEmpty ? source : key) }
    public var source: String { rule == true ? "Trigger" : roleOnly == true ? "Role" : Self.kinds[kind] ?? "Setting" }
    /// What was done to it, after its name.
    public var action: String {
        if ran == true { return "ran once" }
        let done = undoes != nil ? "reverted" : fixed == true ? "updated" : removed ? "removed" : added == true ? "added" : toggle.map { $0.enabled ? "enabled" : "paused" } ?? "edited"
        return "was \(done)"
    }
}

/// What an ability said it did.
public struct AbilityReport: Decodable, Hashable, Sendable, Identifiable {
    public var id: String
    public var ability: String
    public var text: String
    public var at: Milliseconds
}

/// When an automation runs, and what its last run found.
public struct AutomationRun: Decodable, Hashable, Sendable, Identifiable {
    public struct Chat: Decodable, Hashable, Sendable { public var tab: String; public var title: String }
    public struct Check: Decodable, Hashable, Sendable { public var at: Milliseconds; public var error: String? }

    public var id: String
    public var nextRunAt: Milliseconds?
    public var lastRunAt: Milliseconds?
    public var tab: String?
    public var chat: Chat?
    public var check: Check?
    public var tookMs: Double?
}

/// Everything a bot is set up with.
public struct BotInfo: Decodable, Hashable, Sendable {
    public var scope: String
    public var rev: Int
    /// Whether the bot's computer has the latest.
    public var synced: Bool
    public var detail: String?
    public var items: [BotItem]
    public var history: [BotChange]
    public var reports: [AbilityReport]
    public var runs: [AutomationRun]
    public var connections: [BotConnection]
    public var abilities: [BotAbility]

    private enum Key: String, CodingKey { case scope, rev, synced, detail, items, history, activity, runs, connections, abilities }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        scope = try c.decode(String.self, forKey: .scope)
        rev = try c.decode(Int.self, forKey: .rev)
        synced = try c.decodeIfPresent(Bool.self, forKey: .synced) ?? true
        detail = try c.decodeIfPresent(String.self, forKey: .detail)
        items = try c.readable(BotItem.self, forKey: .items)
        history = try c.readable(BotChange.self, forKey: .history)
        reports = try c.readable(AbilityReport.self, forKey: .activity)
        runs = try c.readable(AutomationRun.self, forKey: .runs)
        connections = try c.readable(BotConnection.self, forKey: .connections)
        abilities = try c.readable(BotAbility.self, forKey: .abilities)
    }

    /// The scope of what holds for every bot.
    public static let everyBot = "*"

    public var profile: BotItem? { items(.profile).first }

    /// The one changed last comes first.
    public var memories: [BotItem] {
        let changed = Dictionary(history.filter { $0.kind == .memory }.map { ($0.key, $0.id) }, uniquingKeysWith: max)
        return items(.memory).sorted { changed[$0.key, default: 0] > changed[$1.key, default: 0] }
    }

    /// What the owner tells every bot.
    public var instructions: String { items(.role).first?.text("text") ?? "" }

    public func items(_ kind: BotItem.Kind) -> [BotItem] { items.filter { $0.kind == kind } }
    public var automations: [Automation] { items.compactMap(Automation.init) }
    /// What its chats wait for, the first to give up on top.
    public var waits: [Automation] { automations.filter { $0.waitsUntil != nil }.sorted { ($0.waitsUntil ?? 0) < ($1.waitsUntil ?? 0) } }
    /// What runs by the clock, those that run only once on top.
    public var routines: [Automation] {
        let all = automations.filter { $0.waitsUntil == nil && !$0.isRule }
        return all.filter { $0.runsOnceAt != nil }.sorted { ($0.runsOnceAt ?? 0) < ($1.runsOnceAt ?? 0) } + all.filter { $0.runsOnceAt == nil }
    }
    public var rules: [Automation] { automations.filter { $0.waitsUntil == nil && $0.isRule } }
    public func automation(_ key: String) -> Automation? { automations.first { $0.id == key } }
    public func run(of key: String) -> AutomationRun? { runs.first { $0.id == key } }
    public func name(of change: BotChange) -> String {
        change.kind == .ability ? abilities.first { $0.id == change.key }?.name ?? change.name : change.name
    }

    public func connection(_ id: String) -> BotConnection? { connections.first { $0.id == id } }

    /// The installed abilities that cannot work without this connector.
    public func abilities(needing connector: String) -> [String] {
        abilities.filter { $0.installed != nil && $0.needs.contains { $0.connector == connector } }.map(\.name)
    }

    /// What sets a rule off, naming the bot's own addresses as the owner knows them.
    public func words(for event: Trigger.Event) -> String {
        event.words(connection: connections.first { $0.id == event.connection && $0.address != nil }?.label)
    }
}

public enum BotEdit: Hashable, Sendable {
    case put(BotItem)
    case remove(BotItem.Kind, key: String)
    case undo(Int)

    var json: JSON {
        switch self {
        case .put(let item): ["op": "put", "item": item.json]
        case .remove(let kind, let key): ["op": "remove", "kind": .string(kind.rawValue), "key": .string(key)]
        case .undo(let id): ["op": "undo", "id": .number(Double(id))]
        }
    }
}

/// A bot's settings on screen: read again whenever they move, and changed from here.
@MainActor @Observable public final class BotSettings {
    public let bot: String
    public private(set) var info: BotInfo?
    public private(set) var problem: String?
    public private(set) var isBusy = false
    @ObservationIgnored private let client: Client
    @ObservationIgnored private var received = 0

    public static let couldNotSave = "Could not save. Check the connection and try again."

    public init(bot: String, client: Client) {
        self.bot = bot
        self.client = client
    }

    public func load() async {
        let before = received
        do {
            receive(try await client.info(bot: bot), since: before)
        } catch is CancellationError {
        } catch { if received == before { problem = error.localizedDescription } }
    }

    public func receive(_ next: BotInfo) { receive(next, since: received) }

    /// A change of a connector can share its revision with a read that was already on its way.
    private func receive(_ next: BotInfo, since before: Int) {
        let isStale = before != received
        received += 1
        problem = nil
        if let info, info.rev > next.rev || (isStale && info.rev == next.rev) { return }
        info = next
    }

    /// Why it was refused, or nil.
    @discardableResult public func apply(_ edit: BotEdit) async -> String? {
        guard let info else { return Self.couldNotSave }
        isBusy = true
        defer { isBusy = false }
        do {
            receive(try await client.change(bot: bot, base: info.rev, edit))
            return nil
        } catch { return (error as? APIError)?.message ?? Self.couldNotSave }
    }

    public func edit(_ connector: String, _ change: JSON) async throws {
        receive(try await client.edit(bot: bot, connector: connector, change))
    }
}
