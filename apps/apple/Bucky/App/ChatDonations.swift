import BuckyKit
import Intents

/// Tells the system whom the owner writes to, so their bots come first in its share sheet and its search.
enum ChatDonations {
    static func wrote(to bot: Bot, face: Data?) {
        #if os(iOS)
        let said = INSendMessageIntent(
            recipients: nil, outgoingMessageType: .outgoingMessageText, content: nil, speakableGroupName: INSpeakableString(spokenPhrase: bot.name),
            conversationIdentifier: bot.id, serviceName: nil, sender: nil, attachments: nil
        )
        if let face { said.setImage(INImage(imageData: face), forParameterNamed: \.speakableGroupName) }
        let interaction = INInteraction(intent: said, response: nil)
        interaction.direction = .outgoing
        interaction.groupIdentifier = bot.id
        interaction.donate()
        #endif
    }

    static func forget(_ bot: String) { INInteraction.delete(with: bot) }

    /// The chat that the owner picked among them.
    static func chat(in activity: NSUserActivity) -> String? { (activity.interaction?.intent as? INSendMessageIntent)?.conversationIdentifier }
}
