import Foundation
import Testing
@testable import BuckyKit

@Suite("Rows of a conversation") struct ChatRowTests {
    private func message(_ id: Int, _ role: Message.Role, _ text: String = "", turn: String? = nil, clientId: String? = nil, card: Card? = nil, steps: [Step] = []) -> Message {
        Message(id: id, bot: "b", tab: "t", role: role, text: text, turn: turn, clientId: clientId, card: card, process: steps.isEmpty ? nil : Work(steps: steps), at: 1)
    }

    private let question = Card(id: "q:1", ability: "bucky", card: "question", data: [:], state: .open)

    @Test func keepsTheRowOfAMessageAndATurnOnceSaved() {
        let rows = [message(1, .owner, "hi", turn: "c:1", clientId: "x"), message(2, .bot, "Hello.", turn: "c:1"), message(3, .bot, "More.", turn: "c:1")].rows()
        #expect(rows.map(\.id) == [ChatRow.sent("x"), ChatRow.turn("c:1"), "message:3"])
        #expect(rows.map(\.side) == [.owner, .bot, .bot])
    }

    @Test func drawsACardWithinItsTurn() throws {
        let rows = [message(1, .card, card: question), message(2, .bot, "One thing.", turn: "c:1", steps: [.message(1, during: true)])].rows()
        #expect(rows.count == 1)
        guard case .turn(let turn) = try #require(rows.first).content else { return #expect(Bool(false)) }
        #expect(turn.inside[1]?.card == question)
        #expect(turn.items.map(\.content) == [.message(1), .words("One thing.")])
        #expect([message(1, .card, card: question)].rows(live: [1]).isEmpty)
    }

    @Test func leavesOutWhatTheChatDoesNotShow() {
        let change = Card(id: "g", ability: "bucky", card: "change", data: [:], state: .closed)
        var lost = message(2, .note, "Can’t reach its computer.")
        lost.connectionNotice = true
        #expect([message(1, .card, card: change), lost, message(3, .note, "Ready.")].rows().map(\.message) == [3])
        #expect([lost].rows(isReachable: false).map(\.message) == [2])
    }

    @Test func namesAnAutomationsRunOnce() {
        let run = MessageRun(kind: "automation", automation: "a", title: "Morning brief", tab: "r")
        let messages = [1, 2, 3].map { id in
            var message = message(id, .bot, "Said \(id).")
            if id < 3 { message.run = run }
            return message
        }
        #expect(messages.rows().map(\.run) == [run, nil, nil])
    }

    @MainActor @Test func keepsATurnThatEndsBeforeItsReply() {
        let conversation = Conversation(id: "t", bot: "b")
        func turn(_ state: Turn.State) -> Turn { Turn(id: "c:1", bot: "b", tab: "t", state: state, steps: []) }
        conversation.take(turn(.started))
        conversation.draft("Almost", in: "c:1")
        #expect(conversation.standing.isBusy)
        conversation.take(turn(.finished))
        #expect(!conversation.standing.isBusy)
        #expect(conversation.closing?.draft == "Almost")
        conversation.take(message(9, .bot, "Almost done.", turn: "c:1"))
        #expect(conversation.closing == nil)
        conversation.take(turn(.started))
        conversation.take(turn(.finished))
        #expect(conversation.closing == nil)
    }
}

@Suite struct WorkTests {
    private let steps: [Step] = [
        .said(from: 0, to: 5), .tool(id: "a", name: "Read", summary: "index.ts", failed: false), .tool(id: "b", name: "Bash", summary: "", failed: true),
        .said(from: 5, to: 9), .tool(id: "c", name: "MultiEdit", summary: "cart.ts", failed: nil), .said(from: 9, to: 14),
    ]

    @Test func readsAsWordsAndRunsOfCallsUpToTheLastCall() {
        let parts = Tools.parts(of: steps, reply: "First Then Done.")
        #expect(parts.count == 4)
        #expect(parts[0] == .text("First") && parts[2] == .text(" The"))
        guard case .calls(let calls) = parts[1] else { return #expect(Bool(false)) }
        #expect(Tools.phrase(calls) == "Read 1 file · Ran 1 shell command")
    }

    @Test func saysWhatStillRuns() {
        guard case .calls(let calls)? = Tools.parts(of: steps, reply: "First Then Done.").last else { return #expect(Bool(false)) }
        #expect(Tools.active(calls[0]) == "Editing cart.ts")
    }

    @Test func readsBackWhatTheServerLeftOut() throws {
        let transcript = try JSONDecoder().decode([TranscriptStep].self, from: Data(#"[{"kind":"text","text":"Earlier"},{"kind":"tool","id":"z","name":"Grep","summary":"cart","failed":false},{"kind":"tool","id":"a","name":"Read","summary":"index.ts"}]"#.utf8))
        let work = Work(steps: [.tool(id: "a", name: "Read", summary: "index.ts", failed: false)], omitted: 2)
        let parts = Tools.parts(of: work, reply: "", transcript: transcript)
        #expect(parts.first == .text("Earlier"))
        guard case .calls(let calls)? = parts.last else { return #expect(Bool(false)) }
        #expect(calls.map(\.id) == ["z", "a"])
        #expect(Tools.summary(work, reply: "") == "3 steps")
    }

    @Test func sumsUpInAFewWords() {
        #expect(Tools.summary(Work(steps: [.tool(id: "a", name: "Edit", summary: "cart.ts", failed: false), .tool(id: "b", name: "Bash", summary: "", failed: true)]), reply: "") == "Edited cart.ts · 1 other action")
        #expect(Tools.summary(Work(steps: [.tool(id: "b", name: "Bash", summary: "", failed: true)]), reply: "") == "1 tool call")
    }
}

@Suite("What became of a task given to another bot") struct TaskLineTests {
    private func line(_ outcome: Outcome?, text: String = "", needs: Bool = false, bot change: (inout Bot) -> Void = { _ in }) throws -> TaskLine? {
        var bot = try #require(try fixture("progress", as: [RulesTests.ProgressCase].self).first?.bot)
        change(&bot)
        return .of(Message(id: 1, bot: "b", tab: "t", role: .bot, text: text, outcome: outcome, at: 1), bot: bot, needs: needs)
    }

    @Test func saysHowItEnded() throws {
        #expect(try line(Outcome(kind: "done"), text: "Here it is.") == TaskLine(after: "reported back"))
        #expect(try line(Outcome(kind: "done")) == TaskLine(after: "returned no result"))
        #expect(try line(Outcome(kind: "stopped"), needs: true) == TaskLine(before: "Stopped work with"))
        #expect(try line(Outcome(kind: "error"))?.kind == .bad)
    }

    @Test func saysWhatItWaitsFor() throws {
        #expect(try line(nil) == nil)
        #expect(try line(nil, needs: true) { $0.paused = true } == TaskLine(after: "needs your input", kind: .needs))
        #expect(try line(nil) { $0.paused = true } == TaskLine(after: "is out of compute hours"))
        #expect(try line(nil) { $0.queued = true } == TaskLine(before: "Waiting for"))
    }
}
