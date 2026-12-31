import BuckyKit
import SwiftUI

/// One session: what was said, what goes on, and where the owner writes.
struct ConversationView: View {
    let host: ChatHost
    let bot: Bot
    let session: Session

    @Environment(AppModel.self) private var app
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var isAtEnd = true
    @State private var hold = Hold.end
    @State private var landing = Landing()
    @State private var board = SuggestionBoard()
    @State private var scroll = Scroll()
    @State private var isScrolling = false
    @State private var hasNews = false
    @State private var loading = Loading.idle
    @State private var isNearStart = false
    @State private var pagePlace = PagePlace()
    @State private var flashed: Int?
    /// How tall the composer is, with what stands above it.
    @State private var composer: CGFloat = 0
    @State private var hasLines = false

    private enum Loading { case idle, loading, failed }

    /// Changes with every frame of a scroll or of a growing reply, so no view may follow it.
    private final class Scroll {
        var place = ScrollPlace()
        /// The last row of the chat as it was drawn before.
        var last: String?
    }

    /// What stays in view whatever grows, comes in, or covers a part. Only the owner's own scrolling changes that.
    private enum Hold { case end, landing, nothing }

    private var conversation: Conversation { host.conversation }
    private var oldest: Int? { conversation.messages.first?.id }
    private var isFresh: Bool { bot.state == .making || bot.state == .failed || conversation.isFresh && app.route.message == nil }

