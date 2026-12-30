import Foundation

/// How a reply reads as messages. The rules are those of services/chat/web/src/bubbles.ts, and the same fixtures test
/// both.
public enum Bubbles {
    private static let longParagraphBytes = 600
    private static let most = 4

    private static let fence = Pattern(#"^ {0,3}(`{3,}|~{3,})"#)
    private static let heading = Pattern(#"^ {0,3}(?:#{1,6}\s|\*\*[^*\n]+\*\*[:：]?$)"#)
    private static let rule = Pattern(#"^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$"#)
    private static let attached = Pattern(#"^(?: {0,3}(?:[-*+]\s|\d{1,9}[.)]\s|>|\||<)| {2,}|\t)"#)
    private static let introduces = Pattern("[:：]$")
    private static let letter = Pattern(#"^(?:\*{0,2}(?:主旨|主題|標題|件名|subject|title)\*{0,2}[:：]|[^\n]{1,40}[,，]$)"#, .caseInsensitive)
    private static let undecided = Pattern(#"(^|\n)[ \t]*(?:\+|#{1,6}|[-*_`~]{1,3}|\d{1,9}[.)]?)$"#)
    private static let openLink = Pattern(#"\[([^\]\n]*)(?:\](?:\([^)\n]*)?)?$"#)
    private static let fences = Pattern("^ {0,3}(?:`{3,}|~{3,})", .anchorsMatchLines)
    private static let closesBold = Pattern(#"\s*\*?$"#)

    private static func blocks(of text: String) -> [String] {
        var blocks: [String] = []
        var lines: [Substring] = []
        var open: String?
        func close() {
            if !lines.isEmpty { blocks.append(lines.joined(separator: "\n")) }
            lines = []
        }
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let blank = line.allSatisfy(\.isWhitespace)
            if open == nil, blank {
                close()
                continue
            }
            lines.append(line)
            let mark = line.contains("`") || line.contains("~") ? fence.groups(in: String(line))?[1] : nil
            if let started = open {
                if let mark, mark.hasPrefix(started), String(line).trimmed == mark { open = nil }
            } else {
                open = mark
            }
        }
        close()
        return blocks
    }

    /// The messages a person would send for `text`: one for each short paragraph, with its list or code. More text never
    /// changes the messages before the last.
    public static func messages(in text: String) -> [String] {
        var messages: [String] = []
        var whole = false
        var before = ""
        for block in blocks(of: text) {
            let isHeading = heading.matches(block)
            let isRule = rule.matches(block)
            let isAttached = !isHeading && (attached.matches(block) || fence.matches(block) || isRule)
            let introduced = introduces.matches(before)
            if messages.isEmpty || (!whole && !isAttached && !introduced && messages.count < most) {
                messages.append(block)
            } else {
                messages[messages.count - 1] += "\n\n" + block
            }
            let bare = block.trimmed
            whole = whole || isHeading || isRule || letter.matches(bare) || (!isAttached && (introduced || bare.utf8.count > longParagraphBytes))
            before = isAttached ? "" : String(block.reversed().drop(while: \.isWhitespace).reversed())
        }
        return messages
    }

    /// The messages in words still being written. Only the last one grows.
    public static func soFar(_ draft: String) -> [String] {
        messages(in: undecided.replacing(in: draft, with: "$1"))
    }

    /// Words still being written, with the code, bold or link they have only begun drawn as if it were finished.
    public static func settled(_ text: String) -> String {
        if !fences.allMatches(in: text).count.isMultiple(of: 2) { return text }
        let start = text.lastIndex(of: "\n").map(text.index(after:)) ?? text.startIndex
        var line = String(text[start...])
        if !line.count(where: { $0 == "`" }).isMultiple(of: 2) {
            line = line.hasSuffix("`") ? String(line.dropLast()) : line + "`"
        } else {
            line = openLink.replacing(in: line, with: "$1")
            if line.components(separatedBy: "**").count.isMultiple(of: 2) {
                line = line.hasSuffix("**") ? String(line.dropLast(2)) : closesBold.replacing(in: line, with: "") + "**"
            }
        }
        return text[..<start] + line
    }
}
