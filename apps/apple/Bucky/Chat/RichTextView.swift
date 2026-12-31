import BuckyKit
import SwiftUI

/// A bot's Markdown.
struct RichTextView: View {
    let text: String
    var isDocument = false

    var body: some View { RichBlocksView(blocks: Self.read(text, isDocument: isDocument)) }

    private static let read = NSCache<NSString, Box>()

    private final class Box {
        let blocks: [RichBlock]
        init(_ blocks: [RichBlock]) { self.blocks = blocks }
    }

    private static func read(_ text: String, isDocument: Bool) -> [RichBlock] {
        let key = "\(isDocument):\(text)" as NSString
        if let known = read.object(forKey: key) { return known.blocks }
        let blocks = RichText.blocks(text, isDocument: isDocument)
        read.setObject(Box(blocks), forKey: key)
        return blocks
    }
}

struct RichBlocksView: View {
    let blocks: [RichBlock]
    var spacing: CGFloat = 10

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { at, block in
                RichBlockView(block: block).padding(.top, at == 0 ? 0 : block.isHeading ? spacing + 8 : spacing).transition(.identity)
            }
        }
    }
}

private extension RichBlock {
    var isHeading: Bool { if case .heading = self { true } else { false } }
}

private struct RichBlockView: View {
    let block: RichBlock

    var body: some View {
        switch block {
        case .paragraph(let words): WordsView(words: words)
        case .heading(let level, let words):
            WordsView(words: words, font: level == 1 ? .subtitle.weight(.semibold) : level == 2 ? .heading : .chat.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
        case .list(let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in ListItemView(item: item) }
            }
        case .quote(let blocks):
            RichBlocksView(blocks: blocks)
                .foregroundStyle(Color.inkSoft)
                .padding(.leading, 14)
                .overlay(alignment: .leading) { Capsule().fill(Color.ink.opacity(0.16)).frame(width: 3) }
        case .code(let language, let code): CodeBlockView(language: language, code: code)
        case .table(let header, let rows, let alignments): TableBlockView(header: header, rows: rows, alignments: alignments)
        case .image(let url, let alt): RemotePicture(url: url, alt: alt)
        case .rule: Divider().padding(.vertical, 4)
        }
    }
}

struct WordsView: View {
    let words: AttributedString
    var font: Font = .chat
    @Environment(\.namedBots) private var bots

    var body: some View {
        text
            .writes(words)
            .font(font)
            .lineSpacing(4)
            .fixedSize(horizontal: false, vertical: true)
            .tint(Color.ink)
    }

    @ViewBuilder private var text: some View {
        let mentions = bots.found(in: String(words.characters)).filter { !isLiteral($0) }
        if mentions.isEmpty { Text(writing: styled) } else { NamingText(words: styled, mentions: mentions) }
    }

    /// Code and links name nobody.
    private func isLiteral(_ mention: Mention) -> Bool {
        guard let range = Range(NSRange(location: mention.start, length: mention.name.utf16.count + 1), in: words) else { return true }
        return words[range].runs.contains { $0.link != nil || $0.inlinePresentationIntent?.contains(.code) == true }
    }

    private var styled: AttributedString {
        var words = words
        for run in words.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                words[run.range].font = Font.code
                words[run.range].backgroundColor = Color.ink.opacity(0.07)
            }
            if run.link != nil { words[run.range].underlineStyle = Text.LineStyle(pattern: .solid, color: .inkFaint) }
        }
        return words
    }
}

private struct ListItemView: View {
    let item: RichBlock.Item

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            marker.foregroundStyle(Color.inkFaint).font(.chat).frame(minWidth: 16, alignment: .trailing)
            RichBlocksView(blocks: item.blocks, spacing: 6)
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var marker: some View {
        switch item.marker {
        case .bullet: sign("•")
        case .number(let n): sign("\(n).").monospacedDigit()
        case .task(let done): Image(systemName: done ? "checkmark.square.fill" : "square").imageScale(.small).accessibilityLabel(done ? "Done" : "Not done")
        }
    }
}

private extension ListItemView {
    /// Fades in with the first word after it.
    func sign(_ text: String) -> some View {
        var sign = AttributedString(text)
        if case .paragraph(let words) = item.blocks.first { sign[AppearsAttribute.self] = words.runs.first?[AppearsAttribute.self] }
        return Text(writing: sign).writes(sign)
    }
}

private struct CodeBlockView: View {
    let language: String?
    let code: AttributedString

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language ?? "Code").font(.note).foregroundStyle(Color.inkFaint)
                Spacer()
                CopyButton(text: String(code.characters))
            }
            .padding(.leading, 14).padding(.trailing, 6).padding(.top, 4)
            ScrollView(.horizontal) {
                Text(writing: code).writes(code).font(.code).lineSpacing(3).textSelection(.enabled)
                    .fixedSize()
                    .padding(.horizontal, 14).padding(.bottom, 12).padding(.top, 4)
            }
            .scrollIndicators(.hidden)
        }
        .background(Color.page, in: .rect(cornerRadius: 12, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.line) }
    }
}

struct CopyButton: View {
    let text: String
    @State private var copied = 0
    @State private var isDone = false

    var body: some View {
        Button("Copy", systemImage: isDone ? "checkmark" : "square.on.square") {
            Clipboard.copy(text)
            copied += 1
            isDone = true
        }
        .labelStyle(.iconOnly)
        .font(.note)
        .foregroundStyle(Color.inkFaint)
        .frame(minWidth: 32, minHeight: 32)
        .contentShape(.rect)
        .buttonStyle(.plain)
        .contentTransition(.symbolEffect(.replace))
        .sensoryFeedback(.success, trigger: copied)
        .task(id: copied) {
            guard isDone, (try? await Task.sleep(for: .seconds(1.5))) != nil else { return }
            isDone = false
        }
    }
}

private struct TableBlockView: View {
    let header: [AttributedString]
    let rows: [[AttributedString]]
    let alignments: [RichBlock.Alignment]

    var body: some View {
        ScrollView(.horizontal) {
            Grid(horizontalSpacing: 0, verticalSpacing: 0) {
                row(header, isHeader: true)
                ForEach(Array(rows.enumerated()), id: \.offset) { _, cells in
                    Rectangle().fill(Color.line).frame(height: 1).gridCellUnsizedAxes(.horizontal)
                    row(cells, isHeader: false)
                }
            }
            .background(Color.page)
            .clipShape(.rect(cornerRadius: 12, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.line) }
        }
        .scrollIndicators(.hidden)
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    }

    private func row(_ cells: [AttributedString], isHeader: Bool) -> some View {
        GridRow(alignment: .top) {
            ForEach(Array(cells.enumerated()), id: \.offset) { at, words in
                WordsView(words: words, font: isHeader ? .note.weight(.semibold) : .note)
                    .frame(maxWidth: 260, alignment: side(at))
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .gridColumnAlignment(side(at).horizontal)
            }
        }
    }

    private func side(_ column: Int) -> Alignment {
        guard alignments.indices.contains(column) else { return .leading }
        return switch alignments[column] {
        case .leading: .leading
        case .center: .center
        case .trailing: .trailing
        }
    }
}

private struct RemotePicture: View {
    let url: URL
    let alt: String

    var body: some View {
        AsyncImage(url: url) { image in
            image.resizable().scaledToFit().clipShape(.rect(cornerRadius: 10, style: .continuous))
        } placeholder: {
            RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.subtle).frame(height: 160)
        }
        .frame(maxHeight: 420)
        .accessibilityLabel(alt.isEmpty ? "Picture" : alt)
    }
}