    var body: some View {
        let rows = isFresh ? [] : conversation.rows(isReachable: bot.unreachable != true)
        ScrollView {
            VStack(spacing: 0) {
                top(isEmpty: rows.isEmpty)
                ForEach(Array(rows.enumerated()), id: \.element.id) { at, row in
                    let previous = at > 0 ? rows[at - 1] : nil
                    RowView(row: row, bot: bot, session: session, joints: joints(row, previous, at + 1 < rows.count ? rows[at + 1] : nil))
                        .background { if let id = row.message, id == flashed { Flash() } }
                        .padding(.top, gap(row, after: previous))
                        .joins(isNew(row, at, in: rows))
                }
            }
            .frame(maxWidth: 760)
            .padding(.horizontal, Spacing.page).padding(.bottom, Spacing.chatEnd)
            .frame(maxWidth: .infinity)
            .background { PagePlaceFinder(place: pagePlace) }
            .coordinateSpace(.named(Landing.space))
        }
        .onChange(of: rows.last?.id, initial: true) { _, last in scroll.last = last }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(.top, for: .alignment)
        .defaultScrollAnchor(hold == .end ? .bottom : .top, for: .sizeChanges)
        .scrollPosition($position)
        .leavesWriting(composer: composer)
        .fadesAtBars(underLines: hasLines)
        .onScrollPhaseChange { _, phase, context in
            isScrolling = phase == .tracking || phase == .interacting || phase == .decelerating
            if isScrolling { hold = context.geometry.isNearEnd ? .end : .nothing }
        }
        .onScrollGeometryChange(for: Bool.self, of: \.isNearEnd) { _, now in
            isAtEnd = now
            if now { hasNews = false }
            if isScrolling { hold = now ? .end : .nothing }
        }
        .onScrollGeometryChange(for: ScrollPlace.self, of: ScrollPlace.init) { before, now in
            scroll.place = now
            if !isScrolling, now.window != before.window { keep() }
        }
        .onChange(of: landing.place) { _, place in if place != nil, !isScrolling { keep() } }
        .onChange(of: landing.writing) { _, place in if place != nil, !isScrolling { keep() } }
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top < 900 } action: { _, isNear in isNearStart = isNear }
        .onChange(of: isNearStart && loading == .idle ? oldest : nil) { _, before in if before != nil { older() } }
        .overlay { if rows.isEmpty { empty } }
        .overlay(alignment: .bottom) { if !isAtEnd { LatestButton(hasNews: hasNews, onPress: toLatest).padding(.bottom, 10).transition(.scale(scale: 0.8).combined(with: .opacity)) } }
        .overlay(alignment: .bottom) {
            if let suggestions = board.suggestions {
                SuggestionList(suggestions: suggestions).frame(maxWidth: 760).padding(.horizontal, 12)
                    .transition(.scale(scale: 0.96, anchor: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy(duration: 0.2), value: isAtEnd)
        .animation(.snappy(duration: 0.2), value: board.suggestions == nil)
        .safeAreaBar(edge: .bottom, spacing: 0) { ComposerBar(host: host, bot: bot, session: session, hasLines: $hasLines, onSend: toLatest).onGeometryChange(for: CGFloat.self, of: \.size.height) { composer = $0 } }
        .modifier(TakesFiles(draft: app.draft(for: session.id), bot: bot))
        .environment(\.chat, host)
        .environment(\.namedBots, NamedBots(app.store.bots))
        .environment(landing)
        .environment(board)
        .onChange(of: conversation.messages.last?.id) { _, _ in
            if hold != .end, conversation.messages.last?.role != .owner { hasNews = true }
            app.tellFocus()
        }
        .task(id: conversation.closing?.id) {
            guard conversation.closing != nil, (try? await Task.sleep(for: .milliseconds(600))) != nil else { return }
            conversation.giveUpClosing()
        }
        .task(id: app.route.message) { await reach() }
        .onChange(of: app.isOnline) { _, online in if online, loading == .failed { loading = .idle; older() } }
    }

    /// It came after what was last drawn, not with the chat or a page of it.
    private func isNew(_ row: ChatRow, _ at: Int, in rows: [ChatRow]) -> Bool {
        guard hold == .end, let last = scroll.last, let before = rows.lastIndex(where: { $0.id == last }) else { return false }
        return at > before
    }

    private func toLatest() {
        hasNews = false
        hold = .end
        withAnimation(.snappy, keep)
    }

    private func keep() {
        if let field = landing.writing {
            if let y = scroll.place.window.y(clearing: field, from: scroll.place.y) { position.scrollTo(y: y) }
            return
        }
        switch hold {
        // The scroll view's own anchor follows a growing reply. Doing that here too would lay out the whole chat twice.
        case .end: if !scroll.place.isAtEnd { position.scrollTo(edge: .bottom) }
        case .landing: if let place = landing.place { position.scrollTo(y: scroll.place.window.y(showing: place)) }
        case .nothing: break
        }
    }

    // MARK: What came before

    @ViewBuilder private func top(isEmpty: Bool) -> some View {
        if !isEmpty {
            Group {
                switch loading {
                case .loading: ProgressView().controlSize(.small)
                case .failed:
                    HStack(spacing: 6) {
                        Text("Couldn’t load earlier messages.").foregroundStyle(Color.inkFaint)
                        Button("Try again") { loading = .idle; older() }.buttonStyle(.textAction)
                    }
                    .font(.note)
                case .idle: Color.clear
                }
            }
            .frame(height: 28)
        }
    }

    private func older() {
        guard loading == .idle, !conversation.isComplete, app.phase == .signedIn else { return }
        loading = .loading
        Task {
            do {
                try await app.older(than: conversation) { if hold == .nothing { pagePlace.hold() } }
                loading = .idle
            } catch { loading = .failed }
        }
    }

    @ViewBuilder private var empty: some View {
        if isFresh || conversation.isComplete { EmptyChat(bot: bot, isMain: session.main, trouble: bot.state == .failed ? conversation.messages.last { $0.role == .note }?.text : nil).allowsHitTesting(bot.state == .failed) } else if loading == .failed {
            VStack(spacing: 12) {
                Text(app.isOnline ? "Couldn’t load this session." : "This session loads once you’re back online.").foregroundStyle(Color.inkFaint)
                if app.isOnline { Button("Try again") { loading = .idle; older() }.buttonStyle(.cardSecondary) }
            }
            .font(.detail)
        } else {
            ProgressView().controlSize(.large).allowsHitTesting(false).onAppear(perform: older)
        }
    }

    /// Shows the message that a notification, the inbox or a search led to.
    private func reach() async {
        guard let wanted = app.route.message, app.route.session == session.id else { return }
        var tries = 0
        while conversation.messages.first.map({ $0.id > wanted }) ?? true, !conversation.isComplete, tries < 20 {
            tries += 1
            do { try await app.older(than: conversation) } catch { break }
        }
        guard !Task.isCancelled else { return }
        defer { app.route.reached(wanted) }
        let rows = conversation.rows(isReachable: true)
        guard let row = rows.first(where: { $0.shows(wanted) }) ?? rows.last(where: { ($0.message ?? .max) < wanted }) else { return }
        if row.id == rows.last?.id, row.message == wanted { return }
        landing.look(for: row.shows(wanted) ? wanted : row.message)
        hold = .landing
        guard row.message == wanted else { return }
        if case .card = row.content { return }
        flashed = wanted
        try? await Task.sleep(for: .seconds(1.6))
        flashed = nil
    }

    // MARK: Spacing

    private func gap(_ row: ChatRow, after previous: ChatRow?) -> CGFloat {
        guard let previous else { return 0 }
        return previous.side == row.side && row.side != .middle && row.run == nil ? Spacing.messages : Spacing.sides
    }

    private func joints(_ row: ChatRow, _ previous: ChatRow?, _ next: ChatRow?) -> Joints {
        Joints(above: previous?.isJoined == true && previous?.side == row.side && row.run == nil, below: next?.isJoined == true && next?.side == row.side && next?.run == nil)
    }
}

private extension ChatRow {
    func shows(_ message: Int) -> Bool {
        if case .turn(let turn) = content, turn.inside[message]?.isShown == true { return true }
        return self.message == message
    }

    var isJoined: Bool {
        switch content {
        case .owner, .sending, .turn, .live, .card: true
        case .note, .task: false
        }
    }
}

private extension ScrollGeometry {
    var isNearEnd: Bool { ScrollWindow(self).end - contentOffset.y < 60 }
}

/// How much of the chat shows at once, and what covers its edges.
private nonisolated struct ScrollWindow: Equatable {
    var content: CGFloat = 0
    var height: CGFloat = 0
    var top: CGFloat = 0
    var bottom: CGFloat = 0

    init() {}

    init(_ geometry: ScrollGeometry) {
        (content, height, top, bottom) = (geometry.contentSize.height, geometry.visibleRect.height, geometry.contentInsets.top, geometry.contentInsets.bottom)
    }

    /// The offset at which the newest message shows, clear of what covers the end.
    var end: CGFloat { content + bottom - height }

    /// Where to scroll to, counted from under what covers the top, to have `place` in the middle, or its beginning at the
    /// top when it is taller than what shows.
    func y(showing place: CGRect) -> CGFloat {
        let clear = height - top - bottom
        let above = place.height > clear - 32 ? 16 : (clear - place.height) / 2
        return min(max(place.minY - above, 0), end + top)
    }

    /// Where to scroll to so that nothing covers `field`, its last line above all; nil when nothing does.
    func y(clearing field: CGRect, from offset: CGFloat) -> CGFloat? {
        let (start, end) = (offset + top, offset + height - bottom)
        if field.maxY + 12 > end { return start + field.maxY + 12 - end }
        return field.minY - 12 < start && field.height + 24 < end - start ? field.minY - 12 : nil
    }
}

private nonisolated struct ScrollPlace: Equatable {
    var window = ScrollWindow()
    var y: CGFloat = 0

    init() {}

    init(_ geometry: ScrollGeometry) { (window, y) = (ScrollWindow(geometry), geometry.contentOffset.y) }

    var isAtEnd: Bool { abs(window.end - y) < 0.5 }
}

private struct Flash: View {
    @State private var isOver = false

    var body: some View {
        RoundedRectangle(cornerRadius: Radius.card, style: .continuous).fill(Color.hat.opacity(isOver ? 0 : 0.22)).padding(-8)
            .onAppear { withAnimation(.easeOut(duration: 1.6)) { isOver = true } }
    }
}

private struct LatestButton: View {
    let hasNews: Bool
    let onPress: () -> Void

    var body: some View {
        Button(action: onPress) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.down")
                if hasNews { Text("New content") }
            }
            .font(.detail.weight(.medium))
            .padding(.horizontal, hasNews ? 14 : 0)
            .frame(minWidth: 40, minHeight: 40)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .capsule)
        .accessibilityLabel(hasNews ? "New content. Go to the latest message" : "Go to the latest message")
    }
}

