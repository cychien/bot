import Foundation

/// An account, a key or an address that a bot uses.
public struct BotConnection: Decodable, Hashable, Sendable, Identifiable {
    /// What a key may be used for. `definition` goes back to the server as it came.
    public struct Access: Codable, Hashable, Sendable {
        public var provider: String
        public var operations: [String]
        public var definition: JSON?
        public var reason: String?

        var json: JSON {
            var fields: [String: JSON] = ["provider": .string(provider), "operations": .array(operations.map(JSON.string))]
            fields["definition"] = definition
            fields["reason"] = reason.map(JSON.string)
            return .object(fields)
        }
    }

    public struct Person: Codable, Hashable, Sendable, Identifiable {
        public var id: String
        public var name: String
        public init(id: String, name: String) { (self.id, self.name) = (id, name) }
    }

    public var id: String
    public var provider: String
    public var label: String
    public var enabled: Bool?
    public var pending: Bool?
    /// The bot asked for a key and waits for it.
    public var waiting: Bool?
    /// Its provider lets the bot in no more, until the owner connects it again.
    public var ended: Bool?
    public var expansion: Access?
    public var proposal: Access?
    public var canAsk: [Person]?
    public var steps: String?
    public var address: String?
    public var reason: String?
    public var heardAt: Milliseconds?

    public var isPaused: Bool { enabled == false }
}

/// One of the services with a sign-in of its own.
public enum ConnectedApp: String, CaseIterable, Hashable, Sendable, Identifiable {
    case google, slack, github

    public var id: String { rawValue }

    public var name: String {
        switch self {
        case .google: "Google"
        case .slack: "Slack"
        case .github: "GitHub"
        }
    }

    public var summary: String {
        switch self {
        case .google: "Gmail, Calendar, and Drive"
        case .slack: "Chat with your bot in Slack"
        case .github: "Code and pull requests"
        }
    }

    public func removalHint(_ connection: BotConnection) -> String {
        switch self {
        case .google: "This bot will lose access to Gmail, Calendar, and Drive. Your other bots keep their Google access."
        case .slack: "This deletes the bot’s app from \(connection.label). Slack triggers will wait until you reconnect."
        case .github: "This bot will lose access to your repositories. The GitHub App stays installed for your other bots."
        }
    }

    public func connection(in info: BotInfo) -> BotConnection? {
        info.connections.first { $0.provider == rawValue && $0.id == rawValue && $0.pending != true && $0.proposal == nil }
    }
}

/// A field in which the owner enters one credential.
public struct KeyField: Hashable, Sendable, Identifiable {
    public let key: String
    public let label: String
    public let min: Int
    public let max: Int
    public var id: String { key }
}

/// The form for a key a bot asks for. The key goes to the server's vault, and never into the chat.
public struct KeyForm: Hashable, Sendable {
    private static let headerLimit = 4096
    private static let variableLimit = 16_384
    /// Services whose key needs no definition: what the key is, and where it is used.
    private static let known = ["meta": ("Access token with ads_read", "graph.facebook.com"), "stripe": ("Restricted key with Balance read access", "api.stripe.com")]

    private let access: BotConnection.Access
    private let expansion: BotConnection.Access?
    /// It waits for its key, rather than holding one already.
    public let isNew: Bool
    public let fields: [KeyField]

    public init?(_ connection: BotConnection) {
        guard let access = connection.proposal else { return nil }
        self.access = access
        expansion = connection.expansion
        isNew = connection.pending == true || connection.expansion != nil
        fields = Self.fields(access, connection.expansion)
    }

    /// What a hand-made set of requests can do takes more room to judge than a card has.
    public var needsReview: Bool { access.provider == "custom" }

    public var reason: String? { access.reason }
    public var host: String { access.definition?["host"]?.string ?? Self.known[access.provider]?.1 ?? access.provider }

    /// One request that a hand-made connection may send.
    public struct Request: Hashable, Sendable, Identifiable {
        public let name, method, path: String
        public let inputs, outputs: [String]
        public var id: String { name }
    }

    public var requests: [Request] {
        access.operations.compactMap { name in
            guard let route = access.definition?["routes"]?[name] else { return nil }
            let inputs = route["inputs"]?.object?.sorted { $0.key < $1.key }.map { "\($0.key) (\($0.value.string ?? ""))" } ?? []
            return Request(name: name, method: route["method"]?.string ?? "GET", path: route["path"]?.string ?? "", inputs: inputs, outputs: route["fields"]?.strings ?? [])
        }
    }

    public var sendsData: Bool { requests.contains { $0.method == "POST" } }

    /// Where the key works and what the bot can do with it.
    public var scope: AttributedString {
        var place = AttributedString(host)
        place.inlinePresentationIntent = .stronglyEmphasized
        return switch access.provider {
        case "api": "Used only for " + place + ". Your bot can do there whatever this key allows."
        case "env": "Programs on your bot’s computer use it, so your bot can do whatever this key allows."
        default: AttributedString(sendsData ? "Can send data, on " : "Read only, on ") + place + "."
        }
    }

    public var promise: String { access.provider == "env" ? "Stored safely, and kept out of the chat." : "Stored safely. Your bot never sees it." }

