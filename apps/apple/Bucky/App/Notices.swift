import BuckyKit
import Intents
import SwiftUI
@preconcurrency import UserNotifications

/// This device's notices: whether it may show them, which ones the owner has seen since, and what they do with one.
@Observable final class Notices: NSObject {
    enum Status: Hashable { case unknown, off, blocked, registering, on, failed(String) }

    private(set) var status = Status.unknown
    @ObservationIgnored weak var app: AppModel?
    @ObservationIgnored private var clearing: Task<Void, Never>?
    @ObservationIgnored private var counted: Int?

    private static let notRegistered = "Could not register this device for notifications."
    private var center: UNUserNotificationCenter { .current() }

    override init() {
        super.init()
        center.delegate = self
        Task { await PushedNotice.register() }
    }

    /// Reads what the device allows now, and registers it where it does.
    func refresh() async {
        switch await center.notificationSettings().authorizationStatus {
        case .notDetermined: status = .off
        case .denied: status = .blocked
        default: if status != .on, status != .registering { await register() }
        }
    }

    func turnOn() async {
        _ = try? await center.requestAuthorization(options: [.alert, .badge, .sound])
        await refresh()
    }

    private func register() async {
        guard let app, app.phase == .signedIn else { return }
        status = .registering
        do {
            guard try await app.client.canNotifyApps() else { return status = .failed("Push notifications are not configured on this server.") }
            Self.register()
        } catch { status = .failed(Self.notRegistered) }
    }

    /// Apple's word on where this app is told things.
    func registered(_ token: Data) {
        guard let app, let name = Bundle.main.bundleIdentifier else { return }
        Task {
            do {
                try await app.client.notify(device: token, app: name, isSandbox: Build.isDevelopment)
                status = .on
                count(app.store.needs.count)
                await app.account.loadNotifications()
            } catch { status = .failed(Self.notRegistered) }
        }
    }

    func notRegistered() { status = .failed(Self.notRegistered) }

    /// This device is nobody's now.
    func forget() {
        Self.unregister()
        center.removeAllDeliveredNotifications()
        center.setBadgeCount(0)
        INInteraction.deleteAll()
        (status, counted) = (.unknown, nil)
    }

    #if DEBUG
    /// Shows the push in a file as its extension would, which the simulator does not run for a push of its own.
    func rehearse(_ file: String) {
        guard let push = try? Data(contentsOf: URL(filePath: file)), let info = (try? JSONSerialization.jsonObject(with: push)) as? [String: Any], let notice = PushedNotice(info), let words = (info["aps"] as? [String: Any])?["alert"] as? [String: String] else { return }
        let made = UNMutableNotificationContent()
        (made.title, made.subtitle, made.body) = (words["title"] ?? "", words["subtitle"] ?? "", words["body"] ?? "")
        (made.userInfo, made.sound, made.threadIdentifier) = (info, .default, notice.path)
        guard let content = made.copy() as? UNNotificationContent else { return }
        Task {
            try? await Task.sleep(for: .seconds(3))
            let dressed = await notice.dressed(content, face: Shelf().face(of: notice.bot))
            try? await center.add(UNNotificationRequest(identifier: UUID().uuidString, content: dressed, trigger: nil))
        }
    }
    #endif

    // MARK: Seen since

    /// Takes back what still shows of the chats that the owner saw, here or on another device.
    func clearSeen() {
        guard clearing == nil else { return }
        clearing = Task {
            try? await Task.sleep(for: .milliseconds(400))
            clearing = nil
            guard let app else { return }
            await clear { notice in
                guard let session = app.site.place(of: notice)?.session, let message = notice.message else { return false }
                return message <= app.store.seen(in: session)
            }
        }
    }

    func clear(_ seen: SeenElsewhere) async { await clear(where: seen.covers) }

    /// How many things need the owner, on the app's icon.
    func count(_ needs: Int) {
        guard status == .on, needs != counted else { return }
        counted = needs
        center.setBadgeCount(needs)
    }

    private func clear(where isSeen: (PushedNotice) -> Bool) async {
        let seen = await Self.shown().filter { isSeen($0.notice) }.map(\.id)
        if !seen.isEmpty { center.removeDeliveredNotifications(withIdentifiers: seen) }
    }

    private struct Shown: Sendable { let id: String, notice: PushedNotice }

    private nonisolated static func shown() async -> [Shown] {
        await UNUserNotificationCenter.current().deliveredNotifications().compactMap { shown in
            PushedNotice(shown.request.content.userInfo).map { Shown(id: shown.request.identifier, notice: $0) }
        }
    }

    // MARK: What the owner does with one

    private func isInView(_ notice: PushedNotice) -> Bool {
        guard let app, app.presence.isInFront, let session = app.site.place(of: notice)?.session else { return false }
        return app.route.visible == session
    }

