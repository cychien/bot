import BuckyKit
import SwiftUI

/// All there is to know of a key before the owner gives it, and what they can change once it works.
struct KeySheet: View {
    let id: String
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var values: [String: String] = [:]
    @State private var errand = Errand()

    var body: some View {
        if let info = settings.info, let connection = info.connection(id), let form = KeyForm(connection) {
            let title = info.line(for: connection).title
            SheetForm(title: title, action: action(connection, form), isBusy: errand.isBusy, isReady: form.isReady(values) && app.isOnline, isLong: true, onAct: { edit(form.grant(values)) }) {
                if let reason = connection.reason ?? form.reason { Section { Text(verbatim: reason).font(.subheadline) } header: { Text(connection.expansion == nil ? "Why the bot asked" : "Why the bot needs more access").textCase(nil) } }
                if form.needsReview { requests(form) }
                Section { KeyFields(form: form, connection: connection, values: $values, problem: errand.problem) } footer: {
                    VStack(alignment: .leading, spacing: 6) {
                        if connection.expansion != nil { FormNote("Its other keys stay in place.") } else if !form.isNew, form.fields.count > 1 { FormNote("Leave a saved key empty to keep it.") }
                        Label(form.promise, systemImage: "lock.shield").font(.footnote).foregroundStyle(Color.inkFaint)
                    }
                }
                let extras = KeyForm.extras(of: connection)
                if !extras.isEmpty {
                    Section {
                        ForEach(extras, id: \.key) { extra in
                            SettingsRow(title: extra.key, detail: extra.reason, lines: nil) {
                                DangerButton(title: "Remove", question: "Remove \(extra.key)?", hint: "Only this key is removed. The others keep working.", isLocked: isLocked) { edit(KeyForm.revoking(extra.key, of: connection)) }.buttonStyle(.borderless)
                            }
                        }
                    } header: { Text("Added later").textCase(nil) }
                }
                Section { removal(connection, form, title) }
            }
        } else { SheetForm(title: "Key") { Section { FormNote("This key was removed.") } } }
    }

    private var isLocked: Bool { errand.isBusy || !app.isOnline }

    private func action(_ connection: BotConnection, _ form: KeyForm) -> String {
        connection.expansion != nil ? "Allow access" : connection.pending == true ? "Connect" : form.fields.count > 1 && !form.isNew ? "Save changes" : "Replace key"
    }

    private func requests(_ form: KeyForm) -> some View {
        Section {
            ForEach(form.requests) { request in
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: "\(request.name) · \(request.method) \(request.path)").font(.subheadline.weight(.medium))
                    Text(verbatim: "Sends \(request.inputs.isEmpty ? "nothing" : request.inputs.joined(separator: ", "))").font(.footnote).foregroundStyle(Color.inkSoft)
                    Text(verbatim: "Returns \(request.outputs.joined(separator: ", "))").font(.footnote).foregroundStyle(Color.inkSoft)
                }
            }
        } header: { Text("\(form.sendsData ? "Can send data" : "Read only"), on \(form.host)").textCase(nil) } footer: {
            FormNote("Make sure this address belongs to the service before you enter a key. Your bot can repeat these requests.\(form.sendsData ? " POST requests may change data." : "")")
        }
    }

    @ViewBuilder private func removal(_ connection: BotConnection, _ form: KeyForm, _ title: String) -> some View {
        if connection.pending == true || connection.expansion != nil, let refusal = form.refusal { Button("Decline", role: .destructive) { edit(refusal) }.rowButton().foregroundStyle(isLocked ? Color.inkFaint : .bad).disabled(isLocked) } else {
            DangerButton(title: "Remove", question: "Remove \(title)?", hint: "This deletes the connection and all saved keys for this bot. The key itself works until you delete it where it was made.", isLocked: isLocked) { edit(["op": "remove"]) }
        }
    }

    private func edit(_ change: JSON) {
        errand.run {
            try await settings.edit(id, change)
            Haptics.done()
            dismiss()
        }
    }
}
