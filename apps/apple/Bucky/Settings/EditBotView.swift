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
    @State private var seed: String
    @State private var problem: String?
    #if os(macOS)
    @State private var harness: Harness
    @State private var hours: Double?
    #endif

    init(bot: Bot, settings: BotSettings) {
        (self.bot, self.settings) = (bot, settings)
        let profile = settings.info?.profile
        _draft = State(initialValue: BotDraft(name: profile?.text("name") ?? bot.name, specialty: profile?.text("specialty") ?? "", role: profile?.text("job") ?? "", picture: bot.avatar))
        _seed = State(initialValue: bot.seed)
        #if os(macOS)
        _harness = State(initialValue: Harness(rawValue: bot.harness) ?? .claude)
        #endif
    }

    var body: some View {
        SheetForm(title: "Edit bot", action: "Save", isBusy: settings.isBusy, isReady: draft.isComplete && app.isOnline, isWritten: true, onAct: save) {
            BotFields(draft: $draft, seed: seed, problem: problem) { seed = BotLook.draw(besides: app.store.bots.map(\.seed) + [seed]) }
            #if os(macOS)
            Section {
                AgentBox(harness: Binding { harness } set: { if let new = $0 { harness = new } }).bareOnMac()
            } header: { Text("Default AI agent") } footer: { FormNote("New sessions start with this agent.") }
            Section {
                ChoiceBox(title: "Works alone for", shown: Self.words(alone), selection: Binding { alone } set: { hours = $0 }) { ForEach(BotLimits.aloneHours, id: \.self) { Text(Self.words($0)).tag($0) } }.bareOnMac()
            } header: { Text("Works alone for") } footer: { FormNote(alone == 0 ? "With nobody here, it goes on until it is done." : "With nobody here, it then pauses and asks you before it goes on.") }
            #endif
        }
    }

    #if os(macOS)
    private var alone: Double { hours ?? bot.aloneHours ?? (app.account.plan.map { $0.includedSeconds == nil } == true ? 0 : BotLimits.aloneByDefault) }
    private static func words(_ hours: Double) -> String { hours == 0 ? "As long as it takes" : "Up to \(Int(hours)) compute hours" }
    #endif

    private func save() {
        Task {
            var body = settings.info?.profile?.body ?? [:]
            (body["name"], body["job"], body["specialty"]) = (.string(draft.name.trimmed), .string(draft.role.trimmed), .string(draft.specialty.trimmed))
            if body != settings.info?.profile?.body {
                problem = await settings.apply(.put(BotItem(kind: .profile, key: "", body: body)))
                guard problem == nil else { return }
            }
            if draft.picture != bot.avatar { app.send(.avatar(bot: bot.id, image: draft.picture)) }
            if seed != bot.seed { app.send(.look(bot: bot.id, seed: seed)) }
            #if os(macOS)
            if harness.rawValue != bot.harness { app.send(.harness(bot: bot.id, harness: harness.rawValue)) }
            if let hours, hours != bot.aloneHours { app.send(.alone(bot: bot.id, hours: Int(hours))) }
            #endif
            Haptics.done()
            dismiss()
        }
    }
}

#if os(macOS)
/// What a bot thinks with, of the agents the owner connected.
struct AgentBox: View {
    @Binding var harness: Harness?
    @Environment(AppModel.self) private var app