// MARK: Rows

private struct RowView: View {
    let row: ChatRow
    let bot: Bot
    let session: Session
    let joints: Joints
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.messages) {
            if let run = row.run { RunLink(run: run) { app.open(bot.id, session: run.tab) } }
            switch row.content {
            case .owner(let message):
                OwnerRow(text: message.text, files: message.attachments, mentions: message.mentions ?? [], joints: joints, message: message)
            case .sending(let pending):
                OwnerRow(text: pending.text, files: pending.attachments, mentions: pending.mentions, joints: joints, pending: pending)
            case .turn, .live: TurnRowView(row: row, bot: bot, session: session, joints: joints)
            case .card(let message): CardRow(message: message, bot: bot, joints: joints)
            case .note(let message): NoteRow(text: message.text)
            case .task(let message): TaskRow(message: message)
            }
        }
        .frame(maxWidth: .infinity, alignment: row.side == .owner ? .trailing : .leading)
        .landmark(row.message)
    }
}

/// The view of a turn, which stays one as the turn ends and its reply is saved.
private struct TurnRowView: View {
    let row: ChatRow
    let bot: Bot
    let session: Session
    let joints: Joints
    @Environment(AppModel.self) private var app
    @Environment(\.chat) private var chat

    var body: some View {
        if let drawn { drawn }
    }

