import BuckyKit
import UserNotifications

/// Gives a notice its bot's face and its buttons before it shows.
nonisolated final class NotificationService: UNNotificationServiceExtension {
    override func didReceive(_ request: UNNotificationRequest, withContentHandler show: @escaping (UNNotificationContent) -> Void) {
        let content = request.content
        guard let notice = PushedNotice(content.userInfo) else { return show(content) }
        nonisolated(unsafe) let (plain, show) = (content, show)
        Task { show(await notice.dressed(plain, face: Shelf().face(of: notice.bot))) }
    }
}
