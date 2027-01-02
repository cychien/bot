import Foundation

/// What the card of a bot is made of, its own stone or gem seen from close by: services/chat/web/src/lookGround.ts.
public struct LookGround: Hashable, Sendable {
    /// A part of the ground: its color at rest, and its color where light or water reaches it.
    public struct Mark: Hashable, Sendable {
        public var path: String
        /// 0 for a shape that is filled.
        public var width: Double
        public var calm: StoneDesign.Paint
        public var vivid: StoneDesign.Paint

        /// The same in dark mode, which the web does not have.
        public var night: (calm: StoneDesign.Paint, vivid: StoneDesign.Paint)

        public static func == (a: Mark, b: Mark) -> Bool { a.path == b.path && a.width == b.width && a.calm == b.calm && a.vivid == b.vivid }

        public func hash(into hasher: inout Hasher) { hasher.combine(path) }
    }

    public static let size = (width: 400.0, height: 132.0)

    public var marks: [Mark]
    public var edges = ""
    public var glare = ""
    public var sparkles: [String] = []

    public init(seed: String) { self = BotLook.isGem(seed) ? LookGround(gem: seed) : LookGround(stone: seed) }

    private init(stone seed: String) {
        let stone = StoneTraits(seed: seed)
        var roll = Roll("ground:" + seed)
        let (hue, chroma) = BotLook.ground(of: seed)
        func paint(_ lightness: Double, _ strength: Double) -> StoneDesign.Paint { Self.paint(lightness, rounded(chroma * strength), hue) }
        let shapes = switch stone.pattern {
        case .agate, .arcs: Self.rings(stone, &roll)
        case .vein: Self.veins(&roll)
        case .flecks: Self.flecks(&roll)
        default: Self.layers(stone, &roll)
        }
        marks = shapes.map { shape in
            // In the dark its color glows, where by day it is the darker part.
            shape.isDeep
                ? Mark(path: shape.path, width: shape.width, calm: paint(92.6, 0.5), vivid: paint(88, 0.86), night: (paint(30, 0.75), paint(42, 1.25)))
                : Mark(path: shape.path, width: shape.width, calm: paint(98.8, 0.07), vivid: paint(99.6, 0.04), night: (paint(21, 0.2), paint(25, 0.35)))
        }
    }

    private init(gem seed: String) {
        let gem = GemTraits(seed: seed)
        var roll = Roll("ground:" + seed)
        let (hue, chroma) = BotLook.ground(of: seed)
        let middle = Point(x: Double(roll(282, 322)), y: Double(roll(0, 1) == 1 ? roll(18, 40) : roll(92, 114)))
        let facets = Self.facets(gem, middle, &roll).filter(Self.isOnCard)
        func paint(_ lightness: Double, _ strength: Double, _ shift: Double) -> StoneDesign.Paint {
            let turned = ((hue + shift).truncatingRemainder(dividingBy: 360) + 360).truncatingRemainder(dividingBy: 360)
            return Self.paint(rounded(min(99.6, lightness)), rounded(chroma * strength), rounded(turned))
        }
        let (isDome, isGrown) = (gem.cut == .cabochon, gem.cut == .crystal || gem.cut == .cluster)
        marks = facets.enumerated().map { i, corners in
            let x = corners.reduce(0) { $0 + $1.x } / Double(corners.count)
            let y = corners.reduce(0) { $0 + $1.y } / Double(corners.count)
            let facing = if isDome { i < 1 ? -1.1 : Double(i) / 7 - 0.3 } else if i == 0, !isGrown { 1.1 } else { cos(atan2(y - middle.y, x - middle.x) - GemDesign.light) }
            let grain = isDome ? 0 : Double(roll(-100, 100)) / 100
            let shift = if gem.finish == .opal { Double(isDome ? i * 26 : roll(0, 359)) } else { gem.turn * (x / Self.size.width - 0.5) + Double(roll(-8, 8)) }
            let flashes = !isDome && roll(0, 6) == 0 && i > 0
            return Mark(
                path: polygon(corners), width: 0,
                calm: paint(95 + facing * 2.5 + grain * 2.4, 0.42 - grain * 0.14, shift),
                vivid: flashes ? paint(99.2, 0.06, shift) : paint(90.5 + facing * 3.5 + grain * 4, 0.76 - grain * 0.2, shift),
                night: (paint(26 + facing * 4 + grain * 3, 0.6, shift), flashes ? paint(62, 0.5, shift) : paint(38 + facing * 6 + grain * 5, 1.1, shift))
            )
        }
        glare = Self.glare(gem, middle)
        guard !isDome else { return }
        edges = facets.map(polygon).joined()
        let corners = facets.joined().filter { $0.x > 215 && $0.x < 380 && $0.y > 12 && $0.y < Self.size.height - 12 }
        if !corners.isEmpty { sparkles = [7, 4.5, 3.4].map { GemDesign.sparkle(at: corners[roll(0, corners.count - 1)], size: $0) } }
    }

