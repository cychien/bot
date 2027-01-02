import Foundation

public typealias Catalogs = [String: [ModelOption]]

public struct Snapshot: Decodable, Sendable {
    public var seq: Int
    public var account: String?
    public var bots: [Bot]
    public var tabs: [Session]
    public var messages: [Message]
    public var turns: [Turn]
    public var commands: [String: [Command]]
    public var models: [String: [ModelOption]]
    public var catalogs: [String: Catalogs]
    public var inboxUnread: Int
    public var needs: [Need]
    public var computers: [Computer]

    private enum Key: String, CodingKey { case seq, account, bots, tabs, messages, turns, commands, models, catalogs, inboxUnread, needs, computers }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        seq = try c.decode(Int.self, forKey: .seq)
        account = try c.decodeIfPresent(String.self, forKey: .account)
        bots = try c.readable(Bot.self, forKey: .bots)
        tabs = try c.readable(Session.self, forKey: .tabs)
        messages = try c.readable(Message.self, forKey: .messages)
        turns = try c.readable(Turn.self, forKey: .turns)
        commands = try c.decodeIfPresent([String: [Command]].self, forKey: .commands) ?? [:]
        models = try c.decodeIfPresent([String: [ModelOption]].self, forKey: .models) ?? [:]
        catalogs = try c.decodeIfPresent([String: Catalogs].self, forKey: .catalogs) ?? [:]
        inboxUnread = try c.decodeIfPresent(Int.self, forKey: .inboxUnread) ?? 0
        needs = try c.readable(Need.self, forKey: .needs)
        computers = try c.readable(Computer.self, forKey: .computers)
    }
}

/// The end of a catch-up: what the event log does not carry.
public struct Ready: Decodable, Sendable {
    public var seq: Int
    public var account: String?
    public var turns: [Turn]
    public var inboxUnread: Int
    public var needs: [Need]
    public var computers: [Computer]

    private enum Key: String, CodingKey { case seq, account, turns, inboxUnread, needs, computers }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        seq = try c.decode(Int.self, forKey: .seq)
        account = try c.decodeIfPresent(String.self, forKey: .account)
        turns = try c.readable(Turn.self, forKey: .turns)
        inboxUnread = try c.decodeIfPresent(Int.self, forKey: .inboxUnread) ?? 0
        needs = try c.readable(Need.self, forKey: .needs)
        computers = try c.readable(Computer.self, forKey: .computers)
    }
}

public enum Event: Sendable {
    case info(bot: String)
    case inbox(unread: Int, needs: [Need])
    case message(Message)
    case filesExpired(keys: [String])
    case unsent(Message, by: String?)
    case turn(Turn)
    case bot(Bot)
    case session(Session)
    case sessionGone(bot: String, id: String)
    case commands(bot: String, [Command])
    case models(bot: String, [ModelOption])
    case catalog(bot: String, harness: String, [ModelOption])
    case order([String])
    case botGone(String)
    case unknown
}

public enum ServerFrame: Decodable, Sendable {
    case snapshot(Snapshot)
    case event(seq: Int, Event)
    case ready(Ready)
    case sent(clientId: String, Message)
    case made(clientId: String, Bot)
    case step(turn: String, tab: String, [Step])
    case delta(turn: String, tab: String, text: String)
    case computers([Computer])
    case view(tab: String, view: String, ticket: String?, reason: String?)
    case refused(clientId: String?, reason: String)
    case unknown

    private enum Key: String, CodingKey {
        case t, seq, kind, bot, tab, id, unread, needs, message, keys, by, turn, commands, models, harness, bots, clientId, steps, text, computers, view, terminal, reason
    }

