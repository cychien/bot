import BuckyKit
import SwiftUI

/// The composer and what stands right above it.
struct ComposerBar: View {
    let host: ChatHost
    let bot: Bot
    let session: Session
    /// Whether anything stands above the composer itself.
    @Binding var hasLines: Bool
    let onSend: () -> Void
    /// The work takes long enough to walk away from.
    @State private var isLong = false
    private static let long = 12.0
    private nonisolated static let space = "composer bar"

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if session.view == .returning { StatusLine(symbol: "arrow.uturn.backward", text: "Bringing what was said in the terminal into the chat…") }
            if isLong { NotifyOffer() }
            if let waits = session.waits, !waits.isEmpty { WaitLine(waits: waits, bot: bot) }
            if let worktree = bot.worktrees?.first(where: { $0.tab == session.id }) { WorktreeLine(worktree: worktree, bot: bot) }
            Composer(draft: host.app.draft(for: session.id), host: host, bot: bot, session: session, onSend: onSend)
                .onGeometryChange(for: Bool.self) { $0.frame(in: .named(Self.space)).minY > 1 } action: { hasLines = $0 }
        }
        .coordinateSpace(.named(Self.space))
        .frame(maxWidth: 760)
        .padding(.horizontal, 12).padding(.top, 6).padding(.bottom, 8)
        .frame(maxWidth: .infinity)
        .task(id: host.conversation.standing.since) {
            withAnimation(.snappy(duration: 0.25)) { isLong = false }
            guard let since = host.conversation.standing.since else { return }
            try? await Task.sleep(for: .seconds(Self.long - Date.now.timeIntervalSince(since)))
            if !Task.isCancelled { withAnimation(.snappy(duration: 0.25)) { isLong = true } }
        }
    }
}

private struct StatusLine: View {
    let symbol: String
    let text: String

    var body: some View {
        Label(text, systemImage: symbol).font(.note).foregroundStyle(Color.inkFaint).lineLimit(1).padding(.horizontal, 10)
    }
}

private struct WaitLine: View {
    let waits: [Session.Wait]
    let bot: Bot
    @State private var opened: Session.Wait?

    var body: some View {
        ForEach(waits) { wait in
            Button { opened = wait } label: {
                StatusLine(symbol: "hourglass", text: "Waiting: \(wait.title) · until \(Moments.momentWithin(wait.until))")
            }
            .buttonStyle(.plain)
        }
        .sheet(item: $opened) { AutomationView(bot: bot, key: $0.id) }
    }
}

private struct WorktreeLine: View {
    let worktree: Worktree
    let bot: Bot

    var body: some View {
        let changes = worktree.changes == 0 ? "" : " · \(worktree.changes) \(worktree.changes == 1 ? "change" : "changes")"
        HStack(spacing: 12) {
            StatusLine(symbol: "arrow.trianglehead.branch", text: worktree.name + changes)
            if let preview = worktree.preview, Date(milliseconds: preview.until) > .now, let url = URL(string: preview.url) {
                Button("Preview") { Page.open(url) }.buttonStyle(.textAction).font(.note)
            }
        }
    }
}

struct Composer: View {
    @Bindable var draft: Draft
    let host: ChatHost
    let bot: Bot
    let session: Session
    let onSend: () -> Void

    @Environment(AppModel.self) private var app
    @Environment(SuggestionBoard.self) private var board
    @Environment(\.openURL) private var openURL
    @State private var caret: Int?
    @State private var isFocused = false
    @State private var offers = ComposerOffers.none
    @State private var isDismissed = false
    @State private var question: String?
    @State private var picker: FilePicker?
    @State private var lastRing = Date.distantPast
    @State private var showsModels = false

