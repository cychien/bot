import BuckyKit
import SwiftUI

/// What the owner does at a service with an address of the bot. The card closes by itself once something comes from there.
struct AddressSetup: View {
    let connection: BotConnection
    let settings: BotSettings
    let onDismiss: () -> Void
    @Environment(AppModel.self) private var app
    @State private var errand = Errand()

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let steps = connection.steps { RichTextView(text: steps).font(.subheadline) }
            if let address = connection.address { AddressField(address: address) }
            if let problem = errand.problem { FormNote(problem: problem) }
            FlowRow {
                Button("I added it") { edit(["op": "connect"]) }.buttonStyle(.cardPrimary)
                Button("Not now") { connection.heardAt == nil ? edit(["op": "remove"]) : onDismiss() }.buttonStyle(.cardSecondary)
            }
            .disabled(errand.isBusy || !app.isOnline)
            FormNote("This also connects by itself when something first arrives. Anyone who has the address can send to your bot, so share it with care.")
        }
    }

    private func edit(_ change: JSON) { errand.run { try await settings.edit(connection.id, change) } }
}

struct AddressField: View {
    let address: String
    @State private var isCopied = false

    var body: some View {
        HStack(spacing: 4) {
            Text(address).font(.subheadline).lineLimit(2).truncationMode(.middle).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
            Button(isCopied ? "Copied" : "Copy address", systemImage: isCopied ? "checkmark" : "doc.on.doc") {
                Clipboard.copy(address)
                isCopied = true
            }
            .contentTransition(.symbolEffect(.replace)).frame(width: 36, height: 36).contentShape(.rect)
            ShareLink(item: address).frame(width: 36, height: 36).contentShape(.rect)
        }
        .labelStyle(.iconOnly).buttonStyle(.plain).foregroundStyle(Color.ink)
        .padding(.leading, 14).padding(.trailing, 6).padding(.vertical, 6)
        .background(Color.subtle, in: .rect(cornerRadius: 12, style: .continuous))
        .task(id: isCopied) {
            guard isCopied else { return }
            try? await Task.sleep(for: .seconds(1.6))
            isCopied = false
        }
    }
}
