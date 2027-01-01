import BuckyKit
import SwiftUI

/// Where the owner is in the app, whichever way the screen lays it out.
@Observable final class Route {
    #if os(macOS)
    enum Section: Hashable { case bots, inbox, settings, plan }
    #else
    enum Section: Hashable { case bots, inbox, settings }
    #endif

    var section = Section.bots { didSet { if section != oldValue { (settings, isReadingNews) = ([], false) } } }
    /// The Inbox shows only what needs the owner.
    var isInboxFiltered = false
    /// The tab of a phone whose list the open chat leads back to.
    private(set) var home = Section.bots
    /// The bot whose chat is open.
    var bot: String?
    private(set) var session: String?
    /// The message to show first, once.
    private(set) var message: Int?
    /// The session whose messages the owner can see now.
    var visible: String?
    /// The bot's screen is open over its chat.
    var isScreenOpen = false
    /// The open pages of a bot's settings, the one on top last. They lie over its chat.
    var settings: [Settings] = []
    /// The session being given another name.
    var renaming: String?
    var isHistoryOpen = false
    var isMakingBot = false
    /// The page of all updates lies over the list of bots, or over the chat on an iPad.
    var isReadingNews = false
    #if os(macOS)
    private static let hidden = "sidebar.hidden"
    /// Whether what is typed goes to the main window, and not to a preview, a computer or another app.
    var isInFront = false
    var isSidebarHidden = UserDefaults.standard.bool(forKey: hidden) { didSet { UserDefaults.standard.set(isSidebarHidden, forKey: Self.hidden) } }
    #endif
    /// How much room a chat has, for a terminal that opens in its place.
    @ObservationIgnored var room = CGSize(width: 640, height: 480)

    struct Settings: Identifiable, Hashable {
        /// The parts that have a page of their own.
        enum Page: Hashable { case automations, connections, skills, memory, worktrees, activity }

        let id: Bot.ID
        var page: Page?
    }

    func open(_ bot: String, session: String?, message: Int?, from home: Section = .bots) {
        (section, self.home) = (home, home)
        self.bot = bot
        self.session = session
        self.message = message
        (settings, isReadingNews) = ([], false)
    }

    func showSettings(of bot: String, at page: Settings.Page? = nil) { settings = [Settings(id: bot)] + (page.map { [Settings(id: bot, page: $0)] } ?? []) }

    func reached(_ message: Int) { if self.message == message { self.message = nil } }

    func reset() {
        (section, home) = (.bots, .bots)
        (bot, session, message, visible, settings, renaming) = (nil, nil, nil, nil, [], nil)
        (isScreenOpen, isHistoryOpen, isMakingBot, isReadingNews) = (false, false, false, false)
    }
}
