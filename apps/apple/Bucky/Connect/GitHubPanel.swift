import AuthenticationServices
import BuckyKit
import SwiftUI

/// Which GitHub account a bot works as, and which repositories it may read or push to.
struct GitHubPanel: View {
    let bot: Bot
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.webAuthenticationSession) private var browser
    @Environment(\.dismiss) private var dismiss
    @State private var access: GitHubAccess?
    @State private var shelf: RepositoryShelf?
    /// The installation the owner picked, or came back from.
    @State private var installation: Int?
    @State private var isLoading = true
    @State private var isSwitching = false
    @State private var search = ""
    @State private var errand = Errand()

    private var login: String? { access?.login }
    private var canChoose: Bool { login != nil && access?.links.isEmpty == false }
    private var hasChosen: Bool { shelf?.chosen.isEmpty == false }
    /// The account alone is a connection too; its repositories can follow.
    private var isAccountOnly: Bool { login != nil && access?.selected != true && !hasChosen }
    private var isDone: Bool { access?.selected == true && canChoose && access?.connection?.repos.isEmpty != false && !hasChosen }

    private var action: String { isAccountOnly ? "Connect" : isDone ? "Done" : canChoose ? "Save" : "Continue to GitHub" }
    private var isReady: Bool { access != nil && app.isOnline && (isAccountOnly || !isLoading && (!canChoose || isDone || hasChosen)) }

    var body: some View {
        SheetForm(title: "GitHub", action: action, isBusy: errand.isBusy, isReady: isReady, isLong: canChoose, onAct: go) {
            if access == nil { LoadingRow(problem: errand.problem) } else { content }
        }
        .task { errand.run(load) }
    }

    @ViewBuilder private var content: some View {
        if let login {
            Section {
                LabeledContent("Signed in as", value: login)
                Button("Switch account") { hasChosen ? isSwitching = true : errand.run { try await visitGitHub(toSwitch: true) } }.rowButton().foregroundStyle(Color.ink)
                    .confirmationDialog("Switch account?", isPresented: $isSwitching, titleVisibility: .visible) {
                        Button("Continue to GitHub") { errand.run { try await visitGitHub(toSwitch: true) } }
                    } message: { Text("Switching clears this bot’s repositories. You choose them for the new account after signing in.") }
            } footer: { if let problem = errand.problem { FormNote(problem: problem) } }
            .disabled(errand.isBusy)
        } else {
            Section { FormLead(logo: ConnectedApp.github.logo, text: access?.links.isEmpty == false ? "Sign in to verify repository access." : "Install the GitHub App, then choose which repositories your bot can read or push to.") } footer: { if let problem = errand.problem { FormNote(problem: problem) } }
        }
        if canChoose { repositories }
        RemovalSection(app: .github, bot: bot, settings: settings)
    }

    @ViewBuilder private var repositories: some View {
        if let links = access?.links, links.count > 1 {
            Section {
                Picker("Account or organization", selection: Binding { shelf?.installation ?? installation } set: { pick($0) }) {
                    if shelf == nil, installation == nil { Text("Choose").tag(Int?.none) }
                    ForEach(links) { Text($0.label).tag(Int?.some($0.installation)) }
                }
            }
        }
        Section {
            if let shelf {
                if shelf.repositories.isEmpty { FormNote("No repositories are available to both you and the GitHub App.") }
                if shelf.repositories.count > 8 {
                    TextField("Search repositories", text: $search, prompt: .hint("Search repositories")).autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif
                }
                ForEach(shelf.repositories.filter { search.isEmpty || $0.slug.localizedCaseInsensitiveContains(search) }) { repository in
                    RepositoryRow(repository: repository, access: Binding { shelf.chosen[repository.id] } set: { self.shelf?.chosen[repository.id] = $0 })
                }
            } else if isLoading { LoadingRow(problem: nil) }
            if access?.installUrl != nil { Button("Add repositories on GitHub", systemImage: "plus") { errand.run { try await visitGitHub() } }.rowButton().foregroundStyle(Color.ink) }
        } header: { Text("Repositories").textCase(nil) } footer: {
            VStack(alignment: .leading, spacing: 6) {
                FormNote("With **Can push**, your bot can push branches and open pull requests.")
                if isAccountOnly { FormNote("You can connect now and choose repositories later. Until you do, this bot has no access to any.") }
                if let current = access?.connection, let shelf, current.installation != shelf.installation { FormNote("Saving replaces this bot’s access to \(current.label) with the repositories chosen here.") }
            }
        }
        .disabled(errand.isBusy)
    }

    private func load() async throws {
        isLoading = true
        defer { isLoading = false }
        let next = try await app.client.github(bot: bot.id)
        if next.login != login { shelf = nil }
        access = next
        guard next.login != nil, let wanted = installation ?? next.connection?.installation ?? (next.links.count == 1 ? next.links.first?.installation : nil) else { return }
        guard next.links.contains(where: { $0.installation == wanted }) else { throw APIError("That GitHub installation is unavailable. Reconnect it to continue.") }
        let repositories = try await app.client.repositories(bot: bot.id, installation: wanted)
        let saved = next.connection?.installation == wanted ? next.connection?.repos ?? [] : []
        shelf = RepositoryShelf(installation: wanted, repositories: repositories, saved: saved, draft: shelf)
    }

    private func pick(_ choice: Int?) {
        (installation, shelf) = (choice, nil)
        errand.run(load)
    }

    private func go() {
        errand.run {
            guard let login, canChoose || isAccountOnly else { return try await visitGitHub() }
            if isAccountOnly { settings.receive(try await app.client.useGitHub(bot: bot.id, login: login)) } else if !isDone, let shelf {
                settings.receive(try await app.client.useGitHub(bot: bot.id, login: login, installation: shelf.installation, repositories: shelf.chosen))
            }
            Haptics.done()
            dismiss()
        }
    }

    /// Signs in there where the account is what is missing, and otherwise installs the App or adds to it.
    private func visitGitHub(toSwitch: Bool = false) async throws {
        let address: String
        if toSwitch || (login == nil && access?.links.isEmpty == false) { address = try await app.client.githubSignIn(bot: bot.id) } else {
            guard let install = try await app.client.github(bot: bot.id).installUrl else { throw APIError("The GitHub App isn’t configured on this server.") }
            address = install
        }
        let back = try await ServicePage(browser: browser).open(address)
        if back != nil { installation = back?["github"].flatMap(Int.init) }
        try await load()
        await settings.load()
    }
}

private struct RepositoryRow: View {
    let repository: GitHubAccess.Repository
    @Binding var access: GitHubAccess.Level?

    var body: some View {
        Picker(selection: $access) {
            Text("No access").tag(GitHubAccess.Level?.none)
            Text("Read only").tag(GitHubAccess.Level?.some(.read))
            if repository.access == .write { Text("Can push").tag(GitHubAccess.Level?.some(.write)) }
        } label: {
            Text(repository.slug).lineLimit(1).truncationMode(.middle)
            if repository.private == true { Text("Private").font(.footnote).foregroundStyle(Color.inkSoft) }
        }
        .tint(access == nil ? Color.inkFaint : .ink)
    }
}
