#if os(macOS)
import BuckyKit
import SwiftUI

/// A bot's computer in a window of its own, beside the chat that it was opened from.
struct ComputerWindow: Scene {
    static let id = "computer"

    /// Whose screen it is, and the session that may be using it.
    struct Place: Codable, Hashable {
        let bot: String
        let session: String?
    }

    let app: AppModel

    var body: some Scene {
        WindowGroup("Computer", id: Self.id, for: Place.self) { $place in
            Group {
                if let place, let bot = app.store.bot(place.bot), app.phase == .signedIn {
                    ComputerView(bot: bot, session: place.session.flatMap { app.store.sessions[$0] }, client: app.client).id(place)
                } else {
                    ContentUnavailableView("This computer is gone", systemImage: "macwindow")
                }
            }
            .frame(minWidth: 520, minHeight: 380)
            .font(.chat).foregroundStyle(Color.ink).tint(.ink)
            .environment(app)
        }
        .defaultSize(width: 1180, height: 800)
        .restorationBehavior(.disabled)
        .commandsRemoved()
    }
}
#endif