    private struct Terminal: Decodable { var ticket: String }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        func string(_ key: Key) throws -> String { try c.decode(String.self, forKey: key) }
        switch try string(.t) {
        case "snapshot": self = .snapshot(try Snapshot(from: decoder))
        case "event": self = .event(seq: try c.decode(Int.self, forKey: .seq), Self.event(in: c))
        case "ready": self = .ready(try Ready(from: decoder))
        case "sent": self = .sent(clientId: try string(.clientId), try c.decode(Message.self, forKey: .message))
        case "made": self = .made(clientId: try string(.clientId), try c.decode(Bot.self, forKey: .bot))
        case "step": self = .step(turn: try string(.turn), tab: try string(.tab), try c.readable(Step.self, forKey: .steps))
        case "delta": self = .delta(turn: try string(.turn), tab: try string(.tab), text: try string(.text))
        case "computers": self = .computers(try c.readable(Computer.self, forKey: .computers))
        case "view": self = .view(tab: try string(.tab), view: try string(.view), ticket: try c.decodeIfPresent(Terminal.self, forKey: .terminal)?.ticket, reason: try c.decodeIfPresent(String.self, forKey: .reason))
        case "refused": self = .refused(clientId: try c.decodeIfPresent(String.self, forKey: .clientId), reason: try string(.reason))
        default: self = .unknown
        }
    }

    /// An event this app cannot read still moves the cursor, or every connection would ask for it again.
    private static func event(in c: KeyedDecodingContainer<Key>) -> Event {
        func string(_ key: Key) throws -> String { try c.decode(String.self, forKey: key) }
        do {
            switch try string(.kind) {
            case "info": return .info(bot: try string(.bot))
            case "inbox": return .inbox(unread: try c.decode(Int.self, forKey: .unread), needs: try c.readable(Need.self, forKey: .needs))
            case "message": return .message(try c.decode(Message.self, forKey: .message))
            case "files-expired": return .filesExpired(keys: try c.decode([String].self, forKey: .keys))
            case "unsent": return .unsent(try c.decode(Message.self, forKey: .message), by: try c.decodeIfPresent(String.self, forKey: .by))
            case "turn": return .turn(try c.decode(Turn.self, forKey: .turn))
            case "bot": return .bot(try c.decode(Bot.self, forKey: .bot))
            case "tab": return .session(try c.decode(Session.self, forKey: .tab))
            case "tab-gone": return .sessionGone(bot: try string(.bot), id: try string(.id))
            case "commands": return .commands(bot: try string(.bot), try c.readable(Command.self, forKey: .commands))
            case "models": return .models(bot: try string(.bot), try c.readable(ModelOption.self, forKey: .models))
            case "catalog": return .catalog(bot: try string(.bot), harness: try string(.harness), try c.readable(ModelOption.self, forKey: .models))
            case "order": return .order(try c.decode([String].self, forKey: .bots))
            case "gone": return .botGone(try string(.id))
            default: return .unknown
            }
        } catch {
            return .unknown
        }
    }
}

/// An approximate place the owner shares for one question.
public struct SharedPosition: Codable, Hashable, Sendable {
    public var latitude: Double
    public var longitude: Double
    public var timestamp: Int
    public var radius: Int
    public var card: String
}

public enum ClientFrame: Sendable {
    case hello(since: Int?, timezone: String, language: String)
    case focus(bot: String?, session: String?, here: Bool, opened: Bool = false, composing: Bool = false)
    case send(bot: String, session: String, clientId: String, text: String, attachments: [Attachment], mentions: [Mention], position: SharedPosition?)
    case stop(bot: String, session: String, clientId: String)
    case sendNow(bot: String, session: String)
    case openSession(bot: String, id: String)
    case reopenSession(bot: String, id: String)
    case renameSession(bot: String, id: String, title: String)
    case leaveSession(bot: String, id: String)
    case model(bot: String, session: String, model: String, effort: String?, harness: String?)
    case harness(bot: String, harness: String)
    case alone(bot: String, hours: Int)
    case view(bot: String, session: String, terminal: Bool, columns: Int, rows: Int)
    case make(clientId: String, name: String, job: String, specialty: String, harness: String, provider: String?, avatar: String?)
    case retry(bot: String, turn: String?)
    case rename(bot: String, name: String)
    case order([String])
    case avatar(bot: String, image: String?)
    case look(bot: String, seed: String)
    case removeWorktree(bot: String, id: String)
    case delete(bot: String)
    case inboxRead(id: Int, through: Bool)
    case inboxDismiss(id: Int)
    /// The owner marks a session read without opening it.
    case seen(bot: String, session: String)
    case forgetComputer(id: String)

