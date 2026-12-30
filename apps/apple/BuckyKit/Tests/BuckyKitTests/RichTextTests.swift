import Foundation
import Testing
@testable import BuckyKit

/// A block in short: `*` bold, `/` italic, `` ` `` code, `~` struck, `[words](url)` a link.
private func short(_ text: AttributedString) -> String {
    text.runs.map { run in
        let words = String(text[run.range].characters)
        let intent = run.inlinePresentationIntent ?? []
        var out = words
        if intent.contains(.code) { out = "`\(out)`" }
        if intent.contains(.stronglyEmphasized) { out = "*\(out)*" }
        if intent.contains(.emphasized) { out = "/\(out)/" }
        if intent.contains(.strikethrough) { out = "~\(out)~" }
        return run.link.map { "[\(out)](\($0.absoluteString))" } ?? out
    }.joined()
}

private func short(_ blocks: [RichBlock]) -> [String] {
    blocks.map { block in
        switch block {
        case .paragraph(let text): short(text)
        case .heading(let level, let text): "h\(level) \(short(text))"
        case .list(let items):
            items.map { item in
                let marker = switch item.marker {
                case .bullet: "-"
                case .number(let n): "\(n)."
                case .task(let done): done ? "[x]" : "[ ]"
                }
                return "\(marker) \(short(item.blocks).joined(separator: "|"))"
            }.joined(separator: "; ")
        case .quote(let blocks): "> \(short(blocks).joined(separator: "|"))"
        case .code(let language, let code): "```\(language ?? "") \(String(code.characters))"
        case .table(let header, let rows, let alignments): "\(([header] + rows).map { $0.map(short).joined(separator: ",") }.joined(separator: ";")) \(alignments)"
        case .image(let url, let alt): "![\(alt)](\(url))"
        case .rule: "---"
        }
    }
}

@Suite("Markdown") struct RichTextTests {
    private func read(_ text: String) -> [String] { short(RichText.blocks(text)) }

    @Test(arguments: [
        ("**標題：**內容", "*標題：*內容"), ("這是**「重點」**喔", "這是*「重點」*喔"), ("價格是**$100**元", "價格是*$100*元"), ("先*看這個。*再說", "先/看這個。/再說"),
        ("**粗體**文字", "*粗體*文字"), ("改成~~舊的。~~新的", "改成~舊的。~新的"), ("用 `**不是：**粗體` 表示", "用 `**不是：**粗體` 表示"), ("a **b** c", "a *b* c"),
        ("10:00~12:00 或 ~3 天~", "10:00~12:00 或 ~3 天~"), ("**`npm run build`**也變快了", "*`npm run build`*也變快了"),
        ("**重點**：說明", "*重點*：說明"), ("最晚 **21:31**，還有票", "最晚 *21:31*，還有票"), ("我，**「重點」。**再說", "我，*「重點」。*再說"), ("**標題：**✅ 好了", "*標題：*✅ 好了"),
        ("看**[文件](https://a.co)**吧", "看[*文件*](https://a.co)吧"), ("這是**_重點_**喔", "這是/*重點*/喔"), ("**甲**、**乙**和**丙**。", "*甲*、*乙*和*丙*。"), ("`**`：**重點**。", "`**`：*重點*。"),
    ]) func emphasizesInChinese(text: String, result: String) { #expect(read(text) == [result]) }

    private struct Emphasis: Decodable { var text, says: String }

    @Test func emphasizesAsTheWebDoes() throws {
        for sample in try fixture("emphases", as: [Emphasis].self) { #expect(read(sample.text) == [sample.says]) }
    }

    @Test func keepsLinesInAMessageAndNotInADocument() {
        #expect(read("Name\nStreet 1") == ["Name\nStreet 1"])
        #expect(short(RichText.blocks("Name\nStreet 1", isDocument: true)) == ["Name Street 1"])
    }

    @Test func readsBlocks() {
        #expect(read("# One\n\n**Two**\n\nThree\n\n---\n\n> quoted\n") == ["h1 One", "h3 Two", "Three", "---", "> quoted"])
        #expect(read("3. a\n4. b\n   - c\n\n- [x] done\n- [ ] not") == ["3. a; 4. b|- c", "[x] done; [ ] not"])
        #expect(read("```ts\nlet a = 1\n\nlet b\n```") == ["```ts let a = 1\n\nlet b"])
        #expect(read("```\n**標題：**內容\n") == ["``` **標題：**內容"])
        #expect(read("| a | b |\n|---|--:|\n| 1<br>2 | `x` |") == ["a,b;1\n2,`x` [BuckyKit.RichBlock.Alignment.leading, BuckyKit.RichBlock.Alignment.trailing]"])
        #expect(read("![A cat](https://example.com/cat.png)") == ["![A cat](https://example.com/cat.png)"])
        #expect(read("<b>x</b> stays") == ["<b>x</b> stays"])
    }

    @Test(arguments: [
        ("See https://example.com/a_b, please.", "See [https://example.com/a_b](https://example.com/a_b), please."),
        ("看 https://example.com/x。然後", "看 [https://example.com/x](https://example.com/x)。然後"),
        ("(www.example.com)", "([www.example.com](http://www.example.com))"),
        ("https://en.wikipedia.org/wiki/A_(b)", "[https://en.wikipedia.org/wiki/A_(b)](https://en.wikipedia.org/wiki/A_(b))"),
        ("`https://example.com`", "`https://example.com`"),
        ("[site](https://example.com)", "[site](https://example.com)"),
    ]) func findsLinks(text: String, result: String) { #expect(read(text) == [result]) }

    @Test(arguments: [
        ("outputs/sales.csv", "outputs/sales.csv", "sales.csv"), ("/home/bot/報告 1.pdf", "/home/bot/報告 1.pdf", "報告 1.pdf"), ("src/app.ts:12", "src/app.ts:12", "app.ts"),
        ("file:///tmp/a.txt", "/tmp/a.txt", "a.txt"), ("a%20b.md#top", "a b.md", "a b.md"), ("../up.txt", "../up.txt", "up.txt"),
    ]) func namesFilesOfTheBot(href: String, path: String, name: String) throws {
        let file = try #require(Links.url(href).flatMap(Links.file))
        #expect(file.path == path && file.name == name)
    }

    @Test func leavesWebLinksAlone() {
        #expect(Links.url("https://example.com/a.csv").flatMap(Links.file) == nil)
        #expect(Links.url("mailto:a@example.com")?.scheme == "mailto")
        #expect(Links.url("#top") == nil)
    }
}
