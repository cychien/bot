#if os(macOS)
import BuckyKit
import SwiftUI

/// The card that says who a bot is, on its own stone or gem seen from close by. Without a `seed`, as for a bot with a
/// picture, its ground is plain.
struct LookCard<Content: View>: View {
    let seed: String?
    @ViewBuilder let content: Content

    @State private var stage = StoneStage()
    @State private var pointer: CGPoint?

    var body: some View {
        content
            .background { if let seed { LookSurface(seed: seed, stage: stage, pointer: pointer) } else { Color.canvas } }
            .clipShape(.rect(cornerRadius: 16, style: .continuous))
            .onContinuousHover { if case .active(let place) = $0 { pointer = place } else { pointer = nil } }
            .coordinateSpace(.named(StoneStage.space))
            .environment(stage)
    }
}

private struct LookSurface: View {
    let seed: String
    let stage: StoneStage
    let pointer: CGPoint?

    @Environment(\.accessibilityReduceMotion) private var isCalm
    @Environment(\.colorScheme) private var scheme
    @State private var size = CGSize.zero
    /// Where light falls on it, which stays there while it fades.
    @State private var light = CGPoint.zero
    @State private var isLit = false

    private static let rippleSeconds = 1.1

    var body: some View {
        let isDark = scheme == .dark
        ZStack {
            Color(BotLook.tint(of: seed, isDark: isDark))
            ZStack {
                GroundArt(seed: seed, layer: .calm, isDark: isDark).equatable()
                GroundArt(seed: seed, layer: .vivid, isDark: isDark).equatable().mask { glow }
                GroundArt(seed: seed, layer: .gleam, isDark: isDark).equatable()
                GroundSparkles(seed: seed, isDark: isDark, landing: stage.landing, size: size, seconds: Self.rippleSeconds)
            }
            // Its words start at the left, where the ground keeps quieter.
            .mask { LinearGradient(stops: [.init(color: .black.opacity(0.4), location: 0.25), .init(color: .black, location: 0.65)], startPoint: .leading, endPoint: .trailing) }
        }
        .onGeometryChange(for: CGSize.self, of: \.size) { size = $0 }
        .onChange(of: pointer) { if let pointer { shine(at: pointer) } else { dim() } }
        .task(id: seed) {
            guard !isCalm, (try? await Task.sleep(for: .milliseconds(280))) != nil else { return }
            stage.land(0.6)
        }
        .accessibilityHidden(true)
    }

    private func shine(at place: CGPoint) {
        guard !isCalm else { return }
        light = place
        if !isLit { withAnimation(.easeOut(duration: 0.32)) { isLit = true } }
        stage.light = CGPoint(x: (place.x - stage.stone.midX) / max(1, size.width / 2), y: 1)
    }

    private func dim() {
        guard isLit else { return }
        withAnimation(.easeOut(duration: 0.32)) {
            isLit = false
            stage.light = nil
        }
    }

    /// Where its colors come alive: in the light, and in the ring that runs out from where the bot landed.
    private var glow: some View {
        ZStack {
            RadialGradient(colors: [.black, .clear], center: center(light), startRadius: 0, endRadius: 130).opacity(isLit ? 1 : 0)
            if let landing = stage.landing {
                let force = 0.5 + landing.force * 0.5
                let reach = hypot(max(landing.place.x, size.width - landing.place.x), size.height) + 140
                KeyframeAnimator(initialValue: 1.0, trigger: landing.count) { spread in
                    Ring(radius: spread * reach, glow: spread < 1 ? force * (1 - spread * 0.4) : 0, center: center(landing.place))
                } keyframes: { _ in
                    MoveKeyframe(0)
                    LinearKeyframe(1, duration: Self.rippleSeconds, timingCurve: .bezier(startControlPoint: UnitPoint(x: 0.2, y: 0.5), endControlPoint: UnitPoint(x: 0.5, y: 1)))
                }
            }
        }
    }

    private func center(_ place: CGPoint) -> UnitPoint { UnitPoint(x: place.x / max(1, size.width), y: place.y / max(1, size.height)) }
}

private struct Ring: View {
    let radius: Double
    let glow: Double
    let center: UnitPoint

