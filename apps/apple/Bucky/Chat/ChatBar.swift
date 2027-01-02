#if os(macOS)
import BuckyKit
import SwiftUI

/// Above a chat: whose it is, its sessions side by side, and what else can be done with it.
struct ChatBar: View {
    let bot: Bot
    let session: Session?
    @Environment(AppModel.self) private var app

    var body: some View {
        HStack(spacing: 4) {
            Button { app.route.showSettings(of: bot.id) } label: { BotName(bot: bot) }.buttonStyle(.plain).help("Bot settings").accessibilityHint("Opens its settings").layoutPriority(1)
            SessionTabs(bot: bot, open: session)
            HStack(spacing: 2) {
                Menu {
                    if let session { Button("Rename Session…") { app.route.renaming = session.id }.disabled(!app.isOnline) }
                    Button("Open Computer") { app.route.isScreenOpen = true }.disabled(bot.state != .ready)
                    if let session { TerminalItem(bot: bot, session: session) }
                } label: { GlyphView(.more, size: 22) }
                    .menuStyle(.button).buttonStyle(.glyph).menuIndicator(.hidden).accessibilityLabel("More").help("More")
                GlyphButton("History", .history) { app.route.isHistoryOpen = true }.overlay(alignment: .bottomTrailing) { NewsDot(mark: app.store.markElsewhere(than: session?.id, of: bot.id)) }
                GlyphButton("Bot settings", .info) { app.route.showSettings(of: bot.id) }
            }
            .fixedSize()
        }
    }
}

private struct BotName: View {
    let bot: Bot
    @Environment(AppModel.self) private var app
    @State private var isOver = false

    var body: some View {
        HStack(spacing: 7) {
            BotFace(bot: bot, size: 20, doing: app.store.status(of: bot, lost: false)?.kind)
            Text(bot.name).font(.detail.weight(.semibold)).lineLimit(1)
        }
        .padding(.horizontal, 8).frame(maxWidth: 200, alignment: .leading).fixedSize(horizontal: true, vertical: false).frame(height: 28)
        .background(Color.ink.opacity(isOver ? 0.05 : 0), in: .rect(cornerRadius: 8, style: .continuous))
        .contentShape(.rect)
        .onHover { isOver = $0 }
    }
}

/// Something waits in a session that is not open here.
private struct NewsDot: View {
    let mark: Store.Mark?

    var body: some View {
        if let color = mark == .needs ? Color.attention : mark == .unread ? Color.good : nil {
            Circle().fill(color).frame(width: 7, height: 7).padding(1.5).background(Color.surface, in: .circle).offset(x: -1.5, y: -1.5).allowsHitTesting(false)
        }
    }
}
#endif
