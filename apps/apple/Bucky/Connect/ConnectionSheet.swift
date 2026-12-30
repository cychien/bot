import BuckyKit
import SwiftUI

/// Connects a bot to a service that has its own sign-in, or changes what it may do there.
struct ConnectionSheet: View {
    let service: ConnectedApp
    let bot: Bot
    let settings: BotSettings

    var body: some View {
        switch service {
        case .google: GooglePanel(bot: bot, settings: settings)
        case .github: GitHubPanel(bot: bot, settings: settings)
        case .slack: SlackPanel(bot: bot, settings: settings)
        }
    }
}

extension ConnectedApp {
    var logo: Image {
        switch self {
        case .google: Image("GoogleLogo")
        case .slack: Image("SlackLogo")
        case .github: Image("GitHubLogo")
        }
    }
}
