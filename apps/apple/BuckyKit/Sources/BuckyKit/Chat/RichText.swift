import Foundation
import Markdown

/// One block of a bot's Markdown.
public enum RichBlock: Hashable, Sendable {
    public struct Item: Hashable, Sendable {
        public enum Marker: Hashable, Sendable { case bullet, number(Int), task(done: Bool) }
        public var marker: Marker
        public var blocks: [RichBlock]
    }

    public enum Alignment: Hashable, Sendable { case leading, center, trailing }

    case paragraph(AttributedString)
    /// 1 to 6. A line of bold words, which is how bots mostly write the title of a section, is a 3.
    case heading(Int, AttributedString)
    case list([Item])
    case quote([RichBlock])
    case code(language: String?, AttributedString)
    case table(header: [AttributedString], rows: [[AttributedString]], alignments: [Alignment])
    case image(URL, alt: String)
    case rule
}

public enum RichText {
    /// `isDocument`: a file, whose lines may be wrapped at a width. In a message every line is one of its own.
    public static func blocks(_ markdown: String, isDocument: Bool = false) -> [RichBlock] {
        let document = Document(parsing: prepared(markdown), options: [.disableSmartOpts])
        return Reader(keepsLines: !isDocument).blocks(document.children)
    }

    // MARK: Before parsing

