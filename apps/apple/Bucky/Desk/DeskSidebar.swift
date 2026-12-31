#if os(macOS)
import BuckyKit
import SwiftUI

struct DeskSidebar: View {
    /// Where the window's three buttons end.
    let inset: CGFloat
    @Environment(AppModel.self) private var app
    @State private var isLeaving = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 2) {
                Wordmark()
                Spacer(minLength: 0)
                GlyphButton("New bot", .add, size: 15) { app.route.isMakingBot = true }.disabled(app.account.isNew)
                SidebarToggle()
            }
            .padding(.leading, inset).padding(.trailing, 12).frame(height: DeskFrame.bar)
            .background { BarHandle() }
            bots
            footer
        }
        .confirmationDialog("Sign out of Bucky?", isPresented: $isLeaving, titleVisibility: .visible) {
            Button("Sign out", role: .destructive) { Task { await app.signOut() } }
        } message: { Text("Your bots keep working. Messages that were not sent yet are lost.") }
    }

    private var openBot: String? { app.route.section == .bots ? app.route.bot : nil }

    private var bots: some View {
        List(selection: place) {
            Section {
                ForEach(app.store.bots) { bot in
                    BotRow(bot: bot, size: 34).tag(bot.id).botMenu(bot)
                        .listRowBackground(ChosenTile(isOn: openBot == bot.id).padding(.horizontal, 10).background(QuietSelection()))
                }
                .onMove { from, to in app.arrangeBots(from: from, to: to) }
            }
        }
        .listStyle(.sidebar)
        .scrollContentBackground(.hidden)
        .overlay { if app.store.bots.isEmpty, app.store.isLoaded, !app.account.isNew { Button("Create bot") { app.route.isMakingBot = true }.buttonStyle(.cardPrimary) } }
    }

    private var place: Binding<String?> {
        Binding {
            // A click on the row that is already selected tells nothing, and from a bot's settings it leads back to its chat.
            app.route.settings.isEmpty ? openBot : nil
        } set: {
            if let id = $0, id != app.route.bot || app.route.section != .bots || !app.route.settings.isEmpty { app.open(id) }
        }
    }

    private var footer: some View {
        VStack(spacing: 2) {
            if app.connection == .offline { OfflineLine().frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 10).padding(.bottom, 6) }
            Button { app.route.section = .inbox } label: {
                FooterRow(glyph: .inbox, title: "Inbox", isOn: app.route.section == .inbox, isWide: true) {
                    if app.store.needs.count > 0 {
                        Text(app.store.needs.count, format: .number).font(.system(size: 10, weight: .semibold)).foregroundStyle(.white)
                            .padding(.horizontal, 4.5).frame(minWidth: 16, minHeight: 16).background(Color.attention, in: .capsule)
                            .accessibilityLabel("\(app.store.needs.count) need you")
                    } else if app.store.inboxUnread > 0 { Circle().fill(Color.good).frame(width: 8, height: 8).padding(.trailing, 4).accessibilityLabel("New") }
                }
            }
            HStack(spacing: 2) {
                Button { app.route.section = .settings } label: { FooterRow(glyph: .sliders, title: "Global settings", isOn: app.route.section == .settings) {} }
                Spacer(minLength: 0)
                Button { app.route.section = .plan } label: { FooterIcon(glyph: .billing, isOn: app.route.section == .plan) }.accessibilityLabel("Plan and usage").help("Plan and usage")
                Menu { Button("Sign out…") { isLeaving = true } } label: { FooterIcon(glyph: .settings) }
                    .menuStyle(.button).menuIndicator(.hidden).fixedSize().accessibilityLabel("Account").help("Account")
            }
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 10).padding(.top, 8).padding(.bottom, 10)
    }
}

private struct FooterRow<Trail: View>: View {
    let glyph: Glyph
    let title: String
    let isOn: Bool
    var isWide = false
    @ViewBuilder let trail: Trail
    @State private var isOver = false

    var body: some View {
        HStack(spacing: 8) {
            GlyphView(glyph, size: 17)
            Text(verbatim: title).font(.note).lineLimit(1).fixedSize()
            if isWide { Spacer(minLength: 0) }
            trail
        }
        .foregroundStyle(isOn || isOver ? Color.ink : .inkSoft)
        .padding(.horizontal, 10).frame(height: 34)
        .background { if isOn { ChosenTile(isOn: true) } else if isOver { RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.ink.opacity(0.05)) } }
        .contentShape(.rect)
        .onHover { isOver = $0 }
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

private struct FooterIcon: View {
    let glyph: Glyph
    var isOn = false
    @State private var isOver = false

    var body: some View {
        GlyphView(glyph, size: 17).foregroundStyle(isOn || isOver ? Color.ink : .inkSoft)
            .frame(width: 28, height: 28)
            .background { if isOn { ChosenTile(isOn: true) } else if isOver { RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.ink.opacity(0.05)) } }
            .contentShape(.rect)
            .onHover { isOver = $0 }
            .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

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