    private var drawn: TurnView? {
        if case .turn(let turn) = row.content {
            let (shown, retry) = ending(of: turn)
            return TurnView(turn: shown, bot: bot, joints: joints, onRetry: retry, retryLabel: turn.outcome?.kind == "stopped" ? "Continue" : "Try again", onTerminal: goesOnInTerminal(turn) ? { app.openTerminal(of: session) } : nil)
        }
        guard let conversation = chat?.conversation, let live = conversation.shown else { return nil }
        let progress = TurnProgress.of(bot, live, running: app.store.runningCount(of: bot.id), writing: !live.draft.isEmpty, offline: app.connection == .offline, lost: app.isLost(bot))
        return TurnView(turn: .live(live, messages: conversation.messages), bot: bot, progress: progress, startedAt: live.turn.startedAt, unsent: conversation.pending, joints: joints, onRetry: retry(live.turn, progress))
    }

    private func retry(_ turn: Turn, _ progress: TurnProgress) -> (() -> Void)? {
        guard app.isOnline else { return nil }
        switch progress.halt {
        case .alone: return { app.send(.retry(bot: bot.id, turn: nil)) }
        case .unreachable, .reconnecting: return bot.online || turn.stopping == true ? nil : { app.send(.retry(bot: bot.id, turn: turn.id)) }
        default: return nil
        }
    }

    /// How a saved turn ended, once nothing said since makes that beside the point.
    private func ending(of turn: TurnRow) -> (TurnRow, (() -> Void)?) {
        guard let outcome = turn.outcome, let recovery = outcome.recovery, let conversation = chat?.conversation else { return (turn, nil) }
        let isLatest = conversation.latest?.id == turn.message
        var shown = turn
        if outcome.kind != "stopped", !isLatest || (conversation.standing.isBusy && recovery == .available) { shown.outcome = nil }
        guard isLatest, isIdle(conversation), recovery == .available, !bot.paused, conversation.pending.isEmpty, let id = turn.turn else { return (shown, nil) }
        return (shown, { app.send(.retry(bot: bot.id, turn: id)) })
    }

    /// The bot stopped at something that only its agent's own terminal can answer.
    private func goesOnInTerminal(_ turn: TurnRow) -> Bool {
        guard let outcome = turn.outcome, outcome.kind == "native-required" || outcome.nativeUnavailable == true, let conversation = chat?.conversation else { return false }
        return conversation.latest?.id == turn.message && isIdle(conversation)
    }

    private func isIdle(_ conversation: Conversation) -> Bool {
        app.isOnline && !conversation.standing.isBusy && !session.running && !session.queued && session.view == nil && bot.state == .ready
    }
}

/// A message of the owner's, sent or on its way.
struct OwnerRow: View {
    let text: String
    let files: [Attachment]
    let mentions: [Mention]
    var joints = Joints()
    var message: Message?
    var pending: Pending?

    @Environment(AppModel.self) private var app
    @Environment(\.chat) private var chat

    var body: some View {
        VStack(alignment: .trailing, spacing: Spacing.messages) {
            if !files.isEmpty { AttachmentsView(files: files, side: .owner, joints: Joints(above: joints.above, below: joints.below || !text.isEmpty)) }
            if !text.isEmpty { OwnerBubble(text: text, mentions: mentions, joints: Joints(above: joints.above || !files.isEmpty, below: joints.below), isFailed: pending?.failed != nil) }
            status
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 44)
    }

