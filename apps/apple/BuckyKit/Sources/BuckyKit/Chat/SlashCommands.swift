import Foundation

/// What the composer offers for one bot beside its commands: services/chat/src/abilities.ts, `ComposerOffers`.
public struct ComposerOffers: Decodable, Hashable, Sendable {
    public struct Skill: Decodable, Hashable, Sendable {
        public var name: String
        public var hint: String?
        public var label: String?
        public var group: String?
        public var ask: String?
    }

    public struct Action: Decodable, Hashable, Sendable, Identifiable {
        public var id: String
        public var label: String
        public var `do`: [String: JSON]
    }

    public var active: [String]?
    public var actions: [Action]
    public var skills: [Skill]
    public var skillDescriptions: [String: String?]?
    public var globalSkills: [String]?

    public static let none = ComposerOffers(actions: [], skills: [])

    init(actions: [Action], skills: [Skill], skillDescriptions: [String: String?]? = nil) {
        self.actions = actions
        self.skills = skills
        self.skillDescriptions = skillDescriptions
    }

    /// The skills that may be named anywhere in a message.
    public var inlineSkills: Set<String> {
        var names = Set(skills.map(\.name))
        for (name, description) in skillDescriptions ?? [:] {
            if description == nil { names.remove(name) } else { names.insert(name) }
        }
        return names
    }

    /// Every command the owner can type, with what the server knows better than the bot's last report.
    public func commands(with reported: [Command]) -> [Command] {
        var all = Dictionary(reported.map { ($0.name, $0) }) { _, last in last }
        for skill in skills where all[skill.name]?.description.isEmpty != false {
            all[skill.name] = Command(name: skill.name, description: skill.hint ?? skill.label ?? "")
        }
        for (name, description) in skillDescriptions ?? [:] {
            all[name] = description.map { Command(name: name, description: $0) }
        }
        return all.values.sorted { $0.name < $1.name }
    }
}

public enum SlashCommands {
    private static let tokens = Pattern(#"(`+|~{3,})|(?<=^|[\s，。！？、；：])/([\p{L}\p{M}\p{N}:._-]*)(?=$|[\s，。！？、；：])"#)

    public struct Token: Hashable, Sendable {
        public var name: String
        public var range: Range<Int>
    }

    public static func tokens(in text: String) -> [Token] {
        guard text.contains("/") else { return [] }
        var open: String?
        var found: [Token] = []
        for match in tokens.allMatches(in: text) {
            if let mark = match.groups[1] {
                if open == nil { open = mark } else if open == mark { open = nil }
            } else if open == nil {
                found.append(Token(name: match.groups[2] ?? "", range: match.range.lowerBound..<match.range.upperBound))
            }
        }
        return found
    }

    public struct Suggestions: Hashable, Sendable {
        public var commands: [Command]
        public var range: Range<Int>
    }

    /// The commands that what is typed at the caret may become. After the start of a message only a skill may be named.
    public static func suggestions(_ commands: [Command], inline: Set<String>, text: String, caret: Int) -> Suggestions? {
        guard let token = tokens(in: text).first(where: { $0.range.lowerBound < caret && caret <= $0.range.upperBound }) else { return nil }
        let available = token.range.lowerBound > 0 ? commands.filter { inline.contains($0.name) } : commands
        let query = text.slice(token.range.lowerBound + 1, caret).lowercased()
        let starts = available.filter { $0.name.lowercased().hasPrefix(query) }
        let within = available.filter { !starts.contains($0) && $0.name.lowercased().contains(query) }
        let described = query.count > 1 ? available.filter { !starts.contains($0) && !within.contains($0) && $0.description.lowercased().contains(query) } : []
        let found = starts + within + described
        return found.isEmpty ? nil : Suggestions(commands: found, range: token.range)
    }

    /// `text` with a command in place of `range`, and where the caret goes.
    public static func naming(_ command: Command, in text: String, at range: Range<Int>) -> (text: String, caret: Int) {
        let after = text.slice(range.upperBound)
        let written = "/\(command.name) "
        return (text.slice(0, range.lowerBound) + written + (after.hasPrefix(" ") ? String(after.dropFirst()) : after), range.lowerBound + written.utf16.count)
    }

    /// Whether a message ends in this command, typed in full.
    public static func isWhole(_ command: Command, in text: String, at range: Range<Int>) -> Bool {
        range.upperBound == text.utf16.count && text.slice(range.lowerBound + 1) == command.name
    }

    /// The commands named in a message, to draw them as such.
    public static func highlights(in text: String, skills: Set<String>) -> [Range<Int>] {
        tokens(in: text).filter { !$0.name.isEmpty && ($0.range.lowerBound == 0 || skills.contains($0.name)) }.map(\.range)
    }
}