    /// The web writes its chroma in percent, of 0.4.
    private static func paint(_ lightness: Double, _ percent: Double, _ hue: Double) -> StoneDesign.Paint {
        StoneDesign.Paint(lightness: lightness, chroma: percent * 0.004, hue: hue)
    }
}

// MARK: Stones

private struct Shape {
    var path: String
    var width = 0.0
    var isDeep: Bool
}

/// A smooth line that wanders by up to about 1.
private struct Wander {
    private var waves: [(height: Double, pace: Double, phase: Double)]

    init(_ roll: inout Roll) {
        waves = [(1, 0.011), (0.45, 0.027), (0.18, 0.058)].map { height, pace in
            (height, pace * (Double(roll(80, 125)) / 100), Double(roll(0, 359)) * .pi / 180)
        }
    }

    func callAsFunction(_ at: Double) -> Double { waves.reduce(0) { $0 + $1.height * sin($1.phase + at * $1.pace) } / 1.3 }
}

private extension LookGround {
    /// The layers of a stone, from one side of the card to the other.
    static func layers(_ stone: StoneTraits, _ roll: inout Roll) -> [Shape] {
        let tilt = (stone.angle.truncatingRemainder(dividingBy: 180) - 90) / 6 * .pi / 180
        let (cosine, sine) = (cos(tilt), sin(tilt))
        let along = (0..<23).map { Double($0 - 11) * 30 }
        let flow = Wander(&roll)
        func band(_ y: Double, _ thickness: Double, deep: Bool = false, bend: Double = 0, sway: Double = 12) -> Shape {
            let (upper, lower) = (Wander(&roll), Wander(&roll))
            let wobble = min(5, thickness * 0.24)
            func line(_ y: Double, _ own: Wander) -> [Point] {
                along.map { x in
                    let v = y + bend * pow(x / 150, 2) + sway * flow(x) + own(x) * wobble
                    return Point(x: 292 + x * cosine - v * sine, y: 62 + x * sine + v * cosine)
                }
            }
            let bottom = curve(line(y + thickness, lower).reversed())
            return Shape(path: curve(line(y, upper)) + "L" + bottom.dropFirst() + "Z", isDeep: deep)
        }
        switch stone.pattern {
        case .ribbon:
            let width = Double(roll(30, 42))
            return [band(-34, width, bend: 26, sway: 16), band(20, 9, deep: true, bend: 26, sway: 16), band(37, 4, deep: true, bend: 26, sway: 16)]
        case .tide:
            return [band(-6, 200, deep: true, sway: 20), band(-15, 9, sway: 20), band(30, 200, deep: true, sway: 15), band(25, 5, sway: 15)]
        case .cap:
            return [band(-240, 226, bend: -14, sway: 14), band(-14, 5, deep: true, bend: -14, sway: 14), band(38, 160, deep: true, bend: -14, sway: 14)]
        case .strata:
            return [(-78, 14), (-50, 7), (-30, 17), (-2, 10), (22, 6), (42, 15), (66, 8), (92, 18)].enumerated().map { i, at in band(at.0, at.1, deep: i % 2 == 1, bend: 30, sway: 9) }
        default:
            return [band(-58, 9), band(-36, 24), band(4, 7, deep: true), band(24, 15), band(54, 130, deep: true)]
        }
    }