    var body: some View {
        if radius > 1, glow > 0 {
            let (inner, crest) = (radius - 140, radius - 50)
            let stops: [Gradient.Stop] = if inner >= 0 {
                [.init(color: .clear, location: inner / radius), .init(color: .black.opacity(glow), location: crest / radius), .init(color: .clear, location: 1)]
            } else if crest >= 0 {
                [.init(color: .black.opacity(glow * -inner / 90), location: 0), .init(color: .black.opacity(glow), location: crest / radius), .init(color: .clear, location: 1)]
            } else {
                [.init(color: .black.opacity(glow * radius / 50), location: 0), .init(color: .clear, location: 1)]
            }
            RadialGradient(stops: stops, center: center, startRadius: 0, endRadius: radius)
        }
    }
}

/// A ground whose shapes are ready to draw.
private final class DrawnGround {
    let marks: [(mark: LookGround.Mark, path: Path)]
    let edges: Path
    let glare: Path
    let sparkles: [Path]

    private static let kept = NSCache<NSString, DrawnGround>()

    static func of(_ seed: String) -> DrawnGround {
        if let ground = kept.object(forKey: seed as NSString) { return ground }
        let ground = DrawnGround(LookGround(seed: seed))
        kept.setObject(ground, forKey: seed as NSString)
        return ground
    }

    private init(_ ground: LookGround) {
        marks = ground.marks.map { ($0, Path(SVGPath.path($0.path))) }
        edges = Path(SVGPath.path(ground.edges))
        glare = Path(SVGPath.path(ground.glare))
        sparkles = ground.sparkles.map { Path(SVGPath.path($0)) }
    }

    /// It fills the card from its right side, where the pattern has its middle.
    static func fit(_ size: CGSize) -> CGAffineTransform {
        let (width, height) = (LookGround.size.width, LookGround.size.height)
        let scale = max(size.width / width, size.height / height)
        return CGAffineTransform(translationX: size.width - width * scale, y: (size.height - height * scale) / 2).scaledBy(x: scale, y: scale)
    }
}

private struct GroundArt: View, Equatable {
    enum Layer { case calm, vivid, gleam }

    let seed: String
    let layer: Layer
    let isDark: Bool

    var body: some View {
        Canvas { context, size in
            let ground = DrawnGround.of(seed)
            context.concatenate(DrawnGround.fit(size))
            guard layer != .gleam else {
                context.stroke(ground.edges, with: .color(.white.opacity(isDark ? 0.1 : 0.75)), lineWidth: 0.8)
                context.fill(ground.glare, with: .color(.white.opacity(isDark ? 0.05 : 0.34)))
                return
            }
            for (mark, path) in ground.marks {
                let paint = layer == .calm ? isDark ? mark.night.calm : mark.calm : isDark ? mark.night.vivid : mark.vivid
                let color = GraphicsContext.Shading.color(Color(paint))
                if mark.width > 0 { context.stroke(path, with: color, style: StrokeStyle(lineWidth: mark.width, lineCap: .round)) } else { context.fill(path, with: color) }
            }
        }
    }
}

/// Stars on the corners of a gem's facets, which turn as a ripple reaches them.
private struct GroundSparkles: View {
    let seed: String
    let isDark: Bool
    let landing: StoneStage.Landing?
    let size: CGSize
    let seconds: Double

    private struct Star { var scale = 1.0; var degrees = 0.0 }

    var body: some View {
        let fit = DrawnGround.fit(size)
        ForEach(Array(DrawnGround.of(seed).sparkles.enumerated()), id: \.offset) { _, sparkle in
            let path = sparkle.applying(fit)
            let middle = CGPoint(x: path.boundingRect.midX, y: path.boundingRect.midY)
            let anchor = UnitPoint(x: middle.x / max(1, size.width), y: middle.y / max(1, size.height))
            let wait = abs(middle.x - (landing?.place.x ?? 0)) / max(1, size.width + 140) * seconds * 0.7
            path.fill(.white.opacity(isDark ? 0.55 : 1))
                .keyframeAnimator(initialValue: Star(), trigger: landing?.count) { view, star in
                    view.scaleEffect(star.scale, anchor: anchor).rotationEffect(.degrees(star.degrees), anchor: anchor)
                } keyframes: { _ in
                    KeyframeTrack(\.scale) {
                        LinearKeyframe(1, duration: wait)
                        CubicKeyframe(1.9, duration: 0.26)
                        CubicKeyframe(1, duration: 0.38)
                    }
                    KeyframeTrack(\.degrees) {
                        MoveKeyframe(0)
                        LinearKeyframe(0, duration: wait)
                        CubicKeyframe(45, duration: 0.26)
                        CubicKeyframe(90, duration: 0.38)
                    }
                }
        }
    }
}
#endif