    public var json: JSON {
        func text(_ value: String?) -> JSON { value.map(JSON.string) ?? .null }
        func int(_ value: Int) -> JSON { .number(Double(value)) }
        func frame(_ t: String, _ fields: [String: JSON]) -> JSON { .object(fields.merging(["t": .string(t)]) { _, new in new }) }

        switch self {
        case .hello(let since, let timezone, let language):
            return frame("hello", ["since": since.map(int) ?? .null, "caps": ["info"], "timezone": .string(timezone), "language": .string(language)])
        case .focus(let bot, let session, let here, let opened, let composing):
            var fields: [String: JSON] = ["bot": text(bot), "tab": text(session), "here": .bool(here)]
            if opened { fields["opened"] = true }
            if composing { fields["composing"] = true }
            return frame("focus", fields)
        case .send(let bot, let session, let clientId, let body, let attachments, let mentions, let position):
            var fields: [String: JSON] = ["bot": .string(bot), "tab": .string(session), "clientId": .string(clientId), "text": .string(body)]
            fields["attachments"] = .array(attachments.map { ["key": .string($0.key), "name": .string($0.name), "mime": .string($0.mime), "size": int($0.size)] })
            if !mentions.isEmpty { fields["mentions"] = .array(mentions.map { ["bot": .string($0.bot), "seed": .string($0.seed), "name": .string($0.name), "start": int($0.start)] }) }
            if let position {
                fields["position"] = ["latitude": .number(position.latitude), "longitude": .number(position.longitude), "timestamp": int(position.timestamp), "radius": int(position.radius), "card": .string(position.card)]
            }
            return frame("send", fields)
        case .stop(let bot, let session, let clientId):
            return frame("stop", ["bot": .string(bot), "tab": .string(session), "clientId": .string(clientId)])
        case .sendNow(let bot, let session):
            return frame("send-now", ["bot": .string(bot), "tab": .string(session)])
        case .openSession(let bot, let id):
            return frame("tab", ["op": "open", "bot": .string(bot), "tab": .string(id)])
        case .reopenSession(let bot, let id):
            return frame("tab", ["op": "reopen", "bot": .string(bot), "tab": .string(id)])
        case .renameSession(let bot, let id, let title):
            return frame("tab", ["op": "rename", "bot": .string(bot), "tab": .string(id), "title": .string(title)])
        case .leaveSession(let bot, let id):
            return frame("tab", ["op": "leave", "bot": .string(bot), "tab": .string(id)])
        case .model(let bot, let session, let model, let effort, let harness):
            var fields: [String: JSON] = ["bot": .string(bot), "tab": .string(session), "model": .string(model), "effort": text(effort)]
            if let harness { fields["harness"] = .string(harness) }
            return frame("model", fields)
        case .harness(let bot, let harness):
            return frame("harness", ["bot": .string(bot), "harness": .string(harness)])
        case .alone(let bot, let hours):
            return frame("alone", ["bot": .string(bot), "hours": int(hours)])
        case .view(let bot, let session, let terminal, let columns, let rows):
            return frame("view", ["bot": .string(bot), "tab": .string(session), "view": terminal ? "terminal" : "chat", "cols": int(columns), "rows": int(rows)])
        case .make(let clientId, let name, let job, let specialty, let harness, let provider, let avatar):
            var fields: [String: JSON] = ["clientId": .string(clientId), "name": .string(name), "job": .string(job), "specialty": .string(specialty), "harness": .string(harness)]
            if let provider { fields["provider"] = .string(provider) }
            if let avatar { fields["avatar"] = .string(avatar) }
            return frame("make", fields)
        case .retry(let bot, let turn):
            return frame("retry", turn.map { ["bot": .string(bot), "turn": .string($0)] } ?? ["bot": .string(bot)])
        case .rename(let bot, let name):
            return frame("rename", ["bot": .string(bot), "name": .string(name)])
        case .order(let bots):
            return frame("order", ["bots": .array(bots.map(JSON.string))])
        case .avatar(let bot, let image):
            return frame("avatar", ["bot": .string(bot), "image": text(image)])
        case .look(let bot, let seed):
            return frame("look", ["bot": .string(bot), "seed": .string(seed)])
        case .removeWorktree(let bot, let id):
            return frame("worktree-remove", ["bot": .string(bot), "id": .string(id)])
        case .delete(let bot):
            return frame("delete", ["bot": .string(bot)])
        case .inboxRead(let id, let through):
            return frame("inbox-read", ["id": int(id), "through": .bool(through)])
        case .inboxDismiss(let id):
            return frame("inbox-dismiss", ["id": int(id)])
        case .seen(let bot, let session):
            return frame("seen", ["bot": .string(bot), "tab": .string(session)])
        case .forgetComputer(let id):
            return frame("forget-computer", ["id": .string(id)])
        }
    }

    public func encoded() -> String {
        // JSON values always encode.
        String(decoding: try! JSONEncoder().encode(json), as: UTF8.self)
    }
}