    /// The rings of an agate, or the plain arcs of a stone, around a point at the card's edge.
    static func rings(_ stone: StoneTraits, _ roll: inout Roll) -> [Shape] {
        let isAgate = stone.pattern == .agate
        let middle = Point(x: Double(roll(290, 345)), y: Double(roll(0, 1) == 1 ? roll(96, 128) : roll(4, 34)))
        let lobes = (0..<4).map { i in (height: isAgate ? 0.13 / Double(i + 1) : 0, phase: Double(roll(0, 359)) * .pi / 180, turns: Double(i + 2)) }
        func ring(_ radius: Double) -> String {
            curve((0..<48).map { i in
                let turn = Double(i) * .pi / 24
                let r = radius * (1 + lobes.reduce(0) { $0 + $1.height * cos($1.turns * turn + $1.phase) })
                return Point(x: middle.x + r * cos(turn) * 1.16, y: middle.y + r * sin(turn))
            }, closed: true)
        }
        let widths = isAgate ? [3, 9, 2, 5, 13, 2.5] : [9, 4]
        var shapes = isAgate ? [Shape(path: ring(13), isDeep: true)] : []
        var (radius, i) = (isAgate ? 24.0 : 26, 0)
        while radius < 340 {
            let width = widths[i % widths.count]
            shapes.append(Shape(path: ring(radius + width / 2), width: width, isDeep: i % (isAgate ? 3 : 2) != 0))
            radius += width + (isAgate ? Double(roll(3, 9)) : 15)
            i += 1
        }
        return shapes
    }

    /// Veins of quartz that split as they cross the card.
    static func veins(_ roll: inout Roll) -> [Shape] {
        var shapes: [Shape] = []
        func grow(_ from: Point, _ heading: Double, _ width: Double, _ length: Int) {
            var points = [from]
            var at = from
            for i in 0..<length {
                let turn = heading + Double(roll(-34, 34)) * .pi / 180
                at = Point(x: at.x + cos(turn) * 22, y: at.y + sin(turn) * 22)
                points.append(at)
                if width > 1.6, i > 0, roll(0, 2) == 0 {
                    let by = Double(roll(28, 62))
                    grow(at, heading + by * (roll(0, 1) == 1 ? 1 : -1) * .pi / 180, width * 0.5, 7)
                }
            }
            shapes.append(Shape(path: curve(points), width: rounded(width), isDeep: width < 2.2 && roll(0, 2) == 0))
        }
        let lean = roll(0, 1) == 1 ? 1.0 : -1
        for x in [70.0, 205, 330] {
            let from = Point(x: x + Double(roll(-24, 24)), y: lean > 0 ? -20 : 152)
            let heading = lean * Double(roll(26, 48)) * .pi / 180
            grow(from, heading, Double(roll(40, 75)) / 10, 15)
        }
        return shapes
    }

    /// Pebbles of other minerals, set in the stone.
    static func flecks(_ roll: inout Roll) -> [Shape] {
        var shapes: [Shape] = []
        let step = 31.0
        for row in -1..<6 {
            for column in 0..<14 where roll(0, 9) >= 2 {
                let size = Double(roll(0, 4) == 0 ? roll(80, 130) : roll(20, 66)) / 10
                let middle = Point(x: (Double(column) + (row % 2 != 0 ? 0.5 : 0)) * step + Double(roll(-8, 8)), y: Double(row) * step * 0.82 + Double(roll(-7, 7)))
                let lean = Double(roll(0, 179)) * .pi / 180
                let flat = Double(roll(62, 96)) / 100
                let pebble = (0..<9).map { i in
                    let turn = Double(i) * .pi / 4.5
                    let r = size * (1 + Double(roll(-12, 12)) / 100)
                    let (x, y) = (r * cos(turn), r * flat * sin(turn))
                    return Point(x: middle.x + x * cos(lean) - y * sin(lean), y: middle.y + x * sin(lean) + y * cos(lean))
                }
                shapes.append(Shape(path: curve(pebble, closed: true), isDeep: roll(0, 2) == 0))
            }
        }
        return shapes
    }
}

// MARK: Gems

private extension LookGround {
    static func facets(_ gem: GemTraits, _ middle: Point, _ roll: inout Roll) -> [[Point]] {
        switch gem.cut {
        case .emerald, .baguette: stepped(gem, middle)
        case .crystal, .cluster: crystals(&roll)
        case .cabochon: dome(gem, middle)
        default: brilliant(gem, middle)
        }
    }

    /// The facets that a cut has around its middle, carried on past the card's edges.
    static func brilliant(_ gem: GemTraits, _ middle: Point) -> [[Point]] {
        let rim = gem.cut.rim
        let count = rim.count
        let nested = [40.0, 74, 116, 168, 234, 318, 424].enumerated().map { ring, radius in
            rim.enumerated().map { i, corner in
                let at = ring % 2 == 1 ? between(corner, rim[(i + 1) % count], 0.5) : corner
                return Point(x: middle.x + at.x * radius, y: middle.y + at.y * radius * (gem.height / gem.width))
            }
        }
        return [nested[0]] + zip(nested, nested.dropFirst()).enumerated().flatMap { r, pair -> [[Point]] in
            let (inner, outer) = pair
            return (0..<count).flatMap { i -> [[Point]] in
                let next = (i + 1) % count
                return r % 2 == 0
                    ? [[inner[i], inner[next], outer[i]], [inner[next], outer[next], outer[i]]]
                    : [[inner[i], outer[i], outer[next]], [inner[i], inner[next], outer[next]]]
            }
        }
    }

