import BuckyKit
import SwiftUI

/// The bot's own computer, for the owner to watch, and to use while the bot does not: to sign in where only a person can.
struct ComputerView: View {
    let bot: Bot
    let session: Session?
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.displayScale) private var density
    @Environment(\.scenePhase) private var phase
    @State private var screen: RemoteScreen
    @State private var room = CGSize.zero
    @State private var isTyping = false
    @State private var isTaking = false
    @State private var hiddenSite: String?

    /// How long the app may be away before the bot's computer may rest: long enough to fetch a code from another app.
    private static let away = Duration.seconds(25)
    private static let settles = Duration.milliseconds(250)

    init(bot: Bot, session: Session?, client: Client) {
        (self.bot, self.session) = (bot, session)
        _screen = State(initialValue: RemoteScreen(bot: bot.id, client: client))
    }

    private var isWorking: Bool { session.flatMap { app.store.sessions[$0.id] }?.running == true }
    private var isLive: Bool { screen.state == .live }
    private var isControlled: Bool { isLive && !isWorking }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if let site = screen.waitsFor, site != hiddenSite, isLive { waits(for: site) }
                if let question { QuestionBar(card: question, answer: answer) { dismiss() } }
                ScreenCanvas(screen: screen, isControlled: isControlled, isTyping: $isTyping) { room = $0 }
                    .opacity(isLive ? 1 : 0.25)
                    .overlay { if !isLive { ScreenNotice(state: screen.state, bot: bot.name, isOverPicture: screen.picture != nil, canStart: app.isOnline) { screen.start() } } }
            }
            .animation(.snappy(duration: 0.25), value: isLive)
            .ignoresSafeArea(.keyboard)
            #if os(iOS)
            .overlay(alignment: .bottom) {
                if isTyping { KeyBar(press: { screen.press($0) }, paste: { screen.type($0) }, onDone: { isTyping = false }).transition(.move(edge: .bottom).combined(with: .opacity)) }
            }
            .animation(.snappy(duration: 0.25), value: isTyping)
            #endif
            .background(Color.grouped.ignoresSafeArea())
            .navigationTitle("\(bot.name)’s computer")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(removing: .title)
            #else
            .navigationSubtitle(standing)
            #endif
            .toolbar { bar }
        }
        .onAppear { screen.start() }
        .onDisappear { screen.stop() }
        .task(id: Fit(room: room, density: density, isWorking: isWorking, isLive: isLive)) {
            guard let size = isWorking ? .ofBot : ScreenSize(filling: room, isTouch: isTouch, density: density) else { return }
            if isLive { try? await Task.sleep(for: Self.settles) }
            if !Task.isCancelled { screen.fit(size) }
        }
        .task(id: phase) { await follow(phase) }
        .onChange(of: isWorking) { isTaking = false; if isWorking { isTyping = false } }
    }

    private struct Fit: Hashable { let room: CGSize, density: Double, isWorking: Bool, isLive: Bool }

    private var isTouch: Bool {
        #if os(iOS)
        true
        #else
        false
        #endif
    }

    @ToolbarContentBuilder private var bar: some ToolbarContent {
        #if os(iOS)
        ToolbarItem(placement: .topBarLeading) { Button(role: .close) { dismiss() } }
        ToolbarItem(placement: .topBarLeading) { title }.sharedBackgroundVisibility(.hidden)
        #endif
        ToolbarItem(placement: .primaryAction) {
            if isLive, isWorking {
                Button { take() } label: { if isTaking { ProgressView().controlSize(.small) } else { Text("Take over") } }.disabled(isTaking)
                    .accessibilityHint("Stops \(bot.name)’s work")
            } else if isControlled, isTouch {
                Button("Keyboard", systemImage: isTyping ? "keyboard.fill" : "keyboard") { isTyping.toggle() }
            }
        }
    }

    private var title: some View {
        HStack(spacing: 8) {
            BotFace(bot: bot, size: 28)
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: bot.name).font(.subheadline.weight(.semibold))
                Text(standing).font(.caption).foregroundStyle(Color.inkSoft)
            }
            .lineLimit(1).fixedSize()
        }
        .accessibilityElement(children: .combine)
    }

    private var standing: String { isLive ? isWorking ? "Is using it now" : "You have control" : "Computer" }

    private func take() {
        guard let session else { return }
        isTaking = true
        Haptics.tap()
        app.stop(session)
    }

    private var question: Card? { session.map { app.store.conversation($0) }?.openQuestion }

    private func answer(_ text: String) {
        guard let session else { return }
        app.say(text, in: session)
        dismiss()
    }

    private func waits(for site: String) -> some View {
        HStack(spacing: 10) {
            Text("To load \(site), open the Bucky app on \(app.store.computers.first { $0.lends.contains("network") }?.name ?? "your computer").").font(.footnote)
            Spacer(minLength: 0)
            Button("Dismiss", systemImage: "xmark") { hiddenSite = site }.labelStyle(.iconOnly).buttonStyle(.plain).foregroundStyle(Color.inkSoft)
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
        .background(Color.raised)
    }

    /// Away for longer, it lets go of the computer, and takes it up again on the way back.
    private func follow(_ phase: ScenePhase) async {
        #if os(iOS)
        switch phase {
        case .active: screen.comeBack()
        case .background:
            screen.leave()
            let time = UIApplication.shared.beginBackgroundTask()
            try? await Task.sleep(for: Self.away)
            if !Task.isCancelled { screen.stop() }
            UIApplication.shared.endBackgroundTask(time)
        default: break
        }
        #endif
    }
}

