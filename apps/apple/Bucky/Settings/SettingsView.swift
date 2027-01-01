import BuckyKit
import SwiftUI

/// What holds for the account and for all of its bots.
struct SettingsView: View {
    @Environment(AppModel.self) private var app

    private var settings: BotSettings { app.settings(of: BotInfo.everyBot) }

    var body: some View {
        SettingsForm {
            if let problem = settings.problem ?? app.account.problem { Section { FormNote(problem: problem) } }
            #if os(macOS)
            SignInSection()
            InstructionsSection(settings: settings)
            SkillSections(settings: settings)
            ThisMacSection()
            ComputerSection()
            NotificationSection()
            #else
            Section { NavigationLink { PlanView() } label: { SettingsRow(mark: RowMark("chart.bar"), title: "Plan and usage", detail: usage) } }
                .listSectionSpacing(12)
            Section { NavigationLink { WhatsNewView() } label: { SettingsRow(mark: RowMark("megaphone"), title: "What’s new") } }
            SignInSection()
            ComputerSection()
            Section {
                NavigationLink { InstructionsView(settings: settings) } label: { SettingsRow(mark: RowMark("doc.text"), title: "Global AGENTS.md", detail: instructions) }
                NavigationLink { SkillsView(settings: settings) } label: { SettingsRow(mark: RowMark("sparkle"), title: "Skills", detail: skills) }
            } header: { Text("For every bot").textCase(nil) }
            NotificationSection()
            Section { DangerButton(title: "Sign out", question: "Sign out of Bucky?", hint: "Your bots keep working. Messages that were not sent yet are lost.", answer: "Sign out") { Task { await app.signOut() } } }
            #endif
        }
        #if os(macOS)
        .tabTitle("Global settings")
        #else
        .tabTitle("Settings")
        #endif
        .task(id: app.store.infoRevision[BotInfo.everyBot]) { await settings.load() }
        .task(id: app.isOnline) {
            guard app.isOnline else { return }
            async let plan: Void = app.account.loadPlan()
            async let logins: Void = app.account.loadLogins()
            async let notifications: Void = app.account.loadNotifications()
            _ = await (plan, logins, notifications)
        }
    }

    #if os(iOS)
    private var usage: String? {
        app.account.plan.map { plan in "\(plan.name) · \(plan.usedLine)\(plan.includedSeconds.map { " of \(Plan.hours($0))" } ?? "") used" }
    }

    private var instructions: String { settings.info?.instructions.trimmed.split(whereSeparator: \.isNewline).first.map(String.init) ?? "Instructions for every bot" }

    private var skills: String? {
        settings.info.map { info in
            let names = info.items(.skill).map(\.key)
            return names.isEmpty ? "None shared yet" : names.formatted(.list(type: .and).locale(Locale(identifier: "en_US")))
        }
    }
    #endif
}

/// The agents that bots think with, each on the owner's own sign-in.
private struct SignInSection: View {
    @Environment(AppModel.self) private var app
    @State private var connecting: Harness?

    var body: some View {
        Section {
            ForEach(Harness.allCases) { harness in
                let current = app.account.logins?.current(of: harness)
                #if os(macOS)
                let isConnected = current?.isExpired == false
                Button { connecting = harness } label: {
                    HStack(spacing: 12) {
                        RowMark(logo: harness.logo)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 8) {
                                Text(verbatim: harness.company).font(.row)
                                if isConnected { Pill(text: "Connected", color: .good) }
                            }
                            Text(verbatim: current.map { "\($0.isExpired ? "Expired · " : "")\($0.label)" } ?? harness.offers).font(.rowDetail).foregroundStyle(current?.isExpired == true ? Color.bad : .inkFaint)
                        }
                        Spacer(minLength: 0)
                        if isConnected { Chevron() } else if app.account.logins != nil { Text(current == nil ? "Connect" : "Reconnect").font(.note.weight(.medium)) }
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain).disabled(app.account.logins == nil || !app.isOnline)
                #else
                let detail = current.map { "\($0.isExpired ? "Expired · " : "")\($0.label)" } ?? harness.offers
                OpensRow(mark: RowMark(logo: harness.logo), title: harness.company, detail: detail, isProblem: current?.isExpired == true, action: app.account.logins == nil || current?.isExpired == false ? nil : current == nil ? "Connect" : "Reconnect") { connecting = harness }
                    .disabled(app.account.logins == nil || !app.isOnline)
                #endif
            }
        } header: { Text("Model sign-ins").textCase(nil) }
        .sheet(item: $connecting) { HarnessSheet(harness: $0) }
    }
}

private struct ComputerSection: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        #if os(macOS)
        let (title, computers) = ("Other computers", app.store.computers.filter { $0.id != app.mac.id })
        #else
        let (title, computers) = ("Your computers", app.store.computers)
        #endif
        if !computers.isEmpty {
            Section {
                ForEach(computers) { computer in
                    SettingsRow(mark: RowMark("laptopcomputer"), title: computer.name, detail: computer.line()) {
                        Button("Forget") { app.send(.forgetComputer(id: computer.id)) }.buttonStyle(.cardSecondary).disabled(!app.isOnline)
                    }
                }
            } header: { Text(title).textCase(nil) } footer: {
                FormNote("Your bots open websites that turn their own computers away through these, while the Bucky app runs there.")
            }
        }
    }
}

private struct NotificationSection: View {
    @Environment(AppModel.self) private var app
    @Environment(\.openURL) private var openURL

