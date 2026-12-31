import Foundation
import Testing
@testable import BuckyKit

private func frame(_ json: String) throws -> ServerFrame { try JSONDecoder().decode(ServerFrame.self, from: Data(json.utf8)) }

private let bot = #"{"id":"b","name":"Test","online":true,"state":"ready","paused":false,"job":null,"model":null,"efforts":{},"harness":"claude","harnesses":["claude"],"provider":"sprites","avatar":null,"avatarSeed":"s"}"#
private func tab(_ id: String, at: Int = 1, extra: String = "") -> String {
    #"{"id":"\#(id)","bot":"b","title":"Hello","main":\#(id == "main:b"),"closedAt":null,"running":false,"queued":false,"lastActivityAt":\#(at),"model":null,"effort":null,"harness":"claude"\#(extra)}"#
}
private func message(_ id: Int, _ role: String, _ text: String, tab: String = "main:b", extra: String = "") -> String {
    #"{"id":\#(id),"bot":"b","tab":"\#(tab)","role":"\#(role)","text":"\#(text)","turn":null,"outcome":null,"clientId":null,"attachments":[],"card":null,"process":null,"at":1\#(extra)}"#
}
private func turn(_ state: String, id: String = "c:1", extra: String = "") -> String {
    #"{"id":"\#(id)","bot":"b","tab":"main:b","state":"\#(state)","steps":[]\#(extra)}"#
}
private func snapshot(_ messages: [String] = [], turns: [String] = [], tabs: [String] = [tab("main:b")], account: String = "a", more: String = "") -> String {
    #"{"t":"snapshot","seq":5,"account":"\#(account)","bots":[\#(bot)],"tabs":[\#(tabs.joined(separator: ","))],"messages":[\#(messages.joined(separator: ","))],"turns":[\#(turns.joined(separator: ","))],"commands":{},"models":{}\#(more)}"#
}
private func event(_ seq: Int, _ body: String) -> String { #"{"t":"event","seq":\#(seq),\#(body)}"# }

@MainActor @Suite("The store") struct StoreTests {
    let store = Store()
    var main: Conversation { store.conversation("main:b", of: "b") }

    private func apply(_ frames: String...) throws { for f in frames { store.apply(try frame(f)) } }

    @Test func followsATurnFromItsMessageToItsReply() throws {
        try apply(snapshot([message(1, "note", "Test is ready.")]))
        let pending = Pending(clientId: "x", bot: "b", tab: "main:b", text: "hi")
        store.add(pending)
        #expect(store.unconfirmed == [pending])
        try apply(#"{"t":"sent","clientId":"x","message":\#(message(2, "owner", "hi", extra: "").replacingOccurrences(of: #""clientId":null"#, with: #""clientId":"x""#))}"#)
        #expect(main.pending.isEmpty)

        try apply(event(6, #""kind":"turn","turn":\#(turn("started"))"#), #"{"t":"delta","turn":"c:1","bot":"b","tab":"main:b","text":"Look"}"#)
        #expect(main.live?.draft == "Look")
        try apply(#"{"t":"step","turn":"c:1","bot":"b","tab":"main:b","steps":[{"kind":"text","text":"Looking."},{"kind":"tool","name":"Read","summary":"a","id":"t"}]}"#)
        #expect(main.live?.draft == "")
        #expect(main.live?.steps == [.text("Looking.", answer: nil), .tool(id: "t", name: "Read", summary: "a", failed: nil)])
        try apply(#"{"t":"step","turn":"c:1","bot":"b","tab":"main:b","steps":[{"kind":"result","id":"t","text":"","failed":true}]}"#)
        #expect(main.live?.steps.last == .tool(id: "t", name: "Read", summary: "a", failed: true))

        try apply(event(7, #""kind":"message","message":\#(message(3, "bot", "Done."))"#), event(8, #""kind":"turn","turn":\#(turn("finished"))"#))
        #expect(main.live == nil)
        #expect(main.messages.map(\.text) == ["Test is ready.", "hi", "Done."])
        #expect(store.seq == 8)
        #expect(store.newestUnread(of: "b") == Store.Place(session: "main:b", message: 3))
        store.see(3, in: "main:b")
        #expect(store.newestUnread(of: "b") == nil)
    }

    @Test func keepsTabsSideBySideUntilTheyAreClosed() throws {
        let store = Store(hasTabs: true)
        func ids() -> [String] { store.tabs(of: "b").map(\.id) }
        store.apply(try frame(snapshot(tabs: [tab("one"), tab("two"), tab("three")])))
        #expect(ids().isEmpty)
        for id in ["one", "two", "three", "one"] { store.show(store.sessions[id]!) }
        #expect(ids() == ["one", "two", "three"])

        let next = Store(hasTabs: true)
        next.restore(try JSONDecoder().decode(Store.Saved.self, from: JSONEncoder().encode(store.saved)))
        #expect(next.tabs(of: "b").map(\.id) == ["one", "two", "three"])

        #expect(store.closeTab(store.sessions["two"]!)?.id == "three")
        #expect(store.closeTab(store.sessions["three"]!)?.id == "one")
        #expect(store.sessions["two"] != nil)
        store.apply(try frame(event(6, #""kind":"tab-gone","bot":"b","id":"one""#)))
        #expect(ids().isEmpty)
        #expect(store.currentSession(of: "b") != nil)
    }

    @Test func keepsNoTabsWithoutRoomForThem() throws {
        try apply(snapshot())
        store.show(store.sessions["main:b"]!)
        #expect(store.tabs(of: "b").isEmpty)
    }

    @Test func givesTabsTheRoomThereIs() {
        #expect(TabWidths.fit([90, 300, 40], open: 1, in: 600) == [90, 224, 72])
        let tight = TabWidths.fit([90, 200, 180], open: 1, in: 330)
        #expect(tight[0] == 90 && abs(tight.reduce(0, +) - 330) < 0.1 && abs(tight[1] - tight[2]) < 0.1)
        #expect(TabWidths.fit([200, 200, 200], open: 1, in: 100) == [72, 120, 72])
    }

    @Test func keepsAReplyThatTheWireClips() throws {
        try apply(snapshot(turns: [turn("started")]))
        let long = String(repeating: "字", count: 5000)
        try apply(#"{"t":"delta","turn":"c:1","bot":"b","tab":"main:b","text":"\#(long)"}"#)
        let clipped = String(long.prefix(4095)) + "…"
        try apply(#"{"t":"step","turn":"c:1","bot":"b","tab":"main:b","steps":[{"kind":"text","text":"\#(clipped)"}]}"#)
        #expect(main.live?.steps == [.text(long, answer: nil)])
        #expect(main.live?.draft == "")
    }

    @Test func holdsOneMessageForEachCard() throws {
        func card(_ id: Int, _ state: String) -> String {
            message(id, "card", "", extra: "").replacingOccurrences(of: #""card":null"#, with: #""card":{"id":"q:1","ability":"bucky","card":"question","data":{"question":"Which?","options":["A","B"]},"state":"\#(state)","outcome":null}"#)
        }
        try apply(snapshot([card(1, "open")], more: #","needs":[{"id":1,"bot":"b","tab":"main:b","kind":"question"}]"#))
        #expect(main.openQuestion?.data["options"]?.strings == ["A", "B"])
        #expect(store.landing(of: "b") == Store.Place(session: "main:b", message: 1))
        #expect(store.status(of: store.bots[0], lost: false) == BotStatus(kind: .needs, line: "Has a question"))
        store.add(Pending(clientId: "y", bot: "b", tab: "main:b", text: "A"))
        #expect(main.openQuestion == nil)
        try apply(event(6, #""kind":"message","message":\#(card(4, "closed"))"#))
        #expect(main.messages.map(\.id) == [4])
    }

    @Test func readsWhatItKnowsOfAFrameFromANewerServer() throws {
        try apply(snapshot([message(1, "bot", "one"), #"{"id":2,"new":true}"#, message(3, "hologram", "three")], more: #","shiny":{"a":1}"#))
        #expect(main.messages.map(\.id) == [1, 3])
        #expect(main.messages.last?.role == .note)
        try apply(event(9, #""kind":"sparkle","of":1"#), event(10, #""kind":"message","message":{"broken":true}"#), #"{"t":"weather"}"#)
        #expect(store.seq == 10)
    }

    @Test func startsOverForAnotherAccount() throws {
        try apply(snapshot([message(1, "bot", "mine")]))
        store.show(store.sessions["main:b"]!)
        try apply(snapshot(tabs: [], account: "other"))
        #expect(store.account == "other")
        #expect(store.lastOpened.isEmpty)
        #expect(main.messages.isEmpty)
    }

    @Test func opensToTheLastChatFromDisk() throws {
        try apply(snapshot([message(1, "owner", "hi"), message(2, "bot", "hello")], turns: [turn("started")]))
        store.show(store.sessions["main:b"]!)
        store.see(1, in: "main:b")
        store.add(Pending(clientId: "z", bot: "b", tab: "main:b", text: "later"))
        store.add(Pending(clientId: "p", bot: "b", tab: "main:b", text: "here", position: SharedPosition(latitude: 1, longitude: 2, timestamp: 3, radius: 100, card: "q:1")))
        let saved = try JSONEncoder().encode(store.saved)
        #expect(!String(decoding: saved, as: UTF8.self).contains("latitude"))

        let next = Store()
        next.restore(try JSONDecoder().decode(Store.Saved.self, from: saved))
        let conversation = next.conversation("main:b", of: "b")
        #expect(next.isLoaded)
        #expect(next.seq == 5)
        #expect(conversation.messages.map(\.text) == ["hi", "hello"])
        #expect(conversation.pending.map(\.clientId) == ["z"])
        #expect(conversation.live?.turn.id == "c:1")
        #expect(conversation.seen == 1)
        #expect(next.currentSession(of: "b")?.id == "main:b")
    }

    @Test func saysWhichMessagesTheRunningTurnHasNotRead() throws {
        try apply(snapshot(turns: [turn("started"), turn("queued", id: "c:2"), turn("sent", id: "c:3", extra: #","sendNow":true"#)]))
        #expect(main.live?.turn.id == "c:1")
        #expect(Set(main.standing.unread.keys) == ["c:2", "c:3"])
        try apply(event(6, #""kind":"turn","turn":\#(turn("started", extra: #","stopping":true"#))"#))
        #expect(main.standing.unread.isEmpty)
    }

    @Test func dropsADeletedBotAndSession() throws {
        try apply(snapshot([message(1, "bot", "x", tab: "t2")], tabs: [tab("main:b"), tab("t2", at: 9)]))
        #expect(store.currentSession(of: "b")?.id == "t2")
        try apply(event(6, #""kind":"tab-gone","bot":"b","id":"t2""#))
        #expect(store.currentSession(of: "b")?.id == "main:b")
        try apply(event(7, #""kind":"gone","id":"b""#))
        #expect(store.bots.isEmpty && store.sessions.isEmpty)
    }
}

@Suite("Words the owner types") struct TypingTests {
    private let ana = try! JSONDecoder().decode(Bot.self, from: Data(bot.replacingOccurrences(of: #""name":"Test""#, with: #""name":"Ana""#).utf8))

    @Test func offersAndNamesABot() throws {
        let found = try #require(Mentions.suggestions([ana], text: "👋 ask @an please", caret: 10, mentions: []))
        #expect(found.range == 7..<10)
        let named = Mentions.naming(ana, in: "👋 ask @an please", at: found.range, mentions: [])
        #expect(named.text == "👋 ask @Ana please")
        #expect(named.mentions == [Mention(bot: "b", seed: "s", name: "Ana", start: 7)])
        #expect(named.text.slice(0, named.caret) == "👋 ask @Ana ")
        #expect(Mentions.suggestions([ana], text: "me@an", caret: 5, mentions: []) == nil)
        #expect(Mentions.suggestions([ana], text: "請@an幫忙", caret: 4, mentions: [])?.range == 1..<4)
    }

    @Test func offersCommands() {
        let commands = [Command(name: "auto", description: "Finish alone"), Command(name: "compact", description: "Shorten"), Command(name: "plan", description: "Think it through")]
        #expect(SlashCommands.suggestions(commands, inline: [], text: "/", caret: 1)?.commands.count == 3)
        #expect(SlashCommands.suggestions(commands, inline: [], text: "/pa", caret: 3)?.commands.map(\.name) == ["compact"])
        #expect(SlashCommands.suggestions(commands, inline: ["auto"], text: "do it /", caret: 7)?.commands.map(\.name) == ["auto"])
        #expect(SlashCommands.suggestions(commands, inline: ["auto"], text: "`/au", caret: 4) == nil)
        #expect(SlashCommands.highlights(in: "/compact then /auto and /none", skills: ["auto"]) == [0..<8, 14..<19])
    }

    @Test func writesTimes() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "Asia/Taipei"))
        let now = Date(timeIntervalSince1970: 1_798_600_000)
        let at = { (days: Double) in now.addingTimeInterval(days * 86400).milliseconds }
        #expect(Moments.moment(at(0), now: now, calendar: calendar) == "Today at 11:06")
        #expect(Moments.momentWithin(at(1), now: now, calendar: calendar) == "tomorrow at 11:06")
        #expect(Moments.moment(at(5), now: now, calendar: calendar) == "Mon, Jan 4, 2027 at 11:06")
        #expect(Moments.short(at(-3), now: now, calendar: calendar) == "Dec 27")
    }
}
