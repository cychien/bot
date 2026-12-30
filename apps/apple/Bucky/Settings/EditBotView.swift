import BuckyKit
import PhotosUI
import SwiftUI

/// Who a bot is: its picture, its name and what it was told to be.
struct EditBotView: View {
    let bot: Bot
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var draft: BotDraft
    @State private var problem: String?

    init(bot: Bot, settings: BotSettings) {
        (self.bot, self.settings) = (bot, settings)
        let profile = settings.info?.profile
        _draft = State(initialValue: BotDraft(name: profile?.text("name") ?? bot.name, specialty: profile?.text("specialty") ?? "", role: profile?.text("job") ?? "", picture: bot.avatar))
    }

    var body: some View {
        SheetForm(title: "Edit bot", action: "Save", isBusy: settings.isBusy, isReady: draft.isComplete && app.isOnline, isWritten: true, onAct: save) {
            BotFields(draft: $draft, seed: bot.avatarSeed, problem: problem)
        }
    }

    private func save() {
        Task {
            var body = settings.info?.profile?.body ?? [:]
            (body["name"], body["job"], body["specialty"]) = (.string(draft.name.trimmed), .string(draft.role.trimmed), .string(draft.specialty.trimmed))
            if body != settings.info?.profile?.body {
                problem = await settings.apply(.put(BotItem(kind: .profile, key: "", body: body)))
                guard problem == nil else { return }
            }
            if draft.picture != bot.avatar { app.send(.avatar(bot: bot.id, image: draft.picture)) }
            Haptics.done()
            dismiss()
        }
    }
}

struct BotDraft: Hashable {
    var name = ""
    var specialty = ""
    var role = ""
    /// A data URL, or where the server keeps the one it has.
    var picture: String?

    var isComplete: Bool { !name.trimmed.isEmpty }
}

struct BotFields: View {
    @Binding var draft: BotDraft
    let seed: String
    let problem: String?

    var body: some View {
        Section { PictureField(picture: $draft.picture, seed: seed) }.listRowBackground(Color.clear).listRowInsets(.init())
        Section { TextField("Name", text: $draft.name.limited(to: BotLimits.name), prompt: .hint("Inbox assistant")) } header: { Text("Name").textCase(nil) } footer: { if let problem { FormNote(problem: problem) } }
        Section {
            TextField("Specialty", text: $draft.specialty.limited(to: BotLimits.specialty), prompt: .hint("Inbox triage and reply drafts"), axis: .vertical).lineLimit(1...4)
        } header: { Text("Specialty").textCase(nil) } footer: { FormNote("Shown in @mentions and shared with your other bots. Your role instructions stay private.") }
        Section {
            TextField("Role", text: $draft.role.limited(to: BotLimits.role), prompt: .hint("Sort my inbox and draft short, friendly replies. Ask before sending anything."), axis: .vertical).lineLimit(5...14)
        } header: { Text("Role").textCase(nil) } footer: { FormNote("Describe the bot’s work, tone, and rules.") }
    }
}

extension Binding where Value == String {
    /// As much as the server takes, counted as it counts.
    func limited(to most: Int) -> Self {
        Binding { wrappedValue } set: { wrappedValue = $0.utf16.count <= most ? $0 : String(decoding: $0.utf16.prefix(most), as: UTF16.self) }
    }
}

/// The bot's face, which the owner can swap for a picture.
private struct PictureField: View {
    @Binding var picture: String?
    let seed: String
    @Environment(AppModel.self) private var app
    @State private var isPicking = false
    @State private var item: PhotosPickerItem?
    @State private var image: Image?
    @State private var problem: String?

    #if os(macOS)
    private static let size: CGFloat = 56
    #else
    private static let size: CGFloat = 92
    #endif

    var body: some View {
        layout
            .task(id: picture) { image = await picture.asyncMap { await app.pictures.image($0) } ?? nil }
            #if os(macOS)
            // The panel for files also leads to the photo library.
            .fileImporter(isPresented: $isPicking, allowedContentTypes: [.image]) { if case .success(let file) = $0 { take(file) } }
            .dropDestination(for: URL.self) { files, _ in
                files.first.map(take)
                return !files.isEmpty
            }
            #else
            .photosPicker(isPresented: $isPicking, selection: $item, matching: .images)
            .onChange(of: item) { _, picked in
                guard let picked else { return }
                item = nil
                take { try await picked.loadTransferable(type: Data.self) }
            }
            #endif
    }

    @ViewBuilder private var layout: some View {
        #if os(macOS)
        HStack(spacing: 16) {
            face
            if let problem { FormNote(problem: problem) }
            Spacer(minLength: 0)
            buttons
        }
        #else
        VStack(spacing: 12) {
            face
            buttons
            if let problem { FormNote(problem: problem) }
        }
        .frame(maxWidth: .infinity)
        #endif
    }

    private var face: some View {
        Group {
            if picture != nil, let image { image.resizable().scaledToFill().frame(width: Self.size, height: Self.size).clipShape(.rect(cornerRadius: Self.size * 0.26, style: .continuous)) } else {
                StoneView(seed: seed, life: .awake).frame(width: Self.size, height: Self.size)
            }
        }
        .contentShape(.rect)
        .onTapGesture(perform: pick)
        .accessibilityHidden(true)
    }

    private var buttons: some View {
        HStack(spacing: 8) {
            if picture != nil { Button("Remove") { picture = nil }.buttonStyle(.cardSecondary) }
            Button(picture == nil ? "Add a picture" : "Change picture", action: pick).buttonStyle(.cardSecondary)
        }
    }

    private func pick() {
        Keyboard.hide()
        isPicking = true
    }

    #if os(macOS)
    private func take(_ file: URL) {
        take {
            let isScoped = file.startAccessingSecurityScopedResource()
            defer { if isScoped { file.stopAccessingSecurityScopedResource() } }
            return try Data(contentsOf: file)
        }
    }
    #endif

    private func take(_ load: @escaping @Sendable () async throws -> Data?) {
        problem = nil
        Task {
            do {
                guard let data = try await load() else { throw APIError("Could not read this image.") }
                picture = try await Task.detached { try BotPicture.dataURL(from: data) }.value
            } catch { problem = error.localizedDescription }
        }
    }
}
