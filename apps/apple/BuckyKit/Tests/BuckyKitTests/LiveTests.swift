import Foundation
import Testing
@testable import BuckyKit

private let origin = ProcessInfo.processInfo.environment["BUCKY_ORIGIN"]

/// Against a running `apps/apple/dev/server.mjs`, named by `BUCKY_ORIGIN`.
@MainActor @Suite("With a real server", .enabled(if: origin != nil), .serialized) struct LiveTests {
    let store = Store()
    let client = Client(site: Site(origin: origin ?? ""), token: "cs_phone")
    let link: Connection

    init() {
        let store = store
        link = Connection(client: client, cursor: { .init(seq: store.seq, account: store.account) }, onState: { _ in }, onFrame: { store.apply($0) })
        link.start()
    }

    private func until(_ what: String, within seconds: Double = 20, _ isTrue: () -> Bool) async throws {
        let end = Date.now.addingTimeInterval(seconds)
        while !isTrue() {
            guard Date.now < end else { throw APIError("Waited in vain: \(what)") }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    @discardableResult private func say(_ text: String, attachments: [BuckyKit.Attachment] = [], in session: String = "main:brew-site") async throws -> Conversation {
        try await until("the bots") { store.bots.contains { $0.id == "brew-site" && $0.online } }
        let pending = Pending(clientId: UUID().uuidString.lowercased(), bot: "brew-site", tab: session, text: text, attachments: attachments)
        store.add(pending)
        #expect(link.send(.send(bot: pending.bot, session: pending.tab, clientId: pending.clientId, text: text, attachments: attachments, mentions: [], position: nil)))
        let conversation = store.conversation(pending.tab, of: pending.bot)
        try await until("the message to arrive") { conversation.pending.isEmpty }
        return conversation
    }

    @Test func sendsAMessageAndReadsTheReplyAsItIsWritten() async throws {
        let conversation = try await say("hello there")
        var drafts = Set<String>()
        try await until("the reply") {
            if let draft = conversation.live?.draft { drafts.insert(draft) }
            return conversation.messages.last?.role == .bot
        }
        #expect(drafts.count > 5)
        #expect(conversation.messages.last?.text.contains("hello there") == true)
        link.stop()
    }

    #if os(macOS)
    /// No other computer may lend the dev server's bots something meanwhile.
    @Test func lendsThisMacsConnectionForAsLongAsItsOwnerWants() async throws {
        let shelf = "lending-\(UUID().uuidString)"
        defer { UserDefaults.standard.removePersistentDomain(forName: shelf) }
        let mac = ThisMac(name: "Test Mac", shelf: UserDefaults(suiteName: shelf)!, lender: Lender())
        mac.begin(client: client, account: "owner")
        mac.lend(true)
        try await until("the server to know this Mac") { store.computers.contains { $0.id == mac.id && $0.here && $0.lends == ["network"] } }
        let conversation = try await say("visit www.example.com")
        try await until("the website") { conversation.messages.last?.text.contains("www.example.com opened from your computer: 200") == true }
        try await until("the count") { mac.line.hasSuffix("used today · example.com") }
        mac.lend(false)
        try await until("the server to forget this Mac") { !store.computers.contains { $0.id == mac.id } }
        #expect(mac.line == "Your bots can’t use it")
        mac.end()
        link.stop()
    }
    #endif

    @Test func asksAndTakesAnAnswer() async throws {
        let conversation = try await say("ask me")
        try await until("the question") { conversation.openQuestion != nil }
        #expect(conversation.openQuestion?.data["options"]?.strings.first == "Dark ink")
        try await until("the turn to end") { conversation.live == nil }
        try await say("Dark ink")
        try await until("the card to close") { conversation.openQuestion == nil }
        link.stop()
    }

    @Test func notificationRepliesStayInTheOriginalChatAndNeverAnswerANewerQuestion() async throws {
        defer { link.stop() }
        let bot = "brew-site"
        let tab = UUID().uuidString.lowercased()
        try await until("the bots") { store.bot(bot)?.online == true }
        let account = try #require(store.account)
        #expect(link.send(.openSession(bot: bot, id: tab)))
        try await until("the chat") { store.sessions[tab] != nil }
        let conversation = try await say("check layout", in: tab)
        try await until("the report") { conversation.messages.last?.role == .bot }
        let report = try #require(conversation.messages.last)
        try await client.quickReply("ask", to: bot, in: tab, account: account, message: report.id)
        try await until("the question") { conversation.openQuestion != nil }
        let question = try #require(conversation.messages.last { $0.card != nil })
        await #expect(throws: APIError.self) { try await client.quickReply("old reply", to: bot, in: tab, account: account, message: report.id) }
        try await client.quickReply("Dark ink", to: bot, in: tab, account: account, message: question.id, choice: 0)
        try await until("the answer") { conversation.messages.last?.role == .bot && conversation.messages.last?.text.contains("Dark ink") == true }
        #expect(conversation.openQuestion == nil)
        #expect(conversation.messages.filter { $0.role == .owner }.map(\.text) == ["check layout", "ask", "Dark ink"])
    }

    @Test func sendsAndReadsFiles() async throws {
        let file = URL.temporaryDirectory.appending(path: "photo-\(UUID().uuidString).txt")
        try Data("hello".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        try await until("the bots") { !store.bots.isEmpty }
        let sent = try await client.upload(file, name: "照片 1.txt", type: "text/plain", to: "brew-site") { _ in }
        #expect(sent.size == 5)
        #expect(sent.name == "照片 1.txt")
        let conversation = try await say("files", attachments: [sent])
        func reply() -> Message? { conversation.messages.last { $0.role == .bot && !$0.attachments.isEmpty } }
        try await until("the bot's files") { reply() != nil }
        let chart = try #require(reply()?.attachments.first)
        #expect(chart.name == "chart.png" && chart.mime == "image/png")
        let (data, _) = try await Client.transport.data(for: client.attachment(chart.key))
        #expect(data.count == chart.size)
        link.stop()
    }

    @Test func worksInATerminalAndBringsBackWhatWasSaid() async throws {
        try await until("the bots") { store.bots.contains { $0.id == "brew-site" && $0.online } }
        let id = UUID().uuidString.lowercased()
        #expect(link.send(.openSession(bot: "brew-site", id: id)))
        try await say("hello", in: id)
        try await until("the reply") { store.sessions[id]?.running == false && store.conversation(id, of: "brew-site").messages.last?.role == .bot }
        #expect(link.send(.view(bot: "brew-site", session: id, terminal: true, columns: 60, rows: 30)))
        try await until("the ticket") { store.sessions[id]?.ticket != nil }

        let ticket = try #require(store.sessions[id]?.ticket)
        let (first, second) = (RemoteTerminal(ticket: ticket, client: client), RemoteTerminal(ticket: ticket, client: client))
        var drawn = ""
        for terminal in [first, second] { terminal.onBytes = { drawn += String(decoding: $0, as: UTF8.self) } }
        first.fit(RemoteTerminal.Size(columns: 52, rows: 24))
        first.start()
        try await until("the program") { first.state == .live && drawn.contains("52 columns, 24 rows") }
        first.send([0x1B])
        try await until("the line to type in") { drawn.contains("ctrl+c twice") }
        first.send(Array("你好 there\r".utf8))
        try await until("its answer") { drawn.contains(#"You said "你好 there""#) }

        drawn = ""
        second.start()
        try await until("the other device to take it") { second.state == .live && first.state == .elsewhere }
        try await until("all to be drawn again") { drawn.contains("你好 there") }

        #expect(link.send(.view(bot: "brew-site", session: id, terminal: false, columns: 20, rows: 8)))
        try await until("the chat") { store.sessions[id]?.view == nil && second.state == .ended }
        try await until("what was said") { store.conversation(id, of: "brew-site").messages.contains { $0.text == "你好 there" } }
        link.stop()
    }

    @Test func sendsALargeFileInParts() async throws {
        let file = URL.temporaryDirectory.appending(path: "large-\(UUID().uuidString).bin")
        try Data(repeating: 7, count: 40 * 1024 * 1024).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        try await until("the bots") { !store.bots.isEmpty }
        let sent = try await client.upload(file, name: "large.bin", type: "application/octet-stream", to: "brew-site") { _ in }
        #expect(sent.size == 40 * 1024 * 1024)
        link.stop()
    }

    @Test func signsInWithTheBrowsersCode() async throws {
        let signIn = BrowserSignIn(site: client.site, browser: "Test Safari")
        let next = try #require(URLComponents(url: signIn.url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "next" }?.value)
        let challenge = try #require(URLComponents(string: next)?.queryItems?.first { $0.name == "challenge" }?.value)
        #expect(challenge.count == 64)
        #expect(signIn.answer(from: URL(string: "bucky://open/bots/x")!) == nil)
        let (code, verifier) = try #require(signIn.answer(from: URL(string: "bucky://signed-in?code=abc")!))
        #expect(code == "abc" && verifier.count == 64)
        await #expect(throws: APIError.self) { try await client.session(code: code, verifier: verifier, device: "Test") }
        let token = try await client.session(code: "owner.\(challenge)", verifier: verifier, device: "Test")
        #expect(await Client(site: client.site, token: token).isSignedIn() == true)
        #expect(await Client(site: client.site, token: "nobody").isSignedIn() == false)
        link.stop()
    }

    @Test func reads() async throws {
        let inbox = try await client.inbox(needsYou: false, before: nil)
        #expect(inbox.items.allSatisfy { $0.id > 0 })
        let sessions = try await client.sessions(bot: "brew-site", list: .history, before: nil, search: "")
        #expect(!sessions.items.isEmpty)
        let offers = try await client.composer(bot: "brew-site")
        #expect(offers.skills.allSatisfy { !$0.name.isEmpty })
        link.stop()
    }
}
