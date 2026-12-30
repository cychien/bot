import Foundation

/// What the row of an unfinished turn says.
public struct TurnProgress: Hashable, Sendable {
    /// Why nothing goes on, so nothing on screen moves either.
    public enum Halt: Hashable, Sendable { case paused, alone, unreachable, reconnecting, busy, offline }

    public var status: String
    /// The status only says what three dots do, so it is for those who cannot see them.
    public var isQuiet = false
    public var halt: Halt?

    /// The sessions of one bot that run at once.
    static let runningSessions = 5

    /// How long a bot's link may be down before the app says so: one that is back by then was never missed.
    public static let lostAfter: Duration = .seconds(3)

    public static func of(_ bot: Bot, _ live: LiveTurn, running: Int, writing: Bool, offline: Bool, lost: Bool) -> TurnProgress {
        let turn = live.turn
        if offline { return TurnProgress(status: turn.isTaken ? "You’re offline. \(bot.name) keeps working" : "You’re offline", halt: .offline) }
        let held = bot.online ? nil : heldBy(bot)
        if turn.stopping == true {
            return bot.online ? TurnProgress(status: "Stopping") : TurnProgress(status: "Stopping once \(bot.name) is back", halt: held?.halt ?? .reconnecting)
        }
        if turn.retrying == true, !bot.online, held == nil || held?.halt == .unreachable { return TurnProgress(status: "Trying to reach \(bot.name)", halt: .reconnecting) }
        if let held { return held }
        if turn.isTaken {
            if lost || turn.stalled == "unreachable" { return TurnProgress(status: "Reconnecting", halt: .reconnecting) }
            if turn.stalled == "busy" { return TurnProgress(status: "The model is busy, trying again", halt: .busy) }
        }
        if writing { return TurnProgress(status: "Writing", isQuiet: true) }
        if let activity = Tools.doing(live.steps) { return TurnProgress(status: activity) }
        if turn.state == .queued, running >= runningSessions { return TurnProgress(status: "Waiting for \(running) running sessions") }
        return TurnProgress(status: "Thinking", isQuiet: true)
    }

    private static func heldBy(_ bot: Bot) -> TurnProgress? {
        if bot.alone == true { return TurnProgress(status: "Paused", halt: .alone) }
        if bot.paused { return TurnProgress(status: "Out of compute hours", halt: .paused) }
        if let waiting = bot.waiting { return TurnProgress(status: waiting == 1 ? "Waiting for your other bot" : "Waiting for \(waiting) other bots") }
        if bot.queued == true { return TurnProgress(status: "Waiting for a free computer") }
        return bot.unreachable == true ? TurnProgress(status: "Waiting for \(bot.name)", halt: .unreachable) : nil
    }
}

extension Bot {
    /// It waits for hours, for its owner, or for its turn, so that it is offline says nothing is wrong.
    public var isHeld: Bool { paused || waiting != nil || queued == true }
    public var takesMessages: Bool { state != .making && state != .deleting }
}

extension Outcome {
    private static let codexSignIn = "Codex could not verify the ChatGPT sign-in. Try again. If it keeps failing, reconnect ChatGPT in Global settings and select the new sign-in in Bot info."

    /// How a turn that did not simply finish ended.
    public func note(now: Date = .now) -> String? {
        if let recovery, kind != "stopped" {
            let memory = kind == "error" && reason == "memory"
            return switch recovery {
            case .resumed: memory ? "Memory ran low. Trying smaller steps." : "Resuming after an interruption."
            case .available: memory ? "Paused to free up memory." : "The task was interrupted."
            }
        }
        switch kind {
        case "stopped": return by == nil ? "Stopped." : "Paused here to read your message."
        case "error":
            let message = message ?? "Something went wrong."
            if message == Self.codexSignIn || message.range(of: #"workspace routing discovery unauthorized \(401\)"#, options: [.regularExpression, .caseInsensitive]) != nil { return Self.codexSignIn }
            return "Error: \(message)"
        case "interrupted": return lost == true ? "Interrupted: the bot's computer lost this message before it finished. Send it again if it still matters." : "Interrupted: the bot restarted before it finished."
        case "in-terminal": return "This conversation is open in a terminal on the bot's computer. Close it there, or start a new session."
        case "native-required": return "An interaction in this turn needs the native terminal. Open it to review the session and continue."
        case "limited": return until.map { "Usage limit reached. It resets \(Moments.momentWithin($0, now: now))." } ?? "Usage limit reached."
        default: return nil
        }
    }

    public var isFailure: Bool { recovery == nil && !["done", "stopped", "native-required"].contains(kind) }
}
