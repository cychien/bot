import BuckyKit
import SwiftUI

/// A bot's generated face, which acts out what its bot does.
struct StoneView: View {
    enum Life { case making, awake, working, asking, still }

    let seed: String
    var life = Life.still
    /// The newest thing it has for the owner: it hops at each newer one.
    var news: Int?
    /// How many looks were drawn for it: it greets each new one.
    var draws = 0
    var hasEyes = true
    /// It stands on the ground, and watches and plays with the owner. For a stone that is looked at, not one in a list.
    var isLively = false
    var canBePoked = true
    /// The pointer is over its row.
    var isNoticed = false

    @Environment(\.accessibilityReduceMotion) private var isCalm
    @Environment(\.scenePhase) private var phase
    @Environment(StoneStage.self) private var stage: StoneStage?
    @State private var actor = StoneActor()

    var body: some View {
        let face = DrawnFace.of(seed)
        Color.clear
            .aspectRatio(face.box.width / face.box.height, contentMode: .fit)
            .overlay {
                GeometryReader { place in
                    StoneFigure(face: face, seed: seed, unit: place.size.width / face.box.width, actor: actor, eyes: eyes, isLively: isLively, light: isLively ? stage?.light : nil)
                }
            }
            .background { if isLively, !isCalm { StoneSenses(actor: actor, canBePoked: canBePoked) } }
            .onGeometryChange(for: CGRect?.self) { [isLively] in isLively ? $0.frame(in: .named(StoneStage.space)) : nil } action: { if let frame = $0 { stage?.stone = frame } }
            .modifier(Sway(isOn: life == .making && !isCalm))
            .onAppear {
                actor.weight = StoneMove.weight(width: face.box.width, height: face.box.height)
                actor.onLanding = { [weak stage] in stage?.land($0) }
                actor.start(life, isLively: isLively, isCalm: isCalm)
            }
            .onDisappear { actor.stop() }
            .onChange(of: life) { actor.become(life) }
            .onChange(of: news) { old, new in if let new, new > (old ?? 0) { actor.cheer() } }
            .onChange(of: draws) {
                actor.weight = StoneMove.weight(width: face.box.width, height: face.box.height)
                actor.greet()
            }
            .onChange(of: isNoticed) { actor.notice(isNoticed) }
            .onChange(of: isCalm) { actor.start(life, isLively: isLively, isCalm: isCalm) }
            .onChange(of: phase) { actor.isAway = phase != .active }
            .accessibilityHidden(true)
    }

    private var eyes: StoneEyes.Look {
        if !hasEyes { return .away }
        if life == .making { return .shut }
        return switch actor.mood {
        case .glad: .glad
        case .wide: .wide
        case nil: actor.isPetted ? .glad : .open
        }
    }
}

/// What a stone stands on, which feels it land.
@Observable final class StoneStage {
    struct Landing: Equatable {
        var place: CGPoint
        /// From 0 to 1.
        var force: Double
        var count: Int
    }

    nonisolated static let space = "stone-stage"

    private(set) var landing: Landing?
    /// Where light falls on it.
    var light: CGPoint?
    @ObservationIgnored var stone = CGRect.zero

    func land(_ force: Double) {
        landing = Landing(place: CGPoint(x: stone.midX, y: stone.maxY), force: force, count: (landing?.count ?? 0) + 1)
    }
}

private struct StoneFigure: View {
    let face: DrawnFace
    let seed: String
    /// A unit of the stone in points.
    let unit: CGFloat
    let actor: StoneActor
    let eyes: StoneEyes.Look
    let isLively: Bool
    let light: CGPoint?

    /// Sets the times of one move apart from those of the move before it.
    private static let epoch = 1e6
    private static let leanDegrees = 3.2

    var body: some View {
        let move = actor.move
        let start = Double(actor.plays) * Self.epoch
        KeyframeAnimator(initialValue: 0, trigger: actor.plays) { time in
            let now = max(0, time - start)
            ZStack {
                if isLively { StoneShadow(color: face.cast, size: CGSize(width: face.box.width * 0.72 * unit, height: 6.8 * unit), pose: move.pose(of: \.shadow, at: now)) }
                stone(body: move.pose(of: \.body, at: now), eyes: move.pose(of: \.eyes, at: now), spin: move.pose(of: \.spin, at: now))
            }
        } keyframes: { _ in
            MoveKeyframe(start)
            LinearKeyframe(start + move.ms, duration: move.ms / 1000)
        }
    }