/// How far the screen is, while there is nothing to see yet.
private struct ScreenNotice: View {
    let state: RemoteScreen.State
    let bot: String
    /// The last one is still there, and words need a ground of their own.
    let isOverPicture: Bool
    let canStart: Bool
    let start: () -> Void

    var body: some View {
        VStack(spacing: 6) {
            switch state {
            case .opening: waiting("Opening the screen")
            case .installing: waiting("Setting up the screen", "The first time takes about a minute.")
            case .paused: stopped("Paused while nobody used it", "An open screen keeps \(bot)’s computer running, which uses compute hours.", "Resume")
            case .failed(let why): stopped("The screen did not open", why, "Try again")
            case .live: EmptyView()
            }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: 300)
        .padding(24)
        .background {
            if isOverPicture { RoundedRectangle(cornerRadius: 26, style: .continuous).fill(Color.raised).strokeBorder(Color.line).shadow(color: .black.opacity(0.08), radius: 24, y: 8) }
        }
        .padding(16)
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder private func waiting(_ title: String, _ detail: String? = nil) -> some View {
        ProgressView().controlSize(.large).padding(.bottom, 8)
        Text(verbatim: title).font(.headline)
        if let detail { Text(verbatim: detail).font(.subheadline).foregroundStyle(Color.inkSoft) }
    }

    @ViewBuilder private func stopped(_ title: String, _ detail: String, _ action: String) -> some View {
        Text(verbatim: title).font(.headline)
        Text(verbatim: detail).font(.subheadline).foregroundStyle(Color.inkSoft)
        Button(action, action: start).buttonStyle(.cardPrimary).disabled(!canStart).padding(.top, 10)
    }
}

/// What the bot asked for, where the chat that shows it is out of view.
private struct QuestionBar: View {
    let card: Card
    let answer: (String) -> Void
    let toChat: () -> Void

    private var options: [String] { card.flag("multi") ? [] : card.data["options"]?.strings ?? [] }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            RichTextView(text: card.text("question")).font(.subheadline).lineLimit(4)
            FlowRow(spacing: 8) {
                ForEach(options, id: \.self) { option in Button(option) { answer(option) }.buttonStyle(.card(isPrimary: options.count == 1)) }
                Button("Answer in chat", action: toChat).buttonStyle(.cardSecondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16).padding(.vertical, 12)
        .background(Color.raised)
        .overlay(alignment: .bottom) { Color.line.frame(height: 1) }
    }
}
