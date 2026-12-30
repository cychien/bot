import Foundation

/// What a turn put into the chat, in order.
public struct TimelineItem: Identifiable, Hashable, Sendable {
    public enum Content: Hashable, Sendable {
        case words(String)
        case file(Attachment)
        case message(Int)
    }

    public let id: String
    public let content: Content
    /// Which time the bot spoke it was.
    public let nth: Int
    /// It told what the bot was doing on the way to its reply.
    public let isPassing: Bool
    /// The bot is still writing it.
    public fileprivate(set) var isGrowing = false

    public var words: String? { if case .words(let words) = content { words } else { nil } }
}

public enum TurnTimeline {
    /// The most UTF-16 units of a text step the wire carries.
    static let textLimit = 4096

    /// Whether `reply` holds a text step's words as a passage of its own. The wire clips a long one, which then goes on to
    /// the reply's end.
    static func holds(_ reply: String, _ text: String) -> Bool {
        let clipped = text.utf16.count == textLimit && text.hasSuffix("…")
        let passage = clipped ? String(text.dropLast().drop(while: \.isWhitespace)) : text.trimmed
        guard !passage.isEmpty else { return false }
        let end = reply.lastIndex { !$0.isWhitespace }.map(reply.index(after:)) ?? reply.startIndex
        var search = reply.startIndex..<reply.endIndex
        while let found = reply.range(of: passage, options: [.backwards, .literal], range: search) {
            let begins = reply[..<found.lowerBound].hasSuffix("\n\n") || reply[..<found.lowerBound].allSatisfy(\.isWhitespace)
            if begins, clipped || found.upperBound == end || reply[found.upperBound...].hasPrefix("\n\n") { return true }
            guard found.lowerBound > reply.startIndex else { return false }
            search = reply.startIndex..<reply.index(found.upperBound, offsetBy: -1)
        }
        return false
    }

    public static func items(steps: [Step], reply: String = "", draft: String = "", files: [Attachment] = []) -> [TimelineItem] {
        var items: [TimelineItem] = []
        var placed = Set<String>()
        var nth = 0
        var told = 0
        let lastMessage = reply.isEmpty ? -1 : steps.lastIndex { if case .message = $0 { true } else { false } } ?? -1

        func say(_ messages: [String], passing: Bool, part: String = "") {
            if !reply.isEmpty, !passing, let last = items.last, last.isPassing, let words = last.words, let first = messages.first,
               first == words || first.hasPrefix(words + "\n\n") {
                items.removeLast()
            }
            for (i, text) in messages.enumerated() {
                items.append(TimelineItem(id: "\(nth)\(part).\(i)", content: .words(text), nth: nth, isPassing: passing))
            }
        }

        for (index, step) in steps.enumerated() {
            switch step {
            case .file(let file, _):
                placed.insert(file.key)
                items.append(TimelineItem(id: file.key, content: .file(file), nth: nth, isPassing: false))
            case .message(let id, _):
                items.append(TimelineItem(id: "m\(id)", content: .message(id), nth: nth, isPassing: false))
            case .text(let text, let answer):
                if index < lastMessage || answer != true || !holds(reply, text) { say(Bubbles.messages(in: text), passing: answer != true) }
                nth += 1
            case .said(let from, let to):
                say(Bubbles.messages(in: reply.slice(told, from)), passing: false, part: "-")
                say(Bubbles.messages(in: reply.slice(from, to)), passing: false)
                told = to
                nth += 1
            case .tool, .result, .unknown:
                break
            }
        }
        say(Bubbles.messages(in: reply.slice(told)), passing: false)
        let drafted = Bubbles.soFar(draft)
        say(drafted, passing: false)
        if !drafted.isEmpty { items[items.count - 1].isGrowing = true }
        for file in files where !placed.contains(file.key) {
            items.append(TimelineItem(id: file.key, content: .file(file), nth: nth, isPassing: false))
        }
        return items
    }

    private static let recent = 5

    /// A long turn folds away what the bot said on the way, up to this time that it spoke.
    public static func foldedBefore(_ items: [TimelineItem]) -> (before: Int, messages: Int) {
        let words = items.filter { $0.words != nil }
        let before = (words.last?.nth ?? 0) + 1 - recent
        let messages = words.count { isFolded($0, before) }
        return messages > 1 ? (before, messages) : (0, 0)
    }

    public static func isFolded(_ item: TimelineItem, _ before: Int) -> Bool {
        item.words != nil && item.isPassing && item.nth < before
    }
}

extension [Step] {
    /// These steps with `arrived` folded in: a result joins its tool call, and words go before what came while they were
    /// written.
    func folding(_ arrived: [Step]) -> [Step] {
        var out = self
        for step in arrived {
            switch step {
            case .text: out.addWords(step)
            case .result(let id, let failed):
                guard let at = out.lastIndex(where: { if case .tool(id, _, _, _) = $0 { true } else { false } }), case .tool(let id, let name, let summary, _) = out[at] else { continue }
                out[at] = .tool(id: id, name: name, summary: summary, failed: failed)
            case .tool, .file, .message, .said: out.append(step)
            case .unknown: continue
            }
        }
        return out
    }

    private mutating func addWords(_ words: Step) {
        var at = count
        marks: while at > 0 {
            switch self[at - 1] {
            case .file(let file, during: true): self[at - 1] = .file(file, during: false)
            case .message(let id, during: true): self[at - 1] = .message(id, during: false)
            default: break marks
            }
            at -= 1
        }
        insert(words, at: at)
    }
}
