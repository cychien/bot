import BuckyKit
import SwiftUI

/// Which of a message's corners meet another of the same side, so they read as one speaker's.
struct Joints: Hashable {
    var above = false
    var below = false
}

extension View {
    func bubble(_ side: ChatRow.Side, _ joints: Joints, isFailed: Bool = false) -> some View {
        bubbleRoom().bubbleShape(side, joints, isFailed: isFailed)
    }

    func bubbleRoom() -> some View { padding(.horizontal, 15).padding(.vertical, 9) }

    func bubbleShape(_ side: ChatRow.Side, _ joints: Joints, isFailed: Bool = false) -> some View {
        let shape = joints.shape(Radius.bubble, side)
        return foregroundStyle(side == .owner ? Color.ownInk : Color.ink)
            .background(side == .owner ? Color.ownBubble : Color.bubble, in: shape)
            .overlay { if isFailed { shape.strokeBorder(Color.bad, lineWidth: 1.5) } }
            .contentShape(.interaction, shape)
            #if os(iOS)
            .contentShape(.contextMenuPreview, shape)
            #endif
    }
}

extension Joints {
    func shape(_ radius: CGFloat, _ side: ChatRow.Side) -> UnevenRoundedRectangle { UnevenRoundedRectangle(cornerRadii: corners(radius, side), style: .continuous) }

    func corners(_ radius: CGFloat, _ side: ChatRow.Side) -> RectangleCornerRadii {
        let joint: CGFloat = 5
        let (top, bottom) = (above ? joint : radius, below ? joint : radius)
        return side == .owner
            ? RectangleCornerRadii(topLeading: radius, bottomLeading: radius, bottomTrailing: bottom, topTrailing: top)
            : RectangleCornerRadii(topLeading: top, bottomLeading: bottom, bottomTrailing: radius, topTrailing: radius)
    }
}

/// Words of a bot.
struct ReplyBubble: View {
    let text: String
    var mentions: [Mention] = []
    var joints = Joints()
    /// The bot is still writing it.
    var isGrowing = false
    /// The size of what stood in its place, if it came while the chat was on screen.
    @State var arrival: CGSize?

    @Environment(\.showDetails) private var showDetails
    @Environment(\.accessibilityReduceMotion) private var isCalm
    @State private var reveal = Reveal()
    @State private var isSettled = false

    private var isMoving: Bool { !isCalm && (isGrowing || !isSettled && (arrival != nil || reveal.hasBegun)) }

    var body: some View {
        Growing(isGrowing: isMoving, from: arrival) {
            Group {
                if isMoving { RichBlocksView(blocks: reveal.blocks(of: text, isGrowing: isGrowing, arrives: arrival != nil)) } else { RichTextView(text: isGrowing ? Bubbles.settled(text) : text) }
            }
            .transition(.identity)
            .transformEnvironment(\.namedBots) { $0.selected = mentions }
            .bubbleRoom()
        }
        .bubbleShape(.bot, joints)
        .clipShape(joints.shape(Radius.bubble, .bot))
        .modifier(MessageMenu(text: text, showDetails: showDetails))
        .frame(maxWidth: 620, alignment: .leading)
        .accessibilityElement(children: .contain)
        .task(id: isGrowing) {
            if isSettled { isSettled = false }
            guard !isGrowing, isMoving, (try? await Task.sleep(for: .seconds(TextReveal.fade + TextReveal.stagger))) != nil else { return }
            isSettled = true
        }
    }
}

/// The words of a bubble as they come, read once for each time that they change.
private final class Reveal {
    private var words = TextReveal()
    private var last: (text: String, isGrowing: Bool, blocks: [RichBlock])?

    var hasBegun: Bool { last != nil }

    /// Words that were there before the chat was opened need no entrance, unlike those of a bubble that `arrives`.
    func blocks(of text: String, isGrowing: Bool, arrives: Bool) -> [RichBlock] {
        if let last, last.text == text, last.isGrowing == isGrowing { return last.blocks }
        let read = RichText.blocks(isGrowing ? Bubbles.settled(text) : text)
        let now = Date.now.timeIntervalSinceReferenceDate
        if last == nil, !arrives { _ = read.revealed(by: &words, now: now - 1, isGrowing: isGrowing) }
        let blocks = read.revealed(by: &words, now: now, isGrowing: isGrowing)
        last = (text, isGrowing, blocks)
        return blocks
    }
}

/// What one can do with a message's words. Inside a chat only a Mac lets one pick some of them.
private struct MessageMenu: ViewModifier {
    let text: String
    var showDetails: (() -> Void)?
    #if os(iOS)
    @State private var isSelecting = false
    #endif

    func body(content: Content) -> some View {
        content
            #if os(macOS)
            .textSelection(.enabled)
            #else
            .sheet(isPresented: $isSelecting) { SelectableText(text: text) }
            #endif
            .contextMenu {
                Button("Copy", systemImage: "square.on.square") { Clipboard.copy(text) }
                #if os(iOS)
                Button("Select Text", systemImage: "selection.pin.in.out") { isSelecting = true }
                #endif
                ShareLink(item: text)
                if let showDetails { Button("Show Details", systemImage: "list.bullet", action: showDetails) }
            }
    }
}

#if os(iOS)
private struct SelectableText: View {
    let text: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            SelectableTextView(text: text).ignoresSafeArea(edges: .bottom)
                .navigationTitle("Select Text").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done", role: .confirm) { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct SelectableTextView: UIViewRepresentable {
    let text: String

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textContainerInset = UIEdgeInsets(top: 12, left: 16, bottom: 32, right: 16)
        view.dataDetectorTypes = [.link]
        view.backgroundColor = .clear
        view.text = text
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {}
}
#endif

/// Words of the owner, shortened when they are too long to read past.
struct OwnerBubble: View {
    let text: String
    var mentions: [Mention] = []
    var skills: Set<String> = []
    var joints = Joints()
    var isFailed = false

    @State private var isWhole = false

    var body: some View {
        let start = LongText.start(of: text)
        VStack(alignment: .leading, spacing: 4) {
            words(of: isWhole ? text : start ?? text).font(.chat).lineSpacing(4).fixedSize(horizontal: false, vertical: true).tint(Color.ownInk)
            if start != nil {
                Button(isWhole ? "Show less" : "Show more") { withAnimation(.snappy) { isWhole.toggle() } }
                    .buttonStyle(.plain).font(.note.weight(.medium)).opacity(0.7).frame(minHeight: 28)
            }
        }
        .bubble(.owner, joints, isFailed: isFailed)
        .modifier(MessageMenu(text: text))
        .frame(maxWidth: 560, alignment: .trailing)
    }

    @ViewBuilder private func words(of text: String) -> some View {
        let shown = mentions.filter { $0.start + $0.name.utf16.count < text.utf16.count }
        if shown.isEmpty { Text(styled(text)) } else { NamingText(words: styled(text), mentions: shown) }
    }

    private func styled(_ text: String) -> AttributedString {
        var words = AttributedString(text)
        for mark in SlashCommands.highlights(in: text, skills: skills) {
            guard mark.upperBound <= text.utf16.count, let range = Range(NSRange(mark, in: text), in: words) else { continue }
            words[range].font = .chat.weight(.semibold)
        }
        return words
    }
}

private extension NSRange {
    init(_ range: Range<Int>, in text: String) { self.init(location: range.lowerBound, length: range.count) }
}
