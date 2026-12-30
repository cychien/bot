import Foundation

public struct NotificationSettings: Decodable, Hashable, Sendable {
    public struct Device: Decodable, Hashable, Sendable { public var name: String; public var current: Bool }

    public var needs: Bool
    public var finished: Bool
    public var devices: [Device]
}

/// A place that new bots' computers can run.
public struct MachineOption: Decodable, Hashable, Sendable, Identifiable {
    public var provider: String
    public var name: String
    public var perAccount: Int
    public var available: Bool
    public var botLimit: Int?

    public var id: String { provider }
}

extension Client {
    public func plan() async throws -> Plan { try await call("GET", "/v1/client/plan") }
    public func machines() async throws -> [MachineOption] { try await call("GET", "/v1/client/machines") }
    private struct PushOffer: Decodable { var apple: Bool? }

    /// Whether this server can tell Bucky's apps anything while they are closed.
    public func canNotifyApps() async throws -> Bool { try await call("GET", "/v1/client/push", as: PushOffer.self).apple == true }

    /// `isSandbox`: this build is its developer's, whose notices go another way.
    public func notify(device token: Data, app: String, isSandbox: Bool) async throws {
        let device: JSON = ["token": .string(token.map { String(format: "%02x", $0) }.joined()), "topic": .string(app), "sandbox": .bool(isSandbox)]
        try await run("POST", "/v1/client/push", body: ["apple": device])
    }

    public func notifications() async throws -> NotificationSettings { try await call("GET", "/v1/client/notifications") }

    public func change(needs: Bool? = nil, finished: Bool? = nil) async throws -> NotificationSettings {
        var body: [String: JSON] = [:]
        if let needs { body["needs"] = .bool(needs) }
        if let finished { body["finished"] = .bool(finished) }
        return try await call("PUT", "/v1/client/notifications", body: .object(body))
    }
}
