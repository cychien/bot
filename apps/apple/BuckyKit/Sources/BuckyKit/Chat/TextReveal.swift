import Foundation

/// When each word of a reply being written fades in. The rules are those of services/chat/web/src/textReveal.ts.
public struct TextReveal: Sendable {
    public static let fade = 0.36
    public static let stagger = 0.18
    private static let word = 0.026

    private var text: [UInt16] = []
    private var starts: [Int: TimeInterval] = [:]

    public init() {}

    /// The words of `text` that still fade in, with their beginnings: those at `offsets` that no earlier text held begin
    /// one after another, soon enough to keep pace with the bot.
    public mutating func schedule(_ text: String, _ offsets: [Int], now: TimeInterval) -> [Int: TimeInterval] {
        let units = Array(text.utf16)
        let kept = zip(units, self.text).prefix { $0 == $1 }.count
        var starts: [Int: TimeInterval] = [:]
        var fresh: [Int] = []
        var next = now
        for offset in offsets {
            if offset >= self.text.count { fresh.append(offset) }
            if offset < kept, let start = self.starts[offset], start + Self.fade > now {
                starts[offset] = start
                next = max(next, start + Self.word)
            }
        }
        let deadline = now + Self.stagger
        let first = min(next, deadline)
        let gap = min(Self.word, (deadline - first) / Double(max(1, fresh.count - 1)))
        for (at, offset) in fresh.enumerated() { starts[offset] = first + Double(at) * gap }
        self.text = units
        self.starts = starts
        return starts
    }

    /// Where the words of `text` begin, from `from` on. A mark belongs to the word before it.
    public static func wordStarts(in text: String, from: Int = 0) -> [Int] {
        let text = text as NSString
        guard from < text.length else { return [] }
        let line = text.lineRange(for: NSRange(location: max(0, from), length: 0)).location
        var starts: [Int] = []
        text.enumerateSubstrings(in: NSRange(location: line, length: text.length - line), options: [.byWords, .substringNotRequired]) { _, range, _, _ in
            if range.location >= from { starts.append(range.location) }
        }
        return starts
    }
}

/// When a word of a reply begins to fade in, as seconds since the reference date.
public enum AppearsAttribute: AttributedStringKey {
    public typealias Value = TimeInterval
    public static let name = "bucky.appears"
}

/// On the last letter of a reply being written: from when on, without more words, the bot is seen to pause there.
public enum PausesAttribute: AttributedStringKey {
    public typealias Value = TimeInterval
    public static let name = "bucky.pauses"
}

extension [RichBlock] {
    /// More than a bot writes while a word fades in.
    private static var tail: Int { 320 }

    /// These blocks, the next state of the reply that `reveal` follows, with their new words marked to fade in.
    public func revealed(by reveal: inout TextReveal, now: TimeInterval, isGrowing: Bool) -> [RichBlock] {
        var parts: [String] = []
        _ = mapWords { words in
            parts.append(String(words.characters))
            return words
        }
        let text = parts.joined(separator: "\n")
        let offsets = TextReveal.wordStarts(in: text, from: Swift.max(0, text.utf16.count - Self.tail))
        let starts = reveal.schedule(text, offsets, now: now)
        let due = offsets.filter { starts[$0] != nil }
        var part = 0
        var from = 0
        return mapWords { words in
            var words = words
            let length = parts[part].utf16.count
            part += 1
            defer { from += length + 1 }
            for (at, start) in offsets.enumerated() where start >= from && start < from + length && due.contains(start) {
                let end = Swift.min(at + 1 < offsets.count ? offsets[at + 1] : .max, from + length)
                if let range = Range(NSRange(location: start - from, length: end - start), in: words) { words[range][AppearsAttribute.self] = starts[start] }
            }
            if isGrowing, part == parts.count, let last = words.characters.indices.last {
                words[last...][PausesAttribute.self] = Swift.max(now, starts.values.max() ?? now) + TextReveal.fade
            }
            return words
        }
    }

    fileprivate func mapWords(_ change: (AttributedString) -> AttributedString) -> [RichBlock] { map { $0.mapWords(change) } }
}

private extension RichBlock {
    /// This block with all its words changed, in the order one reads them.
    func mapWords(_ change: (AttributedString) -> AttributedString) -> RichBlock {
        switch self {
        case .paragraph(let words): .paragraph(change(words))
        case .heading(let level, let words): .heading(level, change(words))
        case .list(let items): .list(items.map { Item(marker: $0.marker, blocks: $0.blocks.mapWords(change)) })
        case .quote(let blocks): .quote(blocks.mapWords(change))
        case .code(let language, let code): .code(language: language, change(code))
        case .table(let header, let rows, let alignments): .table(header: header.map(change), rows: rows.map { $0.map(change) }, alignments: alignments)
        case .image, .rule: self
        }
    }
}
