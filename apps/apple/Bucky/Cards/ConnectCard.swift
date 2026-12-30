import BuckyKit
import SwiftUI

/// The bot asks for a connection: the owner makes it right here, and the card then says so.
struct ConnectCard: View {
    let card: Card
    let bot: Bot
    @Environment(AppModel.self) private var app
    @Environment(\.chat) private var chat
    @State private var isOpen = false

    private var id: String { card.text("id") }
    private var service: ConnectedApp? { ConnectedApp(rawValue: id) }
    private var isConnected: Bool { card.outcome == "Connected" }
    private var settings: BotSettings { app.settings(of: bot.id) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .top, spacing: 8) {
                CardHead(symbol: symbol, logo: service?.logo, title: title, detail: isConnected && service == .slack ? "Invite the bot to a channel to use it there." : card.text("reason"), state: card.outcome, isGood: isConnected)
                if card.isOpen, connection == nil { DismissButton(card: card, label: "Not now") }
            }
            if card.isOpen { ask.task(id: app.store.infoRevision[bot.id]) { await settings.load() } }
            if isConnected { Button("Manage") { app.route.showSettings(of: bot.id, at: .connections) }.buttonStyle(.cardSecondary) }
        }
        .card()
        .onChange(of: isOpen) { _, isOpen in if isOpen { Keyboard.hide() } }
        .sheet(isPresented: $isOpen) { if let service { ConnectionSheet(service: service, bot: bot, settings: settings) } }
    }

    private var connection: BotConnection? { settings.info?.connection(id).flatMap { $0.proposal != nil || $0.address != nil ? $0 : nil } }

    private var symbol: String {
        switch card.text("address") {
        case "": "key"
        case "mail": "envelope"
        default: "link"
        }
    }

    /// Once connected, the thing itself: "Cloudflare", not "Connect Cloudflare".
    private var title: String {
        let title = card.text("title")
        guard isConnected, let name = title.wholeMatch(of: /Connect (.+?)(?: again)?/)?.1 else { return title }
        return String(name)
    }

    @ViewBuilder private var ask: some View {
        if let service {
            Button(settings.info.flatMap(service.connection)?.ended == true ? "Reconnect" : "Connect") { isOpen = true }.buttonStyle(.cardPrimary).disabled(!app.isOnline).accessibilityLabel("Connect \(service.name)")
        } else if let connection, connection.address != nil {
            AddressSetup(connection: connection, settings: settings, onDismiss: dismiss)
        } else if let connection, let form = KeyForm(connection) {
            KeyFormView(form: form, connection: connection, settings: settings, onDismiss: dismiss)
        } else if settings.info == nil {
            if let problem = settings.problem { HStack { FormNote(problem: problem); Button("Try again") { Task { await settings.load() } }.buttonStyle(.textAction) } } else { ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 40) }
        } else {
            Button("Open Connections") { app.route.showSettings(of: bot.id, at: .connections) }.buttonStyle(.cardSecondary)
        }
    }

    private func dismiss() {
        Task { do { try await chat?.dismiss(card) } catch { app.problem = error.localizedDescription } }
    }
}
