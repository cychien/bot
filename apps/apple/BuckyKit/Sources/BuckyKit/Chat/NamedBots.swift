import Foundation

/// The bots that words in a chat may name, with what draws them.
public struct NamedBots: Hashable, Sendable {
    private struct One: Hashable {
        var tag: Mention
        var avatar: String?
        var seed: String
    }

    private let all: [One]
    /// Those that the owner named in the message being answered, as they were called then.
    public var selected: [Mention] = []

    public init(_ bots: [Bot] = []) { all = bots.map { One(tag: Mention(bot: $0.id, seed: $0.avatarSeed, name: $0.name, start: 0), avatar: $0.avatar, seed: $0.seed) } }

    public func avatar(of mention: Mention) -> String? { named(by: mention)?.avatar }
    public func seed(of mention: Mention) -> String { named(by: mention)?.seed ?? mention.seed }

    /// The very bot that was named, not one made since under the same id.
    private func named(by mention: Mention) -> One? { all.first { $0.tag.bot == mention.bot && $0.tag.seed == mention.seed } }

    public func found(in text: String) -> [Mention] {
        let names = Set(selected.map(\.name))
        return Mentions.named(selected + all.map(\.tag).filter { !names.contains($0.name) }, in: text)
    }
}
