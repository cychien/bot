import BuckyKit
import SwiftUI

/// The accounts, keys and addresses a bot can use.
struct BotConnectionsView: View {
    let bot: Bot
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @State private var opened: Opened?
    @State private var errand = Errand()

    private enum Opened: Hashable, Identifiable { case app(ConnectedApp), key(String), address(String); var id: Self { self } }

    var body: some View {
        SettingsForm {
            if let problem = errand.problem ?? settings.problem { Section { FormNote(problem: problem) } }
            if let info = settings.info {
                if !(info.connectedApps.isEmpty && info.keys.isEmpty && info.addresses.isEmpty) {
                    Section {
                        ForEach(info.connectedApps) { service in if let connection = service.connection(in: info) { row(connection, info.line(for: service), RowMark(logo: service.logo), .app(service)) } }
                        ForEach(info.keys) { row($0, info.line(for: $0), RowMark("key"), .key($0.id)) }
                        ForEach(info.addresses) { row($0, info.line(for: $0), RowMark($0.provider == "mail" ? "envelope" : "link"), .address($0.id)) }
                    }
                }
                let others = ConnectedApp.allCases.filter { !info.connectedApps.contains($0) }
                if !others.isEmpty {
                    Section {
                        ForEach(others) { service in OpensRow(mark: RowMark(logo: service.logo), title: service.name, detail: service.summary, action: "Connect") { opened = .app(service) }.disabled(!app.isOnline) }
                    } header: { Text("Add").textCase(nil) } footer: { FormNote("For anything else, tell your bot what you need. It asks you for the key right in the chat.") }
                }
            } else { Section { LoadingRow(problem: nil) } }
        }
        .navigationTitle("Connections").toolbarTitleDisplayMode(.inline)
        .sheet(item: $opened) { opened in
            switch opened {
            case .app(let service): ConnectionSheet(service: service, bot: bot, settings: settings)
            case .key(let id): KeySheet(id: id, settings: settings)
            case .address(let id): AddressSheet(id: id, settings: settings)
            }
        }
    }

    @ViewBuilder private func row(_ connection: BotConnection, _ line: ConnectionLine, _ mark: RowMark, _ place: Opened) -> some View {
        if let action = line.action { OpensRow(mark: mark, title: line.title, detail: line.detail, action: action) { opened = place }.disabled(!app.isOnline) } else {
            SwitchRow(mark: mark, title: line.title, detail: line.detail, isOn: !connection.isPaused, isLocked: errand.isBusy || !app.isOnline) { opened = place } set: { on in
                errand.run { try await settings.edit(connection.id, ["op": "toggle", "enabled": .bool(on)]) }
            }
        }
    }
}

/// One of the bot's own addresses.
struct AddressSheet: View {
    let id: String
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var errand = Errand()

    var body: some View {
        if let info = settings.info, let connection = info.connection(id), let address = connection.address {
            SheetForm(title: connection.label, action: connection.waiting == true ? "I added it" : nil, isBusy: errand.isBusy, isReady: app.isOnline, isLong: connection.waiting == true, onAct: { edit(["op": "connect"]) }) {
                Section {
                    if let steps = connection.steps { RichTextView(text: steps).font(.subheadline) }
                    AddressField(address: address)
                } footer: {
                    VStack(alignment: .leading, spacing: 6) {
                        if let reason = connection.reason { FormNote("\(reason)") }
                        FormNote("Anyone who has this address can send to your bot, so share it with care.")
                        if let problem = errand.problem { FormNote(problem: problem) }
                    }
                }
                Section {
                    LabeledContent("Status", value: info.line(for: connection).detail)
                    DangerButton(title: "Remove", question: "Remove \(connection.label)?", hint: "Its address stops working, and what waits for it hears nothing more.", isLocked: errand.isBusy || !app.isOnline) { edit(["op": "remove"]) }
                }
            }
        } else { SheetForm(title: "Address") { Section { FormNote("This address was removed.") } } }
    }

    private func edit(_ change: JSON) {
        errand.run {
            try await settings.edit(id, change)
            Haptics.done()
            dismiss()
        }
    }
}
