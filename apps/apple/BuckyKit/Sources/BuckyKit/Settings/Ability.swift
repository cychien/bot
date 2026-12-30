import Foundation

/// A whole area of work, such as coding, with the connections it needs.
public struct BotAbility: Decodable, Hashable, Sendable, Identifiable {
    public struct Need: Decodable, Hashable, Sendable { public var connector: String; public var why: String }
    public struct Use: Decodable, Hashable, Sendable { public var use: String; public var invoke: String? }

    public struct Field: Decodable, Hashable, Sendable, Identifiable {
        public enum Kind: String, Lenient { case text, longtext, number, toggle, choice, list; static let otherwise = Kind.text }
        public struct Option: Decodable, Hashable, Sendable { public var value: JSON; public var label: String; public var description: String }

        public var key: String
        public var type: Kind
        public var title: String
        public var description: String
        public var options: [Option]
        public var placeholder: String

        public var id: String { key }
    }

    public struct Config: Decodable, Hashable, Sendable { public var fields: [Field]; public var values: [String: JSON] }

    public struct Step: Decodable, Hashable, Sendable, Identifiable {
        public struct Row: Decodable, Hashable, Sendable { public var state: String; public var detail: String? }

        public var id: String
        public var kind: String
        public var title: String
        public var why: String
        public var optional: Bool
        public var connector: String?
        public var fields: [String]
        public var body: String?
        public var link: String?
        public var rows: [Row]

        /// It is connected, and the owner has yet to say who they are there.
        public var wantsSignIn: Bool { kind == "connect" && rows.first?.state == "todo" && rows.first?.detail != nil }
    }

    public struct Setup: Decodable, Hashable, Sendable { public var steps: [Step] }

    public var id: String
    public var name: String
    public var summary: String
    /// The version on this bot; nil while it is only offered.
    public var installed: String?
    public var latest: String
    public var needs: [Need]
    public var uses: [Use]?
    public var config: Config?
    public var setup: Setup?
}

extension BotAbility {
    public var isOutdated: Bool { installed.map { $0 != latest } ?? false }

    /// What the owner can do for it here; the rest is the bot's own work.
    public var ownerSteps: [Step] {
        setup?.steps.filter { step in
            if step.kind == "external" { return !step.optional && step.rows.contains { $0.state == "todo" || $0.state == "failed" } }
            return (step.kind == "connect" || step.kind == "form") && step.rows.first?.state != "skipped"
        } ?? []
    }

    /// The first thing it still waits for from the owner; nil once it works.
    public var nextWords: String? {
        guard let step = ownerSteps.first(where: { step in !step.optional && step.rows.contains { $0.state != "done" && $0.state != "skipped" } }) else { return nil }
        guard step.wantsSignIn, let app = step.connector.flatMap(ConnectedApp.init) else { return step.title }
        return "Sign in to \(app.name)"
    }

    public func item(config: [String: JSON]? = nil, isEnabled: Bool = true) -> BotItem {
        var body: [String: JSON] = ["version": .string(latest)]
        if let config = config ?? self.config?.values { body["config"] = .object(config) }
        if !isEnabled { body["enabled"] = false }
        return BotItem(kind: .ability, key: id, body: body)
    }
}

/// Whether a repository lets Coding publish there, and what is left to do.
public enum CodingStatus: Hashable, Sendable {
    case ready
    /// The owner merges a pull request on GitHub to finish.
    case review(number: Int)
    case blocked(String)
    /// Something to turn on, in words, with what the server needs back to do it.
    case enable(words: String, action: String, plan: JSON)

    init(_ json: JSON) {
        let changesSettings = json["settings"]?.bool == true
        switch json["state"]?.string {
        case "ready": self = .ready
        case "review": self = .review(number: Int(json["number"]?.number ?? 0))
        case "enable" where json["refresh"]?.bool == true:
            self = .enable(words: "Update checks for the new GitHub App.\(changesSettings ? " Enable auto-merge and squash merging." : "")", action: "Update", plan: json)
        case "enable" where json["protect"]?.bool == true:
            self = .enable(words: "Add review checks and block direct pushes to \(json["branch"]?.string ?? "the main branch"). Require up-to-date squash PRs.\(changesSettings ? " Enable auto-merge." : "")", action: "Enable", plan: json)
        case "enable": self = .enable(words: "Enable auto-merge and squash merging.", action: "Enable", plan: json)
        default: self = .blocked(json["message"]?.string ?? "This repository could not be checked.")
        }
    }
}

extension Client {
    /// Looks at a repository, or with a plan that came from here, carries it out.
    public func coding(bot: String, repository: GitHubAccess.Repository, plan: JSON? = nil) async throws -> CodingStatus {
        CodingStatus(try await call("POST", Self.bot(bot, "/github/coding"), body: ["repo": .string(repository.slug), "id": .number(Double(repository.id)), "plan": plan ?? .null]))
    }
}
