import Foundation
import Testing
import UserNotifications
@testable import BuckyKit

@Suite("Pushes") struct NoticeTests {
    private let place = "/bots/brew-site/tabs/main%3Abrew-site"
    private func notice(_ message: Int, answers: [String]? = nil) throws -> PushedNotice {
        var info: [AnyHashable: Any] = ["account": "owner", "bot": "brew-site", "url": "\(place)?message=\(message)"]
        info["answers"] = answers
        return try #require(PushedNotice(info))
    }

    @Test("A question's answers are buttons, before the owner's own words")
    func answers() throws {
        let asked = try notice(7, answers: ["Sky", "Navy"])
        #expect(asked.category.actions.map(\.title) == ["Sky", "Navy", "Reply"])
        #expect(asked.category.actions.compactMap { asked.answer(to: $0.identifier) } == ["Sky", "Navy"])
        #expect(asked.answer(to: PushedNotice.reply) == nil)
        #expect(asked.answer(to: "answer.2") == nil)
        #expect(asked.answer(to: UNNotificationDefaultActionIdentifier) == nil)
        #expect(asked.message == 7)
        #expect(asked.account == "owner")
        #expect(asked.choice(for: "answer.1") == 1)
        #expect(asked.choice(for: "answer.-1") == nil)
        #expect(asked.category.actions.allSatisfy { $0.options.contains(.authenticationRequired) && !$0.options.contains(.foreground) })
    }

    @Test("A report can go straight to text input and a long list never crowds it out")
    func textInput() throws {
        for push in try [notice(1), notice(2, answers: ["A", "B", "C", "D"])] {
            let actions = push.category.actions
            #expect(actions.count == 1)
            let action = try #require(actions.first as? UNTextInputNotificationAction)
            #expect(action.identifier == PushedNotice.reply)
            #expect(action.options.contains(.authenticationRequired))
            #expect(!action.options.contains(.foreground))
        }
    }

    @Test("Each set of answers has a category of its own, and those no notice shows any more go")
    func categories() throws {
        let (plain, blue, lunch) = try (notice(1), notice(2, answers: ["Sky", "Navy"]), notice(3, answers: ["Soup"]))
        let initial = PushedNotice.categories(for: [])
        #expect(initial.map(\.identifier) == ["chat"])
        let both = PushedNotice.categories(for: [blue, lunch, plain, blue])
        #expect(Set(both.map(\.identifier)) == ["chat", blue.category.identifier, lunch.category.identifier])
        let kept = PushedNotice.categories(for: [lunch])
        #expect(Set(kept.map(\.identifier)) == ["chat", lunch.category.identifier])
    }

    @Test("A request that needs the app has no quick choices")
    func opensInApp() throws {
        let notice = try #require(PushedNotice(["bot": "brew-site", "url": place, "openOnly": true, "answers": ["Approve"]]))
        #expect(notice.openOnly)
        #expect(notice.choice(for: "answer.0") == nil)
    }

    @Test("What was seen on another device covers that chat's notices up to there")
    func seen() throws {
        let seen = try #require(SeenElsewhere(["seen": ["place": place, "through": 20]]))
        #expect(try seen.covers(notice(20)))
        #expect(try !seen.covers(notice(21)))
        #expect(try !seen.covers(#require(PushedNotice(["bot": "brew-site", "url": "/bots/brew-site/tabs/other?message=3"]))))
        #expect(SeenElsewhere(["aps": ["badge": 1]]) == nil)
        #expect(PushedNotice(["aps": ["badge": 1]]) == nil)
    }
}

@Suite("The shelf") struct ShelfTests {
    @Test("Keeps faces and chats until it is cleared")
    func keeps() throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        let shelf = Shelf(folder: folder)
        #expect(shelf.read() == nil)
        shelf.keep(face: Data([1, 2]), of: "a/../b")
        #expect(Shelf(folder: folder).face(of: "a/../b") == Data([1, 2]))
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.appending(path: "faces").path()).count == 1)
        shelf.clear()
        #expect(shelf.face(of: "a/../b") == nil)
        #expect(!FileManager.default.fileExists(atPath: folder.path()))
    }
}

@Suite("A keyboard on the bot's screen") struct HeldKeyTests {
    @Test("Keys that write nothing are held with their modifiers")
    func plain() {
        #expect(Keysym.held(usage: 0x2B, characters: "\t", with: []) == [Keysym.tab])
        #expect(Keysym.held(usage: 0x2B, characters: "\t", with: .shift) == [Keysym.shift, Keysym.tab])
        #expect(Keysym.held(usage: 0x50, characters: "", with: [.command, .shift]) == [Keysym.control, Keysym.shift, Keysym.left])
        #expect(Keysym.held(usage: 0x3E, characters: "", with: []) == [Keysym.f1 + 4])
        #expect(Keysym.held(usage: 0x28, characters: "\r", with: .shift) == [Keysym.shift, Keysym.enter])
        #expect(Keysym.held(usage: 0x2A, characters: "\u{8}", with: .option) == [Keysym.option, Keysym.backspace])
    }

    @Test("Letters are left to the input method, unless they are a shortcut")
    func letters() {
        #expect(Keysym.held(usage: 0x04, characters: "a", with: []) == nil)
        #expect(Keysym.held(usage: 0x04, characters: "A", with: .shift) == nil)
        #expect(Keysym.held(usage: 0x04, characters: "a", with: .command) == [Keysym.control, 0x61])
        #expect(Keysym.held(usage: 0x06, characters: "c", with: .control) == [Keysym.control, 0x63])
    }

    @Test("Command V takes this device's clipboard, Control V the bot's")
    func pasting() {
        #expect(Keysym.held(usage: 0x19, characters: "v", with: .command) == nil)
        #expect(Keysym.held(usage: 0x19, characters: "v", with: .control) == [Keysym.control, 0x76])
    }

    @Test("A shortcut goes by the key's place while another script is on")
    func otherScripts() {
        #expect(KeyPlace.latin("ㄏ", usage: 0x06) == "c")
        #expect(KeyPlace.latin("ㄏ", macKey: 8) == "c")
        #expect(KeyPlace.latin("ㄅ", usage: 0x1E) == "1")
        #expect(KeyPlace.latin("ㄝ", usage: 0x36) == ",")
        #expect(KeyPlace.latin("ㄝ", macKey: 43) == ",")
        #expect(KeyPlace.latin("ㄡ", macKey: 47) == ".")
        #expect(KeyPlace.latin("", usage: 0xE0) == "")
    }

    @Test("What a key says holds when it is Latin, wherever the key is")
    func otherLayouts() {
        #expect(KeyPlace.latin("a", usage: 0x14) == "a")
        #expect(KeyPlace.latin("C", macKey: 8) == "C")
        #expect(KeyPlace.latin("\u{F702}", macKey: 123) == "\u{F702}")
    }
}
