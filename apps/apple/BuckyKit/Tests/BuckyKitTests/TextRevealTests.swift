import BuckyKit
import Foundation
import Testing

/// The same expectations as services/chat/test/textReveal.test.ts, and what the app adds to them.
struct TextRevealTests {
    @Test func keepsAccentsAndMarksWithTheirWords() {
        #expect(TextReveal.wordStarts(in: "Cafe\u{301}, next!") == [0, 7])
        #expect(TextReveal.wordStarts(in: "alpha beta", from: 3) == [6])
        #expect(TextReveal.wordStarts(in: "", from: 0).isEmpty)
    }

    @Test func findsWordsInChinese() {
        let text = "週六早上散步，沿途有好幾個休息區。"
        let starts = TextReveal.wordStarts(in: text)
        #expect(starts.first == 0)
        #expect(starts.count > 2)
        #expect(!starts.contains(6))
    }

    @Test func aWordKeepsItsFadeAsItIsCompleted() {
        var reveal = TextReveal()
        #expect(reveal.schedule("Hel", [0], now: 0) == [0: 0])
        let next = reveal.schedule("Hello world", [0, 6], now: 0.1)
        #expect(next == [0: 0, 6: 0.1])
        #expect(reveal.schedule("Hello world", [0, 6], now: 0.14) == next)
        #expect(reveal.schedule("Hello world", [0, 6], now: 0.1 + TextReveal.fade).isEmpty)
    }

    @Test func burstsStayInOrderAndKeepPace() {
        var reveal = TextReveal()
        let text = "one two three four "
        let offsets = TextReveal.wordStarts(in: text)
        let first = reveal.schedule(text, offsets, now: 0)
        let more = String(repeating: text, count: 20)
        let all = TextReveal.wordStarts(in: more)
        let starts = reveal.schedule(more, all, now: 0.01)
        #expect(offsets.allSatisfy { starts[$0] == first[$0] })
        let times = all.compactMap { starts[$0] }
        #expect(times.count == all.count)
        #expect(times == times.sorted())
        #expect(times.last! <= 0.01 + TextReveal.stagger + 1e-9)
    }

    @Test func otherWordsInTheSamePlaceDoNotFadeAgain() {
        var reveal = TextReveal()
        _ = reveal.schedule("Draft", [0], now: 0)
        #expect(reveal.schedule("New", [0], now: 0.01).isEmpty)
        #expect(reveal.schedule("New text", [0, 4], now: 0.02) == [4: 0.02])
    }

    @Test func marksOnlyNewWordsWhereverTheyStand() {
        var reveal = TextReveal()
        let before = "Done:\n\n1. **First** thing"
        _ = RichText.blocks(before).revealed(by: &reveal, now: 0, isGrowing: true)
        let blocks = RichText.blocks(before + "\n2. Second one\n\n```\nlet x\n```").revealed(by: &reveal, now: 10, isGrowing: true)
        #expect(marked(blocks) == ["Second ", "one", "let ", "x"])
        #expect(marked(RichText.blocks(before).revealed(by: &reveal, now: 20, isGrowing: false)).isEmpty)
    }

    @Test func theLastLetterTellsOfAPauseWhileItGrows() throws {
        var reveal = TextReveal()
        let blocks = RichText.blocks("One\n\nTwo").revealed(by: &reveal, now: 5, isGrowing: true)
        guard case .paragraph(let first) = blocks[0], case .paragraph(let last) = blocks[1] else { return #expect(Bool(false)) }
        #expect(first.runs.allSatisfy { $0[PausesAttribute.self] == nil })
        let pause = try #require(last.runs.last?[PausesAttribute.self])
        #expect(pause > 5 + TextReveal.fade)
    }

    private func marked(_ blocks: [RichBlock]) -> [String] {
        blocks.flatMap { block -> [String] in
            switch block {
            case .paragraph(let words), .heading(_, let words), .code(_, let words):
                words.runs[AppearsAttribute.self].compactMap { start, range in start == nil ? nil : String(words[range].characters) }
            case .list(let items): items.flatMap { marked($0.blocks) }
            case .quote(let blocks): marked(blocks)
            case .table, .image, .rule: []
            }
        }
    }
}
