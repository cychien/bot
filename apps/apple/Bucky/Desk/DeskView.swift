#if os(macOS)
import BuckyKit
import SwiftUI

/// The Mac's window: the bots on the desk, and beside them a chat, a page, or what a bot is.
struct DeskView: View {
    @Environment(AppModel.self) private var app
    @State private var isFullScreen = false

    var body: some View {
        let isHidden = app.route.isSidebarHidden
        let inset = DeskFrame.inset(isFullScreen: isFullScreen)
        HStack(spacing: 0) {
            if !isHidden { DeskSidebar(inset: inset).frame(width: DeskFrame.side).transition(.move(edge: .leading)) }
            page
                .environment(\.barInset, isHidden ? inset + GlyphButtonStyle.side + 8 : 10)
                .environment(\.isSidebarHidden, isHidden)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .overlay(alignment: .topLeading) {
            if isHidden { SidebarToggle().frame(height: DeskFrame.bar).padding(.leading, inset) }
        }
        .background(Color.surface)
        .background { WindowLights(isFullScreen: $isFullScreen, isInFront: Bindable(app.route).isInFront) }
        .ignoresSafeArea()
        .task(id: app.store.isLoaded) {
            guard app.route.bot == nil, app.route.section == .bots, let first = app.store.bots.first else { return }
            app.open(first.id)
        }
    }

    @ViewBuilder private var page: some View {
        switch app.route.section {
        case .bots: if let place = app.route.settings.last { BotDesk(place: place) } else if let bot = app.route.bot { ChatScreen(bot: bot) } else { Paper { NoChat() } }
        case .inbox: Paper { InboxView() }
        case .settings: Paper { SettingsView() }
        case .plan: Paper { PlanView() }
        }
    }
}

struct SidebarToggle: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        GlyphButton(app.route.isSidebarHidden ? "Show sidebar" : "Hide sidebar", .sidebar, size: 15) { withAnimation(.snappy(duration: 0.28)) { app.route.isSidebarHidden.toggle() } }
    }
}
#endif