    var body: some View {
        ChoiceBox(title: "Default AI agent", shown: harness?.name ?? "Checking…", logo: harness?.logo, selection: $harness) {
            ForEach(Harness.allCases) { agent in Text(verbatim: agent.name).tag(Optional(agent)).selectionDisabled(agent != harness && app.account.logins?.connection(of: agent) != .connected) }
        }
    }
}
#endif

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
    /// Draws another look at random.
    let onDraw: () -> Void

    var body: some View {
        #if os(macOS)
        Section {
            HStack(alignment: .bottom, spacing: 14) {
                PictureField(picture: $draft.picture, seed: seed, onDraw: onDraw)
                FieldBox(title: "Name") { FocusBox { TextField("Name", text: $draft.name.limited(to: BotLimits.name), prompt: .hint("Inbox assistant")).accessibilityLabel("Name") } }
            }
            .bareOnMac()
        } footer: { if let problem { FormNote(problem: problem) } }
        #else
        Section { PictureField(picture: $draft.picture, seed: seed, onDraw: onDraw) }.bareSection()
        Section { TextField("Name", text: $draft.name.limited(to: BotLimits.name), prompt: .hint("Inbox assistant")).accessibilityLabel("Name") } header: { Text("Name").textCase(nil) } footer: { if let problem { FormNote(problem: problem) } }
        #endif
        Section {
            TextField("Specialty", text: $draft.specialty.limited(to: BotLimits.specialty), prompt: .hint("Inbox triage and reply drafts"), axis: .vertical).lineLimit(1...4).accessibilityLabel("Specialty")
        } header: { Text("Specialty").textCase(nil) } footer: { FormNote("Shown in @mentions and shared with your other bots. Your role instructions stay private.") }
        Section {
            TextField("Role", text: $draft.role.limited(to: BotLimits.role), prompt: .hint("Sort my inbox and draft short, friendly replies. Ask before sending anything."), axis: .vertical).lineLimit(5...14).accessibilityLabel("Role")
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
    let onDraw: () -> Void
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var isCalm
    @State private var draws = 0
    @State private var isPicking = false
    @State private var item: PhotosPickerItem?
    @State private var image: Image?
    @State private var problem: String?

    #if os(macOS)
    private static let size: CGFloat = 56
    @State private var isOver = false
    #else
    private static let size: CGFloat = 92
    private let isOver = false
    #endif
    private var isDrawn: Bool { picture == nil }

    var body: some View {
        layout
            #if os(macOS)
            .alert("Bucky", isPresented: Binding { problem != nil } set: { if !$0 { problem = nil } }) {} message: { Text(problem ?? "") }
            #endif
            .onChange(of: seed) { draws += 1 }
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
        face.overlay(alignment: .bottomTrailing) { pictureMenu }
        #else
        VStack(spacing: 12) {
            face
            buttons
            if let problem { FormNote(problem: problem) }
        }
        .frame(maxWidth: .infinity)
        #endif
    }

    #if os(macOS)
    private var pictureMenu: some View {
        Menu {
            Button(picture == nil ? "Add a Picture…" : "Change Picture…", action: pick)
            if picture != nil { Button("Remove Picture") { picture = nil } }
        } label: { GlyphView(.camera, size: 13).foregroundStyle(Color.inkSoft).frame(width: 24, height: 24).background(Color.tile, in: .circle).overlay { Circle().strokeBorder(Color.edge) } }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize().offset(x: 6, y: 6).accessibilityLabel("Picture").help("Picture")
    }
    #endif

    private var face: some View {
        Group {
            if picture != nil, let image { image.resizable().scaledToFill().frame(width: Self.size, height: Self.size).clipShape(.rect(cornerRadius: Self.size * 0.26, style: .continuous)) } else {
                StoneView(seed: seed, life: .awake, news: draws, hasEyes: !(isOver && isDrawn)).frame(width: Self.size, height: Self.size)
                    .keyframeAnimator(initialValue: Settling(), trigger: isCalm ? 0 : draws) { view, pose in
                        view.scaleEffect(pose.scale, anchor: .bottom).rotationEffect(.degrees(pose.angle))
                    } keyframes: { _ in
                        KeyframeTrack(\.scale) {
                            MoveKeyframe(0.9)
                            CubicKeyframe(1.02, duration: 0.18)
                            CubicKeyframe(1, duration: 0.12)
                        }
                        KeyframeTrack(\.angle) {
                            MoveKeyframe(-5)
                            CubicKeyframe(1, duration: 0.18)
                            CubicKeyframe(0, duration: 0.12)
                        }
                    }
            }
        }
        #if os(macOS)
        .brightness(isOver && isDrawn ? -0.18 : 0)
        .overlay { if isOver, isDrawn { GlyphView(.shuffle, size: 20).foregroundStyle(.white).shadow(color: .black.opacity(0.35), radius: 1) } }
        .onHover { isOver = $0 }
        .contentShape(.rect)
        .onTapGesture { if isDrawn { onDraw() } else { pick() } }
        .accessibilityElement()
        .accessibilityLabel(isDrawn ? "Shuffle" : "Picture")
        .accessibilityAddTraits(.isButton)
        .help(isDrawn ? "Shuffle" : "")
        #else
        .contentShape(.rect)
        .onTapGesture(perform: pick)
        .accessibilityHidden(true)
        #endif
    }

    #if os(iOS)
    private var buttons: some View {
        HStack(spacing: 8) {
            if picture != nil { Button("Remove") { picture = nil }.buttonStyle(.cardSecondary) } else {
                Button {
                    Haptics.tap()
                    onDraw()
                } label: { Image("Glyphs/shuffle").resizable().frame(width: 18, height: 18) }.buttonStyle(.cardSecondary).accessibilityLabel("Shuffle")
            }
            Button(picture == nil ? "Add a picture" : "Change picture", action: pick).buttonStyle(.cardSecondary)
        }
    }
    #endif

    private struct Settling {
        var scale = 1.0
        var angle = 0.0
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
