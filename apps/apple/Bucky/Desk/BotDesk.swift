#if os(macOS)
import BuckyKit
import SwiftUI

/// Everything about one bot, in the place of its chat: its parts side by side in the bar.
struct BotDesk: View {
    let place: Route.Settings
    @Environment(AppModel.self) private var app

    private static let parts: [(title: String, page: Route.Settings.Page?)] = [("About", nil), ("Automations", .automations), ("Connections", .connections), ("Skills", .skills), ("Memory", .memory)]

    private var part: Route.Settings.Page? { place.page == .worktrees || place.page == .activity ? nil : place.page }

    var body: some View {
        Paper {
            Group {
                if let bot = app.store.bot(place.id) { page(of: bot, app.settings(of: bot.id)) } else { ContentUnavailableView("This bot was deleted", systemImage: "trash") }
            }
            .environment(\.isWidePage, true)
        } bar: {
            HStack(spacing: 2) {
                GlyphButton("Back to the chat", .back) { app.route.settings = [] }.keyboardShortcut(.cancelAction).padding(.trailing, 4)
                ForEach(Self.parts, id: \.title) { title, page in PartTab(title: title, isOn: page == part) { app.route.showSettings(of: place.id, at: page) } }
                Spacer(minLength: 0)
            }
            .accessibilityElement(children: .contain).accessibilityLabel("Bot settings")
        }
        .task(id: app.store.infoRevision[place.id]) { await app.settings(of: place.id).load() }
    }

    @ViewBuilder private func page(of bot: Bot, _ settings: BotSettings) -> some View {
        switch part {
        case .automations: BotAutomationsView(bot: bot, settings: settings)
        case .connections: BotConnectionsView(bot: bot, settings: settings)
        case .skills: SkillsView(settings: settings, bot: bot)
        case .memory: MemoryView(bot: bot, settings: settings)
        case nil, .worktrees, .activity: AboutBot(bot: bot, settings: settings)
        }
    }
}

private struct PartTab: View {
    let title: String
    let isOn: Bool
    let open: () -> Void
    @State private var isOver = false

    var body: some View {
        Button(action: open) {
            Text(verbatim: title).font(.note.weight(isOn ? .medium : .regular)).foregroundStyle(isOn || isOver ? Color.ink : .inkFaint).lineLimit(1).fixedSize()
                .padding(.horizontal, 8).frame(height: 28)
                .background { if isOn { ChosenTile(isOn: true) } else if isOver { RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.ink.opacity(0.05)) } }
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .onHover { isOver = $0 }
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

private struct AboutBot: View {
    let bot: Bot
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @State private var isEditing = false

    private var canEdit: Bool { app.isOnline && bot.state != .deleting }
    private var harness: Harness { Harness(rawValue: bot.harness) ?? .claude }
    private var role: String { settings.info?.profile?.text("job").trimmed ?? "" }

    var body: some View {
        SettingsForm {
            Section { BotHead(bot: bot, harness: harness, canEdit: canEdit, isKnown: settings.info != nil) { isEditing = true } }.bareOnMac()
            if let problem = settings.problem ?? settings.info?.detail { Section { FormNote(problem: problem).bareOnMac() } }
            if let note { Section { FormNote("\(note)").bareOnMac() } }
            if let specialty = bot.specialty, !specialty.trimmed.isEmpty { Section { words(specialty) } header: { Text("Specialty") } }
            Section {
                if !role.isEmpty { words(role) } else if settings.info != nil {
                    Blank(words: "What it does, how it sounds and the rules it keeps.", action: "Add") { isEditing = true }.disabled(!canEdit)
                }
            } header: { Text("Role") }
            if let trees = bot.worktrees, !trees.isEmpty {
                Section { ForEach(trees) { WorktreeRow(tree: $0, bot: bot) } } header: { Text("Worktrees") }
            }
            if let info = settings.info, !info.history.isEmpty || !info.reports.isEmpty { Section { ActivityLog(info: info).bareOnMac() } header: { Text("Activity") } }
        }
        .sheet(isPresented: $isEditing) { EditBotView(bot: bot, settings: settings) }
        .task { await app.account.loadPlan() }
        .task { await app.account.loadLogins() }
    }

    private var note: String? {
        guard bot.state == .ready else { return nil }
        if bot.harnesses?.contains(bot.harness) == false { return "Its computer does not have \(harness.name) yet. New sessions wait until it does." }
        return settings.info?.synced == false ? "The latest change reaches the bot by its next message." : nil
    }

    private func words(_ text: String) -> some View {
        Text(verbatim: text.trimmed).font(.detail).lineSpacing(4).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading).bareOnMac()
    }
}

private struct BotHead: View {
    let bot: Bot
    let harness: Harness
    let canEdit: Bool
    let isKnown: Bool
    let edit: () -> Void
    @Environment(AppModel.self) private var app
    @State private var isDeleting = false

