import BuckyKit
import SwiftUI

/// A bot's chat, under its name.
struct ChatScreen: View {
    let bot: String
    @Environment(AppModel.self) private var app
    @State private var width: CGFloat = 0

    /// What the bar's other buttons and margins take beside the name.
    private static let besideTitle: CGFloat = 312

    var body: some View {
        if let bot = app.store.bot(bot) {
            chat(bot)
        } else if app.store.isLoaded {
            ContentUnavailableView("This bot was deleted", systemImage: "trash")
        } else {
            ProgressView().controlSize(.large)
        }
    }

    private func chat(_ bot: Bot) -> some View {
        @Bindable var route = app.route
        let session = route.session.flatMap { app.store.sessions[$0] }
        return Group {
            if let session, session.view == .terminal, let ticket = session.ticket {
                TerminalPage(ticket: ticket, bot: bot, session: session, client: app.client).id(ticket)
            } else if let session {
                ConversationView(host: ChatHost(app: app, session: session), bot: bot, session: session).id(session.id)
            } else if app.route.session != nil {
                NotLoaded()
            } else {
                EmptyChat(bot: bot, isMain: true)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.page.ignoresSafeArea())
        .navigationTitle(bot.name)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(removing: .title)
        #else
        .navigationSubtitle(session?.title ?? "")
        #endif
        .onGeometryChange(for: CGSize.self, of: \.size) { (width, app.route.room) = ($0.width, $0) }
        .toolbar { ChatToolbar(bot: bot, session: session, titleWidth: min(320, max(90, width - Self.besideTitle))) }
        #if os(iOS)
        .sheet(isPresented: $route.isHistoryOpen) { HistoryView(bot: bot) }
        #endif
        .modifier(OpenComputer(bot: bot, session: session))
        .modifier(RenameSession())
        .onAppear { app.route.visible = session?.id; app.tellFocus() }
        .onChange(of: session?.id) { _, id in app.route.visible = id; app.tellFocus() }
        .onChange(of: app.presence.isHere) { app.tellFocus() }
        .onDisappear {
            if app.route.visible == session?.id { app.route.visible = nil }
            app.tellFocus()
        }
    }
}

private struct OpenComputer: ViewModifier {
    let bot: Bot
    let session: Session?
    @Environment(AppModel.self) private var app
    #if os(macOS)
    @Environment(\.openWindow) private var openWindow
    #endif

    func body(content: Content) -> some View {
        @Bindable var route = app.route
        #if os(iOS)
        content.fullScreenCover(isPresented: $route.isScreenOpen) { ComputerView(bot: bot, session: session, client: app.client) }
        #else
        content.onChange(of: route.isScreenOpen) { _, isOpen in
            guard isOpen else { return }
            route.isScreenOpen = false
            openWindow(id: ComputerWindow.id, value: ComputerWindow.Place(bot: bot.id, session: session?.id))
        }
        #endif
    }
}

private struct RenameSession: ViewModifier {
    @Environment(AppModel.self) private var app
    @State private var title = ""

    func body(content: Content) -> some View {
        let session = app.route.renaming.flatMap { app.store.sessions[$0] }
        content
            .onChange(of: session?.id) { if let session { title = session.title } }
            .alert("Rename session", isPresented: Binding { session != nil } set: { if !$0 { app.route.renaming = nil } }) {
                TextField("Name", text: $title.limited(to: BotLimits.sessionTitle))
                Button("Cancel", role: .cancel) {}
                Button("Save") { if let session, !title.trimmed.isEmpty { app.send(.renameSession(bot: session.bot, id: session.id, title: title.trimmed)) } }
            }
    }
}

private struct NotLoaded: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if app.connection == .offline {
            Text("This session loads once you’re back online.").font(.note).foregroundStyle(Color.inkFaint)
        } else {
            ProgressView().controlSize(.large)
        }
    }
}

private struct ChatToolbar: ToolbarContent {
    let bot: Bot
    let session: Session?
    let titleWidth: CGFloat
    @Environment(AppModel.self) private var app

    var body: some ToolbarContent {
        #if os(iOS)
        ToolbarItem(placement: .topBarLeading) { title }.sharedBackgroundVisibility(.hidden)
        // As one item: beside a long name, the system would put some of several into a menu of its own.
        ToolbarItem(placement: .topBarTrailing) { HStack(spacing: 0) { actions } }
        #else
        ToolbarItemGroup(placement: .primaryAction) { actions }
        #endif
    }

    @ViewBuilder private var actions: some View {
        Button("New session", systemImage: "plus.bubble") { app.newSession(with: bot) }
            .disabled(bot.state != .ready).help("New session")
        @Bindable var route = app.route
        Button { route.isHistoryOpen = true } label: {
            Label("History", systemImage: "clock.arrow.circlepath")
                .overlay(alignment: .bottomTrailing) { dot }
        }
        .help("History")
        #if os(macOS)
        .popover(isPresented: $route.isHistoryOpen, arrowEdge: .bottom) { HistoryView(bot: bot).environment(app) }
        #endif
        Menu("More", systemImage: "ellipsis") {
            if let session { Button("Rename Session", systemImage: "pencil") { app.route.renaming = session.id } }
            Button("Open Computer", systemImage: "macwindow") { app.route.isScreenOpen = true }.disabled(bot.state != .ready)
            if let session { TerminalItem(bot: bot, session: session) }
            Divider()
            Button("Bot Settings", systemImage: "slider.horizontal.3") { app.route.showSettings(of: bot.id) }
        }
    }

