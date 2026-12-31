import BuckyKit
import SwiftUI

/// Draws words as they are written: each fades in at its time, and a dot shows where a bot that pauses will go on.
private struct WritingRenderer: TextRenderer {
    let now: TimeInterval
    let letters: CGFloat

    func draw(layout: Text.Layout, in context: inout GraphicsContext) {
        for run in layout.joined() {
            let shown = run[Appears.self].map { Motion.growth.value(at: min(max((now - $0.at) / TextReveal.fade, 0), 1)) } ?? 1
            if shown >= 1 {
                context.draw(run)
            } else if shown > 0 {
                var faint = context
                faint.opacity = shown
                faint.addFilter(.blur(radius: 2 * (1 - shown)))
                faint.draw(run)
            }
            if let pause = run[Pauses.self]?.at, now > pause { drawDot(after: run, for: now - pause, in: context) }
        }
    }

    private func drawDot(after run: Text.Layout.Run, for seconds: TimeInterval, in context: GraphicsContext) {
        let bounds = run.typographicBounds
        let side = letters * 0.45
        var faint = context
        faint.opacity = 0.625 + 0.375 * cos(seconds * 2 * .pi)
        faint.fill(Path(ellipseIn: CGRect(x: bounds.origin.x + bounds.width + letters * 0.3, y: bounds.origin.y - side - letters * 0.08, width: side, height: side)), with: .color(.inkFaint))
    }
}

private struct Appears: TextAttribute { let at: TimeInterval }
private struct Pauses: TextAttribute { let at: TimeInterval }

extension Text {
    /// `words` with the times that `RichText` marked in them, which a text's own attributes cannot hold.
    init(writing words: AttributedString) {
        guard words.isBeingWritten else { self.init(words); return }
        self = words.runs[AppearsAttribute.self, PausesAttribute.self].reduce(Text(verbatim: "")) { said, run in
            var part = Text(AttributedString(words[run.2]))
            if let at = run.0 { part = part.customAttribute(Appears(at: at)) }
            if let at = run.1 { part = part.customAttribute(Pauses(at: at)) }
            return Text("\(said)\(part)")
        }
    }
}

extension View {
    @ViewBuilder func writes(_ words: AttributedString) -> some View {
        if words.isBeingWritten { Writing(content: self).transition(.identity) } else { transition(.identity) }
    }
}

private struct Writing<Content: View>: View {
    let content: Content
    #if os(macOS)
    private let letters = Font.chatSize
    #else
    @ScaledMetric(relativeTo: .body) private var letters: CGFloat = 17
    #endif

    var body: some View {
        TimelineView(.animation) { content.textRenderer(WritingRenderer(now: $0.date.timeIntervalSinceReferenceDate, letters: letters)) }
    }
}

private extension AttributedString {
    var isBeingWritten: Bool { runs.contains { $0[AppearsAttribute.self] != nil || $0[PausesAttribute.self] != nil } }
}

enum Motion {
    static let growth = UnitCurve.bezier(startControlPoint: UnitPoint(x: 0.22, y: 0.61), endControlPoint: UnitPoint(x: 0.36, y: 1))
    static let growthTime = 0.18
}

/// Takes the size it is given, frame by frame, while its content already has the one it comes to.
private struct Outgrown: Layout {
    var size: CGSize
    let isGrowing: Bool
    var isWide = false

    var animatableData: CGSize.AnimatableData {
        get { size.animatableData }
        set { size.animatableData = newValue }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard isGrowing else { return subviews[0].sizeThatFits(proposal) }
        return isWide ? CGSize(width: subviews[0].sizeThatFits(proposal).width, height: size.height) : size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews[0].place(at: bounds.origin, proposal: proposal)
    }
}

/// Lets a bubble grow with the words written into it: its edges glide outwards from what stood in its place.
struct Growing<Content: View>: View {
    let isGrowing: Bool
    let from: CGSize?
    @ViewBuilder let content: Content
    @State private var size: CGSize?

    var body: some View {
        Outgrown(size: size ?? from ?? .zero, isGrowing: isGrowing && (size ?? from) != nil) {
            content.onGeometryChange(for: CGSize.self, of: \.size) { now in
                if isGrowing, size ?? from != nil {
                    withAnimation(.timingCurve(Motion.growth, duration: Motion.growthTime)) { size = now }
                } else { size = now }
            }
        }
    }
}

extension View {
    /// Lets a row that comes to the end of a chat make its room as it glides in, instead of all at once.
    func joins(_ isNew: Bool) -> some View { modifier(Joining(isJoining: isNew)) }
}

private struct Joining: ViewModifier {
    @State var isJoining: Bool
    @State private var height: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var isCalm

    private static let time = 0.28

    func body(content: Content) -> some View {
        Outgrown(size: CGSize(width: 0, height: height), isGrowing: isJoining && !isCalm, isWide: true) {
            content.onGeometryChange(for: CGFloat.self, of: \.size.height) { now in
                guard isJoining else { return }
                withAnimation(.timingCurve(Motion.growth, duration: Self.time)) { height = now }
            }
        }
        .task {
            guard isJoining, (try? await Task.sleep(for: .seconds(Self.time))) != nil else { return }
            isJoining = false
        }
    }
}
