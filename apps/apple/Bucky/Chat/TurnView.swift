import BuckyKit
import SwiftUI

/// What a bot said in one turn, and where it stands.
struct TurnView: View {
    let turn: TurnRow
    let bot: Bot
    var progress: TurnProgress?
    var startedAt: Milliseconds?
    /// What the owner sent during it and the server does not have yet.
    var unsent: [Pending] = []
    var joints = Joints()
    var onRetry: (() -> Void)?
    var retryLabel = "Try again"
    var onTerminal: (() -> Void)?

    @State private var showsAll = false
    @State private var showsWork = false
    @State private var wroteJustNow = false
    @State private var isOnScreen = false
    @State private var showedDots = false

    /// Between two messages a bot often stops for less than this, too short to show that it is writing.
    private static let lull = Duration.milliseconds(500)

    var body: some View {
        let (before, hidden) = TurnTimeline.foldedBefore(turn.items)
        let shown = pieces(showsAll ? turn.items : turn.items.filter { !TurnTimeline.isFolded($0, before) })
        let isGrowing = turn.items.last?.isGrowing == true
        let isTyping = progress != nil && progress?.halt == nil && !(isGrowing ? progress?.isQuiet == true : wroteJustNow)
        VStack(alignment: .leading, spacing: 0) {
            if hidden > 0, !showsAll {
                Button("Show \(hidden) earlier messages") { withAnimation(.snappy) { showsAll = true } }
                    .buttonStyle(.plain).font(.note).foregroundStyle(Color.inkFaint).frame(minHeight: 32)
            }
            ForEach(Array(shown.enumerated()), id: \.element.id) { at, piece in
                let previous = at > 0 ? shown[at - 1] : nil
                let next = at + 1 < shown.count ? shown[at + 1] : nil
                view(of: piece, Joints(above: previous.map { $0.side == piece.side } ?? joints.above, below: next.map { $0.side == piece.side } ?? (isTyping ? piece.side == .bot : joints.below)))
                    .padding(.top, previous == nil ? 0 : previous?.side == piece.side ? Spacing.messages : Spacing.sides)
                    .joins(isOnScreen && !piece.isWords)
                    .transition(.arrives(from: piece.side == .owner ? .bottomTrailing : .bottomLeading))
            }
            if let progress {
                if let halt = progress.halt {
                    HaltedLine(halt: halt, status: progress.status, onRetry: onRetry).padding(.top, shown.isEmpty ? 0 : 6)
                } else if isTyping {
                    TypingLine(status: progress.isQuiet ? nil : progress.status, startedAt: startedAt, joints: Joints(above: shown.last.map { $0.side == .bot } ?? joints.above), onDetails: turn.hasWork ? { showsWork = true } : nil)
                        .padding(.top, shown.isEmpty ? 0 : shown.last?.side == .bot ? Spacing.messages : Spacing.sides)
                        .joins(isOnScreen)
                        .transition(.arrives(from: .bottomLeading))
                }
            } else if note != nil || turn.outcome?.nativeUnavailable == true {
                if let note { NoteLine(text: note, isBad: turn.outcome?.isFailure == true, onRetry: onRetry, label: retryLabel) }
                if turn.outcome?.nativeUnavailable == true { NoteLine(text: "This session requested an interaction that chat couldn’t handle.") }
                if let onTerminal { Button("Open in terminal", action: onTerminal).buttonStyle(.cardSecondary).padding(.top, 8) }
            } else if shown.isEmpty, turn.hasWork {
                Button("Show details", systemImage: "list.bullet") { showsWork = true }.buttonStyle(.textAction).font(.note)
            }
        }
        .animation(.snappy(duration: 0.28), value: shown.map(\.id))
        .animation(.snappy(duration: 0.22), value: isTyping)
        .onChange(of: isTyping, initial: true) { _, now in showedDots = now }
        .onAppear { isOnScreen = true }
        .frame(maxWidth: .infinity, alignment: .leading)
        .environment(\.showDetails, turn.hasWork ? { showsWork = true } : nil)
        .sheet(isPresented: $showsWork) { WorkView(turn: turn, bot: bot, isLive: progress != nil, startedAt: startedAt) }
        .task(id: isGrowing) {
            if isGrowing { wroteJustNow = true } else if wroteJustNow {
                try? await Task.sleep(for: Self.lull)
                if !Task.isCancelled { wroteJustNow = false }
            }
        }
    }

    /// What a bubble that comes now grows out of. One that was only folded away does not.
    private func arrival(of item: TimelineItem) -> CGSize? {
        guard isOnScreen, !TurnTimeline.isFolded(item, TurnTimeline.foldedBefore(turn.items).before) else { return nil }
        return showedDots ? TypingDots.bubble : CGSize(width: TypingDots.bubble.width, height: 0)
    }

    private var note: String? {
        if turn.outcome?.kind == "stopped", turn.outcome?.by == "message", turn.items.isEmpty { return nil }
        return turn.outcome?.note()
    }

    /// A thing of the turn, or of the owner's in the middle of it. A sent message keeps its place once it is saved.
    private struct Piece: Identifiable {
        enum Content {
            case item(TimelineItem)
            case message(Message)
            case unsent(Pending)
        }

        let id: String
        let content: Content

        var isWords: Bool { if case .item(let item) = content { item.words != nil } else { false } }

        var side: ChatRow.Side {
            switch content {
            case .item: .bot
            case .message(let message): message.role == .owner ? .owner : message.isNote ? .middle : .bot
            case .unsent: .owner
            }
        }
    }