    private var standing: Conversation.Standing { host.conversation.standing }
    private var isLocked: Bool { !bot.takesMessages }
    private var teammates: [Bot] { app.store.bots.filter { $0.id != bot.id && $0.state == .ready } }
    private var skills: Set<String> { offers.inlineSkills }
    private var tooMuch: String? { Client.problem(with: draft.files.map { ($0.name, $0.size) }) }
    private var canSend: Bool { !isLocked && !draft.isEmpty && !draft.isUploading && !draft.hasProblem && tooMuch == nil }
    private var isWorking: Bool { standing.isBusy || host.conversation.pending.contains { $0.failed == nil } }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if draft.isEmpty, !offers.actions.isEmpty { ActionChips(actions: offers.actions, isDisabled: isLocked, onAct: act) }
            box
        }
        .onChange(of: suggestions, initial: true) { _, now in board.show(now, onPick: pick) }
        .onDisappear { board.show(nil) { _ in } }
        #if os(macOS)
        .onAppear { isFocused = true }
        #endif
        .task(id: app.store.infoRevision[bot.id]) { offers = (try? await app.client.composer(bot: bot.id)) ?? offers }
        .filePicker($picker, onPick: attach)
        .onChange(of: draft.files.count) { before, now in if now > before { ring() } }
        .onChange(of: draft.text) { _, now in
            isDismissed = false
            board.chosen = 0
            if !now.isEmpty { ring() }
        }
    }

    private var box: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !draft.files.isEmpty { DraftFiles(files: draft.files, onRemove: remove, onRetry: { $0.start(to: bot.id, with: app.client) }) }
            if !draft.files.isEmpty, !draft.mentions.isEmpty { Text("Attached files go to all mentioned bots.").font(.note).foregroundStyle(Color.inkSoft) }
            if let said = draft.problem ?? tooMuch { Text(said).font(.note).foregroundStyle(Color.bad) }
            if let question, draft.text.hasPrefix("/") { Text(question).font(.note).foregroundStyle(Color.inkSoft) }
            field
            HStack(spacing: 4) {
                attachMenu
                Spacer(minLength: 8)
                ModelMenu(bot: bot, session: session, isOpen: $showsModels).disabled(!app.isOnline)
                if standing.isBusy, !draft.isEmpty, !standing.isStopping { StopButton { app.stop(session) }.disabled(!app.isOnline) }
                if isWorking, draft.isEmpty { StopButton { app.stop(session) }.disabled(!standing.isBusy || !app.isOnline || standing.isStopping) } else { sendButton }
            }
        }
        .padding(.horizontal, 12).padding(.top, 13).padding(.bottom, 8)
        .contentShape(.rect)
        .onTapGesture { isFocused = true }
        .leavesWritingAtFlick()
        .composerSurface(isFocused: isFocused)
        .overlay { if draft.isUnderFiles { RoundedRectangle(cornerRadius: ComposerSurface.radius, style: .continuous).strokeBorder(Color.ink, lineWidth: 2) } }
        .opacity(isLocked ? 0.6 : 1)
    }

    private var field: some View {
        ComposerTextView(text: Binding { draft.text } set: { draft.write($0) }, caret: $caret, isFocused: $isFocused, marks: marks, isEnabled: !isLocked, isUnderFiles: $draft.isUnderFiles, onKey: key, onFiles: attach, onLongText: attachText)
            .overlay(alignment: .topLeading) {
                if draft.text.isEmpty { Text(placeholder).font(.chat).foregroundStyle(Color.inkFaint).lineLimit(1).allowsHitTesting(false).accessibilityHidden(true) }
            }
            .padding(.horizontal, 6)
    }

    private var placeholder: String {
        if bot.state == .making { return bot.isHeld ? "\(bot.name) has not started yet" : "\(bot.name) is setting up…" }
        if app.connection == .offline { return "Offline. Reconnecting…" }
        return teammates.isEmpty ? "Ask anything, / for commands" : "Ask anything, @ for bots, / for commands"
    }

    private var marks: [Range<Int>] {
        SlashCommands.highlights(in: draft.text, skills: skills) + draft.mentions.map { $0.start..<$0.start + $0.name.utf16.count + 1 }
    }

    // MARK: Files

    private var attachMenu: some View {
        Menu("Attach", systemImage: "plus") {
            ForEach(FilePicker.available) { kind in Button(kind.name, systemImage: kind.symbol) { picker = kind } }
        }
        .labelStyle(.iconOnly).font(.subtitle.weight(.regular)).foregroundStyle(Color.inkSoft)
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
        .frame(width: 36, height: 36).contentShape(.rect)
        .disabled(!app.isOnline || isLocked)
    }

    private func attach(_ files: [URL], _ lostSome: Bool = false) { draft.problem = app.attach(files, lostSome: lostSome, to: draft, of: bot.id) }

    private func attachText(_ text: String) -> Bool {
        guard LongText.needsFile(text, besides: draft.text), let file = PickedFiles.write(Data(text.utf8), as: "pasted-text.txt") else { return false }
        attach([file])
        return true
    }

    private func remove(_ file: DraftFile) {
        file.cancel()
        draft.files.removeAll { $0.id == file.id }
        draft.problem = nil
    }

    // MARK: Suggestions

    private var suggestions: Suggestions? {
        guard isFocused, !isDismissed, let caret else { return nil }
        if let found = Mentions.suggestions(teammates, text: draft.text, caret: caret, mentions: draft.mentions) { return .bots(found.bots, found.range) }
        let commands = offers.commands(with: app.store.commands[bot.id] ?? [])
        return SlashCommands.suggestions(commands, inline: skills, text: draft.text, caret: caret).map { .commands($0.commands, $0.range) }
    }

    private func pick(_ at: Int) {
        guard let suggestions else { return }
        switch suggestions {
        case .bots(let bots, let range):
            guard bots.indices.contains(at) else { return }
            let named = Mentions.naming(bots[at], in: draft.text, at: range, mentions: draft.mentions)
            draft.write(named.text, naming: named.mentions)
            caret = named.caret
        case .commands(let commands, let range):
            guard commands.indices.contains(at) else { return }
            let named = SlashCommands.naming(commands[at], in: draft.text, at: range)
            draft.write(named.text)
            caret = named.caret
        }
        Task { isDismissed = true }
    }

    private func key(_ key: ComposerTextView.Key) -> Bool {
        if let suggestions {
            switch key {
            case .down: board.chosen = (board.chosen + 1) % suggestions.count
            case .up: board.chosen = (board.chosen + suggestions.count - 1) % suggestions.count
            case .tab: pick(board.chosen)
            case .enter: if isWhole(suggestions) { send() } else { pick(board.chosen) }
            case .escape: isDismissed = true
            }
            return true
        }
        switch key {
        case .enter: send()
        case .escape where !standing.unread.isEmpty && app.isOnline: app.send(.sendNow(bot: bot.id, session: session.id))
        default: return false
        }
        return true
    }

    /// The command is typed in full, so Return means the message.
    private func isWhole(_ suggestions: Suggestions) -> Bool {
        guard case .commands(let commands, let range) = suggestions, commands.indices.contains(board.chosen) else { return false }
        return SlashCommands.isWhole(commands[board.chosen], in: draft.text, at: range)
    }

    private func act(_ action: ComposerOffers.Action) {
        if let text = action.do["send"]?.string { return say(text) }
        if let link = action.do["open"]?.string.flatMap(URL.init(string:)) { return openURL(link) }
        if let skill = action.do["skill"]?.string {
            if let input = action.do["input"]?.string { return say("/\(skill) \(input)") }
            draft.write("/\(skill) ")
            question = offers.skills.first { $0.name == skill }?.ask
        } else if let text = action.do["compose"]?.string { draft.write(text) }
        caret = draft.text.utf16.count
        isFocused = true
    }

    // MARK: Sending

    private var sendButton: some View {
        Button("Send", systemImage: "arrow.up", action: send)
            .labelStyle(.iconOnly).font(.chat.weight(.semibold)).foregroundStyle(Color.ownInk)
            .frame(width: 36, height: 36).background(Color.ownBubble.opacity(canSend ? 1 : 0.25), in: .circle)
            .buttonStyle(.plain)
            .disabled(!canSend)
            .animation(.easeOut(duration: 0.15), value: canSend)
    }

    private func send() {
        #if os(iOS)
        UIApplication.shared.sendAction(#selector(ComposerTextView.TextView.finishComposing), to: nil, from: nil, for: nil)
        #endif
        guard canSend else { return }
        let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if draft.mentions.isEmpty, draft.files.isEmpty, let command = Models.command(text, app.store.catalogs[bot.id]?[session.harness] ?? [], session, efforts: bot.efforts ?? [:]) {
            guard app.isOnline else { return draft.problem = "You’re offline. Change the model once you’re back." }
            switch command {
            case .pick: showsModels = true
            case .use(let model, let effort): app.use(model, effort: effort, harness: session.harness, in: session, of: bot)
            }
            draft.clear()
            return
        }
        let offset = draft.text.prefix(while: \.isWhitespace).utf16.count
        let mentions = draft.mentions.map { Mention(bot: $0.bot, seed: $0.seed, name: $0.name, start: $0.start - offset) }
        app.say(text, attachments: draft.files.compactMap(\.attachment), mentions: mentions, in: session)
        draft.clear()
        question = nil
        Haptics.tap()
        onSend()
    }

    private func say(_ text: String) {
        app.say(text, in: session)
        onSend()
    }

    /// Lets the bot get ready while the owner still writes.
    private func ring() {
        guard bot.state == .ready, !bot.isHeld, !standing.isBusy, app.isOnline, Date.now.timeIntervalSince(lastRing) > 5 else { return }
        lastRing = .now
        app.send(.focus(bot: bot.id, session: session.id, here: app.presence.isHere, composing: true))
    }
}

