import BuckyKit
import SwiftUI

/// What a bot keeps in mind across all of its chats.
struct MemoryView: View {
    let bot: Bot
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @State private var opened: BotItem?

    var body: some View {
        SettingsForm {
            if let problem = settings.problem { Section { FormNote(problem: problem) } }
            let memories = settings.info?.memories ?? []
            Section {
                if memories.isEmpty { ExampleRow(words: "Remember that I like short answers.") { app.suggest($0, to: bot) } }
                ForEach(memories) { memory in
                    Button { opened = memory } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: memory.text("title")).font(.body.weight(.medium))
                            Text(verbatim: memory.text("text")).font(.subheadline).foregroundStyle(Color.inkSoft).lineLimit(3)
                        }
                        .foregroundStyle(Color.ink).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
            } footer: { if !memories.isEmpty { FormNote("Only this bot uses these memories, across all its chats and agents.") } }
        }
        .navigationTitle("Memory").toolbarTitleDisplayMode(.inline)
        .sheet(item: $opened) { EditMemoryView(memory: $0, settings: settings) }
    }
}

private struct EditMemoryView: View {
    let memory: BotItem
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var title: String
    @State private var text: String
    @State private var problem: String?

    init(memory: BotItem, settings: BotSettings) {
        (self.memory, self.settings) = (memory, settings)
        _title = State(initialValue: memory.text("title"))
        _text = State(initialValue: memory.text("text"))
    }

    private var hasMoved: Bool { settings.info?.items.first { $0.id == memory.id }?.body != memory.body }
    private var isChanged: Bool { title.trimmed != memory.text("title") || text.trimmed != memory.text("text") }

    var body: some View {
        SheetForm(title: "Memory", action: "Save", isBusy: settings.isBusy, isReady: app.isOnline && isChanged && !hasMoved && !title.trimmed.isEmpty && !text.trimmed.isEmpty, isWritten: true, onAct: save) {
            Section { TextField("Title", text: $title.limited(to: BotLimits.memoryTitle)) } header: { Text("Title").textCase(nil) }
            Section { TextField("Memory", text: $text.limited(to: BotLimits.memoryText), axis: .vertical).lineLimit(5...14) } header: { Text("Memory").textCase(nil) } footer: {
                if hasMoved, !settings.isBusy { FormNote(problem: "This memory changed. Close this window to see the latest version.") } else if let problem { FormNote(problem: problem) }
            }
            Section {
                DangerButton(title: "Delete memory", question: "Delete memory?", hint: "This bot will stop using “\(memory.text("title"))” as a saved memory. Past messages will stay in the chat.", answer: "Delete", isLocked: settings.isBusy || !app.isOnline) { apply(.remove(.memory, key: memory.key)) }
            }
        }
    }

    private func save() {
        var changed = memory
        (changed.body["title"], changed.body["text"]) = (.string(title.trimmed), .string(text.trimmed))
        apply(.put(changed))
    }

    private func apply(_ edit: BotEdit) {
        Task {
            problem = await settings.apply(edit)
            if problem == nil { Haptics.done(); dismiss() }
        }
    }
}
