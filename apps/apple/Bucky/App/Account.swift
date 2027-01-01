import BuckyKit
import SwiftUI

/// What belongs to the account rather than to one of its bots, read when something shows it.
@Observable final class Account {
    private(set) var logins: ModelLogins?
    private(set) var plan: Plan?
    private(set) var notifications: NotificationSettings?
    private(set) var problem: String?
    private(set) var news: Announcement?
    /// Every update there was, the newest first.
    private(set) var updates: [Announcement]?
    /// It was seen without any agent, so the first steps show until there is a bot.
    private(set) var isNew = false
    @ObservationIgnored private let client: Client

    @ObservationIgnored private var askedForNews: ContinuousClock.Instant?

    private static let remembered = "is-set-up"

    init(client: Client) { self.client = client }

    /// Whether some agent was ever connected, which a bot needs to think with. Remembered here, so that a launch does not
    /// show the first steps for a moment; nil until known.
    var isSetUp: Bool? { logins?.wasConnected ?? (UserDefaults.standard.bool(forKey: Self.remembered) ? true : nil) }

    static func forget() { UserDefaults.standard.removeObject(forKey: remembered) }

    func loadLogins() async {
        await read {
            logins = try await client.modelLogins()
            UserDefaults.standard.set(isSetUp == true, forKey: Self.remembered)
            if isSetUp == false { isNew = true }
        }
    }

    func loadPlan() async { await read { plan = try await client.plan() } }

    func loadNotifications() async { await read { notifications = try await client.notifications() } }

    /// Moves at once, and back if the server did not take it.
    func notify(needs: Bool? = nil, finished: Bool? = nil) async {
        let before = notifications
        if let needs { notifications?.needs = needs }
        if let finished { notifications?.finished = finished }
        do {
            notifications = try await client.change(needs: needs, finished: finished)
            problem = nil
        } catch {
            notifications = before
            problem = BotSettings.couldNotSave
        }
    }

    /// Asked again each time the app comes to the front, but not each time its connection comes back.
    func loadNews() async {
        if let askedForNews, askedForNews.duration(to: .now) < .seconds(300) { return }
        askedForNews = .now
        do { news = try await client.announcement() } catch { askedForNews = nil }
    }

    func loadUpdates() async { await read { updates = try await client.announcements() } }

    func putNewsAway() {
        guard let seen = news else { return }
        news = nil
        Task { try? await client.putAway(seen) }
    }

    private func read(_ work: () async throws -> Void) async {
        do {
            try await work()
            problem = nil
        } catch is CancellationError {
        } catch { problem = error.localizedDescription }
    }
}
