import BuckyKit
import SwiftUI

/// A session in its agent's own terminal, where its chat would be. What is said there comes back into the chat.
struct TerminalPage: View {
    let ticket: String
    let bot: Bot
    let session: Session
    @Environment(AppModel.self) private var app
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.colorScheme) private var look
    /// A phone gives it the whole page. Beside the list of bots it is a panel.
    private var fillsPage: Bool { width == .compact }
    @State private var typing = TerminalTyping()
    #else
    private let fillsPage = false
    #endif
    @State private var terminal: RemoteTerminal

    init(ticket: String, bot: Bot, session: Session, client: Client) {
        (self.ticket, self.bot, self.session) = (ticket, bot, session)
        _terminal = State(initialValue: RemoteTerminal(ticket: ticket, client: client))
    }

    private var agent: String { Harness(rawValue: session.harness)?.name ?? "The agent" }
    private var isHere: Bool { app.holds(ticket) }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Text(isHere ? standing : "").font(.footnote).foregroundStyle(Color.inkSoft).lineLimit(2)
                Spacer(minLength: 0)
                Button("Back to chat") { app.closeTerminal(of: session) }.buttonStyle(.cardSecondary).disabled(!app.isOnline)
            }
            .padding(.leading, 16).padding(.trailing, 12).padding(.vertical, 8)
            screen
                .padding(.horizontal, fillsPage ? 8 : 10).padding(.vertical, fillsPage ? 0 : 10)
                .background(Color.terminal, in: .rect(cornerRadius: fillsPage ? 0 : 12))
                .padding([.horizontal, .bottom], fillsPage ? 0 : 12)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        #if os(iOS)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let surface = typing.surface {
                KeyBar(control: surface.control, press: surface.press, paste: surface.type) { _ = surface.resignFirstResponder() }
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy(duration: 0.25), value: typing.surface == nil)
        .background { if fillsPage { Color.terminal.ignoresSafeArea() } }
        .toolbarColorScheme(fillsPage ? .dark : nil, for: .navigationBar)
        .environment(\.colorScheme, fillsPage ? .dark : look)
        #endif
        .task(id: isHere) { if isHere { terminal.start() } }
        .onDisappear { terminal.stop() }
        .onChange(of: terminal.state) { _, state in if state == .elsewhere { app.letGo(of: ticket) } }
    }

    @ViewBuilder private var screen: some View {
        if isHere {
            canvas.opacity(terminal.state == .live ? 1 : 0.5)
        } else {
            VStack(spacing: 16) {
                Image(systemName: "apple.terminal").font(.system(size: 36)).foregroundStyle(Color.inkFaint)
                Text("\(agent) is open on another device.").font(.subheadline).foregroundStyle(Color.inkSoft)
                Button("Use here") { app.hold(ticket) }.buttonStyle(.cardPrimary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .environment(\.colorScheme, .dark)
        }
    }

    private var canvas: TerminalCanvas {
        #if os(iOS)
        TerminalCanvas(terminal: terminal, typing: typing)
        #else
        TerminalCanvas(terminal: terminal)
        #endif
    }

    private var standing: String {
        switch terminal.state {
        case .opening: "Opening \(agent)…"
        case .live: session.standalone == true ? "Separate \(agent) session · shares workspace files with Chat" : "\(agent) in a terminal"
        case .reconnecting: "Reconnecting…"
        case .ended: "The terminal ended."
        case .elsewhere: ""
        }
    }
}

extension Color {
    /// Dark in either look: the agents draw for a dark terminal.
    static let terminal = Color(light: 0x1C1C1C, dark: 0x1C1C1C)
}
