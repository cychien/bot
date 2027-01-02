import BuckyKit
import SwiftUI

/// The owner's bots on a phone, in the order they gave them.
struct BotList: View {
    @Environment(AppModel.self) private var app

    /// The first steps have the page to themselves.
    private var isWelcome: Bool { app.account.isNew && app.store.isLoaded && app.store.bots.isEmpty }

    var body: some View {
        List {
            if app.connection == .offline { OfflineLine().listRowSeparator(.hidden) }
            ForEach(app.store.bots) { bot in
                Button { app.open(bot.id) } label: { BotRow(bot: bot, size: 44) }
                    .buttonStyle(.plain)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets(top: 7, leading: 20, bottom: 7, trailing: 20))
                    .listRowBackground(Color.clear)
                    .botMenu(bot)
            }
            .onMove { from, to in app.arrangeBots(from: from, to: to) }
        }
        .listStyle(.plain)
        .overlay { if app.store.bots.isEmpty { NoBots() } }
        .background(Color.page)
        .toolbar {
            if !isWelcome {
                #if os(iOS)
                ToolbarItem(placement: .topBarLeading) { Wordmark() }.sharedBackgroundVisibility(.hidden)
                #endif
                ToolbarItem(placement: .primaryAction) { Button("New bot", systemImage: "plus") { app.route.isMakingBot = true } }
            }
        }
    }
}

struct Wordmark: View {
    #if os(iOS)
    @ScaledMetric(relativeTo: .title2) private var height = 20
    #endif

    var body: some View {
        Group {
            #if os(iOS)
            Image("BuckyWordmark").resizable().scaledToFit().frame(height: height).offset(y: 2).foregroundStyle(Color.ink)
            #else
            HStack(spacing: 8) {
                Image("BuckyMark").resizable().scaledToFit().frame(height: 22)
                Text("Bucky").font(.heading)
            }
            #endif
        }
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Bucky")
        .accessibilityAddTraits(.isHeader)
    }
}

extension View {
    /// The name of a page that a tab opens, in the size of the wordmark on the first one.
    func tabTitle(_ title: String) -> some View {
        #if os(iOS)
        navigationTitle(title).toolbarTitleDisplayMode(.inline).toolbar(removing: .title)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Text(title).font(.pageTitle).fixedSize().accessibilityAddTraits(.isHeader) }.sharedBackgroundVisibility(.hidden)
            }
        #else
        environment(\.pageTitle, title).navigationTitle(title).toolbar(removing: .title)
        #endif
    }
}


struct OfflineLine: View {
    var body: some View {
        Label("Offline. Showing what was loaded.", systemImage: "wifi.slash").font(.note).foregroundStyle(Color.inkFaint)
    }
}

private struct NoBots: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if app.store.isLoaded, app.account.isNew {
            WelcomeView()
        } else if app.store.isLoaded {
            VStack(spacing: 18) {
                Image("BuckyFound").resizable().scaledToFit().frame(height: 160).accessibilityHidden(true)
                Text("You don’t have any bots yet.").foregroundStyle(Color.inkSoft)
                Button("Create bot") { app.route.isMakingBot = true }.buttonStyle(.cardPrimary)
            }
        } else if app.connection == .offline {
            Text("You’re offline. Your bots show here once you’re back.").foregroundStyle(Color.inkSoft).multilineTextAlignment(.center).padding(40)
        } else {
            ProgressView().controlSize(.large)
        }
    }
}

/// A bot with what its owner should know of it.
struct BotRow: View {
    let bot: Bot
    var size: CGFloat = 36

    @Environment(AppModel.self) private var app
    @State private var isOver = false
    /// On a page of its own, not in a sidebar.
    private var isLarge: Bool { size >= 44 }

    var body: some View {
        let status = app.store.status(of: bot, lost: app.isLost(bot))
        let unread = app.store.newestUnread(of: bot.id)
        HStack(spacing: size * 0.28) {
            BotFace(bot: bot, size: size, news: unread?.message, doing: status?.kind, isNoticed: isOver)
                .overlay(alignment: .bottomTrailing) { StatusDot(kind: status?.kind, isUnread: unread != nil, size: size) }
                .modifier(OpensReply(bot: bot.id, reply: status?.kind == .needs ? unread : nil))
            VStack(alignment: .leading, spacing: 2) {
                Text(bot.name).font(isLarge ? .heading : .chat.weight(.medium)).lineLimit(1)
                if let status {
                    Text(status.line).font(isLarge ? .detail : .note).lineLimit(1)
                        .fontWeight(status.kind == .needs && !isLarge ? .medium : .regular)
                        .foregroundStyle(status.kind == .needs ? Color.attention : Color.inkFaint)
                }
            }
            Spacer(minLength: 0)
        }
        .frame(minHeight: size)
        .contentShape(.rect)
        .onHover { isOver = $0 }
        .animation(.snappy(duration: 0.25), value: status)
        .accessibilityElement(children: .combine)
        .accessibilityLabel([bot.name, status?.line, unread == nil ? nil : "New reply"].compactMap(\.self).joined(separator: ", "))
    }
}

/// With both something to decide and a new reply, the face leads to the reply.
private struct OpensReply: ViewModifier {
    let bot: String
    let reply: Store.Place?
    @Environment(AppModel.self) private var app

    func body(content: Content) -> some View {
        if let reply { content.onTapGesture { app.open(bot, session: reply.session, message: reply.message) } } else { content }
    }
}

private struct StatusDot: View {
    let kind: BotStatus.Kind?
    let isUnread: Bool
    let size: CGFloat

    var body: some View {
        let dot = size >= 44 ? 11.0 : 9.0
        Group {
            switch kind {
            case .needs: Circle().fill(Color.attention)
            case .working: Spinner(color: .hat, line: dot * 0.24)
            case .quiet, nil: if isUnread { Circle().fill(Color.good) }
            }
        }
        .frame(width: dot, height: dot)
        .padding(dot * 0.3)
        .background { if kind == .needs || kind == .working || isUnread { Circle().fill(Color.page) } }
        .offset(x: dot * 0.25, y: dot * 0.2)
    }
}

/// A ring that turns while work goes on.
struct Spinner: View {
    var color = Color.inkFaint
    var line: CGFloat = 2
    @Environment(\.accessibilityReduceMotion) private var isCalm

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: isCalm)) { moment in
            Circle().trim(from: 0, to: 0.72)
                .stroke(color, style: StrokeStyle(lineWidth: line, lineCap: .round))
                .rotationEffect(.degrees(moment.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 0.9) / 0.9 * 360))
        }
        .padding(line / 2)
    }
}

extension View {
    func botMenu(_ bot: Bot) -> some View { modifier(BotMenu(bot: bot)) }
}

private struct BotMenu: ViewModifier {
    let bot: Bot
    @Environment(AppModel.self) private var app

    func body(content: Content) -> some View {
        content.contextMenu {
            Button("New Session", systemImage: "plus.bubble") { app.newSession(with: bot) }.disabled(bot.state != .ready)
            Button("Bot Settings", systemImage: "slider.horizontal.3") { app.route.showSettings(of: bot.id) }
        }
    }
}