    private func stone(body: StoneMove.Pose, eyes lag: StoneMove.Pose, spin: StoneMove.Pose) -> some View {
        ZStack {
            FaceArt(face: face, seed: seed).equatable()
            if let gem = face.gem { GemLight(gem: gem, unit: unit, glints: actor.glints, light: light) }
            StoneEyes(face: face, unit: unit, look: eyes, isBlinking: actor.isBlinking, isWinking: actor.isWinking)
                .offset(x: lag.x * unit, y: lag.y * unit)
                .offset(x: min(face.gaze.right, max(-face.gaze.left, actor.gaze.x)) * unit, y: actor.gaze.y * unit)
                .animation(.timingCurve(0.23, 1, 0.32, 1, duration: 0.16), value: actor.gaze)
        }
        .rotationEffect(.degrees(spin.degrees))
        .scaleEffect(x: body.wide, y: body.tall, anchor: .bottom)
        .rotationEffect(.degrees(body.degrees), anchor: .bottom)
        .offset(x: body.x * unit, y: body.y * unit)
        .scaleEffect(x: actor.isPressed ? 1.1 : 1, y: actor.isPressed ? 0.84 : 1, anchor: .bottom)
        .animation(actor.isPressed ? .timingCurve(0.23, 1, 0.32, 1, duration: 0.09) : .spring(response: 0.37, dampingFraction: 0.6), value: actor.isPressed)
        .rotationEffect(.degrees(actor.gaze.x / StoneActor.reach.x * Self.leanDegrees), anchor: .bottom)
        .animation(.spring(response: 0.44, dampingFraction: 0.6), value: actor.gaze.x)
    }
}

private struct StoneShadow: View {
    let color: Color
    let size: CGSize
    let pose: StoneMove.Pose
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        Ellipse().fill(scheme == .dark ? Color.black.opacity(0.42) : color.opacity(0.16))
            .frame(width: size.width, height: size.height)
            .scaleEffect(pose.wide).opacity(pose.opacity)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
            .offset(y: size.height / 2)
    }
}

private struct FaceArt: View, Equatable {
    let face: DrawnFace
    let seed: String

    static func == (a: FaceArt, b: FaceArt) -> Bool { a.seed == b.seed }

    var body: some View { Canvas { context, size in face.draw(in: &context, size: size) } }
}

/// The star of light on a gem, and the band that runs over it.
private struct GemLight: View {
    let gem: GemDrawing
    let unit: CGFloat
    let glints: Int
    let light: CGPoint?

    private struct Shine {
        /// From one side to the other.
        var at = 1.0
        var star = 1.0
        var turn = 0.0
    }

    var body: some View {
        KeyframeAnimator(initialValue: Shine(), trigger: glints) { shine in
            ZStack {
                if shine.at > -1, shine.at < 1 { band(at: shine.at).opacity(0.75) }
                star.scaleEffect(shine.star, anchor: anchor).rotationEffect(.degrees(shine.turn), anchor: anchor)
            }
        } keyframes: { _ in
            KeyframeTrack(\.at) {
                MoveKeyframe(-1)
                LinearKeyframe(1, duration: 0.62, timingCurve: .bezier(startControlPoint: UnitPoint(x: 0.4, y: 0.1), endControlPoint: UnitPoint(x: 0.5, y: 0.9)))
            }
            KeyframeTrack(\.star) {
                LinearKeyframe(1, duration: 0.26)
                LinearKeyframe(0.4, duration: 0.06)
                CubicKeyframe(1.25, duration: 0.24)
                CubicKeyframe(1, duration: 0.3)
            }
            KeyframeTrack(\.turn) {
                LinearKeyframe(0, duration: 0.26)
                LinearKeyframe(-20, duration: 0.06)
                CubicKeyframe(6, duration: 0.24)
                CubicKeyframe(0, duration: 0.3)
            }
        }
        .background { if let light { band(at: min(0.8, max(-0.8, light.x))).opacity(0.3 * light.y) } }
        .allowsHitTesting(false)
    }

    private var box: CGSize { gem.box }
    private var anchor: UnitPoint { UnitPoint(x: 0.5 + gem.sparkle.boundingRect.midX / box.width, y: 0.5 + gem.sparkle.boundingRect.midY / box.height) }
    private func placed(_ path: Path) -> Path { path.applying(CGAffineTransform(scaleX: unit, y: unit).translatedBy(x: box.width / 2, y: box.height / 2)) }
    private var star: some View { placed(gem.sparkle).fill(.white) }