    @ViewBuilder private var dot: some View {
        switch app.store.markElsewhere(than: session?.id, of: bot.id) {
        case .needs: Circle().fill(Color.attention).frame(width: 8, height: 8)
        case .unread: Circle().fill(Color.good).frame(width: 8, height: 8)
        default: EmptyView()
        }
    }

    private var title: some View {
        Button { app.route.showSettings(of: bot.id) } label: {
            HStack(spacing: 7) {
                BotFace(bot: bot, size: 30)
                Capped(width: titleWidth) {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(bot.name).font(.subheadline.weight(.semibold))
                        if let title = session?.title, !title.isEmpty { Text(title).font(.caption).foregroundStyle(Color.inkSoft) }
                    }
                    .lineLimit(1)
                }
            }
            .padding(.leading, 7).padding(.trailing, 14)
            .frame(minHeight: 44)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .capsule)
        .accessibilityHint("Opens its settings")
    }
}

private struct TerminalItem: View {
    let bot: Bot
    let session: Session
    @Environment(AppModel.self) private var app

    var body: some View {
        let isOpen = session.view == .terminal
        Button(isOpen ? "Back to Chat" : "Open in Terminal", systemImage: isOpen ? "bubble" : "apple.terminal") { isOpen ? app.closeTerminal(of: session) : app.openTerminal(of: session) }
            .disabled(!app.canSwitchTerminal(session, of: bot))
    }
}

/// As wide as its content wants, up to a limit. A bar squeezes whatever says it can be narrower.
private nonisolated struct Capped: Layout {
    let width: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let ideal = subviews[0].sizeThatFits(.unspecified)
        return CGSize(width: min(ideal.width, width), height: ideal.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews[0].place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}

/// What a chat with nothing in it shows: the computer being set up or what that waits for, a new bot ready for its first
/// message, or a new line of work.
struct EmptyChat: View {
    let bot: Bot
    let isMain: Bool
    /// Why its computer could not be set up.
    var trouble: String?
    @Environment(AppModel.self) private var app

    var body: some View {
        let (title, body) = words
        VStack(spacing: 0) {
            BotFace(bot: bot, size: 96)
            Text(title).font(.title3.weight(.semibold)).padding(.top, 18)
            Text(body).font(.subheadline).foregroundStyle(Color.inkSoft).multilineTextAlignment(.center).padding(.top, 6)
            if bot.state == .making, waits == nil { SetupBar().padding(.top, 22) }
            if bot.state == .failed { Button("Try again") { app.send(.retry(bot: bot.id, turn: nil)) }.buttonStyle(.cardPrimary).disabled(!app.isOnline).padding(.top, 18) }
        }
        .frame(maxWidth: 320)
        .padding(24)
        .id(title)
        .transition(.opacity)
        .animation(.easeOut(duration: 0.2), value: title)
    }

    private var words: (title: String, body: String) {
        if let waits { return waits }
        if bot.state == .making { return ("Setting up its computer", "This takes about half a minute. You can leave this page; \(bot.name) keeps going.") }
        if bot.state == .failed { return ("Its computer could not be set up", trouble ?? "Try again now, or come back later.") }
        return isMain ? ("\(bot.name) is ready", "Tell it what to do. It works on its own computer and reports back here.") : ("A new line of work", "\(bot.name) starts fresh here, beside its other sessions.")
    }

    /// What a new bot's first start waits for.
    private var waits: (title: String, body: String)? {
        guard bot.state == .making else { return nil }
        if bot.paused { return ("Out of compute hours", "\(bot.name) starts by itself as soon as your account has hours again.") }
        if let waiting = bot.waiting {
            let rule = waiting == 1 ? "One of your bots runs at a time." : "Up to \(waiting) of your bots run at once."
            return ("Waiting its turn", "\(rule) \(bot.name) starts as soon as another one is done. Waiting uses no compute hours.")
        }
        return bot.queued == true ? ("Waiting for a free computer", "\(bot.name) starts as soon as there is one. Waiting uses no compute hours.") : nil
    }
}

private struct SetupBar: View {
    @Environment(\.accessibilityReduceMotion) private var isCalm

    var body: some View {
        TimelineView(.animation(paused: isCalm)) { moment in
            let time = moment.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6
            Capsule().fill(Color.subtle)
                .overlay(alignment: .leading) {
                    GeometryReader { box in
                        Capsule().fill(Color.hat).frame(width: box.size.width * 0.42)
                            .offset(x: isCalm ? 0 : (0.5 - 0.5 * cos(time * 2 * .pi)) * box.size.width * 0.58)
                    }
                }
                .clipShape(.capsule)
        }
        .frame(width: 200, height: 4)
        .accessibilityLabel("Setting up")
    }
}
