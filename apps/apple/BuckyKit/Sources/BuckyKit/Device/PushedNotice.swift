import CryptoKit
import Foundation
import Intents
@preconcurrency import UserNotifications

/// What a push says beside its words (services/chat/src/pushes.ts): whom it is from and where it leads.
public struct PushedNotice: Hashable, Sendable {
    public let bot: String
    /// Where it leads in Bucky, as a path.
    public let path: String
    /// What settles it, each in one tap.
    public let answers: [String]

    public init?(_ info: [AnyHashable: Any]) {
        guard let bot = info["bot"] as? String, let path = info["url"] as? String else { return nil }
        (self.bot, self.path, answers) = (bot, path, info["answers"] as? [String] ?? [])
    }

    /// The message it tells of.
    public var message: Int? { URLComponents(string: path)?.queryItems?.first { $0.name == "message" }?.value.flatMap(Int.init) }

    /// The answer that a button of the notice stood for.
    public func answer(to action: String) -> String? {
        guard action.hasPrefix(Self.answer), let at = Int(action.dropFirst(Self.answer.count)), answers.indices.contains(at) else { return nil }
        return answers[at]
    }

    public static let reply = "reply"
    private static let answer = "answer."
    private static let chat = "chat"

    /// The buttons under a notice: its answers, and the owner's own words.
    public var category: UNNotificationCategory {
        let own = UNTextInputNotificationAction(identifier: Self.reply, title: "Reply", options: [], textInputButtonTitle: "Send", textInputPlaceholder: "Message")
        let buttons = answers.enumerated().map { UNNotificationAction(identifier: Self.answer + String($0.offset), title: $0.element, options: []) }
        return UNNotificationCategory(identifier: categoryName, actions: buttons + [own], intentIdentifiers: [], options: [])
    }

    private var categoryName: String {
        guard !answers.isEmpty else { return Self.chat }
        return Self.answer + SHA256.hash(data: Data(answers.joined(separator: "\n").utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
    }

    /// The buttons of the notices that still show, with its own.
    func categories(beside known: Set<UNNotificationCategory>, shown: Set<String>) -> Set<UNNotificationCategory> {
        known.filter { ($0.identifier == Self.chat || shown.contains($0.identifier)) && $0.identifier != categoryName }.union([category])
    }

    /// The notice as a message from its bot, which the system shows with the bot's face, and with its buttons in place.
    public func dressed(_ content: UNNotificationContent, face: Data?) async -> UNNotificationContent {
        guard let own = content.mutableCopy() as? UNMutableNotificationContent else { return content }
        own.categoryIdentifier = categoryName
        let center = UNUserNotificationCenter.current()
        let (known, shown) = await (center.notificationCategories(), center.deliveredNotifications())
        center.setNotificationCategories(categories(beside: known, shown: Set(shown.map(\.request.content.categoryIdentifier))))
        let picture = face.map(INImage.init(imageData:))
        let sender = INPerson(
            personHandle: INPersonHandle(value: bot, type: .unknown), nameComponents: nil, displayName: content.title,
            image: picture, contactIdentifier: nil, customIdentifier: bot
        )
        // What the chat is about shows as the name of a group would, which takes more than one to be told.
        let about = content.subtitle.isEmpty ? nil : INSpeakableString(spokenPhrase: content.subtitle)
        let owner = INPerson(personHandle: INPersonHandle(value: "owner", type: .unknown), nameComponents: nil, displayName: nil, image: nil, contactIdentifier: nil, customIdentifier: nil, isMe: true, suggestionType: .none)
        let said = INSendMessageIntent(
            recipients: about == nil ? nil : [owner, sender], outgoingMessageType: .outgoingMessageText, content: content.body, speakableGroupName: about,
            conversationIdentifier: content.threadIdentifier, serviceName: nil, sender: sender, attachments: nil
        )
        #if !os(macOS)
        said.setImage(picture, forParameterNamed: \.speakableGroupName)
        #endif
        let interaction = INInteraction(intent: said, response: nil)
        interaction.direction = .incoming
        try? await interaction.donate()
        return (try? own.updating(from: said)) ?? own
    }
}

/// A chat that the owner saw on another device, as a push of its own says it.
public struct SeenElsewhere: Hashable, Sendable {
    public let thread: String
    public let through: Int

    public init?(_ info: [AnyHashable: Any]) {
        guard let seen = info["seen"] as? [String: Any], let thread = seen["place"] as? String, let through = seen["through"] as? Int else { return nil }
        (self.thread, self.through) = (thread, through)
    }

    /// The owner saw what the notice is about.
    public func covers(_ notice: PushedNotice) -> Bool {
        let parts = notice.path.split(separator: "?", maxSplits: 1)
        guard parts.first.map(String.init) == thread else { return false }
        return notice.message.map { $0 <= through } ?? true
    }
}