    private func act(_ action: String, words: String?, on notice: PushedNotice, from name: String) async {
        guard let app, let place = app.site.place(of: notice), app.phase == .signedIn else { return }
        if action == UNNotificationDefaultActionIdentifier {
            if notice.account == nil || notice.account == app.store.account {
                app.open(place.bot, session: place.session, message: place.message)
            }
            return
        }
        guard !notice.openOnly else { return }
        let choice = notice.choice(for: action)
        let typed = action == PushedNotice.reply ? words?.trimmed : nil
        guard let answer = choice.map({ notice.answers[$0] }) ?? typed, !answer.isEmpty else { return }
        guard let account = notice.account, app.store.account == nil || account == app.store.account, let session = place.session, let message = place.message, message > 0 else {
            await failed("Open the original chat in Bucky to reply.", on: notice, from: name)
            return
        }
        do {
            try await app.client.quickReply(answer, to: place.bot, in: session, account: account, message: message, choice: choice)
        } catch {
            guard app.phase == .signedIn, app.store.account == account else { return }
            let stale = (error as? APIError)?.status == 409
            if let typed { app.draft(for: session).say(typed) }
            let reason = stale ? "This chat has changed." : "Couldn’t confirm delivery."
            let next = typed == nil ? "Open Bucky to check the chat." : "Your reply is saved as a draft. Check the chat before sending."
            await failed(reason + " " + next, on: notice, from: name)
        }
    }

    private func failed(_ reason: String, on notice: PushedNotice, from name: String) async {
        let content = UNMutableNotificationContent()
        (content.title, content.body) = (name, reason)
        content.userInfo = ["bot": notice.bot, "url": notice.path]
        content.userInfo["account"] = notice.account
        try? await center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }
}

// The system calls these where it likes.
extension Notices: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        let notice = PushedNotice(notification.request.content.userInfo)
        nonisolated(unsafe) let done = done
        Task { @MainActor in done(notice.map(isInView) == true ? [] : [.banner, .list, .sound]) }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        let content = response.notification.request.content
        let (notice, name, action) = (PushedNotice(content.userInfo), content.title, response.actionIdentifier)
        let words = (response as? UNTextInputNotificationResponse)?.userText
        nonisolated(unsafe) let done = done
        Task { @MainActor in
            if let notice { await act(action, words: words, on: notice, from: name) }
            done()
        }
    }
}

extension Site {
    func place(of notice: PushedNotice) -> (bot: String, session: String?, message: Int?)? {
        guard let destination = URL(string: origin + notice.path).flatMap(place), destination.bot == notice.bot else { return nil }
        return destination
    }
}

/// How this app was built.
enum Build {
    /// Apple tells such a build things through a service of their own.
    static let isDevelopment: Bool = {
        #if targetEnvironment(simulator)
        true
        #else
        #if os(macOS)
        let profile = Bundle.main.bundleURL.appending(path: "Contents/embedded.provisionprofile")
        #else
        let profile = Bundle.main.bundleURL.appending(path: "embedded.mobileprovision")
        #endif
        // A build from the store has no profile.
        guard let data = try? Data(contentsOf: profile) else { return false }
        return String(decoding: data, as: UTF8.self).contains(#/aps-environment</key>\s*<string>development/#)
        #endif
    }()
}

#if os(macOS)
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        Menus.keepShortcutsCurrent()
        // It then runs for its notices and what this Mac lends, and shows itself once it is asked to.
        if LoginItem.openedApp { NSApp.hide(nil) }
    }

    func application(_ application: NSApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) { AppModel.current?.notices.registered(token) }
    func application(_ application: NSApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) { AppModel.current?.notices.notRegistered() }

    func application(_ application: NSApplication, didReceiveRemoteNotification info: [String: Any]) {
        guard let seen = SeenElsewhere(info) else { return }
        Task { await AppModel.current?.notices.clear(seen) }
    }
}

private extension Notices {
    static func register() { NSApplication.shared.registerForRemoteNotifications() }
    static func unregister() { NSApplication.shared.unregisterForRemoteNotifications() }
}
#else
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) { AppModel.current?.notices.registered(token) }
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) { AppModel.current?.notices.notRegistered() }

    func application(_ application: UIApplication, didReceiveRemoteNotification info: [AnyHashable: Any], fetchCompletionHandler done: @escaping (UIBackgroundFetchResult) -> Void) {
        guard let seen = SeenElsewhere(info) else { return done(.noData) }
        Task {
            await AppModel.current?.notices.clear(seen)
            done(.newData)
        }
    }
}

private extension Notices {
    static func register() { UIApplication.shared.registerForRemoteNotifications() }
    static func unregister() { UIApplication.shared.unregisterForRemoteNotifications() }
}
#endif
