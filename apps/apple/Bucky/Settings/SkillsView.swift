import BuckyKit
import SwiftUI
import UniformTypeIdentifiers

/// What a bot, or every bot, knows how to do.
struct SkillsView: View {
    let settings: BotSettings
    /// Nil for the skills that every bot shares.
    var bot: Bot?
    #if os(iOS)
    @State private var opened: SkillSections.Opened?
    @State private var isImporting = false
    #endif

    var body: some View {
        #if os(macOS)
        SettingsForm { SkillSections(settings: settings, bot: bot) }
        #else
        SettingsForm { SkillSections(settings: settings, bot: bot, opened: $opened, isImporting: $isImporting) }
            .navigationTitle(bot == nil ? "Skills" : "Skills and abilities").toolbarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .primaryAction) { NewSkillMenu(settings: settings, opened: $opened, isImporting: $isImporting) } }
        #endif
    }
}

private struct NewSkillMenu: View {
    let settings: BotSettings
    @Binding var opened: SkillSections.Opened?
    @Binding var isImporting: Bool
    @Environment(AppModel.self) private var app

    var body: some View {
        Menu {
            Button("New skill", systemImage: "square.and.pencil") { opened = .new(nil) }
            Button("Import a folder or files", systemImage: "folder") { isImporting = true }
        } label: {
            #if os(macOS)
            GlyphView(.add, size: 15)
            #else
            Label("New skill", systemImage: "plus")
            #endif
        }
        #if os(macOS)
        .menuStyle(.button).buttonStyle(.glyph).menuIndicator(.hidden).accessibilityLabel("New skill").help("New skill")
        #endif
        .disabled(settings.info == nil || !app.isOnline)
    }
}

struct SkillSections: View {
    enum Opened: Hashable, Identifiable { case new(SkillFiles?), ability(String); var id: Self { self } }

    let settings: BotSettings
    var bot: Bot?
    @Environment(AppModel.self) private var app
    #if os(macOS)
    @State private var opened: Opened?
    @State private var isImporting = false
    #else
    @Binding var opened: Opened?
    @Binding var isImporting: Bool
    #endif
    @State private var problem: String?

    var body: some View {
        let info = settings.info
        if let problem = problem ?? settings.problem { Section { FormNote(problem: problem).bareOnMac() } }
        if bot != nil, let abilities = info?.abilities, !abilities.isEmpty {
            Section { ForEach(abilities) { row($0) } } header: { Text("Abilities").textCase(nil) } footer: { FormNote("Whole areas of work, such as coding, with the connections they need.") }
        }
        Section {
            let skills = info?.items(.skill) ?? []
            if skills.isEmpty, brought.isEmpty { if let bot { ExampleRow(words: "Make a skill for how we write release notes.") { app.suggest($0, to: bot) } } else { FormNote("No skills shared yet.") } }
            ForEach(skills) { skill in
                HStack(spacing: 8) {
                    PageLink { SkillView(skill: skill, settings: settings) } label: { SettingsRow(mark: RowMark("sparkle"), title: skill.key, detail: skill.isEnabled ? skill.text("description") : "Paused") }
                    Toggle(skill.key, isOn: Binding { skill.isEnabled } set: { set(skill, $0) }).labelsHidden().disabled(settings.isBusy || !app.isOnline)
                }
            }
            ForEach(brought, id: \.name) { SettingsRow(mark: RowMark("sparkle"), title: $0.name, detail: $0.origin) }
        } header: { header }
            .fileImporter(isPresented: $isImporting, allowedContentTypes: [.folder, .text, .sourceCode, .json, .yaml], allowsMultipleSelection: true) { read($0) }
            .sheet(item: $opened) { opened in
                switch opened {
                case .new(let files): NewSkillView(imported: files, settings: settings)
                case .ability(let id): if let bot { AbilityView(id: id, bot: bot, settings: settings) }
                }
            }
    }

    @ViewBuilder private var header: some View {
        #if os(macOS)
        HStack {
            Text("Skills")
            Spacer(minLength: 0)
            NewSkillMenu(settings: settings, opened: $opened, isImporting: $isImporting)
        }
        #else
        if bot != nil { Text("Skills").textCase(nil) }
        #endif
    }