    @ViewBuilder private var status: some View {
        if let pending, let failed = pending.failed {
            HStack(spacing: 10) {
                Text(failed).foregroundStyle(Color.bad)
                if pending.position == nil { Button("Retry") { app.resend(pending) }.buttonStyle(.textAction) }
                Button("Delete") { app.store.discard(pending) }.buttonStyle(.textAction)
            }
            .font(.small).padding(.trailing, 6).padding(.top, 2)
        } else if pending != nil {
            Waits(after: .milliseconds(400)) { Text(app.connection == .offline ? "Sends when you’re back online" : "Sending…") }
        } else if let turn = message?.turn, let standing = chat?.conversation.standing, let waits = standing.unread[turn], isLastUnread, app.connection != .offline {
            Waits(after: .seconds(2)) {
                if waits.sendNow == true { Text("Sending now…") } else {
                    HStack(spacing: 8) {
                        Text("\(botName) \(standing.readsNothing ? "will read this when it’s done" : "hasn’t read this yet")")
                        Button("Send now") { if let chat { app.send(.sendNow(bot: chat.session.bot, session: chat.session.id)) } }.buttonStyle(.textAction).disabled(!app.isOnline)
                    }
                }
            }
        }
    }

    private var botName: String { chat.flatMap { app.store.bot($0.session.bot)?.name } ?? "The bot" }

    private var isLastUnread: Bool {
        guard let chat, let message else { return false }
        let unread = chat.conversation.standing.unread
        return chat.conversation.messages.last { $0.role == .owner && $0.turn.map { unread[$0] != nil } == true }?.id == message.id
    }
}

/// What a message waits for. Most wait for less than anyone notices, so only a slow one says it.
private struct Waits<Content: View>: View {
    let after: Duration
    @ViewBuilder let content: Content
    @State private var isShown = false

    var body: some View {
        ZStack { if isShown { content.transition(.opacity) } }
            .font(.small).foregroundStyle(Color.inkFaint).padding(.trailing, 6).padding(.top, isShown ? 2 : 0)
            .task {
                guard (try? await Task.sleep(for: after)) != nil else { return }
                withAnimation(.easeOut(duration: 0.2)) { isShown = true }
            }
    }
}

struct NoteRow: View {
    let text: String

    var body: some View {
        Text(words).font(.note).foregroundStyle(Color.inkFaint).tint(Color.inkSoft).multilineTextAlignment(.center)
            .frame(maxWidth: .infinity).padding(.horizontal, 24)
    }

    private var words: AttributedString {
        var words = AttributedString(text)
        for match in text.matches(of: /https:\/\/[^\s]+/) {
            guard let range = Range(match.range, in: words), let url = URL(string: String(match.output)) else { continue }
            words[range].link = url
        }
        return words
    }
}

private struct RunLink: View {
    let run: MessageRun
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 6) {
                Image(systemName: run.kind == "repair" ? "arrow.trianglehead.pull" : "clock")
                Text(run.title).lineLimit(1)
                Image(systemName: "chevron.forward").imageScale(.small)
            }
            .font(.note).foregroundStyle(Color.inkFaint).frame(minHeight: 32).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens this run")
    }
}

/// What another bot was asked here, and how that went.
private struct TaskRow: View {
    let message: Message
    @Environment(AppModel.self) private var app
    @State private var showsFiles = false

    var body: some View {
        if let task = message.task {
            let bot = app.store.bot(task.bot)
            VStack(alignment: .leading, spacing: 4) {
                link(.sent, task, bot)
                if let line = TaskLine.of(message, bot: bot, needs: app.store.needs.contains { $0.tab == task.tab }) {
                    HStack(spacing: 10) {
                        link(line, task, bot).foregroundStyle(line.kind == .bad ? Color.bad : line.kind == .needs ? .attention : .inkFaint).help(line.kind == .bad ? message.outcome?.note() ?? "" : "")
                        if !message.attachments.isEmpty {
                            Button { withAnimation(.snappy) { showsFiles.toggle() } } label: {
                                Text(message.attachments.count == 1 ? "1 file" : "\(message.attachments.count) files").underline().frame(minHeight: 28).contentShape(.rect)
                            }
                            .buttonStyle(.plain).foregroundStyle(Color.inkSoft)
                        }
                    }
                }
                if showsFiles { AttachmentsView(files: message.attachments, side: .bot) }
            }
            .font(.note).foregroundStyle(Color.inkFaint)
        }
    }

    private func link(_ line: TaskLine, _ task: BotTask, _ bot: Bot?) -> some View {
        Button { app.open(task.bot, session: task.tab) } label: {
            HStack(spacing: 5) {
                if !line.before.isEmpty { Text(line.before) }
                if let bot { BotFace(bot: bot, size: 18) }
                Text(line.after.isEmpty ? task.name : "\(task.name) \(line.after)").lineLimit(1)
            }
            .frame(minHeight: 28).contentShape(.rect)
        }
        .buttonStyle(.plain).disabled(bot == nil)
        .accessibilityHint("Opens this task")
    }
}
