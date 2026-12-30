import Foundation

public enum LongText {
    static let characters = 1000
    static let lines = 12
    /// The most a message holds; the server refuses a longer one.
    static let messageLimit = 200_000

    /// The start of a message too long to read past, such as a pasted log; nil for one shown whole.
    public static func start(of text: String) -> String? {
        let all = text.split(separator: "\n", maxSplits: lines * 2, omittingEmptySubsequences: false)
        if text.utf16.count <= characters * 2, all.count <= lines * 2 { return nil }
        return String(all.prefix(lines).joined(separator: "\n").prefix(characters)).trimmed + "…"
    }

    /// Whether pasted text needs a file of its own, since no message can hold it beside what is typed already.
    public static func needsFile(_ pasted: String, besides typed: String) -> Bool { typed.utf16.count + pasted.utf16.count > messageLimit }
}
