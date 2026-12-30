import Foundation

/// What the owner should know of a bot without opening it, the most urgent first.
public struct BotStatus: Hashable, Sendable {
    public enum Kind: Hashable, Sendable { case needs, working, quiet }
    public var kind: Kind
    public var line: String

    static func needLine(_ kind: String) -> String {
        switch kind {
        case "question": "Has a question"
        case "approval": "Needs your OK"
        case "connection": "Needs a connection"
        case "review": "Ready for review"
        case "native": "Needs you in the terminal"
        default: "Waiting for you"
        }
    }
}

extension Store {
    /// `lost`: its machine's link has been down for a while.
    public func status(of bot: Bot, lost: Bool) -> BotStatus? {
        switch bot.state {
        case .making: return halted(bot) ?? BotStatus(kind: .working, line: "Setting up…")
        case .deleting: return BotStatus(kind: .quiet, line: "Deleting…")
        case .failed: return BotStatus(kind: .needs, line: "Setup failed")
        case .ready: break
        }
        let needs = needs.filter { $0.bot == bot.id }
        if let need = needs.first {
            if needs.count > 1 { return BotStatus(kind: .needs, line: "\(needs.count) things need you") }
            if need.kind == "blocked", let why = halted(bot), why.kind == .quiet { return BotStatus(kind: .needs, line: why.line) }
            return BotStatus(kind: .needs, line: BotStatus.needLine(need.kind))
        }
        let turns = openSessions(of: bot.id).compactMap { conversation($0).live?.turn }
        let running = runningCount(of: bot.id)
        guard running > 0 || !turns.isEmpty else { return nil }
        if let why = halted(bot) { return why }
        let begun = turns.filter(\.isTaken)
        if !begun.isEmpty, lost || begun.allSatisfy({ $0.stalled == "unreachable" }) { return BotStatus(kind: .quiet, line: "Reconnecting…") }
        return BotStatus(kind: .working, line: running > 1 ? "\(running) sessions working…" : "Working…")
    }

    private func halted(_ bot: Bot) -> BotStatus? {
        if bot.online { return nil }
        if bot.alone == true { return BotStatus(kind: .needs, line: "Paused, waiting for you") }
        if bot.paused { return BotStatus(kind: .quiet, line: "Out of compute hours") }
        if bot.waiting != nil || bot.queued == true { return BotStatus(kind: .working, line: "Waiting its turn…") }
        return bot.unreachable == true ? BotStatus(kind: .quiet, line: "Can’t reach it") : nil
    }
}
