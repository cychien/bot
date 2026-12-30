import Foundation
import Testing
@testable import BuckyKit

/// A bot's settings, against what the web client says of the same ones (scripts/fixtures.mjs).
@Suite("Settings") struct SettingsTests {
    private struct Schedule: Decodable { var cron, prompt: String; var check: String?; var tookMs: Double?; var says: String; var usage: String? }

    @Test func saysWhatASchedule() throws {
        for sample in try fixture("schedules", as: [Schedule].self) {
            #expect(Cron.words(sample.cron) == sample.says)
            #expect(ExpectedUsage.words(cron: sample.cron, prompt: sample.prompt, check: sample.check ?? "", tookMs: sample.tookMs) == sample.usage, "\(sample.cron)")
        }
    }

    private struct PlanSample: Decodable { var view: Plan; var now: Milliseconds; var says: [String?] }

    @Test func saysHowMuchOfThePlanIsLeft() throws {
        for sample in try fixture("plans", as: [PlanSample].self) {
            #expect([sample.view.botsLine, sample.view.hoursLine(now: Date(milliseconds: sample.now)), sample.view.paceLine] == sample.says)
        }
    }

    private struct UseSample: Decodable { var use: Plan.Use; var says: String }

    @Test func saysHowLongAComputerWasOn() throws {
        for sample in try fixture("uses", as: [UseSample].self) { #expect(sample.use.line == sample.says) }
    }

    @Test func gathersWhatDeletedBotsUsed() throws {
        let plan = try JSONDecoder().decode(Plan.self, from: Data(#"""
        {"name":"Plus","periodEnd":0,"endsAt":null,"paymentDue":false,"beta":true,"usedSeconds":900,"includedSeconds":null,"extra":null,"running":10,"bots":15,"space":null,"byBot":[
          {"bot":null,"seconds":300,"onSeconds":200,"cloudSeconds":0,"parts":null},{"bot":"b","seconds":120,"onSeconds":60,"cloudSeconds":0,"parts":null},
          {"bot":"gone","seconds":60,"onSeconds":100,"cloudSeconds":30,"parts":null},{"bot":"idle","seconds":4,"onSeconds":4,"cloudSeconds":0,"parts":null}]}
        """#.utf8))
        let bots = try ["idle", "b"].map { try JSONDecoder().decode(Bot.self, from: Data(#"{"id":"\#($0)","name":"","online":true,"state":"ready","paused":false,"harness":"codex","avatarSeed":""}"#.utf8)) }
        #expect(plan.uses(of: bots) == [Plan.Use(bot: "b", seconds: 120, onSeconds: 60, cloudSeconds: 0), Plan.Use(bot: nil, seconds: 360, onSeconds: 300, cloudSeconds: 30)])
    }

    private struct SpaceSample: Decodable { var space: Plan.Space; var now: Milliseconds; var says: String?; var sizes: [String] }

    @Test func saysWhatMoreSpaceCosts() throws {
        for sample in try fixture("spaces", as: [SpaceSample].self) {
            #expect(sample.space.overLine(now: Date(milliseconds: sample.now)) == sample.says)
            #expect([Plan.size(sample.space.bytes), Plan.size(sample.space.includedBytes)] == sample.sizes)
        }
    }

    private struct Change: Decodable {
        struct Says: Decodable { var kind, title, detail: String }
        var change: BotChange
        var says: Says
    }

    @Test func saysWhatChanged() throws {
        for sample in try fixture("changes", as: [Change].self) where sample.change.kind != .ability {
            #expect(sample.change.source == sample.says.kind)
            #expect(sample.change.action == sample.says.detail)
            #expect(sample.change.name == sample.says.title)
        }
    }

    private struct LoginSample: Decodable { var settings: ModelLogins; var claude, codex: String; var shown: [String] }

    @Test func showsEachAccountOnce() throws {
        for sample in try fixture("logins", as: [LoginSample].self) {
            #expect("\(sample.settings.connection(of: .claude))" == sample.claude)
            #expect("\(sample.settings.connection(of: .codex))" == sample.codex)
            #expect(Set(Harness.allCases.flatMap(sample.settings.choices).map(\.id)) == Set(sample.shown))
        }
    }

    private struct SkillSample: Decodable {
        struct File: Decodable { var path, text: String }
        var files: [File]
        var isGood: Bool
        var description: String?
    }

    @Test func refusesTheSkillsTheServerRefuses() throws {
        for sample in try fixture("skills", as: [SkillSample].self) {
            let skill = SkillFiles(files: sample.files.map { SkillFiles.File(path: $0.path, text: $0.text) })
            #expect((skill.problem == nil) == sample.isGood, "\(sample.files.map(\.path))")
            if sample.isGood { #expect(skill.description == sample.description) }
        }
    }

    @Test func writesASkillThatTheServerTakes() {
        let skill = SkillFiles(name: "weekly-report", description: "When I ask\nfor the week", instructions: "Collect the numbers.")
        #expect(skill.problem == nil)
        #expect(skill.description == "When I ask for the week")
        #expect(skill.name == "weekly-report")
        #expect(SkillFiles.isName("weekly-report") && !SkillFiles.isName("Weekly report") && !SkillFiles.isName("-a"))
    }

    private struct Rule: Decodable { var body: [String: JSON]; var connection: String?; var says: String; var inbox, others: Bool }

    @Test func saysWhatSetsARuleOff() throws {
        for sample in try fixture("events", as: [Rule].self) {
            let rule = try #require(Automation(BotItem(kind: .automation, key: "r", body: sample.body)))
            guard case .event(let event) = rule.trigger else { Issue.record("not an event"); continue }
            #expect(event.words(connection: sample.connection) == sample.says)
            #expect(rule.sendsToInbox == sample.inbox, "\(sample.says)")
            #expect(rule.isSetOffByOthers == sample.others, "\(sample.says)")
        }
    }

    private struct Key: Decodable {
        struct Input: Decodable { var key, label: String; var min, max: Int }
        var connection: BotConnection
        var secrets: [String: String]
        var inputs: [Input]
        var grant: JSON
    }

    @Test func asksForEachKey() throws {
        for sample in try fixture("keys", as: [Key].self) {
            let form = try #require(KeyForm(sample.connection))
            #expect(form.fields == sample.inputs.map { KeyField(key: $0.key, label: $0.label, min: $0.min, max: $0.max) })
            #expect(form.isReady(sample.secrets))
            #expect(!form.isReady([:]))
            #expect(form.grant(sample.secrets) == sample.grant)
        }
    }

    private struct Line: Decodable { var data: [String: JSON]; var says: String }

    @Test func saysWhenAnAutomationRuns() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "Asia/Taipei"))
        for sample in try fixture("lines", as: [Line].self) {
            #expect(AutomationLine.text(sample.data, now: Date(timeIntervalSince1970: 1_798_603_200), calendar: calendar) == sample.says)
        }
    }

    private func routine(_ trigger: JSON, _ more: [String: JSON] = [:]) -> Automation {
        Automation(BotItem(kind: .automation, key: "morning-brief", body: ["title": "Morning brief", "prompt": "Sum it up.", "trigger": trigger, "conversation": "linked", "enabled": true, "unknown": 1].merging(more) { $1 }))!
    }

    @Test(arguments: ["0 9 * * *", "5 7 * * 1-5", "30 18 * * 0", "7 * * * *", "*/15 * * * *", "0 9 1 * *"])
    func keepsAScheduleThatNobodyChanged(cron: String) {
        let saved = routine(["on": "schedule", "cron": .string(cron), "timezone": "Europe/London"])
        #expect(RoutineDraft(saved).item(besides: []) == saved.item)
    }

    @Test func changesWhenARoutineRuns() {
        var draft = RoutineDraft(routine(["on": "schedule", "cron": "0 9 * * *", "timezone": "Asia/Taipei"]))
        draft.frequency = .week
        draft.weekday = 5
        #expect(draft.item(besides: []).body["trigger"] == ["on": "schedule", "cron": "0 9 * * 5", "timezone": "Asia/Taipei"])
        #expect(draft.item(besides: []).body["conversation"] == "linked")
        draft.keepsChat = false
        #expect(draft.item(besides: []).body["conversation"] == "new")
        draft.frequency = .once
        #expect(draft.item(besides: []).body["trigger"]?["on"] == "once")
        #expect(draft.item(besides: []).body["conversation"] == "new")
        #expect(draft.problem() == nil)
        #expect(draft.problem(now: .now.addingTimeInterval(7200)) != nil)
    }

    @Test func keepsAOneTimeRoutineInItsChat() {
        let saved = routine(["on": "once", "at": "2027-01-04T18:00", "timezone": .string(TimeZone.current.identifier)], ["conversation": "continue"])
        #expect(RoutineDraft(saved).item(besides: []) == saved.item)
    }

    @Test func namesANewRoutine() {
        #expect(RoutineDraft.key(for: "Morning brief!", besides: []) == "morning-brief")
        #expect(RoutineDraft.key(for: "Morning brief", besides: ["morning-brief", "morning-brief-2"]) == "morning-brief-3")
        #expect(RoutineDraft.key(for: "早報", besides: []) == "routine")
    }

    @Test func readsWhatItKnowsOfSettingsFromANewerServer() throws {
        let info = try JSONDecoder().decode(BotInfo.self, from: Data(#"""
        {"scope":"b","rev":3,"synced":true,"detail":null,"items":[{"kind":"automation","key":"a","body":{"title":"T","trigger":{"on":"tide"}}},{"kind":"mood","key":"","body":{}},{"kind":4}],
         "history":[],"runs":[{"id":"a","nextRunAt":null,"lastRunAt":1,"tab":null}],"connections":[{"id":"google","provider":"google","label":"a@b.co","canAsk":[]},{"bad":true}],
         "abilities":[{"id":"coding","name":"Coding","summary":"","installed":"1.0.0","latest":"1.0.0","needs":[{"connector":"github","why":"x"}],"actions":[],"skills":[],"uses":[],"config":null,"setup":null}]}
        """#.utf8))
        #expect(info.items.count == 2)
        #expect(info.automations.map(\.trigger) == [.unknown])
        #expect(info.connections.map(\.id) == ["google"])
        #expect(ConnectedApp.google.connection(in: info)?.label == "a@b.co")
        #expect(info.abilities(needing: "github") == ["Coding"])
    }
}
