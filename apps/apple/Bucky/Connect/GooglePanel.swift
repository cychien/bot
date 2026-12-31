import AuthenticationServices
import BuckyKit
import SwiftUI

/// What the bot may use of a Google account. Google itself asks for whatever it has not given yet.
struct GooglePanel: View {
    typealias Product = GoogleAccess.Product

    let bot: Bot
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.webAuthenticationSession) private var browser
    @Environment(\.dismiss) private var dismiss
    @State private var access: GoogleAccess?
    @State private var chosen: Set<Product>?
    @State private var subject: String?
    @State private var errand = Errand()

    private var link: GoogleAccess.Link? {
        guard let account = subject ?? access?.connection?.subject else { return access?.links.first }
        return access?.links.first { $0.subject == account }
    }

    private var picks: Set<Product> { chosen ?? Set(access?.connection?.products ?? link?.products ?? Product.allCases) }
    private var needsConsent: Bool { link.map { $0.ended == true || !picks.isSubset(of: $0.products) } ?? true }

    #if os(macOS)
    private static let title = "Connect Google"
    #else
    private static let title = "Google"
    #endif

    private func does(_ product: Product) -> String { product.does + (link.map { !$0.products.contains(product) } == true ? " · Google asks you first" : "") }

    var body: some View {
        SheetForm(title: Self.title, action: needsConsent ? "Continue to Google" : "Save", isBusy: errand.isBusy, isReady: access != nil && !picks.isEmpty && app.isOnline, isLong: true, logo: ConnectedApp.google.logo, onAct: go) {
            if access == nil { LoadingRow(problem: errand.problem) } else { choices }
        }
        .task { await load() }
    }

    @ViewBuilder private var choices: some View {
        Section {
            ForEach(Product.allCases) { product in
                Toggle(isOn: Binding { picks.contains(product) } set: { choose(product, $0) }) {
                    #if os(macOS)
                    SettingsRow(title: product.name, detail: does(product), lines: nil)
                    #else
                    Text(product.name)
                    Text(does(product))
                    #endif
                }
            }
        } header: {
            Text("Choose what your bot can use\(link.map { " from \($0.label)" } ?? "")").textCase(nil)
                #if os(macOS)
                .font(.detail).foregroundStyle(Color.inkSoft).padding(.bottom, 6)
                #endif
        } footer: { if let problem = errand.problem { FormNote(problem: problem) } }
        Section {
            if needsConsent {
                FormNote("Your bot uses these only for the work you give it. What it reads goes to the AI model it runs on, through your own account there. [Privacy policy](\(app.site.origin)/privacy#google)").bareOnMac()
                FormNote("Google hasn’t verified Bucky yet, so it shows a warning first. To go on, choose the link that starts with **Go to**. It may be under **Advanced**.").bareOnMac()
            } else if access?.connectUrl != nil {
                Button("Use another account, or connect again") { errand.run { try await consent(isAgain: true) } }.rowButton().foregroundStyle(Color.ink)
            }
        }
        RemovalSection(app: .google, bot: bot, settings: settings)
    }

    private func choose(_ product: Product, _ isOn: Bool) {
        errand.problem = nil
        chosen = isOn ? picks.union([product]) : picks.subtracting([product])
    }

    private func load() async {
        errand.run { access = try await app.client.google(bot: bot.id) }
    }

    private func go() {
        errand.run {
            if !needsConsent, let link { try await save(link.subject, picks) } else { try await consent() }
        }
    }

    private func save(_ subject: String, _ products: Set<Product>) async throws {
        settings.receive(try await app.client.useGoogle(bot: bot.id, subject: subject, products: Product.allCases.filter(products.contains)))
        Haptics.done()
        dismiss()
    }

    private func consent(isAgain: Bool = false) async throws {
        let (known, former, wanted) = (access?.links ?? [], link, picks)
        guard let address = try await app.client.google(bot: bot.id, asking: Product.allCases.filter(wanted.contains)).connectUrl else { throw APIError("This Bucky cannot reach Google yet.") }
        let back = try await ServicePage(browser: browser).open(address)
        let next = try await app.client.google(bot: bot.id)
        access = next
        let changed = next.links.first { !known.contains($0) }
        guard let granted = next.links.first(where: { $0.subject == back?["google"] }) ?? (back == nil ? changed : nil) else {
            if back == nil { return }
            throw APIError("Google access could not be verified. Try again.")
        }
        let allowed = wanted.intersection(granted.products)
        (subject, chosen) = (granted.subject, allowed)
        if allowed != wanted { throw APIError("Google didn’t grant all the permissions you chose. Review the selection before saving.") }
        if let former, former.subject != granted.subject { throw APIError("You signed in with a different Google account. Review the account before saving.") }
        if !isAgain { try await save(granted.subject, allowed) }
    }
}

struct LoadingRow: View {
    let problem: String?

    var body: some View {
        if let problem { FormNote(problem: problem) } else {
            HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }.frame(minHeight: 60).listRowBackground(Color.clear)
        }
    }
}

/// Ends what the bot has of a service, once the owner said so twice.
struct RemovalSection: View {
    let app: ConnectedApp
    let bot: Bot
    let settings: BotSettings
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var errand = Errand()

    var body: some View {
        if let info = settings.info, let connection = app.connection(in: info) {
            Section {
                DangerButton(title: "Remove \(app.name)", question: "Remove \(app.name)?", hint: app.removalHint(connection), isLocked: errand.isBusy || !model.isOnline) {
                    errand.run {
                        settings.receive(try await model.client.removeApp(app, bot: bot.id))
                        dismiss()
                    }
                }
            } footer: {
                VStack(alignment: .leading, spacing: 6) {
                    let users = info.abilities(needing: app.rawValue)
                    if !users.isEmpty { FormNote("Needed by \(users.joined(separator: " and ")).") }
                    if let problem = errand.problem { FormNote(problem: problem) }
                }
            }
        }
    }
}
