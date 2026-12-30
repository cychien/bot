import BuckyKit
import SwiftUI

/// A key goes from these fields to the server's vault, and never into the chat.
struct KeyFormView: View {
    let form: KeyForm
    let connection: BotConnection
    let settings: BotSettings
    /// Says no where that changes nothing at the server.
    let onDismiss: () -> Void
    @Environment(AppModel.self) private var app
    @State private var values: [String: String] = [:]
    @State private var isRefusing = false
    @State private var errand = Errand()
    @State private var isReviewing = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if form.needsReview {
                Button("Review") { Keyboard.hide(); isReviewing = true }.buttonStyle(.cardPrimary)
            } else {
                KeyFields(form: form, connection: connection, values: $values, problem: errand.problem)
                FlowRow {
                    Button { save() } label: { BusyLabel(text: "Save securely", isBusy: errand.isBusy && !isRefusing) }.buttonStyle(.cardPrimary).disabled(!form.isReady(values) || isLocked)
                    Button { refuse() } label: { BusyLabel(text: "Not now", isBusy: errand.isBusy && isRefusing) }.buttonStyle(.cardSecondary).disabled(isLocked)
                }
            }
            Label(form.promise, systemImage: "lock.shield").font(.footnote).foregroundStyle(Color.inkFaint)
        }
        .sheet(isPresented: $isReviewing) { KeySheet(id: connection.id, settings: settings).environment(\.isInCard, false) }
    }

    private var isLocked: Bool { errand.isBusy || !app.isOnline }

    private func save() {
        isRefusing = false
        errand.run {
            try await settings.edit(connection.id, form.grant(values))
            values = [:]
            Haptics.done()
        }
    }

    private func refuse() {
        guard let refusal = form.refusal else { return onDismiss() }
        isRefusing = true
        errand.run { try await settings.edit(connection.id, refusal) }
    }
}

struct KeyFields: View {
    let form: KeyForm
    let connection: BotConnection
    @Binding var values: [String: String]
    let problem: String?

    var body: some View {
        if let steps = connection.steps { RichTextView(text: steps).font(.subheadline) }
        ForEach(form.fields) { field in SecretField(label: field.label, hint: form.isNew ? "Paste it here" : "Saved", value: Binding { values[field.key] ?? "" } set: { values[field.key] = $0 }) }
        FormNote(styled: form.scope)
        if let problem { FormNote(problem: problem) }
    }
}

struct BusyLabel: View {
    let text: String
    let isBusy: Bool
    var color = Color.ownInk

    var body: some View {
        ZStack {
            Text(text).opacity(isBusy ? 0 : 1)
            if isBusy { Spinner(color: .inkFaint).frame(width: 16, height: 16) }
        }
    }
}
