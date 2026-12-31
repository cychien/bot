import BuckyKit
import SwiftUI

/// The model a session runs on, and how hard it thinks.
struct ModelMenu: View {
    let bot: Bot
    let session: Session
    @Binding var isOpen: Bool
    @Environment(AppModel.self) private var app

    var body: some View {
        let catalogs = app.store.catalogs[bot.id] ?? [:]
        Button { isOpen = true } label: {
            HStack(spacing: 5) {
                #if os(macOS)
                if let harness = Harness(rawValue: session.harness) { harness.logo.resizable().scaledToFit().frame(width: 15, height: 15).padding(.trailing, 2).accessibilityLabel(harness.name) }
                #endif
                Text(Models.name(catalogs[session.harness] ?? [], session.model)).lineLimit(1)
                if let effort = session.effort { Text(Models.effortLabel(effort)).foregroundStyle(Color.inkFaint).lineLimit(1) }
                #if os(macOS)
                GlyphView(.down, size: 14).foregroundStyle(Color.inkFaint)
                #else
                Image(systemName: "chevron.up.chevron.down").imageScale(.small).foregroundStyle(Color.inkFaint)
                #endif
            }
            #if os(macOS)
            .font(.note).padding(.horizontal, 8).frame(minHeight: 32)
            #else
            .font(.detail).padding(.horizontal, 10).frame(minHeight: 36)
            #endif
            .foregroundStyle(Color.inkSoft).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .popover(isPresented: $isOpen) {
            ModelList(choices: Models.choices(catalogs, for: bot, session)) { choice, effort in
                app.use(choice.option.value, effort: effort, harness: choice.harness, in: session, of: bot)
                isOpen = false
            }
            .presentationCompactAdaptation(.popover)
        }
    }
}

private struct ModelList: View {
    let choices: [ModelChoice]
    let onPick: (ModelChoice, String?) -> Void

    var body: some View {
        ScrollView {
            VStack(spacing: 2) {
                if choices.isEmpty { Text("Send this bot a message to load its models.").foregroundStyle(Color.inkSoft).padding(24) }
                ForEach(choices) { choice in ModelRow(choice: choice) { onPick(choice, $0) } }
            }
            .padding(8)
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(width: 320).frame(maxHeight: 420)
        .fixedSize(horizontal: false, vertical: true)
    }
}

private struct ModelRow: View {
    let choice: ModelChoice
    let onPick: (String?) -> Void

    var body: some View {
        HStack(spacing: 8) {
            Button { onPick(choice.effort) } label: {
                HStack(spacing: 8) {
                    Text(choice.name).fontWeight(choice.isSelected ? .semibold : .regular).lineLimit(1)
                    if choice.isSelected { Image(systemName: "checkmark").font(.note.weight(.semibold)) }
                    Spacer(minLength: 0)
                }
                .frame(minHeight: 46).contentShape(.rect)
            }
            .buttonStyle(.plain)
            if let efforts = choice.option.efforts, !efforts.isEmpty {
                Menu {
                    Picker("Effort", selection: Binding { choice.effort } set: { onPick($0) }) {
                        Text("Auto").tag(String?.none)
                        ForEach(efforts, id: \.self) { Text(Models.effortLabel($0)).tag(String?.some($0)) }
                    }
                    .pickerStyle(.inline)
                } label: {
                    HStack(spacing: 4) {
                        Text(choice.effort.map(Models.effortLabel) ?? "Auto")
                        Image(systemName: "chevron.up.chevron.down").imageScale(.small)
                    }
                    .font(.detail).foregroundStyle(Color.inkFaint).frame(minHeight: 46).contentShape(.rect)
                }
                .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
                .accessibilityLabel("Effort of \(choice.name)")
            }
        }
        .padding(.horizontal, 14)
        .background(choice.isSelected ? Color.ink.opacity(0.06) : .clear, in: .rect(cornerRadius: 14, style: .continuous))
    }
}
