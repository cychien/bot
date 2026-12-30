import Foundation

/// How a file is best shown, by its name and type, as services/chat/web/src/preview.ts has it. The system's own viewer
/// shows every other kind well.
public enum FileKind: Hashable, Sendable {
    case markdown
    case table(separator: Character)
    case page
    case code
    case text
    case other

    private static let byExtension: [String: FileKind] = {
        var kinds: [String: FileKind] = ["csv": .table(separator: ","), "tsv": .table(separator: "\t"), "html": .page, "htm": .page]
        for name in ["md", "markdown", "mdown", "mkd"] { kinds[name] = .markdown }
        for name in ["txt", "text", "log", "rst"] { kinds[name] = .text }
        for name in "json jsonl ndjson yaml yml toml xml ini cfg conf css scss less sql py js mjs cjs ts mts cts jsx tsx sh zsh bash ps1 rb rs go java kt swift c h cpp hpp cs php lua r diff patch graphql vue svelte dart scala pl tex mmd mermaid".split(separator: " ") { kinds[String(name)] = .code }
        return kinds
    }()

    private static let byType: [String: FileKind] = [
        "text/markdown": .markdown, "text/html": .page, "text/csv": .table(separator: ","), "text/tab-separated-values": .table(separator: "\t"),
        "application/json": .code, "text/javascript": .code, "application/xml": .code, "text/plain": .text,
    ]

    public init(name: String, mime: String? = nil) {
        self = Self.byExtension[(name as NSString).pathExtension.lowercased()] ?? mime.flatMap { Self.byType[$0] } ?? .other
    }
}

/// Rows of a file of values with a separator, whose cells may be quoted: https://www.rfc-editor.org/rfc/rfc4180
public enum SeparatedValues {
    public static func rows(of text: String, separator: Character) -> [[String]] {
        var rows: [[String]] = []
        var row: [String] = []
        var cell = ""
        var isQuoted = false
        var characters = text.makeIterator()
        var next = characters.next()
        func isEmpty(_ row: [String]) -> Bool { row.count == 1 && row[0].isEmpty }
        while let character = next {
            next = characters.next()
            switch character {
            case "\"" where isQuoted && next == "\"":
                cell.append("\"")
                next = characters.next()
            case "\"" where isQuoted || cell.isEmpty: isQuoted.toggle()
            case separator where !isQuoted:
                row.append(cell)
                cell = ""
            case "\n" where !isQuoted, "\r\n" where !isQuoted, "\r" where !isQuoted:
                row.append(cell)
                if !isEmpty(row) { rows.append(row) }
                row = []
                cell = ""
            default: cell.append(character)
            }
        }
        row.append(cell)
        if !isEmpty(row) { rows.append(row) }
        return rows
    }
}
