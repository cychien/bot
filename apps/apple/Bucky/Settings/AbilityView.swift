import BuckyKit
import SwiftUI

/// An ability on a bot: what it still needs from the owner, and how it should work.
struct AbilityView: View {
    let id: String
    let bot: Bot
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var draft: [String: JSON] = [:]
    @State private var connecting: ConnectedApp?
    @State private var visits = 0
    @State private var problem: String?

    private var item: BotItem? { settings.info?.items.first { $0.kind == .ability && $0.key == id } }

    var body: some View {
        if let ability = settings.info?.abilities.first(where: { $0.id == id }), let item {
            let values = ability.config?.values ?? [:]
            let changed = draft.filter { values[$0.key] != $0.value }
            SheetForm(title: ability.name, action: changed.isEmpty ? nil : "Save", isBusy: settings.isBusy, isReady: app.isOnline, isWritten: true, onAct: { put(ability, values.merging(draft) { $1 }) }) {
                Section { Text(verbatim: item.isEnabled ? ability.summary : "Paused").font(.subheadline).foregroundStyle(Color.inkSoft) }.listRowBackground(Color.clear)
                if let problem { Section { FormNote(problem: problem) } }
                if item.isEnabled, ability.isOutdated {
                    Section { SettingsRow(title: "Version \(ability.latest) is available", detail: "You have \(ability.installed ?? "").") { Button("Update") { put(ability, values, closes: false) }.buttonStyle(.cardSecondary).disabled(settings.isBusy || !app.isOnline) } }
                }
                ForEach(ability.ownerSteps) { step(of: ability, $0, values) }
                if id == "coding", item.isEnabled, settings.info?.connectedApps.contains(.github) == true { CodingRepositories(bot: bot, basis: .init(connection: settings.info?.connection("github"), visits: visits)) }
                Section {
                    DangerButton(title: "Remove ability", question: "Remove \(ability.name)?", hint: "The skills it brought go with it. Its connections stay.", isLocked: settings.isBusy || !app.isOnline) { apply(.remove(.ability, key: id)) }
                }
            }
            .sheet(item: $connecting, onDismiss: { visits += 1 }) { ConnectionSheet(service: $0, bot: bot, settings: settings) }
        } else { SheetForm(title: "Ability") { Section { FormNote("This ability was removed.") } } }
    }

    @ViewBuilder private func step(of ability: BotAbility, _ step: BotAbility.Step, _ values: [String: JSON]) -> some View {
        if step.kind == "connect", let service = step.connector.flatMap(ConnectedApp.init), let info = settings.info {
            let line = info.line(for: service)
            let detail = step.wantsSignIn ? step.rows.first?.detail : info.connectedApps.contains(service) ? line.detail : step.why
            Section { OpensRow(mark: RowMark(logo: service.logo), title: line.title, detail: detail, action: step.wantsSignIn ? "Sign in" : line.action) { connecting = service }.disabled(!app.isOnline) }
        } else if step.kind == "external" {
            Section {
                SettingsRow(title: step.title, detail: step.body, lines: nil)
                if let link = step.link.flatMap(URL.init) { Button("Open") { openURL(link) }.rowButton() }
            }
        } else {
            ForEach(ability.config?.fields.filter { step.fields.contains($0.key) } ?? []) { field in
                FieldSection(field: field, value: Binding { draft[field.key] ?? values[field.key] ?? .null } set: { draft[field.key] = $0 })
            }
        }
    }

    private func put(_ ability: BotAbility, _ config: [String: JSON], closes: Bool = true) {
        let config = config.mapValues { value in value.array.map { .array($0.filter { $0.string?.trimmed.isEmpty != true }) } ?? value }
        apply(.put(ability.item(config: config)), closes: closes)
    }

    private func apply(_ edit: BotEdit, closes: Bool = true) {
        Task {
            problem = await settings.apply(edit)
            guard problem == nil else { return }
            Haptics.done()
            draft = [:]
            if closes { dismiss() }
        }
    }
}

/// One thing an ability lets the owner decide.
private struct FieldSection: View {
    let field: BotAbility.Field
    @Binding var value: JSON