    /// The skills that came with its abilities.
    private var brought: [(name: String, origin: String)] {
        settings.info?.abilities.filter { $0.installed != nil }.flatMap { ability in
            (ability.uses ?? []).map { use in (use.use.replacing(/^\.\/skills\//, with: ""), "From \(ability.name)\(use.invoke == "manual" ? ", started by you" : use.invoke == "auto" ? ", used when it fits" : "")") }
        } ?? []
    }

    @ViewBuilder private func row(_ ability: BotAbility) -> some View {
        if let item = settings.info?.items.first(where: { $0.kind == .ability && $0.key == ability.id }) {
            SwitchRow(mark: RowMark("chevron.left.forwardslash.chevron.right"), title: ability.name, detail: item.isEnabled ? ability.nextWords ?? ability.summary : "Paused", isOn: item.isEnabled, isLocked: settings.isBusy || !app.isOnline) { opened = .ability(ability.id) } set: { set(item, $0) }
        } else {
            OpensRow(mark: RowMark("chevron.left.forwardslash.chevron.right"), title: ability.name, detail: ability.summary, action: "Install") {
                Task {
                    problem = await settings.apply(.put(ability.item()))
                    if problem == nil { opened = .ability(ability.id) }
                }
            }
            .disabled(settings.isBusy || !app.isOnline)
        }
    }

    private func set(_ item: BotItem, _ isOn: Bool) {
        var changed = item
        changed.body["enabled"] = .bool(isOn)
        Task { problem = await settings.apply(.put(changed)) }
    }

    private func read(_ picked: Result<[URL], any Error>) {
        guard case .success(let urls) = picked, !urls.isEmpty else { return }
        do {
            problem = nil
            opened = .new(try SkillFiles(reading: urls))
        } catch { problem = error.localizedDescription }
    }
}

extension BotItem {
    var isEnabled: Bool { body["enabled"]?.bool ?? true }
}

/// A skill from the owner's own words, or from files that they have.
private struct NewSkillView: View {
    let imported: SkillFiles?
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var description = ""
    @State private var instructions = ""
    @State private var problem: String?

    init(imported: SkillFiles?, settings: BotSettings) {
        (self.imported, self.settings) = (imported, settings)
        _name = State(initialValue: imported?.name ?? "")
    }

    private var isTaken: Bool { settings.info?.items(.skill).contains { $0.key == name } == true }
    private var isReady: Bool { !name.isEmpty && !isTaken && (imported != nil || !description.trimmed.isEmpty && !instructions.trimmed.isEmpty) }

    var body: some View {
        SheetForm(title: imported == nil ? "New skill" : "Import skill", action: imported == nil ? "Save" : "Import", isBusy: settings.isBusy, isReady: isReady && app.isOnline, isWritten: true, onAct: save) {
            Section {
                TextField("Name", text: Binding { name } set: { name = String($0.lowercased().replacing(" ", with: "-").trimmingPrefix("-")) }, prompt: .hint("weekly-report")).autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
            } header: { Text("Name").textCase(nil) } footer: {
                if isTaken { FormNote(problem: "A skill with this name already exists. Choose another name.") } else if let problem { FormNote(problem: problem) }
            }
            if let imported {
                Section { ForEach(imported.paths, id: \.self) { Text(verbatim: $0).font(.detail) } } header: { Text("Files").textCase(nil) } footer: { FormNote("Only import skills from sources you trust.") }
            } else {
                Section { TextField("When to use it", text: $description, prompt: .hint("When I ask for the weekly report"), axis: .vertical).lineLimit(1...4) } header: { Text("When to use it").textCase(nil) }
                Section { TextField("What to do", text: $instructions, prompt: .hint("Collect the numbers from the sales sheet, compare them with last week, and write five short lines."), axis: .vertical).lineLimit(6...16) } header: { Text("What to do").textCase(nil) }
            }
        }
    }

    private func save() {
        guard SkillFiles.isName(name) else { return problem = SkillFiles.namePattern }
        let files = imported ?? SkillFiles(name: name, description: description.trimmed, instructions: instructions.trimmed)
        problem = files.problem
        guard problem == nil else { return }
        Task {
            problem = await settings.apply(.put(files.item(key: name)))
            if problem == nil { Haptics.done(); dismiss() }
        }
    }
}

/// A skill's files, each open to a change.
private struct SkillView: View {
    let skill: BotItem
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var files: SkillFiles
    @State private var problem: String?

    init(skill: BotItem, settings: BotSettings) {
        (self.skill, self.settings) = (skill, settings)
        _files = State(initialValue: SkillFiles(skill))
    }

    private var current: BotItem? { settings.info?.items.first { $0.id == skill.id } }
    private var hasMoved: Bool { current.map { SkillFiles($0) != SkillFiles(skill) } ?? true }

    var body: some View {
        SettingsForm {
            if hasMoved, !settings.isBusy { Section { FormNote(problem: "This skill changed elsewhere. Copy any edits you want to keep, then reopen the skill.") } } else if let problem { Section { FormNote(problem: problem) } }
            #if os(macOS)
            Section { SkillEditor(files: $files).bareOnMac() }
            #else
            Section {
                TextField(SkillFiles.manifest, text: $files[SkillFiles.manifest], axis: .vertical).font(.code).lineLimit(8...).autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
            } header: { Text(verbatim: SkillFiles.manifest).textCase(nil) }
            let others = files.paths.dropFirst()
            if !others.isEmpty {
                Section { ForEach(others, id: \.self) { path in NavigationLink { SkillFileView(path: path, text: $files[path]) } label: { SettingsRow(mark: RowMark("doc"), title: path) } } } header: { Text("Files").textCase(nil) }
            }
            #endif
            Section {
                DangerButton(title: "Remove skill", question: "Remove skill?", hint: "This removes \(skill.key) and all its files.", isLocked: settings.isBusy || !app.isOnline) { apply(.remove(.skill, key: skill.key)) }
            }
        }
        .subpage(skill.key, width: 880, save: PageSave(isReady: app.isOnline && files != SkillFiles(skill) && !hasMoved, isBusy: settings.isBusy, act: save))
    }

    private func save() {
        problem = files.problem
        guard problem == nil else { return }
        apply(.put(files.item(key: skill.key, keeping: current)))
    }

    private func apply(_ edit: BotEdit) {
        Task {
            problem = await settings.apply(edit)
            if problem == nil { Haptics.done(); dismiss() }
        }
    }
}

#if os(macOS)
/// The files of a skill beside the one that is open.
private struct SkillEditor: View {
    @Binding var files: SkillFiles
    @State private var path = SkillFiles.manifest

    var body: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 0) {
                Text("Files").font(.note.weight(.medium)).padding(.horizontal, 14).frame(height: 40)
                Color.edge.frame(height: 1)
                ScrollView {
                    VStack(spacing: 2) { ForEach(files.paths, id: \.self) { row($0) } }.padding(6)
                }
            }
            .frame(width: 210).background(Color.canvas)
            Color.edge.frame(width: 1)
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: path).font(.note.weight(.medium)).lineLimit(1).truncationMode(.middle).padding(.horizontal, 16).frame(height: 40)
                Color.edge.frame(height: 1)
                TextEditor(text: $files[path]).id(path).font(path.hasSuffix(".md") ? .detail : .code).lineSpacing(5).autocorrectionDisabled().scrollContentBackground(.hidden)
                    .padding(.leading, 11).padding(.vertical, 12).accessibilityLabel(path)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(height: 460)
        .clipShape(.rect(cornerRadius: 12, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.edge).allowsHitTesting(false) }
    }

    private func row(_ file: String) -> some View {
        Button { path = file } label: {
            HStack(spacing: 8) {
                GlyphView(file.hasSuffix(".md") ? .document : .file, size: 15).foregroundStyle(Color.inkFaint)
                Text(verbatim: file).font(.note).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 8).frame(height: 32).background { ChosenTile(isOn: file == path) }.contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityAddTraits(file == path ? .isSelected : [])
    }
}
#else
private struct SkillFileView: View {
    let path: String
    @Binding var text: String

    var body: some View {
        SettingsForm {
            Section {
                TextField(path, text: $text, axis: .vertical).font(.code).lineLimit(12...).autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
            }
        }
        .navigationTitle(path.split(separator: "/").last.map(String.init) ?? path).toolbarTitleDisplayMode(.inline)
    }
}
#endif
