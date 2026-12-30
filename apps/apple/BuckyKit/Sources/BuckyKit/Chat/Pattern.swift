import Foundation

/// A regular expression as the web client writes it, whose rules these files share: `\w` and `\d` are ASCII, so a name may
/// touch Chinese, and `$` is the very end of the text, where ICU's also stands before a last line break.
struct Pattern: @unchecked Sendable {
    private let expression: NSRegularExpression

    init(_ pattern: String, _ options: NSRegularExpression.Options = []) {
        let pattern = options.contains(.anchorsMatchLines) ? pattern : pattern.replacingOccurrences(of: "$", with: #"\z"#)
        expression = try! NSRegularExpression(pattern: pattern.replacingOccurrences(of: #"\w"#, with: "[A-Za-z0-9_]").replacingOccurrences(of: #"\d"#, with: "[0-9]"), options: options)
    }

    func matches(_ text: String) -> Bool { range(in: text) != nil }

    func range(in text: String) -> NSRange? {
        expression.firstMatch(in: text, range: NSRange(location: 0, length: text.utf16.count))?.range
    }

    func groups(in text: String) -> [String?]? {
        guard let match = expression.firstMatch(in: text, range: NSRange(location: 0, length: text.utf16.count)) else { return nil }
        return groups(of: match, in: text)
    }

    func allMatches(in text: String) -> [(range: NSRange, groups: [String?])] {
        expression.matches(in: text, range: NSRange(location: 0, length: text.utf16.count)).map { ($0.range, groups(of: $0, in: text)) }
    }

    func replacing(in text: String, with template: String) -> String {
        expression.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: text.utf16.count), withTemplate: template)
    }

    private func groups(of match: NSTextCheckingResult, in text: String) -> [String?] {
        (0..<match.numberOfRanges).map { Range(match.range(at: $0), in: text).map { String(text[$0]) } }
    }
}

extension String {
    /// Offsets on the wire count UTF-16 units.
    func slice(_ from: Int, _ to: Int? = nil) -> String {
        let units = utf16
        let start = units.index(units.startIndex, offsetBy: max(0, from), limitedBy: units.endIndex) ?? units.endIndex
        let end = to.map { units.index(units.startIndex, offsetBy: max(0, $0), limitedBy: units.endIndex) ?? units.endIndex } ?? units.endIndex
        guard start < end else { return "" }
        return String(self[start..<end])
    }

    public var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    public var nonEmpty: String? { isEmpty ? nil : self }
}
