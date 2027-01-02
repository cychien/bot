import Foundation

/// One movement of a stone: services/chat/web/src/ui/stoneMoves.ts. Lengths are in the stone's units, times in
/// milliseconds.
public struct StoneMove: Hashable, Sendable {
    /// How a part gets from one frame to the next, as a cubic Bézier curve.
    public struct Ease: Hashable, Sendable {
        public var x1, y1, x2, y2: Double

        init(_ x1: Double, _ y1: Double, _ x2: Double, _ y2: Double) { (self.x1, self.y1, self.x2, self.y2) = (x1, y1, x2, y2) }

        public static let linear = Ease(0, 0, 1, 1)
        static let `in` = Ease(0.42, 0, 1, 1)
        static let out = Ease(0, 0, 0.58, 1)
        static let inOut = Ease(0.42, 0, 0.58, 1)
        static let rise = Ease(0.2, 0.6, 0.4, 1)
        static let fall = Ease(0.6, 0, 0.8, 0.4)
        static let crouch = Ease(0.3, 0, 0.3, 1)

        /// How far the change is at this share of its time.
        func callAsFunction(_ time: Double) -> Double {
            guard time > 0, time < 1 else { return time <= 0 ? 0 : 1 }
            func curve(_ a: Double, _ b: Double, _ t: Double) -> Double { ((1 - 3 * b + 3 * a) * t + 3 * b - 6 * a) * t * t + 3 * a * t }
            var (low, high) = (0.0, 1.0)
            for _ in 0..<24 {
                let middle = (low + high) / 2
                if curve(x1, x2, middle) < time { low = middle } else { high = middle }
            }
            return curve(y1, y2, (low + high) / 2)
        }
    }

    public struct Pose: Hashable, Sendable {
        public var x = 0.0
        public var y = 0.0
        public var wide = 1.0
        public var tall = 1.0
        public var degrees = 0.0
        public var opacity = 1.0

        public init() {}
        init(x: Double = 0, y: Double = 0, wide: Double = 1, tall: Double = 1, degrees: Double = 0, opacity: Double = 1) {
            (self.x, self.y, self.wide, self.tall, self.degrees, self.opacity) = (x, y, wide, tall, degrees, opacity)
        }
    }

    /// A part of the stone at a moment of this move, in milliseconds from its start.
    public func pose(of part: KeyPath<StoneMove, [Frame]>, at now: Double) -> Pose {
        let frames = self[keyPath: part]
        guard let next = frames.firstIndex(where: { $0.at > now }) else { return frames.last?.pose ?? Pose() }
        guard next > 0 else { return frames[0].pose }
        let (from, to) = (frames[next - 1], frames[next])
        let done = from.ease((now - from.at) / (to.at - from.at))
        func mix(_ value: KeyPath<Pose, Double>) -> Double { from.pose[keyPath: value] + (to.pose[keyPath: value] - from.pose[keyPath: value]) * done }
        return Pose(x: mix(\.x), y: mix(\.y), wide: mix(\.wide), tall: mix(\.tall), degrees: mix(\.degrees), opacity: mix(\.opacity))
    }

    public struct Frame: Hashable, Sendable {
        public var at: Double
        public var pose: Pose
        /// On to the next frame.
        public var ease: Ease
    }

    public struct Landing: Hashable, Sendable {
        public var at: Double
        /// From 0 to 1.
        public var force: Double
    }

    public var ms: Double
    public var body: [Frame] = []
    /// The face, which follows the body a moment late.
    public var eyes: [Frame] = []
    public var shadow: [Frame] = []
    /// Turns it around its own middle.
    public var spin: [Frame] = []
    public var landings: [Landing] = []
}

public extension StoneMove {
    private static let crouchMs = 120.0
    private static let pushMs = 50.0
    private static let impactMs = 60.0
    private static let restMs = 260.0

    /// A large stone is heavier: it jumps less high and is squashed more.
    static func weight(width: Double, height: Double) -> Double { min(1.25, max(0.8, width * height / 4700)) }

    private static func airtime(_ height: Double) -> Double { 115 * height.squareRoot() }

