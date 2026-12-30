import Foundation

/// Bots named in a message that the owner writes. Offsets count UTF-16 units, as on the wire.
public enum Mentions {
    public static let limit = 5

    private static let joinsBefore = Pattern(#"[\w@./+-]$"#)
    private static let joinsAfter = Pattern(#"^[\w@+-]"#)
    private static let codeMarks = Pattern("`+|~{3,}")

    private static func insideCode(_ text: String) -> Bool {
        var open: String?
        for match in codeMarks.allMatches(in: text) {
            let mark = match.groups[0]
            if open == nil || open == mark { open = open == nil ? mark : nil }
        }
        return open != nil
    }

    private static func isValid(_ mention: Mention, in text: String) -> Bool {
        let before = text.slice(0, mention.start)
        let after = text.slice(mention.start)
        return after.hasPrefix("@" + mention.name) && !joinsBefore.matches(before) && !joinsAfter.matches(String(after.dropFirst(mention.name.count + 1))) && !insideCode(before)
    }

    /// The mentions that an edit left whole, where they now stand.
    public static func moved(_ mentions: [Mention], from before: String, to after: String) -> [Mention] {
        if before == after || mentions.isEmpty { return mentions }
        let old = Array(before.utf16)
        let new = Array(after.utf16)
        var left = 0
        while left < min(old.count, new.count), old[left] == new[left] { left += 1 }
        let delta = new.count - old.count
        var right = old.count
        while right > left, right + delta > left, old[right - 1] == new[right + delta - 1] { right -= 1 }
        return mentions.compactMap { mention in
            if mention.start + 1 + mention.name.utf16.count <= left { return mention }
            if mention.start >= right { return Mention(bot: mention.bot, seed: mention.seed, name: mention.name, start: mention.start + delta) }
            return nil
        }.filter { isValid($0, in: after) }
    }

    private static let goesOn = Pattern(#"^(?:[\w@+/-]|\.\w)"#)

    /// The bots that words name with an @. A name that two of them have says neither.
    static func named(_ bots: [Mention], in text: String) -> [Mention] {
        guard text.contains("@") else { return [] }
        let byName = Dictionary(grouping: bots, by: \.name)
        let longestFirst = byName.keys.sorted { $0.utf16.count > $1.utf16.count }
        var found: [Mention] = []
        var from = text.startIndex
        while let at = text[from...].firstIndex(of: "@") {
            let rest = text[text.index(after: at)...]
            from = rest.startIndex
            guard !joinsBefore.matches(String(text[..<at].suffix(1))), let name = longestFirst.first(where: rest.hasPrefix) else { continue }
            let end = text.index(from, offsetBy: name.count)
            guard !goesOn.matches(String(text[end...].prefix(2))) else { continue }
            if let bots = byName[name], bots.count == 1, var mention = bots.first {
                mention.start = text.utf16.distance(from: text.startIndex, to: at)
                found.append(mention)
            }
            from = end
        }
        return found
    }

    public struct Suggestions: Hashable, Sendable {
        public var bots: [Bot]
        /// What picking one replaces.
        public var range: Range<Int>
    }

    public static func suggestions(_ bots: [Bot], text: String, caret: Int, mentions: [Mention]) -> Suggestions? {
        guard caret > 0, mentions.count < limit, !bots.isEmpty else { return nil }
        let written = text.slice(0, caret)
        guard let at = written.lastIndex(of: "@") else { return nil }
        let start = written.utf16.distance(from: written.startIndex, to: at)
        let before = String(written[..<at])
        let name = String(written[written.index(after: at)...])
        guard !joinsBefore.matches(before), !insideCode(before), !name.contains(where: \.isWhitespace),
              !mentions.contains(where: { $0.start <= start && start <= $0.start + $0.name.utf16.count }) else { return nil }
        let query = name.lowercased()
        let found = bots.filter { bot in
            guard !mentions.contains(where: { $0.bot == bot.id }) else { return false }
            return query.isEmpty || [bot.name, bot.id, bot.specialty ?? ""].contains { $0.lowercased().contains(query) }
        }
        let first = found.filter { $0.name.lowercased().hasPrefix(query) }
        let all = first + found.filter { !first.contains($0) }
        return all.isEmpty ? nil : Suggestions(bots: all, range: start..<caret)
    }

    /// `text` with a bot named in place of `range`, and where the caret goes.
    public static func naming(_ bot: Bot, in text: String, at range: Range<Int>, mentions: [Mention]) -> (text: String, mentions: [Mention], caret: Int) {
        let after = text.slice(range.upperBound)
        let inserted = "@" + bot.name + (after.first?.isWhitespace == true ? "" : " ")
        let next = text.slice(0, range.lowerBound) + inserted + after
        let tag = Mention(bot: bot.id, seed: bot.avatarSeed, name: bot.name, start: range.lowerBound)
        let tags = (moved(mentions, from: text, to: next) + [tag]).sorted { $0.start < $1.start }
        return (next, tags, range.lowerBound + bot.name.utf16.count + 2)
    }
}