    var body: some View {
        Section {
            switch field.type {
            case .choice: ForEach(field.options, id: \.value) { option in choice(option, isOn: value == option.value) { value = option.value } }
            case .list where !field.options.isEmpty:
                let chosen = value.array ?? []
                ForEach(field.options, id: \.value) { option in
                    choice(option, isOn: chosen.contains(option.value)) { value = .array(chosen.contains(option.value) ? chosen.filter { $0 != option.value } : chosen + [option.value]) }
                }
            case .toggle: Toggle(field.title, isOn: Binding { value.bool == true } set: { value = .bool($0) })
            case .number: TextField(field.title, value: Binding { value.number } set: { value = $0.map(JSON.number) ?? .null }, format: .number, prompt: .hint(field.placeholder))
            case .list:
                TextField(field.title, text: Binding { value.strings.joined(separator: "\n") } set: { value = .array($0.split(separator: "\n", omittingEmptySubsequences: false).map { .string(String($0)) }) }, prompt: .hint(field.placeholder.isEmpty ? "One per line" : field.placeholder), axis: .vertical).lineLimit(3...10)
            case .text, .longtext:
                TextField(field.title, text: Binding { value.string ?? "" } set: { value = .string($0) }, prompt: .hint(field.placeholder), axis: .vertical).lineLimit(field.type == .longtext ? 4...12 : 1...3)
            }
        } header: { if field.type != .toggle { Text(verbatim: field.title).textCase(nil) } } footer: { if !field.description.isEmpty { FormNote("\(field.description)") } }
    }

    private func choice(_ option: BotAbility.Field.Option, isOn: Bool, pick: @escaping () -> Void) -> some View {
        Button(action: pick) {
            SettingsRow(title: option.label, detail: option.description, lines: nil) { Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(Color.ink).opacity(isOn ? 1 : 0) }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// Whether each repository that Coding may push to lets it publish there.
private struct CodingRepositories: View {
    /// They are read again once this moves. What a bot may do in a repository can change while its connection looks the same.
    struct Basis: Hashable { let connection: BotConnection?; let visits: Int }

    let bot: Bot
    let basis: Basis
    @Environment(AppModel.self) private var app
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var phase
    @State private var repositories: [GitHubAccess.Repository]?
    @State private var statuses: [Int: CodingStatus] = [:]
    @State private var working: Set<Int> = []
    @State private var problem: String?

    var body: some View {
        Section {
            if let problem {
                SettingsRow(title: "Pull requests", detail: problem, lines: nil) { Button("Try again") { Task { await load() } }.buttonStyle(.cardSecondary) }
            } else if let repositories {
                let waiting = repositories.filter { statuses[$0.id] != .ready }
                if repositories.isEmpty { FormNote("Give the bot “Can push” in a repository to let it open pull requests.") } else if waiting.isEmpty {
                    SettingsRow(title: "Pull requests") { Pill(text: "Ready", color: .good) }
                }
                ForEach(waiting) { row($0) }
            } else { LoadingRow(problem: nil) }
        } header: { Text("Repositories").textCase(nil) }
        .task(id: basis) { await load() }
        .onChange(of: phase) { _, phase in if phase == .active { Task { await checkReviews() } } }
    }

    @ViewBuilder private func row(_ repository: GitHubAccess.Repository) -> some View {
        switch working.contains(repository.id) ? nil : statuses[repository.id] {
        case nil: SettingsRow(title: repository.slug, detail: "Checking pull requests…") { Spinner().frame(width: 16, height: 16) }
        case .ready: EmptyView()
        case .review(let number):
            SettingsRow(title: repository.slug, detail: "Merge the setup PR to finish.") { Button("View PR") { if let url = URL(string: "https://github.com/\(repository.slug)/pull/\(number)") { openURL(url) } }.buttonStyle(.cardSecondary) }
        case .blocked(let why): SettingsRow(title: repository.slug, detail: why, lines: nil) { Button("Try again") { Task { await check(repository) } }.buttonStyle(.cardSecondary) }
        case .enable(let words, let action, let plan): SettingsRow(title: repository.slug, detail: words, lines: nil) { Button(action) { Task { await check(repository, plan: plan) } }.buttonStyle(.cardSecondary) }
        }
    }

    private func load() async {
        problem = nil
        do {
            let access = try await app.client.github(bot: bot.id)
            let writable = access.connection?.repos.filter { $0.access == .write } ?? []
            repositories = writable
            for repository in writable { await check(repository) }
        } catch is CancellationError {
        } catch { problem = error.localizedDescription }
    }

    private func check(_ repository: GitHubAccess.Repository, plan: JSON? = nil) async {
        working.insert(repository.id)
        defer { working.remove(repository.id) }
        do { statuses[repository.id] = try await app.client.coding(bot: bot.id, repository: repository, plan: plan) } catch is CancellationError {} catch { statuses[repository.id] = .blocked(error.localizedDescription) }
    }

    /// The owner may have merged the setup on GitHub meanwhile.
    private func checkReviews() async {
        for repository in repositories ?? [] { if case .review = statuses[repository.id] { await check(repository) } }
    }
}
