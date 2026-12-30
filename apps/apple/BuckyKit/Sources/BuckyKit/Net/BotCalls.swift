import Foundation

public struct GoogleAccess: Decodable, Hashable, Sendable {
    public enum Product: String, Codable, CaseIterable, Hashable, Sendable, Identifiable {
        case gmail, calendar, drive

        public var id: Self { self }
        public var name: String { rawValue.capitalizedFirst }
        public var does: String {
            switch self {
            case .gmail: "Search and read mail, and send mail as you"
            case .calendar: "Read your calendar"
            case .drive: "Find and read your files"
            }
        }
    }

    public struct Link: Decodable, Hashable, Sendable {
        public var subject: String
        public var label: String
        public var products: [Product]
        public var ended: Bool?

        private enum Key: String, CodingKey { case subject, label, products, ended }

        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: Key.self)
            subject = try c.decode(String.self, forKey: .subject)
            label = try c.decode(String.self, forKey: .label)
            products = try c.readable(Product.self, forKey: .products)
            ended = try c.decodeIfPresent(Bool.self, forKey: .ended)
        }
    }

    public var links: [Link]
    public var connectUrl: String?
    public var connection: Link?
}

public struct GitHubAccess: Decodable, Hashable, Sendable {
    public enum Level: String, Codable, Hashable, Sendable { case read, write }
    public struct Installation: Decodable, Hashable, Sendable, Identifiable { public var installation: Int; public var label: String; public var id: Int { installation } }
    public struct Repository: Decodable, Hashable, Sendable, Identifiable {
        public var id: Int
        public var slug: String
        public var access: Level
        public var `private`: Bool?
    }
    public struct Connection: Decodable, Hashable, Sendable { public var installation: Int; public var label: String; public var repos: [Repository] }

    public var login: String?
    public var selected: Bool?
    public var links: [Installation]
    public var installUrl: String?
    public var connection: Connection?
}

public struct SlackWorkspace: Decodable, Hashable, Sendable { public var team: String; public var label: String }

private struct Place: Decodable { var url: String }

/// A bot's settings and connections.
extension Client {
    public func info(bot: String) async throws -> BotInfo { try await call("GET", Self.bot(bot, "/info")) }

    public func change(bot: String, base: Int?, _ edit: BotEdit) async throws -> BotInfo {
        var body: [String: JSON] = ["request": .string(UUID().uuidString.lowercased()), "change": edit.json]
        if let base { body["base"] = .number(Double(base)) }
        return try await call("POST", Self.bot(bot, "/info"), body: .object(body))
    }

    public func edit(bot: String, connector: String, _ change: JSON) async throws -> BotInfo {
        try await call("POST", Self.bot(bot, "/connectors/\(connector.pathPart)"), body: change)
    }

    /// Has the bot's machine get its screen ready, which is then at `/v1/client/screen/<ticket>`.
    func openScreen(of bot: String) async throws -> String {
        struct Opened: Decodable { var ticket: String }
        return try await call("POST", Self.bot(bot, "/screen"), as: Opened.self).ticket
    }

    public func removeApp(_ app: ConnectedApp, bot: String) async throws -> BotInfo { try await call("DELETE", Self.bot(bot, "/\(app.rawValue)")) }

    // The service sends the owner back to this app, not to the web, wherever `app` is said.

    public func google(bot: String, asking products: [GoogleAccess.Product]? = nil) async throws -> GoogleAccess {
        var query = ["app": "1"]
        if let products { query["products"] = products.map(\.rawValue).joined(separator: ",") }
        return try await call("GET", Self.bot(bot, "/google"), query: query)
    }

    public func useGoogle(bot: String, subject: String, products: [GoogleAccess.Product]) async throws -> BotInfo {
        try await call("PUT", Self.bot(bot, "/google"), body: ["subject": .string(subject), "products": .array(products.map { .string($0.rawValue) })])
    }

    public func github(bot: String) async throws -> GitHubAccess { try await call("GET", Self.bot(bot, "/github"), query: ["app": "1"]) }

    public func githubIdentity(bot: String) async throws -> GitHubAccess { try await call("GET", Self.bot(bot, "/github"), query: ["identity": "", "app": "1"]) }

    public func githubSignIn(bot: String) async throws -> String { try await call("POST", Self.bot(bot, "/github/owner"), body: ["app": true], as: Place.self).url }

    public func repositories(bot: String, installation: Int) async throws -> [GitHubAccess.Repository] { try await call("GET", Self.bot(bot, "/github/\(installation)/repos")) }

    public func useGitHub(bot: String, login: String) async throws -> BotInfo { try await call("POST", Self.bot(bot, "/github"), body: ["login": .string(login)]) }

    public func useGitHub(bot: String, login: String, installation: Int, repositories: [Int: GitHubAccess.Level]) async throws -> BotInfo {
        let chosen = repositories.sorted { $0.key < $1.key }.map { JSON.object(["id": .number(Double($0.key)), "access": .string($0.value.rawValue)]) }
        return try await call("PUT", Self.bot(bot, "/github"), body: ["login": .string(login), "installation": .number(Double(installation)), "repos": .array(chosen)])
    }

    public func slackWorkspaces() async throws -> [SlackWorkspace] { try await call("GET", "/v1/client/slack") }

    public func linkSlack(token: String) async throws -> SlackWorkspace { try await call("POST", "/v1/client/slack", body: ["refreshToken": .string(token)]) }

    public func addToSlack(bot: String, team: String) async throws -> String {
        try await call("POST", Self.bot(bot, "/slack"), body: ["team": .string(team), "app": true], as: Place.self).url
    }

    public func letAskInSlack(bot: String, _ people: [BotConnection.Person]) async throws -> BotInfo {
        try await call("PUT", Self.bot(bot, "/slack/can-ask"), body: ["canAsk": .array(people.map { ["id": .string($0.id), "name": .string($0.name)] })])
    }
}
