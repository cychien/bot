import Testing
@testable import BuckyKit

@Suite struct FileKindTests {
    @Test func goesByTheEndingFirst() {
        #expect(FileKind(name: "Notes.MD") == .markdown)
        #expect(FileKind(name: "index.ts", mime: "video/mp2t") == .code)
        #expect(FileKind(name: "sales.tsv") == .table(separator: "\t"))
        #expect(FileKind(name: "report.pdf", mime: "application/pdf") == .other)
    }

    @Test func fallsBackToTheType() {
        #expect(FileKind(name: "README", mime: "text/plain") == .text)
        #expect(FileKind(name: "page", mime: "text/html") == .page)
        #expect(FileKind(name: "blob") == .other)
    }

    @Test func readsQuotedCells() {
        #expect(SeparatedValues.rows(of: "name,note\r\n\"Lee, Ann\",\"said \"\"hi\"\"\nthen left\"\n\n中文,3", separator: ",") == [["name", "note"], ["Lee, Ann", "said \"hi\"\nthen left"], ["中文", "3"]])
        #expect(SeparatedValues.rows(of: "a\t\tb\n", separator: "\t") == [["a", "", "b"]])
        #expect(SeparatedValues.rows(of: "", separator: ",").isEmpty)
    }
}