    static func stepped(_ gem: GemTraits, _ middle: Point) -> [[Point]] {
        let nested = (0..<11).map { n in
            let (x, y) = (30 + Double(n) * 30, 16 + Double(n) * 24)
            let c = min(x, y) * (gem.cut == .emerald ? 0.55 : 0.3)
            let corners: [(Double, Double)] = [(c - x, -y), (x - c, -y), (x, c - y), (x, y - c), (x - c, y), (c - x, y), (-x, y - c), (-x, c - y)]
            return corners.map { Point(x: middle.x + $0, y: middle.y + $1) }
        }
        return [nested[0]] + zip(nested, nested.dropFirst()).flatMap { inner, outer -> [[Point]] in
            (0..<8).map { i in [inner[i], inner[(i + 1) % 8], outer[(i + 1) % 8], outer[i]] }
        }
    }

    /// A bed of crystals that grow from under the card, the far ones first.
    static func crystals(_ roll: inout Roll) -> [[Point]] {
        func shard(_ foot: Double, _ half: Double, _ tall: Double, _ lean: Double) -> [[Point]] {
            func at(_ across: Double, _ up: Double) -> Point { Point(x: foot + across * half + lean * up, y: size.height + 14 - up) }
            let shoulder = tall - half * 1.1
            let (a, b, c, d) = (at(-1, shoulder), at(-0.45, shoulder - half * 0.28), at(0.5, shoulder - half * 0.28), at(1, shoulder))
            let tip = at(0.1, tall)
            return [[a, tip, b], [b, tip, c], [c, tip, d], [at(-1, 0), a, b, at(-0.45, 0)], [at(-0.45, 0), b, c, at(0.5, 0)], [at(0.5, 0), c, d, at(1, 0)]]
        }
        return [(118, 172, 46.0), (66, 112, 38), (26, 58, 32)].flatMap { low, high, wide in
            (0..<6).flatMap { i -> [[Point]] in
                let foot = (Double(i) + 0.5) * (440.0 / 6) - 20 + Double(roll(-10, 10))
                let half = wide * (Double(roll(80, 125)) / 100)
                let tall = Double(roll(low, high))
                return shard(foot, half, tall, (foot - 250) / 900 + Double(roll(-8, 8)) / 100)
            }
        }
    }

    /// A dome's rim and the steps of light up to its top, which leans to where the light comes from.
    static func dome(_ gem: GemTraits, _ middle: Point) -> [[Point]] {
        [262.0, 246, 226, 206, 186, 166, 146, 126, 106, 86, 66, 46].map { radius in
            let lift = (262 - radius) * 0.24
            return (0..<64).map { i in
                let turn = Double(i) * .pi / 32
                return Point(x: middle.x - lift + sin(turn) * radius, y: size.height + 62 - lift - cos(turn) * radius * (gem.height / gem.width))
            }
        }
    }

    /// Broad bands of light across the card, or the window that a dome mirrors.
    static func glare(_ gem: GemTraits, _ middle: Point) -> String {
        func pane(_ from: Double, _ to: Double, _ high: Double, _ low: Double, lean: Double) -> String {
            polygon([Point(x: from + lean, y: high), Point(x: to + lean, y: high), Point(x: to, y: low), Point(x: from, y: low)])
        }
        if gem.cut == .cabochon { return pane(214, 250, 34, 70, lean: 9) + pane(256, 286, 31, 67, lean: 9) }
        let (top, foot) = (-10.0, size.height + 10)
        return pane(middle.x - 96, middle.x - 40, top, foot, lean: 84) + pane(middle.x - 24, middle.x - 12, top, foot, lean: 84)
    }

    static func isOnCard(_ corners: [Point]) -> Bool {
        let (xs, ys) = (corners.map(\.x), corners.map(\.y))
        return xs.max()! > 0 && xs.min()! < size.width && ys.max()! > 0 && ys.min()! < size.height
    }
}