    private func band(at place: Double) -> some View {
        let (w, h) = (box.width, box.height)
        let band = Path { path in
            path.addLines([CGPoint(x: -w * 0.06, y: -h / 2), CGPoint(x: w * 0.18, y: -h / 2), CGPoint(x: -w * 0.06, y: h / 2), CGPoint(x: -w * 0.3, y: h / 2)])
            path.closeSubpath()
        }
        return placed(band.applying(CGAffineTransform(translationX: place * w, y: 0))).fill(.white).mask { placed(gem.outline).fill(.white) }
    }
}

private struct StoneEyes: View {
    enum Look { case open, wide, shut, glad, away }

    let face: DrawnFace
    let unit: CGFloat
    let look: Look
    let isBlinking: Bool
    let isWinking: Bool

    private static let ink = Color(red: 0x1C / 255, green: 0x16 / 255, blue: 0x1A / 255)
    private static let closed = Path(SVGPath.path("M-3.2-.6Q0 2.4 3.2-.6"))
    private static let smiling = Path(SVGPath.path("M-3.4 1.4Q0-3.6 3.4 1.4"))

    var body: some View {
        ZStack {
            eye(look).offset(x: -face.eyes.x * unit)
            eye(isWinking ? .glad : look).offset(x: face.eyes.x * unit)
        }
        .offset(y: face.eyes.y * unit)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func eye(_ look: Look) -> some View {
        let isOpen = look == .open || look == .wide
        return ZStack {
            ZStack {
                Ellipse().fill(Self.ink).frame(width: 5.1 * unit, height: 8 * unit)
                Circle().fill(.white).frame(width: 1.68 * unit, height: 1.68 * unit).offset(x: -0.18 * unit, y: -1.75 * unit)
            }
            .scaleEffect(x: 1, y: isBlinking ? 0.06 : 1)
            .animation(isBlinking ? .linear(duration: 0.08) : .easeOut(duration: 0.18), value: isBlinking)
            .scaleEffect(x: look == .wide ? 1.16 : 1, y: look == .wide ? 1.2 : isOpen ? 1 : 0.1)
            .opacity(isOpen ? 1 : 0)
            line(Self.closed).opacity(look == .shut ? 1 : 0)
            line(Self.smiling).opacity(look == .glad ? 1 : 0)
        }
        .animation(.easeOut(duration: 0.1), value: look)
    }

    private func line(_ path: Path) -> some View {
        let side = 12 * unit
        return path.applying(CGAffineTransform(translationX: side / 2, y: side / 2).scaledBy(x: unit, y: unit))
            .stroke(Self.ink, style: StrokeStyle(lineWidth: 1.5 * unit, lineCap: .round)).frame(width: side, height: side)
    }
}

private struct Sway: ViewModifier {
    let isOn: Bool

    func body(content: Content) -> some View {
        content.phaseAnimator(isOn ? [0, 2, -2] : [0]) { view, angle in
            view.rotationEffect(.degrees(angle), anchor: .bottom)
        } animation: { _ in .easeInOut(duration: 0.8) }
    }
}

/// A face without its eyes, ready to draw around the middle.
private protocol Drawing {
    var box: CGSize { get }
    /// Half the way between the eyes, and how far they sit below the middle.
    var eyes: CGPoint { get }
    var gaze: GazeRoom { get }
    var cast: Color { get }
    func draw(in context: inout GraphicsContext)
}

private struct StoneDrawing: Drawing {
    private struct Band { var path: Path; var width: CGFloat; var color: Color }

    private let stone: StoneDesign
    private let outline: Path
    private let bands: [Band]
    private let specks: Path

    var box: CGSize { CGSize(width: stone.width, height: stone.height) }
    var eyes: CGPoint { CGPoint(x: stone.spacing, y: 0) }
    var gaze: GazeRoom { stone.gaze }
    var cast: Color { Color(stone.cast) }

    init(_ stone: StoneDesign) {
        self.stone = stone
        outline = Path(SVGPath.path(stone.path))
        bands = stone.markings.map { Band(path: Path(SVGPath.path($0.path)), width: $0.width, color: Color($0.dark ? stone.accent : stone.quartz)) }
        specks = Path(SVGPath.path(stone.specks))
    }

