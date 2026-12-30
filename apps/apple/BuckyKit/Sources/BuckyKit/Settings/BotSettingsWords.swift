import Foundation

/// How a connection stands, as a list says it.
public struct ConnectionLine: Hashable, Sendable {
    public var title: String
    public var detail: String
    /// What the owner has to do before it works; nil when there is nothing.
    public var action: String?
}

extension BotInfo {
    /// The services with a sign-in that this bot has.
    public var connectedApps: [ConnectedApp] { ConnectedApp.allCases.filter { $0.connection(in: self) != nil } }
    public var keys: [BotConnection] { connections.filter { $0.proposal != nil } }
    public var addresses: [BotConnection] { connections.filter { $0.address != nil } }

    public func line(for app: ConnectedApp) -> ConnectionLine {
        guard let connection = app.connection(in: self) else { return ConnectionLine(title: app.name, detail: app.summary, action: "Connect") }
        if connection.isPaused { return ConnectionLine(title: app.name, detail: "Paused") }
        if connection.ended == true { return ConnectionLine(title: app.name, detail: "Access ended", action: "Reconnect") }
        return ConnectionLine(title: app.name, detail: connection.label)
    }

    public func line(for connection: BotConnection, now: Date = .now) -> ConnectionLine {
        if connection.address != nil {
            let what = connection.provider == "mail" ? "mail" : "notification"
            let heard = connection.heardAt.map { "Last \(what) \(Moments.agoWithin($0, now: now))" } ?? "No \(what) yet"
            return ConnectionLine(title: connection.label, detail: connection.isPaused ? "Paused" : connection.waiting == true ? "Needs its address" : heard, action: connection.waiting == true ? "Set up" : nil)
        }
        let form = KeyForm(connection)
        let detail = connection.pending == true ? "Needs your permission" : connection.expansion != nil ? "Additional access requested" : connection.isPaused ? "Paused" : connection.waiting == true ? "Needs a new key" : connection.proposal?.reason ?? form?.host ?? ""
        let asks = connection.pending == true || connection.waiting == true || connection.expansion != nil
        return ConnectionLine(title: title(of: connection), detail: detail, action: asks ? "Review" : nil)
    }

    /// A service by its address or name, told apart where two keys are for the same one.
    private func title(of connection: BotConnection) -> String {
        guard let access = connection.proposal else { return connection.label }
        let service = access.provider == "api" ? access.definition?["host"]?.string : access.provider == "env" ? connection.label : nil
        guard let service else { return "\(["meta": "Meta", "stripe": "Stripe"][access.provider] ?? "Custom API") · \(connection.id)" }
        return connections.contains { $0.id != connection.id && $0.label == connection.label } ? "\(connection.id) · \(service)" : service
    }
}

extension KeyForm {
    /// The keys added to a service after its first, which can be taken back one by one.
    public static func extras(of connection: BotConnection) -> [(key: String, reason: String)] {
        guard let access = connection.proposal, access.provider == "api", connection.expansion == nil else { return [] }
        return access.definition?["extra"]?.array?.compactMap { extra in extra["key"]?.string.map { ($0, extra["reason"]?.string ?? "") } } ?? []
    }

    public static func revoking(_ key: String, of connection: BotConnection) -> JSON {
        ["op": "revoke", "definition": connection.proposal?.definition ?? .null, "key": .string(key)]
    }
}

extension Worktree {
    /// Where anyone with the link can try it, while that preview still runs.
    public func openPreview(now: Date = .now) -> URL? {
        preview.flatMap { Date(milliseconds: $0.until) > now ? URL(string: $0.url) : nil }
    }

    public func state(isWorking: Bool, now: Date = .now) -> String {
        isWorking ? "Working" : changes > 0 ? "\(changes) uncommitted" : "Used \(Moments.agoWithin(usedAt, now: now))"
    }

    public var removalHint: String {
        "This deletes the worktree\(changes == 0 ? "" : " and \(changes) unsaved \(changes == 1 ? "change" : "changes")"). The commits on its branch are kept."
    }
}

extension Computer {
    public func line(now: Date = .now) -> String {
        let named = lends.map { ["network": "its internet connection", "chrome": "Chrome"][$0] ?? $0 }
        return "Lends \(named.formatted(.list(type: .and).locale(Locale(identifier: "en_US")))) · \(here ? "On now" : "Last seen \(Moments.agoWithin(seenAt, now: now))")"
    }
}

/// What a bot can be called and told: the limits of services/chat/src/wire.ts.
public enum BotLimits {
    public static let name = 40
    public static let specialty = 160
    public static let role = 132_004
    public static let sessionTitle = 60
    public static let memoryTitle = 80
    public static let memoryText = 1000
    /// In compute hours; 0 is as long as it takes.
    public static let aloneHours: [Double] = [2, 5, 10, 20, 0]
    public static let aloneByDefault: Double = 5
}