    var body: some View {
        LookCard(seed: bot.avatar == nil ? bot.seed : nil) { card }
            .confirmationDialog("Delete \(bot.name)?", isPresented: $isDeleting, titleVisibility: .visible) {
                Button("Delete", role: .destructive) {
                    app.route.settings = []
                    app.send(.delete(bot: bot.id))
                    if app.route.bot == bot.id { app.route.bot = nil }
                }
            } message: { Text("Its computer, its files, and its chat are deleted. This cannot be undone.") }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                BotFace(bot: bot, size: 44, doing: app.store.status(of: bot, lost: false)?.kind, isLively: true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: bot.name).font(.system(size: 16, weight: .semibold)).lineLimit(1).accessibilityAddTraits(.isHeader)
                    // Holds its line while the plan loads.
                    Text(verbatim: app.account.plan.map { "\(Moments.active(Int($0.byBot.first { $0.bot == bot.id }?.seconds ?? 0))) of compute time this period" } ?? " ")
                        .font(.small).foregroundStyle(Color.inkSoft).monospacedDigit()
                }
                Spacer(minLength: 0)
                Menu {
                    Button("Edit Bot…", action: edit).disabled(!canEdit || !isKnown)
                    Divider()
                    Button("Delete Bot…", role: .destructive) { isDeleting = true }.disabled(!canEdit)
                } label: { GlyphView(.more, size: 20) }
                    .menuStyle(.button).buttonStyle(.glyph).menuIndicator(.hidden).accessibilityLabel("More").help("More")
            }
            HStack(spacing: 6) {
                Menu {
                    Picker("Default agent", selection: Binding { harness } set: { app.send(.harness(bot: bot.id, harness: $0.rawValue)) }) {
                        ForEach(Harness.allCases) { agent in Text(verbatim: agent.name).tag(agent).selectionDisabled(agent != harness && app.account.logins?.connection(of: agent) != .connected) }
                    }
                    .pickerStyle(.inline).labelsHidden()
                } label: { Chip(logo: harness.logo, text: "Default \(harness.name)") }
                    .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).disabled(!canEdit)
                if bot.provider == "sprites" { Chip(logo: Image("Logos/fly"), text: "Fly Sprites") }
            }
        }
        .padding(14)
        .transformEnvironment(\.glyphLight) { if bot.avatar == nil { $0 = AnyShapeStyle(LookPaint { BotLook.light(of: bot.seed, isDark: $0) }.opacity(0.11)) } }
    }
}

/// A hint of the bot's own color, which shows nowhere else but in its stone.
private struct LookPaint: ShapeStyle {
    let paint: @Sendable (_ isDark: Bool) -> StoneDesign.Paint

    func resolve(in environment: EnvironmentValues) -> Color {
        let paint = paint(environment.colorScheme == .dark).linearRGB
        return Color(.sRGBLinear, red: paint.red, green: paint.green, blue: paint.blue)
    }
}

private struct Chip: View {
    let logo: Image
    let text: String
    @Environment(\.glyphLight) private var light

    var body: some View {
        HStack(spacing: 6) {
            logo.resizable().scaledToFit().frame(width: 13, height: 13)
            Text(verbatim: text).font(.small)
        }
        .foregroundStyle(Color.inkSoft).padding(.horizontal, 10).frame(height: 24)
        .background(Color.tile.opacity(0.6), in: .capsule).overlay { Capsule().strokeBorder(light) }.contentShape(.capsule)
    }
}

private struct WorktreeRow: View {
    let tree: Worktree
    let bot: Bot
    @Environment(AppModel.self) private var app
    @State private var isDeleting = false

    var body: some View {
        let isWorking = tree.tab.flatMap { app.store.sessions[$0] }?.running == true
        HStack(spacing: 10) {
            let row = SettingsRow(mark: RowMark("arrow.triangle.branch"), title: tree.name, detail: "\(tree.state(isWorking: isWorking)) · \(tree.repo)").contentShape(.rect)
            if let session = tree.tab { Button { app.open(bot.id, session: session) } label: { row }.buttonStyle(.plain) } else { row }
            if let preview = tree.openPreview() { Button("Preview") { Page.open(preview) }.buttonStyle(.textAction).font(.note.weight(.medium)) }
            GlyphButton("Delete \(tree.name)", .delete, size: 16) { isDeleting = true }.disabled(isWorking || !app.isOnline)
        }
        .confirmationDialog("Delete \(tree.name)?", isPresented: $isDeleting, titleVisibility: .visible) {
            Button("Delete", role: .destructive) { app.send(.removeWorktree(bot: bot.id, id: tree.id)) }
        } message: { Text(verbatim: tree.removalHint) }
    }
}

/// What changed in a bot's settings, a line each.
private struct ActivityLog: View {
    let info: BotInfo
    @State private var isOpen = false
    private static let most = 10

    var body: some View {
        let entries = ActivityEntry.all(of: info)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(isOpen ? entries : Array(entries.prefix(Self.most))) { entry in
                HStack(spacing: 8) {
                    GlyphView(entry.glyph, size: 14).foregroundStyle(Color.inkFaint).frame(width: 16)
                    Text("\(Text(verbatim: entry.title).fontWeight(.medium).foregroundStyle(Color.ink)) \(Text(verbatim: entry.detail).foregroundStyle(Color.inkSoft))").lineLimit(1)
                    Spacer(minLength: 8)
                    Text(verbatim: Moments.short(entry.at)).foregroundStyle(Color.inkFaint).monospacedDigit()
                }
                .font(.small).frame(height: 28)
                .background(alignment: .bottomLeading) { if entry.id != entries.last?.id { Color.edge.frame(width: 1, height: 8).offset(x: 7.5, y: 4) } }
                .accessibilityElement(children: .combine)
            }
            if entries.count > Self.most { Button(isOpen ? "Show less" : "Show \(entries.count - Self.most) more") { isOpen.toggle() }.buttonStyle(.textAction).font(.small.weight(.medium)).padding(.top, 8) }
        }
    }
}
#endif