    private func pieces(_ items: [TimelineItem]) -> [Piece] {
        items.compactMap { item in
            guard case .message(let id) = item.content else { return Piece(id: item.id, content: .item(item)) }
            guard let message = turn.inside[id], message.isShown else { return nil }
            return Piece(id: message.clientId.map(ChatRow.sent) ?? item.id, content: .message(message))
        } + unsent.map { Piece(id: ChatRow.sent($0.clientId), content: .unsent($0)) }
    }

    @ViewBuilder private func view(of piece: Piece, _ joints: Joints) -> some View {
        switch piece.content {
        case .item(let item):
            switch item.content {
            case .words(let words): ReplyBubble(text: words, mentions: turn.mentions, joints: joints, isGrowing: item.isGrowing, arrival: arrival(of: item))
            case .file(let file): AttachmentsView(files: [file], joints: joints)
            case .message: EmptyView()
            }
        case .message(let message) where message.role == .owner:
            OwnerRow(text: message.text, files: message.attachments, mentions: message.mentions ?? [], joints: joints, message: message).landmark(message.id)
        case .message(let message) where message.isNote: NoteRow(text: message.text).landmark(message.id)
        case .message(let message): CardRow(message: message, bot: bot, joints: joints).landmark(message.id)
        case .unsent(let pending):
            OwnerRow(text: pending.text, files: pending.attachments, mentions: pending.mentions, joints: joints, pending: pending)
        }
    }
}

extension AnyTransition {
    static func arrives(from corner: UnitPoint) -> AnyTransition {
        .asymmetric(insertion: .scale(scale: 0.92, anchor: corner).combined(with: .opacity), removal: .identity)
    }
}

extension EnvironmentValues {
    @Entry var showDetails: (() -> Void)?
}

/// Three dots where the next words will be, and in a few of them what the bot does.
struct TypingLine: View {
    let status: String?
    var startedAt: Milliseconds?
    var joints = Joints()
    var onDetails: (() -> Void)?

    var body: some View {
        HStack(spacing: 10) {
            TypingDots().bubble(.bot, joints)
            if let status {
                Button { onDetails?() } label: {
                    HStack(spacing: 5) {
                        Text(status).lineLimit(1).truncationMode(.middle).contentTransition(.opacity)
                        if let startedAt { Elapsed(since: startedAt) }
                    }
                    .font(.note).foregroundStyle(Color.inkFaint).frame(minHeight: 36).contentShape(.rect)
                }
                .buttonStyle(.plain)
                .disabled(onDetails == nil)
                .animation(.easeOut(duration: 0.15), value: status)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(status ?? "Writing")
    }
}

private struct TypingDots: View {
    static let bubble = CGSize(width: 61, height: 40)

    @Environment(\.accessibilityReduceMotion) private var isCalm

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: isCalm)) { moment in
            let time = moment.date.timeIntervalSinceReferenceDate
            HStack(spacing: 5) {
                ForEach(0..<3, id: \.self) { dot(isCalm ? 0.5 : Self.lift(of: $0, at: time)) }
            }
        }
        .frame(height: 22)
    }

    private static func lift(of dot: Int, at time: TimeInterval) -> Double {
        let turns = time - Double(dot) * 0.16
        return max(0, sin(turns * 2 * .pi / 1.4))
    }

    private func dot(_ lift: Double) -> some View {
        Circle().fill(Color.inkFaint.opacity(0.45 + 0.5 * lift)).frame(width: 7, height: 7).offset(y: -2.5 * lift)
    }
}

/// Counts up after a while, so a long wait is seen to go on.
struct Elapsed: View {
    let since: Milliseconds
    var after = 10

    var body: some View {
        TimelineView(.periodic(from: Date(milliseconds: since), by: 1)) { moment in
            let seconds = Int(moment.date.timeIntervalSince(Date(milliseconds: since)))
            if seconds >= after { Text(Moments.active(seconds)).monospacedDigit() }
        }
    }
}

private struct HaltedLine: View {
    let halt: TurnProgress.Halt
    let status: String
    var onRetry: (() -> Void)?

    var body: some View {
        HStack(spacing: 10) {
            Label(status, systemImage: symbol).foregroundStyle(Color.inkSoft)
            if let onRetry { RetryButton(label: halt == .alone ? "Go on" : "Try again", trying: halt == .alone ? "Going on…" : "Trying…", action: onRetry) }
        }
        .font(.note)
        .padding(.vertical, 6)
    }

    private var symbol: String {
        switch halt {
        case .paused, .alone: "pause.circle"
        case .busy: "hourglass"
        case .unreachable, .reconnecting, .offline: "wifi.slash"
        }
    }
}

private struct NoteLine: View {
    let text: String
    var isBad = false
    var onRetry: (() -> Void)?
    var label = ""

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(text).foregroundStyle(isBad ? Color.bad : Color.inkFaint).fixedSize(horizontal: false, vertical: true)
            if let onRetry { RetryButton(label: label, trying: label == "Continue" ? "Continuing…" : "Trying…", action: onRetry) }
        }
        .font(.note)
        .padding(.top, 4).padding(.leading, 2)
    }
}

struct RetryButton: View {
    let label: String
    let trying: String
    let action: () -> Void
    @State private var isTrying = false

    var body: some View {
        Button(isTrying ? trying : label) {
            isTrying = true
            action()
        }
        .buttonStyle(.textAction)
        .disabled(isTrying)
        .task(id: isTrying) {
            guard isTrying, (try? await Task.sleep(for: .seconds(5))) != nil else { return }
            isTrying = false
        }
    }
}

struct TextActionStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .fontWeight(.semibold)
            .foregroundStyle(Color.ink.opacity(isEnabled ? configuration.isPressed ? 0.5 : 1 : 0.4))
            .contentShape(.rect.inset(by: -10))
    }
}

extension ButtonStyle where Self == TextActionStyle {
    /// A few words that act, in a line of others.
    static var textAction: TextActionStyle { TextActionStyle() }
}