    private func entered(_ values: [String: String]) -> [String: String] {
        Dictionary(uniqueKeysWithValues: fields.compactMap { field in
            guard let value = values[field.key]?.trimmed, value.utf16.count >= field.min, value.utf16.count <= field.max else { return nil }
            return (field.key, value)
        })
    }

    /// A new connection needs every credential; the keys of one that works can be replaced one by one.
    public func isReady(_ values: [String: String]) -> Bool {
        let entered = entered(values)
        return isNew ? entered.count == fields.count : !entered.isEmpty
    }

    public func grant(_ values: [String: String]) -> JSON {
        let secrets = entered(values)
        let all = JSON.object(secrets.mapValues(JSON.string))
        if let expansion, access.provider == "api" { return ["op": "approve", "definition": access.definition ?? .null, "expansion": expansion.json, "secret": all] }
        var change: [String: JSON] = ["op": "connect", "provider": .string(access.provider), "operations": .array(access.operations.map(JSON.string))]
        change["definition"] = access.definition
        change["secret"] = access.provider == "api" || access.provider == "env" ? all : .string(fields.first.flatMap { secrets[$0.key] } ?? "")
        return .object(change)
    }

    /// How the owner says no; nil when that changes nothing at the server.
    public var refusal: JSON? {
        if let expansion, access.provider == "api" { return ["op": "decline", "definition": access.definition ?? .null, "expansion": expansion.json] }
        return isNew ? ["op": "remove"] : nil
    }

    private struct Binding { let key: String; let header: String }

    private static func fields(_ access: BotConnection.Access, _ expansion: BotConnection.Access?) -> [KeyField] {
        guard let definition = access.definition else { return [KeyField(key: "credential", label: known[access.provider]?.0 ?? "Key", min: 8, max: headerLimit)] }
        if access.provider == "env" { return definition["vars"]?.strings.map { KeyField(key: $0, label: variableLabel($0), min: 1, max: variableLimit) } ?? [] }
        let current = bindings(definition)
        let asked = expansion?.definition.map(bindings)?.filter { new in !current.contains { $0.key == new.key } } ?? current
        return asked.map { KeyField(key: $0.key, label: label($0), min: $0.header == "Basic username" ? 1 : 8, max: headerLimit) }
    }

    private static func bindings(_ definition: JSON) -> [Binding] {
        let own: [Binding] = switch definition["auth"]?.string {
        case "bearer": [Binding(key: "token", header: "Authorization")]
        case "x-api-key": [Binding(key: "api-key", header: "X-API-Key")]
        case "basic": [Binding(key: "basic", header: "Basic")]
        default: read(definition["fields"])
        }
        return (own + read(definition["extra"])).flatMap { field in
            field.header == "Basic" ? [Binding(key: field.key + ".username", header: "Basic username"), Binding(key: field.key + ".password", header: "Basic password")] : [field]
        }
    }

    private static func read(_ list: JSON?) -> [Binding] {
        list?.array?.compactMap { field in field["key"]?.string.flatMap { key in field["header"]?.string.map { Binding(key: key, header: $0) } } } ?? []
    }

    private static let acronyms: Set = ["API", "AWS", "CI", "DB", "DNS", "DSN", "GCP", "GH", "IAM", "ID", "JSON", "JWT", "NPM", "PAT", "PEM", "S3", "SMTP", "SQL", "SSH", "SSL", "TLS", "URI", "URL"]

    /// AWS_ACCESS_KEY_ID as its service writes it: AWS access key ID.
    private static func variableLabel(_ name: String) -> String {
        name.split(separator: "_").map { acronyms.contains(String($0)) ? String($0) : $0.lowercased() }.joined(separator: " ").capitalizedFirst
    }

    private static func label(_ field: Binding) -> String {
        if field.header == "Authorization", field.key == "token" { return "API key or token" }
        let words = field.key.replacing(/^basic\b/.wordBoundaryKind(.simple), with: "").replacing(/[-.]/, with: " ").trimmed.capitalizedFirst
        return words.replacing(/\bapi\b/.ignoresCase().wordBoundaryKind(.simple), with: "API", maxReplacements: 1)
    }
}

extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}

/// The repositories of one GitHub installation, with those the owner chose.
public struct RepositoryShelf: Hashable, Sendable {
    public let installation: Int
    public let repositories: [GitHubAccess.Repository]
    public var chosen: [Int: GitHubAccess.Level]

    /// Keeps what was chosen, or else saved, for every repository that is still the same one, and never above what the
    /// owner may do there.
    public init(installation: Int, repositories: [GitHubAccess.Repository], saved: [GitHubAccess.Repository], draft: RepositoryShelf?) {
        let draft = draft?.installation == installation ? draft : nil
        let known = Dictionary((draft?.repositories ?? saved).map { ($0.id, $0) }) { $1 }
        chosen = [:]
        for repository in repositories {
            guard let before = known[repository.id], before.slug.lowercased() == repository.slug.lowercased(), let level = draft.map({ $0.chosen[repository.id] }) ?? before.access else { continue }
            chosen[repository.id] = level == .write && repository.access == .write ? .write : .read
        }
        self.installation = installation
        self.repositories = repositories
    }
}