    func draw(in context: inout GraphicsContext) {
        let shade = Gradient(stops: [.init(color: Color(stone.highlight), location: 0), .init(color: Color(stone.body), location: 0.58), .init(color: Color(stone.shadow), location: 1)])
        context.clip(to: outline)
        context.drawLayer { face in
            // The web's gradient spans the stone's box, so it is as wide as the box and not round.
            face.scaleBy(x: box.width, y: box.height)
            face.fill(Path(CGRect(x: -0.5, y: -0.5, width: 1, height: 1)), with: .radialGradient(shade, center: CGPoint(x: 0, y: -0.18), startRadius: 0, endRadius: 0.69))
        }
        context.drawLayer { marks in
            marks.opacity = stone.opacity
            marks.rotate(by: .degrees(stone.angle))
            for band in bands {
                if band.width > 0 { marks.stroke(band.path, with: .color(band.color), style: StrokeStyle(lineWidth: band.width, lineCap: .round)) } else { marks.fill(band.path, with: .color(band.color)) }
            }
        }
        context.stroke(specks, with: .color(.white.opacity(0.13)), style: StrokeStyle(lineWidth: 1, lineCap: .round))
    }
}

private struct GemDrawing: Drawing {
    private let gem: GemDesign
    let outline: Path
    private let facets: [(path: Path, color: Color)]
    private let edges: Path
    private let table: Path
    private let glare: Path
    let sparkle: Path

    var box: CGSize { CGSize(width: gem.width, height: gem.height) }
    var eyes: CGPoint { CGPoint(x: gem.spacing, y: gem.eyes) }
    var gaze: GazeRoom { gem.gaze }
    var cast: Color { Color(gem.cast) }

    init(_ gem: GemDesign) {
        self.gem = gem
        outline = Path(SVGPath.path(gem.path))
        facets = gem.facets.map { (Path(SVGPath.path($0.path)), Color($0.color)) }
        edges = Path(SVGPath.path(gem.edges))
        table = Path(SVGPath.path(gem.table))
        glare = Path(SVGPath.path(gem.glare))
        sparkle = Path(SVGPath.path(gem.sparkle))
    }

    func draw(in context: inout GraphicsContext) {
        let front = table.boundingRect
        let shade = Gradient(stops: [.init(color: Color(gem.highlight), location: 0), .init(color: Color(gem.body), location: 0.7)])
        context.drawLayer { face in
            face.clip(to: outline)
            face.fill(outline, with: .color(Color(gem.body)))
            for facet in facets { face.fill(facet.path, with: .color(facet.color)) }
            face.fill(table, with: .linearGradient(shade, startPoint: CGPoint(x: front.minX + front.width * 0.2, y: front.minY), endPoint: CGPoint(x: front.minX + front.width * 0.75, y: front.maxY)))
            face.drawLayer { light in
                light.clip(to: table)
                light.fill(glare, with: .color(.white.opacity(0.26)))
            }
            face.stroke(edges, with: .color(Color(gem.edge).opacity(0.5)), style: StrokeStyle(lineWidth: 0.7, lineJoin: .round))
        }
    }
}

/// A bot's face, kept once drawn.
private final class DrawnFace {
    let box: CGSize
    let eyes: CGPoint
    let gaze: GazeRoom
    let cast: Color
    let gem: GemDrawing?
    private let drawing: any Drawing

    private static var drawn: [String: DrawnFace] = [:]

    static func of(_ seed: String) -> DrawnFace {
        if let face = drawn[seed] { return face }
        let face = DrawnFace(BotLook.isGem(seed) ? GemDrawing(GemDesign(seed: seed)) : StoneDrawing(StoneDesign(seed: seed)))
        drawn[seed] = face
        return face
    }

    private init(_ drawing: any Drawing) {
        self.drawing = drawing
        (box, eyes, gaze, cast, gem) = (drawing.box, drawing.eyes, drawing.gaze, drawing.cast, drawing as? GemDrawing)
    }

    /// Without its eyes and its light, which move.
    func draw(in context: inout GraphicsContext, size: CGSize) {
        let scale = min(size.width / box.width, size.height / box.height)
        context.translateBy(x: size.width / 2, y: size.height / 2)
        context.scaleBy(x: scale, y: scale)
        drawing.draw(in: &context)
    }
}

extension Color {
    init(_ paint: StoneDesign.Paint) {
        let (red, green, blue) = paint.linearRGB
        self.init(.sRGBLinear, red: min(1, max(0, red)), green: min(1, max(0, green)), blue: min(1, max(0, blue)))
    }
}
