import BuckyKit
import SwiftUI

/// What a bot does without being asked: what its chats wait for, routines, and rules that an event sets off.
struct BotAutomationsView: View {
    let bot: Bot
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var opened: Opened?
    @State private var problem: String?

    private enum Opened: Hashable, Identifiable { case new, one(String); var id: Self { self } }

    var body: some View {
        let waits = settings.info?.waits ?? []
        let routines = settings.info?.routines ?? []
        let rules = settings.info?.rules ?? []
        return SettingsForm {
            if let problem = problem ?? settings.problem { Section { FormNote(problem: problem) } }
            if !waits.isEmpty { Section { ForEach(waits) { wait in row(wait) } } header: { Text("Waiting").textCase(nil) } }
            Section {
                if routines.isEmpty { ExampleRow(words: "Every weekday at 9, sum up what came into my inbox.", say: say) } else { ForEach(routines) { routine in row(routine) } }
                #if os(iOS)
                Button { opened = .new } label: { SettingsRow(mark: RowMark("plus"), title: "New routine") }.buttonStyle(.plain).disabled(!app.isOnline || settings.info == nil)
                #endif
            } header: {
                #if os(macOS)
                HStack {
                    Text("Routines")
                    Spacer(minLength: 0)
                    GlyphButton("New routine", .add, size: 15) { opened = .new }.disabled(!app.isOnline || settings.info == nil)
                }
                #else
                Text("Routines").textCase(nil)
                #endif
            }
            Section {
                if rules.isEmpty { ExampleRow(words: "When someone opens a GitHub issue, sum it up in two sentences.", say: say) } else { ForEach(rules) { rule in row(rule) } }
            } header: { Text("Triggers").textCase(nil) }
            Section { PageLink { RunHistoryView(bot: bot) } label: { SettingsRow(mark: RowMark("clock.arrow.circlepath"), title: "Run history").leadsOn() } }
        }
        .navigationTitle("Automations").toolbarTitleDisplayMode(.inline)
        .sheet(item: $opened) { opened in
            switch opened {
            case .new: RoutineView(bot: bot)
            case .one(let key): AutomationView(bot: bot, key: key)
            }
        }
    }

    @ViewBuilder private func row(_ automation: Automation) -> some View {
        let run = settings.info?.run(of: automation.id)
        let failed = automation.isEnabled && !automation.check.isEmpty && run?.check?.error != nil
        let detail = "\(failed ? "Check failed · " : "")\(settings.info.map { automation.line(in: $0) } ?? "")"
        let mark = RowMark(automation.isRule ? "bolt" : automation.waitsUntil != nil ? "hourglass" : "clock")
        if automation.waitsUntil != nil || automation.runsOnceAt != nil {
            OpensRow(mark: mark, title: automation.title, detail: detail, isProblem: failed) { opened = .one(automation.id) }
        } else {
            SwitchRow(mark: mark, title: automation.title, detail: detail, isProblem: failed, isOn: automation.isEnabled, isLocked: settings.isBusy || !app.isOnline) { opened = .one(automation.id) } set: { on in
                var changed = automation
                changed.isEnabled = on
                Task { problem = await settings.apply(.put(changed.item)) }
            }
        }
    }

    private func say(_ words: String) { app.suggest(words, to: bot) }
}

/// The sessions that a bot's automations started.
private struct RunHistoryView: View {
    let bot: Bot
    @Environment(AppModel.self) private var app
    @State private var items: [SessionItem]?
    @State private var next: String?
    @State private var problem: String?

    var body: some View {
        SettingsForm {
            if let items {
                if items.isEmpty { Section { FormNote("Nothing ran by itself yet.").bareOnMac() } }
                Section {
                    ForEach(items) { item in
                        Button { app.open(bot.id, session: item.tab.id) } label: {
                            SettingsRow(title: item.tab.title.isEmpty ? "New session" : item.tab.title, detail: item.line) { Text(verbatim: Moments.short(item.tab.lastActivityAt)).font(.note).foregroundStyle(Color.inkFaint) }
                        }
                        .buttonStyle(.plain)
                    }
                    if next != nil { ProgressView().frame(maxWidth: .infinity).onAppear { Task { await load() } } }
                }
            } else { Section { LoadingRow(problem: problem) } }
        }
        .subpage("Run history")
        .task { await load() }
    }

    private func load() async {
        do {
            let page = try await app.client.sessions(bot: bot.id, list: .runs, before: next, search: "")
            (items, next) = ((items ?? []) + page.items, page.next)
        } catch is CancellationError {
        } catch { problem = error.localizedDescription }
    }
}
