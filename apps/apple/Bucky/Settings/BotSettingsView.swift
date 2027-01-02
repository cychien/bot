#if os(iOS)
import BuckyKit
import SwiftUI

/// Everything about one bot, over its chat.
struct BotSettingsView: View {
    let bot: String
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack(path: Binding { Array(app.route.settings.dropFirst()) } set: { app.route.settings = app.route.settings.prefix(1) + $0 }) {
            BotSettingsPage(place: Route.Settings(id: bot))
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button(role: .close) { dismiss() } } }
                .navigationDestination(for: Route.Settings.self) { BotSettingsPage(place: $0) }
        }
    }
}

/// What a bot is and what it has, or one part of that.
struct BotSettingsPage: View {
    let place: Route.Settings
    @Environment(AppModel.self) private var app

    var body: some View {
        Group {
            if let bot = app.store.bot(place.id) { page(of: bot, app.settings(of: bot.id)) } else { ContentUnavailableView("This bot was deleted", systemImage: "trash") }
        }
        .task(id: app.store.infoRevision[place.id]) { await app.settings(of: place.id).load() }
    }

    @ViewBuilder private func page(of bot: Bot, _ settings: BotSettings) -> some View {
        switch place.page {
        case nil: AboutBot(bot: bot, settings: settings)
        case .automations: BotAutomationsView(bot: bot, settings: settings)
        case .connections: BotConnectionsView(bot: bot, settings: settings)
        case .skills: SkillsView(settings: settings, bot: bot)
        case .memory: MemoryView(bot: bot, settings: settings)
        case .worktrees: WorktreesView(bot: bot)
        case .activity: if let info = settings.info { ActivityView(info: info) }
        }
    }
}

private struct AboutBot: View {
    let bot: Bot
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var isEditing = false

    private var harness: Harness { Harness(rawValue: bot.harness) ?? .claude }

    var body: some View {
        SettingsForm(headroom: BotFace.jump) {
            Section { BotHead(bot: bot) }.bareSection()
            if let problem = settings.problem { Section { FormNote(problem: problem) } }
            if let detail = settings.info?.detail { Section { FormNote(problem: detail) } }
            Section {
                if let specialty = bot.specialty, !specialty.isEmpty { AboutText(title: "Specialty", text: specialty) }
                if let role = settings.info?.profile?.text("job"), !role.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { AboutText(title: "Role", text: role) } else if settings.info != nil {
                    OpensRow(title: "Role", detail: "What it does, how it sounds and the rules it keeps.", action: "Add") { isEditing = true }.disabled(!canEdit)
                }
            }
            Section {
                NavigationLink(value: Route.Settings(id: bot.id, page: .automations)) { SettingsRow(mark: RowMark("clock"), title: "Automations", detail: automations).leadsOn() }
                NavigationLink(value: Route.Settings(id: bot.id, page: .connections)) { SettingsRow(mark: RowMark("link"), title: "Connections", detail: connections).leadsOn() }
                NavigationLink(value: Route.Settings(id: bot.id, page: .skills)) { SettingsRow(mark: RowMark("sparkle"), title: "Skills and abilities", detail: skills).leadsOn() }
                NavigationLink(value: Route.Settings(id: bot.id, page: .memory)) { SettingsRow(mark: RowMark("brain"), title: "Memory", detail: memories).leadsOn() }
            }
            .disabled(settings.info == nil)
            work
            Section {
                if let trees = bot.worktrees, !trees.isEmpty { NavigationLink(value: Route.Settings(id: bot.id, page: .worktrees)) { SettingsRow(mark: RowMark("arrow.triangle.branch"), title: "Worktrees", detail: trees.map(\.name).formatted(.list(type: .and, width: .narrow).locale(Locale(identifier: "en_US")))).leadsOn() } }
                if let info = settings.info, !info.history.isEmpty || !info.reports.isEmpty { NavigationLink(value: Route.Settings(id: bot.id, page: .activity)) { SettingsRow(mark: RowMark("list.bullet"), title: "Activity").leadsOn() } }
            }
            Section {
                DangerButton(title: "Delete bot", question: "Delete \(bot.name)?", hint: "Its computer, its files, and its chat are deleted. This cannot be undone.", answer: "Delete", isLocked: !canEdit) {
                    app.route.settings = []
                    app.send(.delete(bot: bot.id))
                    if app.route.bot == bot.id { app.route.bot = nil }
                }
            }
        }
        .navigationTitle(bot.name).toolbarTitleDisplayMode(.inline)
        .toolbar(removing: .title)
        .toolbar { ToolbarItem(placement: .primaryAction) { Button("Edit") { isEditing = true }.disabled(!canEdit || settings.info == nil) } }
        .sheet(isPresented: $isEditing) { EditBotView(bot: bot, settings: settings) }
        .task { await app.account.loadPlan() }
        .task { await app.account.loadLogins() }
    }