    /// Crouches, then jumps to each of `heights` in turn. What goes higher stays up longer, as it does when it falls for real.
    static func hops(_ heights: [Double], weight: Double = 1) -> StoneMove {
        var body = [Frame(at: 0, pose: Pose(), ease: .crouch)]
        var eyes = [Frame(at: 0, pose: Pose(), ease: .out)]
        var shadow = [Frame(at: 0, pose: Pose(), ease: .linear)]
        var landings: [Landing] = []
        func squash(_ height: Double) -> Double { min(0.18, 0.05 + height * 0.009) * weight.squareRoot() }
        func wide(_ s: Double) -> Pose { Pose(wide: 1 + s * 0.75, tall: 1 - s) }
        func tall(_ s: Double) -> Pose { Pose(wide: 1 - s * 0.45, tall: 1 + s * 0.6) }

        var now = crouchMs
        body.append(Frame(at: now, pose: wide(squash(heights[0])), ease: .in))
        eyes.append(Frame(at: now, pose: Pose(y: 1), ease: .in))
        for height in heights {
            let up = height / weight
            let s = squash(height)
            now += pushMs
            body.append(Frame(at: now, pose: tall(s), ease: .rise))
            eyes.append(Frame(at: now, pose: Pose(y: s * 11), ease: .out))
            shadow.append(Frame(at: now, pose: Pose(), ease: .rise))
            now += airtime(height) / 2
            body.append(Frame(at: now, pose: Pose(y: -up), ease: .fall))
            eyes.append(Frame(at: now, pose: Pose(y: -s * 5), ease: .in))
            shadow.append(Frame(at: now, pose: Pose(wide: 1 - up * 0.026, tall: 1 - up * 0.026, opacity: 1 - up * 0.045), ease: .fall))
            now += airtime(height) / 2
            body.append(Frame(at: now, pose: tall(s * 0.8), ease: .out))
            eyes.append(Frame(at: now, pose: Pose(y: -s * 12), ease: .out))
            shadow.append(Frame(at: now, pose: Pose(), ease: .out))
            landings.append(Landing(at: now, force: min(1, height / 15)))
            now += impactMs
            body.append(Frame(at: now, pose: wide(s), ease: .inOut))
            eyes.append(Frame(at: now, pose: Pose(y: s * 12), ease: .inOut))
            shadow.append(Frame(at: now, pose: Pose(wide: 1 + s * 0.6, tall: 1 + s * 0.6), ease: .inOut))
        }
        let s = squash(heights[heights.count - 1])
        body.append(Frame(at: now + restMs * 0.42, pose: tall(s * 0.35), ease: .inOut))
        eyes.append(Frame(at: now + restMs * 0.5, pose: Pose(y: -s * 3), ease: .inOut))
        now += restMs
        body.append(Frame(at: now, pose: Pose(), ease: .linear))
        eyes.append(Frame(at: now, pose: Pose(), ease: .linear))
        shadow.append(Frame(at: now, pose: Pose(), ease: .linear))
        return StoneMove(ms: now, body: body, eyes: eyes, shadow: shadow, landings: landings)
    }

    /// A high jump with a whole turn in the air.
    static func flip(clockwise: Bool, weight: Double = 1) -> StoneMove {
        var jump = hops([17, 4], weight: weight)
        let off = crouchMs + pushMs
        let turned = Pose(degrees: clockwise ? 360 : -360)
        jump.spin = [
            Frame(at: 0, pose: Pose(), ease: .linear),
            Frame(at: off, pose: Pose(), ease: Ease(0.35, 0.15, 0.55, 0.95)),
            Frame(at: off + airtime(17) * 0.94, pose: turned, ease: .linear),
            Frame(at: jump.ms, pose: turned, ease: .linear),
        ]
        return jump
    }

    private static func even(_ ms: Double, _ poses: [Pose]) -> [Frame] {
        poses.enumerated().map { i, pose in Frame(at: ms * Double(i) / Double(poses.count - 1), pose: pose, ease: .inOut) }
    }

    static let wiggle = StoneMove(ms: 620, body: even(620, [0, -5, 5, -4, 3, 0].map { Pose(degrees: $0) }), eyes: even(620, [0, 0.9, -1.1, 0.9, -0.6, 0].map { Pose(x: $0) }))

    static let nod = StoneMove(
        ms: 420,
        body: [
            Frame(at: 0, pose: Pose(), ease: .crouch), Frame(at: 126, pose: Pose(wide: 1.05, tall: 0.92), ease: .inOut),
            Frame(at: 273, pose: Pose(wide: 0.985, tall: 1.025), ease: .inOut), Frame(at: 420, pose: Pose(), ease: .linear),
        ],
        eyes: [
            Frame(at: 0, pose: Pose(), ease: .out), Frame(at: 159.6, pose: Pose(y: 1.6), ease: .inOut),
            Frame(at: 310.8, pose: Pose(y: -0.5), ease: .inOut), Frame(at: 420, pose: Pose(), ease: .linear),
        ]
    )

    static func tilt(_ degrees: Double, ms: Double = 1500) -> StoneMove {
        StoneMove(ms: ms, body: [
            Frame(at: 0, pose: Pose(), ease: Ease(0.3, 1.5, 0.5, 1)), Frame(at: ms * 0.25, pose: Pose(degrees: degrees), ease: .linear),
            Frame(at: ms * 0.8, pose: Pose(degrees: degrees), ease: .inOut), Frame(at: ms, pose: Pose(), ease: .linear),
        ])
    }

    /// A newly drawn look settles into place.
    static let settle = StoneMove(ms: 300, body: [
        Frame(at: 0, pose: Pose(wide: 0.9, tall: 0.9, degrees: -5), ease: Ease(0.3, 0.6, 0.4, 1)),
        Frame(at: 180, pose: Pose(wide: 1.02, tall: 1.02, degrees: 1), ease: .inOut), Frame(at: 300, pose: Pose(), ease: .linear),
    ])
}