/// What the composer suggests. The chat draws it over itself, for the bar that holds the composer takes no touch above it.
@Observable final class SuggestionBoard {
    private(set) var suggestions: Suggestions?
    var chosen = 0
    @ObservationIgnored fileprivate var pick: (Int) -> Void = { _ in }

    fileprivate func show(_ suggestions: Suggestions?, onPick: @escaping (Int) -> Void) {
        self.suggestions = suggestions
        pick = onPick
    }
}

/// Bots or commands that what is typed may become.
enum Suggestions: Equatable {
    case bots([Bot], Range<Int>)
    case commands([Command], Range<Int>)

    var count: Int {
        switch self {
        case .bots(let bots, _): bots.count
        case .commands(let commands, _): commands.count
        }
    }

}

struct SuggestionList: View {
    let suggestions: Suggestions
    @Environment(SuggestionBoard.self) private var board
    private static let row: CGFloat = 48

    var body: some View {
        ScrollViewReader { scroller in
            ScrollView {
                LazyVStack(spacing: 0) {
                    switch suggestions {
                    case .bots(let bots, _):
                        ForEach(Array(bots.enumerated()), id: \.element.id) { at, bot in
                            row(at) {
                                HStack(spacing: 10) {
                                    BotFace(bot: bot, size: 26)
                                    Text(bot.name).font(.detail.weight(.medium))
                                    Spacer(minLength: 0)
                                }
                            }
                        }
                    case .commands(let commands, _):
                        ForEach(Array(commands.enumerated()), id: \.element.id) { at, command in
                            row(at) {
                                VStack(alignment: .leading, spacing: 1) {
                                    Text("/\(command.name)").font(.detail.weight(.semibold))
                                    if !command.description.isEmpty { Text(command.description).font(.small).foregroundStyle(Color.inkFaint).lineLimit(1) }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                    }
                }
                .padding(6)
            }
            .scrollBounceBehavior(.basedOnSize)
            .onChange(of: board.chosen) { _, at in scroller.scrollTo(at) }
        }
        .frame(height: min(CGFloat(suggestions.count) * Self.row + 12, 252))
        .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
    }

    private func row(_ at: Int, @ViewBuilder _ label: () -> some View) -> some View {
        Button { board.pick(at) } label: {
            label().padding(.horizontal, 10).frame(minHeight: Self.row)
                .background(isKeyed && at == board.chosen ? Color.ink.opacity(0.07) : .clear, in: .rect(cornerRadius: 14, style: .continuous))
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .id(at)
    }

    /// Only a keyboard moves the choice, and a phone rarely has one.
    private var isKeyed: Bool {
        #if os(macOS)
        true
        #else
        board.chosen > 0
        #endif
    }
}

private struct ActionChips: View {
    let actions: [ComposerOffers.Action]
    let isDisabled: Bool
    let onAct: (ComposerOffers.Action) -> Void

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(actions) { action in
                    Button(action.label) { onAct(action) }
                        .buttonStyle(.plain).font(.detail.weight(.medium)).padding(.horizontal, 14).frame(minHeight: 36)
                        .glassEffect(.regular.interactive(), in: .capsule)
                }
            }
            .padding(.horizontal, 2)
        }
        .scrollIndicators(.hidden).scrollClipDisabled()
        .disabled(isDisabled)
    }
}

/// Stops the turn at the second of two taps: one under a finger is easily an accident.
struct StopButton: View {
    let onStop: () -> Void
    @State private var isSure = false
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        Button {
            #if os(iOS)
            guard isSure else { return isSure = true }
            #endif
            isSure = false
            onStop()
        } label: {
            HStack(spacing: 7) {
                RoundedRectangle(cornerRadius: 3, style: .continuous).frame(width: 12, height: 12)
                if isSure { Text("Stop").font(.detail.weight(.semibold)) }
            }
            .foregroundStyle(Color.ownInk)
            .padding(.horizontal, isSure ? 14 : 0)
            .frame(minWidth: 36, minHeight: 36)
            .background(Color.ownBubble.opacity(isEnabled ? 1 : 0.35), in: .capsule)
        }
        .buttonStyle(.plain)
        .animation(.snappy(duration: 0.2), value: isSure)
        .accessibilityLabel("Stop")
        .task(id: isSure) {
            guard isSure, (try? await Task.sleep(for: .seconds(3))) != nil else { return }
            isSure = false
        }
    }
}

/// Glass over the chat on a touch screen. A Mac's window has a white page with fine lines, and so is this.
struct ComposerSurface: ViewModifier {
    #if os(macOS)
    static let radius: CGFloat = 20
    #else
    static let radius: CGFloat = 28
    #endif
    let isFocused: Bool

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: Self.radius, style: .continuous)
        #if os(macOS)
        content
            .background { shape.fill(Color.raised).shadow(color: .black.opacity(0.07), radius: 9, y: 5) }
            .overlay { shape.strokeBorder(Color.ink.opacity(isFocused ? 0.2 : 0.11)).allowsHitTesting(false) }
        #else
        content.glassEffect(.regular, in: shape)
        #endif
    }
}

private extension View {
    func composerSurface(isFocused: Bool) -> some View { modifier(ComposerSurface(isFocused: isFocused)) }
}
