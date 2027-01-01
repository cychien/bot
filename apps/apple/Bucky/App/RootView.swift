import BuckyKit
import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        content
            .foregroundStyle(Color.ink)
            .tint(Color.ink)
            .toggleStyle(OwnSwitch())
            .modifier(FileViewer())
            .modifier(LinkOpener())
            .environment(\.endWriting) {
                #if os(macOS)
                NSApp.keyWindow?.makeFirstResponder(nil)
                #else
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                #endif
            }
            .alert("Bucky", isPresented: Binding { app.problem != nil } set: { if !$0 { app.problem = nil } }) {} message: { Text(app.problem ?? "") }
            .notesUse(app.presence)
            .onOpenURL { app.open($0) }
            .onContinueUserActivity("INSendMessageIntent") { if let chat = ChatDonations.chat(in: $0) { app.open(chat: chat) } }
    }

    @ViewBuilder private var content: some View {
        switch app.phase {
        case .signedOut: SignInView()
        case .signedIn: SignedInView()
        }
    }
}

private struct SignedInView: View {
    @Environment(AppModel.self) private var app
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var width
    #endif

    var body: some View {
        @Bindable var route = app.route
        layout
            .sheet(isPresented: $route.isMakingBot) { NewBotView(besides: app.store.bots) }
            #if os(macOS)
            .modifier(LendingQuestion())
            #else
            .sheet(item: Binding { app.route.settings.first } set: { if $0 == nil { app.route.settings = [] } }) { BotSettingsView(bot: $0.id) }
            .sheet(item: Binding { isFree ? app.account.news : nil } set: { if $0 == nil { app.account.putNewsAway() } }) { AnnouncementSheet(news: $0) }
            #endif
    }

    #if os(iOS)
    /// Nothing that the owner is in the middle of would be covered.
    private var isFree: Bool {
        let route = app.route
        return route.section == .bots && !route.isMakingBot && !route.isReadingNews && route.settings.isEmpty && !app.account.isNew && (width != .compact || route.bot == nil)
    }
    #endif

    @ViewBuilder private var layout: some View {
        #if os(iOS)
        if width == .compact { PhoneView() } else { PadView() }
        #else
        DeskView()
        #endif
    }
}

/// A link in a chat opens a file of the bot, a place in this app, or the browser.
private struct LinkOpener: ViewModifier {
    @Environment(AppModel.self) private var app
    @Environment(\.openWorkspaceFile) private var openWorkspaceFile

    func body(content: Content) -> some View {
        content.environment(\.openURL, OpenURLAction { url in
            if let file = Links.file(url), let bot = app.route.bot {
                openWorkspaceFile?.open(bot, file.path)
                return .handled
            }
            return app.open(url) ? .handled : .systemAction
        })
    }
}

#if os(iOS)
/// One column: three tabs, and a chat over them.
private struct PhoneView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        @Bindable var route = app.route
        TabView(selection: $route.section) {
            Tab("Bots", systemImage: "bubble.left.and.bubble.right", value: Route.Section.bots) {
                NavigationStack { BotList().navigationDestination(item: chat(over: .bots), destination: chat).navigationDestination(isPresented: $route.isReadingNews) { WhatsNewView() } }
            }
            Tab("Inbox", systemImage: "tray", value: Route.Section.inbox) {
                NavigationStack { InboxView().navigationDestination(item: chat(over: .inbox), destination: chat) }
            }
            .badge(app.store.inboxUnread)
            Tab("Settings", systemImage: "gearshape", value: Route.Section.settings) {
                NavigationStack { SettingsView() }
            }
        }
    }

    private func chat(over home: Route.Section) -> Binding<String?> {
        Binding { app.route.home == home ? app.route.bot : nil } set: { if app.route.home == home { app.route.bot = $0 } }
    }

    private func chat(_ bot: String) -> some View { ChatScreen(bot: bot).toolbarVisibility(.hidden, for: .tabBar) }
}
#endif

#if os(iOS)
/// Bots beside the chat, on an iPad.
private struct PadView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        @Bindable var route = app.route
        NavigationSplitView {
            Sidebar().navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 340)
        } detail: {
            NavigationStack { detail.navigationDestination(isPresented: $route.isReadingNews) { WhatsNewView() } }
        }
        .task(id: app.store.isLoaded) {
            guard app.route.bot == nil, app.route.section == .bots, let first = app.store.bots.first else { return }
            app.open(first.id)
        }
    }

    @ViewBuilder private var detail: some View {
        switch app.route.section {
        case .bots: if let bot = app.route.bot { ChatScreen(bot: bot) } else { NoChat() }
        case .inbox: InboxView()
        case .settings: SettingsView()
        }
    }
}
#endif

struct NoChat: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if app.account.isNew { WelcomeView() } else { Image("BuckyFound").resizable().scaledToFit().frame(height: 150).accessibilityHidden(true) }
    }
}
