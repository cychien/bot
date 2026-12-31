import BuckyKit
import SwiftUI

/// How many the Inbox lists, in the color of what needs the owner while any of them does.
struct InboxCount: View {
    @Environment(AppModel.self) private var app
    var font = Font.small.weight(.semibold)
    var size: CGFloat = 20

    var body: some View {
        let (count, needs) = (app.store.inboxUnread, app.store.needs.count)
        if count > 0 {
            Text(verbatim: count > 99 ? "99+" : String(count)).font(font).monospacedDigit().foregroundStyle(.white)
                .padding(.horizontal, size * 0.29).frame(minWidth: size, minHeight: size)
                .background(needs > 0 ? Color.needsFill : .newFill, in: .capsule)
                .accessibilityLabel(needs > 0 ? "\(count) in your inbox, \(needs) need you" : "\(count) in your inbox")
        }
    }
}
