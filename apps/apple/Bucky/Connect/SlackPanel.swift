import AuthenticationServices
import BuckyKit
import SwiftUI

/// The bot's own app in the owner's Slack, and who besides them may ask it there.
struct SlackPanel: View {
    let bot: Bot
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.webAuthenticationSession) private var browser
    @Environment(\.dismiss) private var dismiss
    @State private var workspaces: [SlackWorkspace]?
    @State private var token = ""
    @State private var people: [Person] = []
    @FocusState private var naming: Person.ID?
    @State private var errand = Errand()

    private struct Person: Identifiable {
        let id = UUID()
        var name = ""
        var member = ""
    }

    private var connection: BotConnection? { settings.info.flatMap(ConnectedApp.slack.connection) }

    var body: some View {
        if let connection { manage(connection) } else { connect }
    }

    // MARK: Connecting

    private var connect: some View {
        SheetForm(title: "Slack", action: "Continue to Slack", isBusy: errand.isBusy, isReady: workspaces != nil && (workspaces?.isEmpty == false || !token.isEmpty) && app.isOnline, isLong: workspaces?.isEmpty == true, onAct: install) {
            if let workspaces {
                Section {
                    if let workspace = workspaces.first { FormLead(logo: ConnectedApp.slack.logo, text: "Add your bot to \(workspace.label) so you can mention it in Slack.") } else {
                        Step(number: 1, text: "Sign in to your workspace at [api.slack.com/apps](https://api.slack.com/apps).")
                        Step(number: 2, text: "Under Your App Configuration Tokens, choose Generate Token and pick your workspace.")
                        Step(number: 3, text: "Copy the Refresh Token and paste it here.")
                        SecretField(label: "Refresh Token", hint: "xoxe-…", value: $token)
                    }
                } footer: {
                    VStack(alignment: .leading, spacing: 6) {
                        if let problem = errand.problem { FormNote(problem: problem) }
                        if workspaces.isEmpty { FormNote("Bucky uses this token to create one Slack app per bot. It stays on the server and is never shared with your bots.") }
                    }
                }
            } else { LoadingRow(problem: errand.problem) }
        }
        .task { errand.run { workspaces = try await app.client.slackWorkspaces() } }
    }

    private func install() {
        errand.run {
            let workspace = if let known = workspaces?.first { known } else { try await app.client.linkSlack(token: token) }
            (token, workspaces) = ("", [workspace])
            let back = try await ServicePage(browser: browser).open(try await app.client.addToSlack(bot: bot.id, team: workspace.team))
            await settings.load()
            guard connection != nil else {
                if back == nil { return }
                throw APIError("Slack didn’t finish connecting. Try again.")
            }
            Haptics.done()
            dismiss()
        }
    }

    // MARK: Who may ask

    private var named: [BotConnection.Person] {
        people.map { BotConnection.Person(id: $0.member.trimmingCharacters(in: .whitespaces).uppercased(), name: $0.name.trimmingCharacters(in: .whitespaces)) }.filter { !$0.id.isEmpty || !$0.name.isEmpty }
    }

    private func manage(_ connection: BotConnection) -> some View {
        SheetForm(title: connection.label, action: "Save", isBusy: errand.isBusy, isReady: named != (connection.canAsk ?? []) && app.isOnline, onAct: save) {
            Section {
                ForEach($people) { $person in
                    HStack {
                        TextField("Name", text: $person.name, prompt: .hint("Name")).focused($naming, equals: person.id)
                        Divider()
                        TextField("Member ID", text: $person.member, prompt: .hint("Member ID")).autocorrectionDisabled()
                            #if os(iOS)
                            .textInputAutocapitalization(.characters)
                            #endif
                        Button("Remove \(person.name)", systemImage: "minus.circle.fill") { people.removeAll { $0.id == person.id } }.labelStyle(.iconOnly).buttonStyle(.plain).foregroundStyle(Color.inkFaint)
                    }
                }
                Button("Add a person", systemImage: "plus") {
                    let person = Person()
                    people.append(person)
                    Task { naming = person.id }
                }
                .rowButton().foregroundStyle(Color.ink)
            } header: { Text("Who can ask in Slack").textCase(nil) } footer: {
                VStack(alignment: .leading, spacing: 6) {
                    FormNote("Your bot always answers you. Add others by their member ID, which their Slack profile has.")
                    if let problem = errand.problem { FormNote(problem: problem) }
                }
            }
            RemovalSection(app: .slack, bot: bot, settings: settings)
        }
        .task(id: connection.canAsk) { people = (connection.canAsk ?? []).map { Person(name: $0.name, member: $0.id) } }
    }

    private func save() {
        errand.run {
            settings.receive(try await app.client.letAskInSlack(bot: bot.id, named))
            Haptics.done()
            dismiss()
        }
    }
}

private struct Step: View {
    let number: Int
    let text: String.LocalizationValue

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text("\(number)").font(.footnote.weight(.semibold)).monospacedDigit().frame(width: 24, height: 24).background(Color.ink.opacity(0.08), in: .circle)
            Text(marked: text).font(.subheadline)
        }
    }
}
