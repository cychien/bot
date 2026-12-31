import BuckyKit
import SwiftUI

/// The menu bar of a Mac and an iPad, and its shortcuts. What each menu holds is a view, since only a view follows the app.
struct Menus: Commands {
    let app: AppModel

    var body: some Commands {
        #if os(macOS)
        CommandGroup(replacing: .sidebar) { SidebarItem(app: app) }
        CommandGroup(replacing: .appSettings) { SettingsItem(app: app) }
        CommandGroup(replacing: .help) {}
        CommandGroup(replacing: .saveItem) { CloseItems(app: app) }
        #endif
        CommandGroup(replacing: .newItem) { NewItems(app: app) }
        CommandMenu("Go") { PlaceItems(app: app) }
        CommandMenu("Bot") { BotItems(app: app) }
    }

    #if os(macOS)
    /// SwiftUI brings a menu up to date only as it opens. A shortcut would find it as it was before.
    static func keepShortcutsCurrent() {
        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            if event.modifierFlags.contains(.command) {
                for menu in NSApp.mainMenu?.items.compactMap(\.submenu) ?? [] { menu.delegate?.menuNeedsUpdate?(menu) }
            }
            return event
        }
    }
    #endif
}

#if os(macOS)
private struct SidebarItem: View {
    let app: AppModel

    var body: some View {
        Item(title: app.route.isSidebarHidden ? "Show Sidebar" : "Hide Sidebar", key: "s", modifiers: [.command, .control]) { withAnimation(.snappy(duration: 0.28)) { app.route.isSidebarHidden.toggle() } }
            .disabled(app.phase != .signedIn)
    }
}
#endif

#if os(macOS)
/// The shortcut closes what is open in front: a tab while there are others, else the window.
private struct CloseItems: View {
    let app: AppModel

    var body: some View {
        let tab = app.tabInFront
        if let tab { Button("Close Tab") { app.closeTab(tab) }.keyboardShortcut("w") }
        Button("Close Window") { NSApp.sendAction(#selector(NSWindow.performClose), to: nil, from: nil) }.keyboardShortcut("w", modifiers: tab == nil ? .command : [.command, .shift])
        Button("Close All") { for window in NSApp.windows where window.isVisible && window.styleMask.contains(.closable) { window.performClose(nil) } }.keyboardShortcut("w", modifiers: [.command, .option])
    }
}
#endif

private struct SettingsItem: View {
    let app: AppModel

    var body: some View {
        Item(title: "Settings…", key: ",") { app.route.section = .settings }.disabled(app.phase != .signedIn)
    }
}

private struct NewItems: View {
    let app: AppModel

    var body: some View {
        let bot = app.openBot
        Item(title: "New Session", key: "n") { if let bot { app.newSession(with: bot) } }.disabled(bot?.state != .ready)
        Item(title: "New Bot…", key: "n", modifiers: [.command, .shift]) { app.route.isMakingBot = true }.disabled(app.phase != .signedIn)
    }
}

private struct PlaceItems: View {
    let app: AppModel

    var body: some View {
        Item(title: "Inbox", key: "0") { app.route.section = .inbox }.disabled(app.phase != .signedIn)
        Divider()
        ForEach(Array((app.phase == .signedIn ? app.store.bots : []).prefix(9).enumerated()), id: \.element.id) { at, bot in
            Item(title: bot.name, key: KeyEquivalent(Character("\(at + 1)"))) { app.open(bot.id) }
        }
    }
}

private struct BotItems: View {
    let app: AppModel

    var body: some View {
        let bot = app.openBot
        let session = bot == nil ? nil : app.route.session.flatMap { app.store.sessions[$0] }
        Group {
            Item(title: "History…", key: "y") { app.route.isHistoryOpen = true }
            Item(title: "Open Computer", key: "o", modifiers: [.command, .shift]) { app.route.isScreenOpen = true }.disabled(bot?.state != .ready)
            Item(title: session?.view == .terminal ? "Back to Chat" : "Open in Terminal", key: "t", modifiers: [.command, .shift]) { if let session { session.view == .terminal ? app.closeTerminal(of: session) : app.openTerminal(of: session) } }
                .disabled(bot.flatMap { bot in session.map { !app.canSwitchTerminal($0, of: bot) } } ?? true)
            Item(title: "Rename Session…") { app.route.renaming = session?.id }.disabled(session == nil)
            #if os(macOS)
            Divider()
            Item(title: "Next Tab", key: "]", modifiers: [.command, .shift]) { if let session { app.openTab(beside: session, by: 1) } }.disabled(bot.map { app.store.tabs(of: $0.id).count < 2 } ?? true)
            Item(title: "Previous Tab", key: "[", modifiers: [.command, .shift]) { if let session { app.openTab(beside: session, by: -1) } }.disabled(bot.map { app.store.tabs(of: $0.id).count < 2 } ?? true)
            #endif
            Divider()
            Item(title: "Stop", key: ".") { if let session { app.stop(session) } }.disabled(session.map { !app.store.conversation($0).standing.isBusy } ?? true)
        }
        .disabled(bot == nil || !app.route.settings.isEmpty)
        Divider()
        Item(title: "Bot Settings", key: "i") { if let bot { app.route.showSettings(of: bot.id) } }.disabled(bot == nil)
    }
}

/// Whatever it does shows in the main window, which may be closed.
private struct Item: View {
    let title: String
    var key: KeyEquivalent?
    var modifiers = EventModifiers.command
    let act: () -> Void
    #if os(macOS)
    @Environment(\.openWindow) private var openWindow
    #endif

    var body: some View {
        Button(title) {
            #if os(macOS)
            openWindow(id: "main")
            #endif
            act()
        }
        .keyboardShortcut(key.map { KeyboardShortcut($0, modifiers: modifiers) })
    }
}
