#if os(macOS)
import BuckyKit
import SwiftUI

/// The sessions of a bot that are open here, side by side.
struct SessionTabs: View {
    let bot: Bot
    let open: Session?
    @Environment(AppModel.self) private var app

    private static let (gap, line) = (CGFloat(2), CGFloat(1))

    var body: some View {
        let tabs = app.store.tabs(of: bot.id)
        GeometryReader { box in
            let gaps = Self.gap * CGFloat(max(0, tabs.count - 1))
            let room = max(TabWidths.open, box.size.width - GlyphButtonStyle.side - 6 - 2 * Self.line)
            let widths = TabWidths.fit(tabs.map(SessionTab.width), open: tabs.firstIndex { $0.id == open?.id }, in: room - gaps)
            HStack(spacing: 4) {
                ScrollViewReader { reader in
                    ScrollView(.horizontal) {
                        HStack(spacing: Self.gap) {
                            ForEach(Array(zip(tabs, widths)), id: \.0.id) { tab, width in SessionTab(session: tab, isOpen: tab.id == open?.id).frame(width: width, height: 28) }
                        }
                        .padding(.horizontal, Self.line).frame(height: DeskFrame.bar)
                    }
                    .scrollIndicators(.hidden).scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                    .frame(width: min(widths.reduce(0, +) + gaps, room) + 2 * Self.line)
                    .onChange(of: open?.id, initial: true) { _, id in if let id { reader.scrollTo(id) } }
                }
                .accessibilityElement(children: .contain).accessibilityLabel("Sessions")
                GlyphButton("New session", .add, size: 14) { app.newSession(with: bot) }.disabled(bot.state != .ready)
            }
        }
        .frame(minWidth: TabWidths.open, maxWidth: .infinity).frame(height: DeskFrame.bar)
    }
}

private struct SessionTab: View {
    let session: Session
    let isOpen: Bool
    @Environment(AppModel.self) private var app
    @State private var isOver = false

    private static let (inset, icon, gap) = (CGFloat(10), CGFloat(14), CGFloat(7))

    static func name(of session: Session) -> String { session.title.isEmpty ? (session.view == .terminal ? "Terminal" : "New session") : session.title }

    static func width(of session: Session) -> CGFloat {
        let text = (name(of: session) as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 13, weight: .medium)]).width
        return text.rounded(.up) + 2 * inset + icon + gap + 3
    }

    var body: some View {
        let name = Self.name(of: session)
        let canClose = app.canCloseTab(session)
        Button { app.open(session.bot, session: session.id) } label: {
            HStack(spacing: Self.gap) {
                SessionIcon(mark: app.store.mark(of: session), size: Self.icon, under: isOpen ? .tile : .surface)
                Text(verbatim: name).font(.note.weight(isOpen ? .medium : .regular)).foregroundStyle(isOpen ? Color.ink : .inkSoft).lineLimit(1)
            }
            .padding(.horizontal, Self.inset)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .mask { HStack(spacing: 0) { Color.black; if isOver, canClose { LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: 14); Color.clear.frame(width: 22) } } }
            .background { if isOpen { ChosenTile(isOn: true) } else if isOver { RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.ink.opacity(0.05)) } }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .overlay(alignment: .trailing) {
            if isOver, canClose {
                Button(action: close) { GlyphView(.close, size: 13).foregroundStyle(Color.inkSoft).frame(width: 18, height: 18).contentShape(.rect.inset(by: -4)) }
                    .buttonStyle(.plain).padding(.trailing, 5).accessibilityLabel("Close tab").help("Close tab")
            }
        }
        .onHover { isOver = $0 }
        .help(name)
        .contextMenu {
            Button("Rename Session…") { app.route.renaming = session.id }
            Button("Close Tab", action: close).disabled(!canClose)
        }
        .overlay { MiddleClick(act: close) }
        .accessibilityAddTraits(isOpen ? .isSelected : [])
        .accessibilityAction(named: "Close tab") { close() }
    }

    private func close() { if app.canCloseTab(session) { app.closeTab(session) } }
}

/// A session and how it stands.
struct SessionIcon: View {
    let mark: Store.Mark?
    var size: CGFloat = 16
    var under = Color.page

    var body: some View {
        GlyphView(.session, size: size).foregroundStyle(Color.inkFaint)
            .overlay(alignment: .bottomTrailing) {
                if let mark { Circle().fill(color(mark)).frame(width: 7, height: 7).padding(1.5).background(under, in: .circle).offset(x: 3.5, y: 2.5) }
            }
    }

    private func color(_ mark: Store.Mark) -> Color {
        switch mark {
        case .needs: .attention
        case .running, .queued: .hat
        case .unread: .good
        }
    }
}

/// SwiftUI tells nothing of the middle button, which closes a tab everywhere else.
private struct MiddleClick: NSViewRepresentable {
    let act: () -> Void

    final class Pad: NSView {
        var act: () -> Void = {}

        override func hitTest(_ point: NSPoint) -> NSView? { NSApp.currentEvent?.type == .otherMouseDown || NSApp.currentEvent?.type == .otherMouseUp ? super.hitTest(point) : nil }
        override func otherMouseDown(with event: NSEvent) {}
        override func otherMouseUp(with event: NSEvent) { if event.buttonNumber == 2, bounds.contains(convert(event.locationInWindow, from: nil)) { act() } }
    }

    func makeNSView(context: Context) -> Pad { Pad() }
    func updateNSView(_ view: Pad, context: Context) { view.act = act }
}
#endif
