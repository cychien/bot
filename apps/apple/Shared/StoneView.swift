import BuckyKit
import SwiftUI

/// A bot's generated face. It blinks now and then, sways with its eyes shut while its computer is set up, and hops at news.
struct StoneView: View {
    enum Life { case making, awake, still }

    let seed: String
    var life = Life.still
    /// The newest thing it has for the owner: it hops at each newer one.
    var news: Int?
    var hasEyes = true

    @Environment(\.accessibilityReduceMotion) private var isCalm
    @State private var isShut = false
    @State private var isGlad = false
    @State private var hops = 0
    @State private var blinker = Blinker.shared
    @State private var id = UUID()

    var body: some View {
        let stone = DrawnFace.of(seed)
        face(stone)
            .aspectRatio(stone.box.width / stone.box.height, contentMode: .fit)
            .keyframeAnimator(initialValue: Pose(), trigger: hops) { view, pose in
                view.scaleEffect(x: pose.wide, y: pose.tall, anchor: .bottom).offset(y: pose.up)
            } keyframes: { _ in
                KeyframeTrack(\.up) {
                    LinearKeyframe(0, duration: 0.09)
                    CubicKeyframe(-7, duration: 0.17)
                    CubicKeyframe(0, duration: 0.16)
                    LinearKeyframe(0, duration: 0.14)
                }
                KeyframeTrack(\.wide) {
                    CubicKeyframe(1.05, duration: 0.09)
                    CubicKeyframe(0.97, duration: 0.17)
                    CubicKeyframe(1.04, duration: 0.16)
                    CubicKeyframe(1, duration: 0.14)
                }
                KeyframeTrack(\.tall) {
                    CubicKeyframe(0.93, duration: 0.09)
                    CubicKeyframe(1.04, duration: 0.17)
                    CubicKeyframe(0.95, duration: 0.16)
                    CubicKeyframe(1, duration: 0.14)
                }
            }
            .modifier(Sway(isOn: life == .making && !isCalm))
            .onChange(of: news) { old, new in
                guard let new, new > (old ?? 0), !isCalm else { return }
                hops += 1
                isGlad = true
            }
            .onChange(of: life) { old, new in if old == .making, new == .awake, !isCalm { hops += 1 } }
            .task(id: isGlad) {
                guard isGlad, (try? await Task.sleep(for: .seconds(1.1))) != nil else { return }
                isGlad = false
            }
            .onChange(of: blinker.chosen) { _, chosen in if chosen == id { blink() } }
            .onAppear { if life == .awake, !isCalm { blinker.add(id) } }
            .onDisappear { blinker.remove(id) }
            .onChange(of: life) { _, now in now == .awake && !isCalm ? blinker.add(id) : blinker.remove(id) }
            .accessibilityHidden(true)
    }

    private func face(_ stone: DrawnFace) -> some View {
        let eyes: DrawnFace.Eyes = !hasEyes ? .away : life == .making ? .shut : isGlad ? .glad : isShut ? .blink : .open
        return Canvas(rendersAsynchronously: false) { context, size in stone.draw(in: &context, size: size, eyes: eyes) }
    }

    private func blink() {
        isShut = true
        Task {
            try? await Task.sleep(for: .milliseconds(130))
            isShut = false
        }
    }

    private struct Pose {
        var up = 0.0
        var wide = 1.0
        var tall = 1.0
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

/// One stone on the screen blinks at a time, so a long list of bots stays calm.
@Observable private final class Blinker {
    static let shared = Blinker()

    private(set) var chosen: UUID?
    @ObservationIgnored private var awake: Set<UUID> = []
    @ObservationIgnored private var loop: Task<Void, Never>?

    func add(_ id: UUID) {
        awake.insert(id)
        loop = loop ?? Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(.random(in: 4...9)))
                guard !Task.isCancelled, let self else { return }
                chosen = nil
                chosen = awake.randomElement()
            }
        }
    }

    func remove(_ id: UUID) {
        awake.remove(id)
        guard awake.isEmpty else { return }
        loop?.cancel()
        loop = nil
    }
}

/// A face without its eyes, ready to draw around the middle.
private protocol Drawing {
    var box: CGSize { get }
    /// Half the way between the eyes, and how far they sit below the middle.
    var eyes: CGPoint { get }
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
    private let outline: Path
    private let facets: [(path: Path, color: Color)]
    private let edges: Path
    private let table: Path
    private let glare: Path
    private let sparkle: Path

    var box: CGSize { CGSize(width: gem.width, height: gem.height) }
    var eyes: CGPoint { CGPoint(x: gem.spacing, y: gem.eyes) }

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
        context.fill(sparkle, with: .color(.white))
    }
}

/// A bot's face with its eyes, kept once drawn.
private final class DrawnFace {
    enum Eyes { case open, blink, shut, glad, away }

    let box: CGSize
    private let drawing: any Drawing

    private static var drawn: [String: DrawnFace] = [:]

    static func of(_ seed: String) -> DrawnFace {
        if let face = drawn[seed] { return face }
        let face = DrawnFace(BotLook.isGem(seed) ? GemDrawing(GemDesign(seed: seed)) : StoneDrawing(StoneDesign(seed: seed)))
        drawn[seed] = face
        return face
    }

    private init(_ drawing: any Drawing) { (self.drawing, box) = (drawing, drawing.box) }

    func draw(in context: inout GraphicsContext, size: CGSize, eyes: Eyes) {
        let scale = min(size.width / box.width, size.height / box.height)
        context.translateBy(x: size.width / 2, y: size.height / 2)
        context.scaleBy(x: scale, y: scale)
        context.drawLayer { drawing.draw(in: &$0) }
        for x in [-drawing.eyes.x, drawing.eyes.x] { drawEye(in: context, at: CGPoint(x: x, y: drawing.eyes.y), eyes) }
    }

    private func drawEye(in context: GraphicsContext, at place: CGPoint, _ eyes: Eyes) {
        var eye = context
        eye.translateBy(x: place.x, y: place.y)
        let ink = Color(red: 0x1C / 255, green: 0x16 / 255, blue: 0x1A / 255)
        switch eyes {
        case .open, .blink:
            if eyes == .blink { eye.scaleBy(x: 1, y: 0.06) }
            eye.fill(Path(ellipseIn: CGRect(x: -2.55, y: -4, width: 5.1, height: 8)), with: .color(ink))
            eye.fill(Path(ellipseIn: CGRect(x: -1.02, y: -2.59, width: 1.68, height: 1.68)), with: .color(.white))
        case .shut:
            eye.stroke(Path(SVGPath.path("M-3.2-.6Q0 2.4 3.2-.6")), with: .color(ink), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
        case .away: break
        case .glad:
            eye.stroke(Path(SVGPath.path("M-3.4 1.4Q0-3.6 3.4 1.4")), with: .color(ink), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
        }
    }
}

extension Color {
    init(_ paint: StoneDesign.Paint) {
        let (red, green, blue) = paint.linearRGB
        self.init(.sRGBLinear, red: min(1, max(0, red)), green: min(1, max(0, green)), blue: min(1, max(0, blue)))
    }
}
