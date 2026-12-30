import Foundation

/// The agents a bot can think with, each on the owner's own sign-in.
public enum Harness: String, CaseIterable, Hashable, Sendable, Identifiable {
    case claude, codex

    public enum Connection: Hashable, Sendable { case connected, expired, none }

    public var id: Self { self }
    public var name: String { self == .claude ? "Claude Code" : "Codex" }
    public var company: String { self == .claude ? "Claude" : "OpenAI" }
    public var provider: String { self == .claude ? "anthropic" : "openai" }
    public var offers: String { self == .claude ? "Subscription or API key" : "ChatGPT subscription or API key" }
}

public struct ModelLogin: Decodable, Hashable, Sendable, Identifiable {
    public var id: String
    public var provider: String
    public var kind: String
    public var label: String
    public var state: String
    public var createdAt: Milliseconds

    public var isExpired: Bool { state == "expired" }

    /// The same ChatGPT account signed in again takes the place of the older sign-in.
    var account: String {
        guard provider == "openai", kind == "subscription", label.wholeMatch(of: /ChatGPT \([^\s()]+@[^\s()]+\)/) != nil else { return id }
        return label.lowercased()
    }
}

/// The account's model sign-ins, and which of them its bots run on.
public struct ModelLogins: Decodable, Hashable, Sendable {
    public var logins: [ModelLogin]
    public var defaults: [String: String]

    public func connection(of harness: Harness) -> Harness.Connection {
        let own = logins.filter { $0.provider == harness.provider }
        return own.contains { !$0.isExpired } ? .connected : own.isEmpty ? .none : .expired
    }

    public var isConnected: Bool { Harness.allCases.contains { connection(of: $0) == .connected } }
    /// Some agent was connected at some time, so the account is past its first step.
    public var wasConnected: Bool { !logins.isEmpty }

    /// The sign-ins to choose from, once for each account.
    func choices(of harness: Harness) -> [ModelLogin] {
        let selected = defaults[harness.provider]
        var accounts: [(account: String, login: ModelLogin)] = []
        for login in logins where login.provider == harness.provider {
            guard let at = accounts.firstIndex(where: { $0.account == login.account }) else {
                accounts.append((login.account, login))
                continue
            }
            let known = accounts[at].login
            if login.id != selected, known.id == selected || (!known.isExpired && login.isExpired) || (known.state == login.state && known.createdAt >= login.createdAt) { continue }
            accounts[at].login = login
        }
        return accounts.map(\.login)
    }

    public func current(of harness: Harness) -> ModelLogin? {
        let all = choices(of: harness)
        return all.first { $0.id == defaults[harness.provider] } ?? all.first
    }
}

/// The code to confirm on OpenAI's site.
public struct DeviceCode: Hashable, Sendable {
    public var code: String
    public var url: String
    var poll: String
    var interval: Double
}

extension Client {
    public func modelLogins() async throws -> ModelLogins { try await call("GET", "/v1/client/models") }

    public func addModelKey(_ value: String, for harness: Harness) async throws -> ModelLogin {
        try await call("POST", "/v1/client/models/keys", body: ["provider": .string(harness.provider), "value": .string(value)])
    }

    /// Makes a sign-in the one that bots run on.
    public func use(login: String, of harness: Harness) async throws {
        try await run("POST", "/v1/client/models/use", body: ["bot": .null, "provider": .string(harness.provider), "login": .string(login)])
    }

    public func startChatGPT() async throws -> DeviceCode {
        let answer: JSON = try await call("POST", "/v1/client/models/signin", body: ["provider": "openai", "start": true])
        guard let pending = answer["pending"], let code = pending["code"]?.string, let url = pending["url"]?.string, let poll = pending["poll"]?.string else { throw APIError("The sign-in did not start. Try again.") }
        return DeviceCode(code: code, url: url, poll: poll, interval: max(2, pending["interval"]?.number ?? 5))
    }

    /// Waits until ChatGPT confirms the code.
    public func finishChatGPT(_ device: DeviceCode) async throws -> ModelLogin {
        while true {
            try await Task.sleep(for: .seconds(device.interval))
            let (data, _) = try await data("POST", "/v1/client/models/signin", body: ["provider": "openai", "finish": .string(device.poll)])
            if let login = try? JSONDecoder().decode(ModelLogin.self, from: data) { return login }
            guard try JSONDecoder().decode(JSON.self, from: data)["waiting"] != nil else { throw APIError("The sign-in did not finish. Try again.") }
        }
    }
}
