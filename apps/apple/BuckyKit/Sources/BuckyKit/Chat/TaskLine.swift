import Foundation

/// What became of a task that the owner's message gave to another bot, as words around that bot's name.
public struct TaskLine: Hashable, Sendable {
    public enum Kind: Hashable, Sendable { case quiet, needs, bad }

    public var before = ""
    public var after = ""
    public var kind = Kind.quiet

    public static let sent = TaskLine(before: "Sent a message to")

    /// Nil while there is nothing to say of it but that it was sent.
    public static func of(_ message: Message, bot: Bot?, needs: Bool) -> TaskLine? {
        switch message.outcome?.kind {
        case "done": return TaskLine(after: message.text.trimmed.isEmpty && message.attachments.isEmpty ? "returned no result" : "reported back")
        case "stopped": return TaskLine(before: "Stopped work with")
        case .some: return TaskLine(after: "couldn’t finish", kind: .bad)
        case nil: break
        }
        if needs { return TaskLine(after: "needs your input", kind: .needs) }
        if bot?.unreachable == true { return TaskLine(before: "Reconnecting to") }
        if bot?.alone == true { return TaskLine(after: "is paused and waits for you") }
        if bot?.paused == true { return TaskLine(after: "is out of compute hours") }
        if bot?.queued == true || (bot?.waiting ?? 0) > 0 { return TaskLine(before: "Waiting for") }
        return nil
    }
}