    private var canEdit: Bool { app.isOnline && bot.state != .deleting }

    private var work: some View {
        Section {
            Picker("Default agent", selection: Binding { harness } set: { app.send(.harness(bot: bot.id, harness: $0.rawValue)) }) {
                ForEach(Harness.allCases) { agent in Text(verbatim: agent.name).tag(agent).selectionDisabled(agent != harness && app.account.logins?.connection(of: agent) != .connected) }
            }
            .disabled(!canEdit)
            if bot.provider == "sprites" { LabeledContent("Computer", value: "Fly Sprites") }
            Picker("Works alone for", selection: Binding { hoursAlone } set: { app.send(.alone(bot: bot.id, hours: Int($0))) }) {
                ForEach(BotLimits.aloneHours, id: \.self) { hours in Text(hours == 0 ? "As long as it takes" : "Up to \(Int(hours)) compute hours").tag(hours) }
            }
            .disabled(!canEdit)
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                if bot.state == .ready, bot.harnesses?.contains(bot.harness) == false { FormNote("Its computer does not have \(harness.name) yet. New sessions wait until it does.") } else if bot.state == .ready, settings.info?.synced == false {
                    FormNote("The latest change reaches the bot by its next message.")
                }
                FormNote(hoursAlone == 0 ? "With nobody here, it goes on until it is done." : "With nobody here, it then pauses and asks you before it goes on.")
            }
        }
    }

    private var hoursAlone: Double { bot.aloneHours ?? (app.account.plan.map { $0.includedSeconds == nil } == true ? 0 : BotLimits.aloneByDefault) }

    private var automations: String? {
        settings.info.map { info in
            let kinds = [(info.waits.count, "waiting", "waiting"), (info.routines.count, "routine", "routines"), (info.rules.count, "trigger", "triggers")]
            let said = kinds.filter { $0.0 > 0 }.map { count, one, many in "\(count) \(count == 1 ? one : many)" }
            return said.isEmpty ? "Routines and triggers" : said.joined(separator: ", ")
        }
    }

    private var connections: String? {
        settings.info.map { info in
            let asks = info.connections.count { info.line(for: $0).action != nil && ConnectedApp(rawValue: $0.id) == nil }
            if asks > 0 { return asks == 1 ? "1 needs you" : "\(asks) need you" }
            let names = info.connectedApps.map(\.name) + (info.keys + info.addresses).map { info.line(for: $0).title }
            return names.isEmpty ? "Accounts, keys and addresses" : names.formatted(.list(type: .and, width: .narrow).locale(Locale(identifier: "en_US")))
        }
    }

    private var skills: String? {
        settings.info.map { info in
            let names = info.abilities.filter { $0.installed != nil }.map(\.name) + info.items(.skill).map(\.key)
            return names.isEmpty ? "What it knows how to do" : names.formatted(.list(type: .and, width: .narrow).locale(Locale(identifier: "en_US")))
        }
    }

    private var memories: String? { settings.info.map { info in info.items(.memory).isEmpty ? "Nothing saved yet" : "\(info.items(.memory).count) saved" } }
}

private struct BotHead: View {
    let bot: Bot
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(spacing: 0) {
            BotFace(bot: bot, size: 92, doing: app.store.status(of: bot, lost: false)?.kind, isLively: true)
            Text(verbatim: bot.name).font(.largeHeading.weight(.bold)).padding(.top, 12)
            // Holds its line while the plan loads.
            Text(verbatim: app.account.plan.map { "\(Moments.active(Int($0.byBot.first { $0.bot == bot.id }?.seconds ?? 0))) of compute time this period" } ?? " ")
                .font(.note).foregroundStyle(Color.inkFaint).monospacedDigit().padding(.top, 3)
        }
        .multilineTextAlignment(.center)
        .padding(.top, BotFace.jump)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }
}

/// Words the owner wrote, short until they want to read on.
private struct AboutText: View {
    let title: String
    let text: String
    @State private var isOpen = false

    var body: some View {
        Button { withAnimation(.snappy(duration: 0.25)) { isOpen.toggle() } } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: title).font(.note).foregroundStyle(Color.inkFaint)
                Text(verbatim: text.trimmingCharacters(in: .whitespacesAndNewlines)).foregroundStyle(Color.ink).lineLimit(isOpen ? nil : 5).multilineTextAlignment(.leading)
            }
            .frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
}
#endif