    /// Beside a mark, Markdown takes an emphasis only next to a space, which Chinese and Japanese do not write: "**標題：**內容".
    /// With a letter in between it reads as on the web, through remark-cjk-friendly. The full stop is for what stands at the
    /// mark's other side, which had punctuation beside it.
    private static let (afterEmphasis, beforeEmphasis) = ("\u{E000}.", ".\u{E000}")
    private static let emphasis = Pattern(#"(?<!\\)\*+|(?<![~\\])~~(?!~)"#)
    private static let lonelyTilde = Pattern(#"(?<![~\\])~(?!~)"#)
    private static let code = Pattern(#"(?ms)^ {0,3}(`{3,}|~{3,}).*?(?:^ {0,3}\1[`~]*[ \t]*$|\z)|(?<!`)(`+)(?!`).+?(?<!`)\2(?!`)"#)

    private static func prepared(_ text: String) -> String {
        guard text.contains("*") || text.contains("~") else { return text }
        let kept = code.allMatches(in: text).map(\.range)
        func ranges(_ pattern: Pattern) -> [NSRange] {
            pattern.allMatches(in: text).map(\.range).filter { range in !kept.contains { $0.intersection(range) != nil } }
        }
        var added = ranges(lonelyTilde).map { ($0.lowerBound, "\\") }
        for range in ranges(emphasis) {
            guard let place = Range(range, in: text), let before = text.unicodeScalars[..<place.lowerBound].last, let after = text.unicodeScalars[place.upperBound...].first, touches(before) || touches(after) else { continue }
            if isMark(after), !isMark(before), !before.properties.isWhitespace { added.append((range.upperBound, afterEmphasis)) }
            if isMark(before), !isMark(after), !after.properties.isWhitespace { added.append((range.lowerBound, beforeEmphasis)) }
        }
        var result = ""
        var at = 0
        for (place, mark) in added.sorted(by: { $0.0 < $1.0 }) {
            result += text.slice(at, place) + mark
            at = place
        }
        return result + text.slice(at)
    }

    /// What was written, without what `prepared` put there.
    private static func written(_ text: String) -> String {
        text.replacingOccurrences(of: afterEmphasis, with: "").replacingOccurrences(of: beforeEmphasis, with: "")
    }

    /// What people write right beside other words: Chinese, Japanese and Korean, with their marks, and emoji.
    private static func touches(_ character: Unicode.Scalar) -> Bool {
        switch character.value {
        case 0x1100...0x11FF, 0x2E80...0x9FFF, 0xA960...0xA97F, 0xAC00...0xD7FF, 0xF900...0xFAFF, 0xFE30...0xFE4F, 0xFF00...0xFFEF, 0x20000...0x3FFFF: true
        default: !character.isASCII && character.properties.generalCategory == .otherSymbol
        }
    }

    /// Punctuation, to the parser.
    private static func isMark(_ character: Unicode.Scalar) -> Bool {
        switch character.properties.generalCategory {
        case .connectorPunctuation, .dashPunctuation, .openPunctuation, .closePunctuation, .initialPunctuation, .finalPunctuation, .otherPunctuation: true
        case .mathSymbol, .currencySymbol, .modifierSymbol, .otherSymbol: character.isASCII
        default: false
        }
    }

    // MARK: Reading the tree

    private struct Reader {
        let keepsLines: Bool

        func blocks(_ nodes: some Sequence<Markup>) -> [RichBlock] { nodes.flatMap(block) }

        private func block(_ node: any Markup) -> [RichBlock] {
            switch node {
            case let paragraph as Paragraph:
                if paragraph.childCount == 1, let image = paragraph.child(at: 0) as? Markdown.Image, let source = image.source, let url = URL(string: source), url.scheme?.hasPrefix("http") == true { return [.image(url, alt: written(image.plainText))] }
                let words = text(paragraph.children)
                return paragraph.childCount == 1 && paragraph.child(at: 0) is Strong ? [.heading(3, text(paragraph.child(at: 0)!.children))] : [.paragraph(words)]
            case let heading as Heading: return [.heading(heading.level, text(heading.children))]
            case let quote as BlockQuote: return [.quote(blocks(quote.children))]
            case let list as UnorderedList: return [.list(list.listItems.map { item($0, .bullet) })]
            case let list as OrderedList: return [.list(list.listItems.enumerated().map { item($1, .number(Int(list.startIndex) + $0)) })]
            case let block as CodeBlock: return [.code(language: block.language?.isEmpty == false ? block.language : nil, AttributedString(written(String(block.code.hasSuffix("\n") ? block.code.dropLast() : block.code[...]))))]
            case let html as HTMLBlock: return [.paragraph(AttributedString(written(html.rawHTML).trimmed))]
            case is ThematicBreak: return [.rule]
            case let table as Markdown.Table:
                return [.table(
                    header: table.head.cells.map { text($0.children) },
                    rows: table.body.rows.map { $0.cells.map { text($0.children) } },
                    alignments: table.columnAlignments.map { $0 == .right ? .trailing : $0 == .center ? .center : .leading }
                )]
            default: return blocks(node.children)
            }
        }

        private func item(_ item: ListItem, _ marker: RichBlock.Item.Marker) -> RichBlock.Item {
            RichBlock.Item(marker: item.checkbox.map { .task(done: $0 == .checked) } ?? marker, blocks: blocks(item.children))
        }

        private func text(_ nodes: some Sequence<Markup>) -> AttributedString {
            nodes.reduce(into: AttributedString()) { $0 += inline($1, [], nil) }
        }

        private func inline(_ node: any Markup, _ intent: InlinePresentationIntent, _ link: URL?) -> AttributedString {
            func plain(_ text: String, _ intent: InlinePresentationIntent) -> AttributedString {
                var words = AttributedString(written(text))
                if !intent.isEmpty { words.inlinePresentationIntent = intent }
                if let link { words.link = link }
                return words
            }
            func inside(_ more: InlinePresentationIntent = [], link inner: URL? = nil) -> AttributedString {
                node.children.reduce(into: AttributedString()) { $0 += inline($1, intent.union(more), inner ?? link) }
            }
            switch node {
            case let text as Markdown.Text: return link == nil ? linked(written(text.string), plain: { plain($0, intent) }) : plain(text.string, intent)
            case is Strong: return inside(.stronglyEmphasized)
            case is Emphasis: return inside(.emphasized)
            case is Strikethrough: return inside(.strikethrough)
            case let code as InlineCode: return plain(code.code, intent.union(.code))
            case let link as Markdown.Link: return inside(link: link.destination.map(written).flatMap(Links.url))
            case let image as Markdown.Image: return image.source.map(written).flatMap(Links.url).map { url in
                var words = AttributedString(image.plainText.isEmpty ? url.lastPathComponent : written(image.plainText))
                words.link = url
                return words
            } ?? AttributedString(written(image.plainText))
            case is SoftBreak: return plain(keepsLines ? "\n" : " ", intent)
            case is LineBreak: return plain("\n", intent)
            // Markdown has no line break inside a table cell, so agents write <br> there. Every other tag stays text.
            case let html as InlineHTML: return plain(html.rawHTML.lowercased().hasPrefix("<br") ? "\n" : html.rawHTML, intent)
            default: return inside()
            }
        }

        private func linked(_ text: String, plain: (String) -> AttributedString) -> AttributedString {
            var words = AttributedString()
            var at = 0
            for (range, url) in Links.bare(in: text) {
                words += plain(text.slice(at, range.lowerBound))
                var link = plain(text.slice(range.lowerBound, range.upperBound))
                link.link = url
                words += link
                at = range.upperBound
            }
            return words + plain(text.slice(at, text.utf16.count))
        }
    }
}