    var body: some View {
        let settings = app.account.notifications
        Section {
            row("Needs you", "Questions, approvals and failures", isOn: settings?.needs) { await app.account.notify(needs: $0) }
            row("Finished work", "What you asked for, unless you saw it end", isOn: settings?.finished) { await app.account.notify(finished: $0) }
            thisDevice
        } header: { Text("Notifications").textCase(nil) } footer: {
            VStack(alignment: .leading, spacing: 6) {
                #if os(iOS)
                FormNote("Touch and hold a notification to type or dictate a reply to that chat.")
                #endif
                if case .failed(let why) = app.notices.status { FormNote(problem: why) }
                if app.notices.status == .blocked { FormNote("This device blocks them. Allow notifications for Bucky in its settings.") }
                if let names = settings.map({ Set($0.devices.map(\.name)).sorted() }), !names.isEmpty { FormNote("Sent to \(names.formatted(.list(type: .and).locale(Locale(identifier: "en_US")))).") }
            }
        }
        .task { await app.notices.refresh() }
    }

    @ViewBuilder private var thisDevice: some View {
        switch app.notices.status {
        case .off, .failed, .registering:
            let isWorking = app.notices.status == .registering
            #if os(macOS)
            HStack(spacing: 12) {
                SettingsRow(title: "This device", detail: isWorking ? "Turning on…" : app.notices.status == .off ? "Notifications are off" : "Couldn’t turn on")
                Button(app.notices.status == .off || isWorking ? "Turn on" : "Try again") { Task { await app.notices.turnOn() } }.buttonStyle(.cardSecondary).disabled(isWorking || !app.isOnline)
            }
            #else
            Button { Task { await app.notices.turnOn() } } label: {
                HStack {
                    Text(app.notices.status == .off || isWorking ? "Turn on for this device" : "Try again").font(.chat.weight(.medium))
                    Spacer()
                    if isWorking { ProgressView().controlSize(.small) }
                }
            }
            .rowButton().disabled(isWorking || !app.isOnline)
            #endif
        case .blocked:
            #if os(macOS)
            HStack(spacing: 12) {
                SettingsRow(title: "This device", detail: "Notifications are blocked")
                Button("Open Settings") { if let settings = Self.systemSettings { openURL(settings) } }.buttonStyle(.cardSecondary)
            }
            #else
            Button("Open Settings") { if let settings = Self.systemSettings { openURL(settings) } }.rowButton()
            #endif
        case .on, .unknown: EmptyView()
        }
    }

    private static var systemSettings: URL? {
        #if os(macOS)
        URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(Bundle.main.bundleIdentifier ?? "")")
        #else
        URL(string: UIApplication.openNotificationSettingsURLString)
        #endif
    }

    private func row(_ title: String, _ detail: String, isOn: Bool?, set: @escaping (Bool) async -> Void) -> some View {
        Toggle(isOn: Binding { isOn ?? true } set: { on in Task { await set(on) } }) { SettingsRow(title: title, detail: detail, lines: nil) }
            .disabled(isOn == nil || !app.isOnline)
    }
}

#if os(macOS)
/// What the owner tells every bot, right on the page.
private struct InstructionsSection: View {
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @State private var draft: String?
    @State private var problem: String?

    private var saved: String { settings.info?.instructions ?? "" }

    var body: some View {
        Section {
            TextField("Global AGENTS.md", text: Binding { draft ?? saved } set: { draft = $0 == saved ? nil : $0 }, prompt: .hint("Write instructions for every bot…"), axis: .vertical)
                .lineLimit(4...18).lineSpacing(3).disabled(settings.info == nil || settings.isBusy)
        } header: { Text("Global AGENTS.md") } footer: {
            VStack(alignment: .leading, spacing: 6) {
                if let problem { FormNote(problem: problem) }
                HStack(spacing: 8) {
                    FormNote("Applies to all current and future bots alongside their individual roles.")
                    Spacer(minLength: 0)
                    if draft != nil {
                        Button("Cancel") { draft = nil }.buttonStyle(.cardGhost)
                        Button("Save", action: save).buttonStyle(.cardPrimary).disabled(!app.isOnline)
                    }
                }
                .disabled(settings.isBusy)
            }
        }
    }

    private func save() {
        guard let draft else { return }
        Task {
            problem = await settings.apply(.put(BotItem(kind: .role, key: "", body: ["text": .string(draft)])))
            if problem == nil { self.draft = nil }
        }
    }
}
#else
/// What the owner tells every bot.
private struct InstructionsView: View {
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var draft: String?
    @State private var problem: String?

    private var saved: String { settings.info?.instructions ?? "" }

    var body: some View {
        SettingsForm {
            Section {
                TextField("Global AGENTS.md", text: Binding { draft ?? saved } set: { draft = $0 }, prompt: .hint("Write instructions for every bot…"), axis: .vertical).lineLimit(10...).disabled(settings.info == nil)
            } footer: {
                VStack(alignment: .leading, spacing: 6) {
                    FormNote("Applies to all current and future bots alongside their individual roles.")
                    if let problem { FormNote(problem: problem) }
                }
            }
        }
        .subpage("Global AGENTS.md", save: PageSave(isReady: app.isOnline && draft.map { $0 != saved } ?? false, isBusy: settings.isBusy, act: save))
    }

    private func save() {
        guard let draft else { return }
        Task {
            problem = await settings.apply(.put(BotItem(kind: .role, key: "", body: ["text": .string(draft)])))
            if problem == nil { Haptics.done(); dismiss() }
        }
    }
}
#endif
