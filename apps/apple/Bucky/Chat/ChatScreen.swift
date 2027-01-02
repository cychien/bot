import BuckyKit
import SwiftUI

/// A bot's chat, under its name.
struct ChatScreen: View {
    let bot: String
    @Environment(AppModel.self) private var app
    #if os(iOS)
    @State private var width: CGFloat = 0

    /// What the bar's other buttons and margins leave for the name.
    private var titleWidth: CGFloat { min(320, max(90, width - 312)) }
    #endif

    var body: some View {
        if let bot = app.store.bot(bot) {
            chat(bot)
        } else {
            #if os(macOS)
            Paper { missing }
            #else
            missing
            #endif
        }
    }

    @ViewBuilder private var missing: some View {
        if app.store.isLoaded { ContentUnavailableView("This bot was deleted", systemImage: "trash") } else { ProgressView().controlSize(.large) }
    }

    private func chat(_ bot: Bot) -> some View {
        @Bindable var route = app.route
        let session = route.session.flatMap { app.store.sessions[$0] }
        #if os(macOS)
        let page = Paper { talk(bot, session) } bar: { ChatBar(bot: bot, session: session) }
            .navigationTitle(bot.name)
            .sheet(isPresented: $route.isHistoryOpen) { HistoryView(bot: bot) }
        #else
        let page = talk(bot, session)
            .background(Color.page.ignoresSafeArea())
            .navigationTitle(bot.name)
            .toolbar(removing: .title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ChatToolbar(bot: bot, session: session, titleWidth: titleWidth) }
            .sheet(isPresented: $route.isHistoryOpen) { HistoryView(bot: bot) }
        #endif
        return page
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

    private func talk(_ bot: Bot, _ session: Session?) -> some View {
        Group {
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
        .onGeometryChange(for: CGSize.self, of: \.size) {
            #if os(iOS)
            width = $0.width
            #endif
            app.route.room = $0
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
        let isOpen = Binding { session != nil } set: { if !$0 { app.route.renaming = nil } }
        content
            .onChange(of: session?.id) { if let session { title = session.title } }
            #if os(macOS)
            .sheet(isPresented: isOpen) {
                SheetForm(title: "Rename session", action: "Rename", isReady: !title.trimmed.isEmpty, width: 400) {
                    if let session { rename(session) }
                    app.route.renaming = nil
                } content: { Section { TextField("Name", text: $title.limited(to: BotLimits.sessionTitle)) } }
            }
            #else
            .alert("Rename session", isPresented: isOpen) {
                TextField("Name", text: $title.limited(to: BotLimits.sessionTitle))
                Button("Cancel", role: .cancel) {}
                Button("Save") { if let session { rename(session) } }
            }
            #endif
    }

    private func rename(_ session: Session) { if !title.trimmed.isEmpty { app.send(.renameSession(bot: session.bot, id: session.id, title: title.trimmed)) } }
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

struct TerminalItem: View {
    let bot: Bot
    let session: Session
    @Environment(AppModel.self) private var app

    var body: some View {
        let isOpen = session.view == .terminal
        Button(isOpen ? "Back to Chat" : "Open in Terminal", systemImage: isOpen ? "bubble" : "apple.terminal") { isOpen ? app.closeTerminal(of: session) : app.openTerminal(of: session) }
            .disabled(!app.canSwitchTerminal(session, of: bot))
    }
}

#if os(iOS)
private struct ChatToolbar: ToolbarContent {
    let bot: Bot
    let session: Session?
    let titleWidth: CGFloat
    @Environment(AppModel.self) private var app

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) { title }.sharedBackgroundVisibility(.hidden)
        // As one item: beside a long name, the system would put some of several into a menu of its own.
        ToolbarItem(placement: .topBarTrailing) { HStack(spacing: 0) { actions } }
    }

    @ViewBuilder private var actions: some View {
        Button("New session", systemImage: "plus.bubble") { app.newSession(with: bot) }.disabled(bot.state != .ready)
        @Bindable var route = app.route
        Button { route.isHistoryOpen = true } label: {
            Label("History", systemImage: "clock.arrow.circlepath")
                .overlay(alignment: .bottomTrailing) { dot }
        }
        .help("History")
        Menu("More", systemImage: "ellipsis") {
            if let session { Button("Rename Session", systemImage: "pencil") { app.route.renaming = session.id } }
            Button("Open Computer", systemImage: "macwindow") { app.route.isScreenOpen = true }.disabled(bot.state != .ready)
            if let session { TerminalItem(bot: bot, session: session) }
            Divider()
            settings
        }
        .help("More")
    }

    private var settings: some View {
        Button("Bot Settings", systemImage: "slider.horizontal.3") { app.route.showSettings(of: bot.id) }.help("Bot settings")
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
                BotFace(bot: bot, size: 30, doing: app.store.status(of: bot, lost: false)?.kind)
                Capped(width: titleWidth) {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(bot.name).font(.detail.weight(.semibold))
                        if let title = session?.title, !title.isEmpty { Text(title).font(.small).foregroundStyle(Color.inkSoft) }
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
#endif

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
            BotFace(bot: bot, size: 96, doing: app.store.status(of: bot, lost: false)?.kind, isLively: true)
            VStack(spacing: 0) {
                Text(title).font(.subtitle.weight(.semibold)).padding(.top, 18)
                Text(body).font(.detail).foregroundStyle(Color.inkSoft).multilineTextAlignment(.center).padding(.top, 6)
                if bot.state == .making, waits == nil { SetupBar().padding(.top, 22) }
                if bot.state == .failed { Button("Try again") { app.send(.retry(bot: bot.id, turn: nil)) }.buttonStyle(.cardPrimary).disabled(!app.isOnline).padding(.top, 18) }
            }
            .id(title)
            .transition(.opacity)
        }
        .frame(maxWidth: 320)
        .padding(24)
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
