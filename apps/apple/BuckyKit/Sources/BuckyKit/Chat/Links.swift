import Foundation

/// What a link in a bot's words leads to: services/chat/web/src/links.ts and bareLinks.ts.
public enum Links {
    static let fileScheme = "bucky-file"

    private static let scheme = Pattern(#"^[a-z][a-z\d+.-]*:"#, [.caseInsensitive])
    /// "app.ts:12" names a line of a file, though a URL parser reads "app.ts" as a scheme.
    private static let fileLine = Pattern(#"^[^:/]+\.[a-z\d]+:\d+(?::\d+)?$"#, [.caseInsensitive])
    private static let place = Pattern(#":\d+(?::\d+)?$"#)
    /// Chinese and Japanese punctuation ends an address, which reads on to the next space in other words.
    private static let address = Pattern(#"(?<![a-z\d/.@-])(?:https?://|www\.)[^\s<>\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u201c\u201d\u2026]+"#, [.caseInsensitive])
    private static let trail = Pattern(#"[!"'*,.:;?_~]+$"#)

    /// The file on the bot's machine that a link names, or nil for a link to the web.
    static func workspacePath(_ href: String) -> String? {
        var path = href.lowercased().hasPrefix("file://") ? String(href.dropFirst(7)) : href
        if let end = path.firstIndex(where: { $0 == "?" || $0 == "#" }) { path = String(path[..<end]) }
        guard !path.isEmpty, !path.hasPrefix("//"), !scheme.matches(path) || fileLine.matches(path) else { return nil }
        return path.removingPercentEncoding ?? path
    }

    static func url(_ href: String) -> URL? {
        guard let path = workspacePath(href) else { return href.hasPrefix("#") ? nil : URL(string: href) }
        var parts = URLComponents()
        parts.scheme = fileScheme
        parts.host = "workspace"
        parts.path = path.hasPrefix("/") ? path : "/./\(path)"
        return parts.url
    }

    /// The file of the bot's folder that a link of `RichText` opens.
    public static func file(_ url: URL) -> (path: String, name: String)? {
        guard url.scheme == fileScheme else { return nil }
        let path = url.path(percentEncoded: false)
        let name = path.split(separator: "/").last.map(String.init) ?? path
        return (path.hasPrefix("/./") ? String(path.dropFirst(3)) : path, place.replacing(in: name, with: ""))
    }

    static func bare(in text: String) -> [(Range<Int>, URL)] {
        address.allMatches(in: text).compactMap { range, _ in
            let address = withoutTrail(text.slice(range.lowerBound, range.upperBound))
            guard let url = URL(string: address.lowercased().hasPrefix("www") ? "http://\(address)" : address), url.host() != nil else { return nil }
            return (range.lowerBound..<range.lowerBound + address.utf16.count, url)
        }
    }

    /// Without the punctuation and the emphasis that close a sentence.
    private static func withoutTrail(_ address: String) -> String {
        let kept = trail.replacing(in: address, with: "")
        let next = kept.hasSuffix(")") && kept.count { $0 == ")" } > kept.count { $0 == "(" } ? String(kept.dropLast()) : kept
        return next == address ? address : withoutTrail(next)
    }
}
