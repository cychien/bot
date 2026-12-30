import BuckyKit
import SwiftUI

/// Everything beside the chat, on an iPad and a Mac.
struct Sidebar: View {
    @Environment(AppModel.self) private var app

    private enum Place: Hashable { case bot(String), inbox, settings }

    /// The rows below stand under those of the list, which each system insets and rounds its own way.
    #if os(iOS)
    private static let (inset, height, radius) = (CGFloat(17), CGFloat(44), CGFloat(20))
    #else
    private static let (inset, height, radius) = (CGFloat(10), CGFloat(34), CGFloat(9))
    #endif

    var body: some View {
        List(selection: place) {
            Section {
                ForEach(app.store.bots) { bot in
                    BotRow(bot: bot, size: 34).tag(Place.bot(bot.id)).botMenu(bot)
                        #if os(macOS)
                        .listRowBackground(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(place.wrappedValue == .bot(bot.id) ? Color.chosen : .clear).padding(.horizontal, 10).background(QuietSelection()))
                        #endif
                }
                .onMove { from, to in app.arrangeBots(from: from, to: to) }
            }
        }
        .listStyle(.sidebar)
        .overlay { if app.store.bots.isEmpty, app.store.isLoaded, !app.account.isNew { Button("Create bot") { app.route.isMakingBot = true }.buttonStyle(.cardPrimary) } }
        .safeAreaBar(edge: .bottom) {
            VStack(spacing: 2) {
                if app.connection == .offline { OfflineLine().frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.bottom, 6) }
                row("Inbox", "tray", .inbox, count: app.store.needs.count)
                row("Settings", "gearshape", .settings)
            }
            .padding(.horizontal, Self.inset).padding(.bottom, 10)
        }
        .toolbar {
            #if os(iOS)
            ToolbarItem(placement: .topBarLeading) { Wordmark().padding(.leading, 10) }.sharedBackgroundVisibility(.hidden)
            #endif
            ToolbarItem(placement: .primaryAction) { Button("New bot", systemImage: "plus") { app.route.isMakingBot = true }.help("New bot") }
        }
    }

    private var place: Binding<Place?> {
        Binding {
            switch app.route.section {
            case .bots: app.route.bot.map(Place.bot)
            case .inbox, .settings: nil
            }
        } set: {
            if case .bot(let id) = $0, id != app.route.bot || app.route.section != .bots || !app.route.settings.isEmpty { app.open(id) }
        }
    }

    private func row(_ title: String, _ symbol: String, _ section: Route.Section, count: Int = 0) -> some View {
        Button { app.route.section = section } label: {
            HStack(spacing: 10) {
                Image(systemName: symbol).frame(width: 22)
                Text(title)
                Spacer()
                if count > 0 {
                    Text(count, format: .number).font(.caption.weight(.semibold)).foregroundStyle(.white)
                        .padding(.horizontal, 6).frame(minWidth: 20, minHeight: 20).background(Color.attention, in: .capsule)
                }
            }
            .padding(.horizontal, 10).frame(minHeight: Self.height)
            .background(app.route.section == section ? AnyShapeStyle(Color.chosen) : AnyShapeStyle(.clear), in: .rect(cornerRadius: Self.radius, style: .continuous))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(app.route.section == section ? .isSelected : [])
    }
}

#if os(macOS)
/// Where the list has the focus, the system would paint its chosen row in the accent color, which is ink here.
private struct QuietSelection: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { Finder() }
    func updateNSView(_ view: NSView, context: Context) {}

    private final class Finder: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            let above = sequence(first: self as NSView, next: \.superview)
            above.lazy.compactMap { $0 as? NSTableView }.first?.selectionHighlightStyle = .none
        }
    }
}
#endif
