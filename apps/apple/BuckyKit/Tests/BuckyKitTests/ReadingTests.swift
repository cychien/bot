import Foundation
import Testing
@testable import BuckyKit

private let environment = ProcessInfo.processInfo.environment

/// Reads all that an account holds, element by element: this app leaves out what it cannot read, so nothing else would
/// tell. It changes nothing, so `BUCKY_SESSION` may name an account in use, which holds what no test thinks of.
@Suite("What a server holds", .enabled(if: environment["BUCKY_ORIGIN"] != nil)) struct ReadingTests {
    let client = Client(site: Site(origin: environment["BUCKY_ORIGIN"] ?? ""), token: environment["BUCKY_SESSION"] ?? "cs_phone")

    private func get(_ path: String, _ query: [String: String] = [:]) async throws -> JSON { try await client.call("GET", path, query: query) }

    private func read<T: Decodable>(_ type: T.Type, _ json: JSON?, _ place: String) -> T? {
        guard let json else { return nil }
        do { return try JSONDecoder().decode(T.self, from: JSONEncoder().encode(json)) } catch {
            Issue.record("\(place): \(error)")
            return nil
        }
    }

    @discardableResult private func read<T: Decodable>(each type: T.Type, _ list: JSON?, _ place: String) -> [T] {
        (list?.array ?? []).compactMap { read(type, $0, place) }
    }

    private func read(messages: JSON?, _ place: String) -> [Message] {
        let messages = read(each: Message.self, messages, place)
        #expect(!messages.contains { $0.process?.steps.contains(.unknown) == true }, "\(place) holds a kind of step this app does not know")
        return messages
    }

    private func snapshot() async throws -> JSON {
        let socket = client.socket("/v1/client/connect")
        socket.maximumMessageSize = 64 * 1024 * 1024
        socket.resume()
        defer { socket.cancel(with: .normalClosure, reason: nil) }
        try await socket.send(.string(ClientFrame.hello(since: nil, timezone: "UTC", language: "en").encoded()))
        while true {
            guard case .string(let text) = try await socket.receive() else { continue }
            let frame = try JSONDecoder().decode(JSON.self, from: Data(text.utf8))
            if frame["t"] == "snapshot" { return frame }
        }
    }

    @Test func canAllBeRead() async throws {
        let all = try await snapshot()
        let bots = read(each: Bot.self, all["bots"], "bots")
        #expect(!bots.isEmpty)
        read(each: Session.self, all["tabs"], "sessions")
        _ = read(messages: all["messages"], "the latest messages")
        read(each: Turn.self, all["turns"], "turns")
        read(each: Need.self, all["needs"], "needs")
        read(each: Computer.self, all["computers"], "computers")
        _ = read([String: [Command]].self, all["commands"], "commands")
        _ = read([String: [ModelOption]].self, all["models"], "models")
        _ = read([String: Catalogs].self, all["catalogs"], "catalogs")

        _ = read(Plan.self, try await get("/v1/client/plan"), "plan")
        _ = read(ModelLogins.self, try await get("/v1/client/models"), "model sign-ins")
        _ = read(NotificationSettings.self, try await get("/v1/client/notifications"), "notifications")
        _ = read([MachineOption].self, try await get("/v1/client/machines"), "machines")
        for filter in [[:], ["filter": "actions"]] { read(each: InboxItem.self, try await get("/v1/client/inbox", filter)["items"], "inbox") }
        for bot in bots { try await readAll(of: bot) }
    }

    private func readAll(of bot: Bot) async throws {
        let path = Client.bot(bot.id)
        let info = try await get(path + "/info")
        let items = read(each: BotItem.self, info["items"], "\(bot.id)'s settings")
        #expect(!items.contains { $0.kind == .unknown }, "\(bot.id) has a kind of setting this app does not know")
        #expect(!items.compactMap(Automation.init).contains { $0.trigger == .unknown }, "\(bot.id) has a trigger this app does not know")
        read(each: BotChange.self, info["history"], "\(bot.id)'s changes")
        read(each: AbilityReport.self, info["activity"], "\(bot.id)'s reports")
        read(each: AutomationRun.self, info["runs"], "\(bot.id)'s runs")
        read(each: BotConnection.self, info["connections"], "\(bot.id)'s connections")
        read(each: BotAbility.self, info["abilities"], "\(bot.id)'s abilities")
        _ = read(ComposerOffers.self, try await get(path + "/composer"), "\(bot.id)'s composer")

        for list in ["history", "runs"] {
            var before: String?
            repeat {
                let page = try await get(path + "/sessions", ["list": list].merging(before.map { ["before": $0] } ?? [:]) { $1 })
                for item in read(each: SessionItem.self, page["items"], "\(bot.id)'s \(list)") { try await readMessages(of: item.tab, path) }
                before = page["next"]?.string
            } while before != nil
        }
    }

    private func readMessages(of session: Session, _ path: String) async throws {
        var before: Int?
        repeat {
            let page = try await get(path + "/messages", ["tab": session.id, "limit": String(Client.page)].merging(before.map { ["before": String($0)] } ?? [:]) { $1 })
            let messages = read(messages: page["messages"], "\(session.id)'s messages")
            if before == nil, let turn = messages.last(where: { $0.process != nil })?.turn {
                read(each: TranscriptStep.self, try await get("/v1/client/turns/\(turn.pathPart)/transcript")["steps"], "\(turn)'s transcript")
            }
            before = messages.count == Client.page ? messages.first?.id : nil
        } while before != nil
    }
}
