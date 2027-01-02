import BuckyKit
import SwiftUI

/// A new bot: who it is, what it thinks with, and where its computer runs.
struct NewBotView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var draft = BotDraft()
    @State private var seed: String
    @State private var picked: Harness?
    @State private var machines: Machines = .loading
    @State private var machine: String?
    @State private var isBusy = false
    @State private var problem: String?

    private enum Machines { case loading, unknown, known([MachineOption]) }

    #if os(macOS)
    private static let create = "Create bot"
    #else
    private static let create = "Create"
    #endif

    private let others: [String]

    /// It looks unlike the other bots.
    init(besides bots: [Bot]) {
        others = bots.map(\.seed)
        _seed = State(initialValue: BotLook.draw(besides: others))
    }

    var body: some View {
        SheetForm(title: "New bot", action: Self.create, isBusy: isBusy, isReady: draft.isComplete && app.isOnline && harness != nil && hasRoom, isWritten: true, headroom: BotFace.jump, onAct: create) {
            BotFields(draft: $draft, seed: seed, problem: problem) { seed = BotLook.draw(besides: others + [seed]) }
            #if os(macOS)
            Section { AgentBox(harness: Binding { harness } set: { picked = $0 }).bareOnMac() } header: { Text("Default AI agent") } footer: { if !hasOptions, let room { FormNote("\(room)") } }
            if hasOptions, case .known(let options) = machines {
                Section {
                    ChoiceBox(title: "Computer", shown: options.first { $0.provider == machine }?.name ?? "", logo: machine == "sprites" ? Image("Logos/fly") : nil, selection: $machine) {
                        ForEach(options) { option in Text(verbatim: option.name).tag(Optional(option.provider)).selectionDisabled(!option.available) }
                    }
                    .bareOnMac()
                } header: { Text("Computer") } footer: { if let room { FormNote("\(room)") } }
            }
            #else
            Section {
                Picker("Default agent", selection: Binding { harness } set: { picked = $0 }) {
                    if harness == nil { Text("Checking…").tag(Harness?.none) }
                    ForEach(Harness.allCases) { agent in
                        Text(verbatim: agent.name).tag(Optional(agent)).selectionDisabled(app.account.logins?.connection(of: agent) != .connected)
                    }
                }
                if case .known(let options) = machines, options.count > 1 {
                    Picker("Computer", selection: $machine) { ForEach(options) { option in Text(verbatim: option.name).tag(Optional(option.provider)).selectionDisabled(!option.available) } }
                }
            } footer: { if let room { FormNote("\(room)") } }
            #endif
        }
        .task {
            await app.account.loadLogins()
            do {
                let options = try await app.client.machines()
                machines = .known(options)
                machine = (options.first(where: \.available) ?? options.first)?.provider
            } catch { machines = .unknown }
        }
    }

    #if os(macOS)
    private var hasOptions: Bool { if case .known(let options) = machines { !options.isEmpty } else { false } }
    #endif

    private var harness: Harness? {
        guard let logins = app.account.logins else { return nil }
        return picked ?? Harness.allCases.first { logins.connection(of: $0) == .connected }
    }

    /// Without word of the computers, the server decides.
    private var hasRoom: Bool {
        switch machines {
        case .loading: false
        case .unknown: true
        case .known(let options): options.contains(where: \.available)
        }
    }

    private var room: String? {
        if app.account.logins?.isConnected == false { return "Connect Claude Code or Codex in Settings first. A bot needs one to think with." }
        guard case .known(let options) = machines else { return nil }
        if let limit = options.compactMap(\.botLimit).first { return "Your plan has room for \(limit) bots. Delete one to make another." }
        guard hasRoom else { return "No computer has room for a new bot right now. Try again later." }
        guard let option = options.first(where: { $0.provider == machine }) else { return nil }
        return "\(option.perAccount == 1 ? "One of your bots runs at a time." : "Up to \(option.perAccount) of your bots run at once.") Any more wait their turn."
    }

    private func create() {
        guard let harness else { return }
        isBusy = true
        problem = nil
        Task {
            defer { isBusy = false }
            do {
                let bot = try await app.make(seed: seed, name: draft.name.trimmed, job: draft.role.trimmed, specialty: draft.specialty.trimmed, harness: harness, provider: machine, avatar: draft.picture)
                Haptics.done()
                dismiss()
                app.open(bot.id)
            } catch { problem = error.localizedDescription }
        }
    }
}
