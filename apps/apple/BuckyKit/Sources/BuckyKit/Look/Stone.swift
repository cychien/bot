import Foundation

/// A bot's generated face, the same for a seed as on the web: services/chat/web/src/stoneDesign.ts. Its paths are SVG
/// path data, around the stone's middle.
public struct StoneDesign: Hashable, Sendable {
    public struct Band: Codable, Hashable, Sendable {
        public var path: String
        /// 0 for a shape that is filled.
        public var width: Double
        public var dark: Bool
    }

    public struct Paint: Hashable, Sendable {
        public var lightness: Double
        public var chroma: Double
        public var hue: Double

        /// Linear sRGB, which goes past 0 and 1 where the color is outside its gamut.
        public var linearRGB: (red: Double, green: Double, blue: Double) {
            let l = lightness / 100
            let a = chroma * cos(hue * .pi / 180)
            let b = chroma * sin(hue * .pi / 180)
            let long = pow(l + 0.3963377774 * a + 0.2158037573 * b, 3)
            let medium = pow(l - 0.1055613458 * a - 0.0638541728 * b, 3)
            let short = pow(l - 0.0894841775 * a - 1.2914855480 * b, 3)
            return (
                4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
                -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
                -0.0041960863 * long - 0.7034186147 * medium + 1.7076147010 * short
            )
        }

        var css: String { "oklch(\(StoneDesign.text(lightness))% \(StoneDesign.text(chroma)) \(StoneDesign.text(hue)))" }
    }

    public var path: String
    public var width: Double
    public var height: Double
    /// How the markings lie, in degrees.
    public var angle: Double
    /// Half the way between its eyes.
    public var spacing: Double
    public var highlight: Paint
    public var body: Paint
    public var shadow: Paint
    public var accent: Paint
    public var quartz: Paint
    public var markings: [Band]
    public var opacity: Double
    public var specks: String

    public init(seed: String) {
        let stone = Traits(seed: seed)
        var roll = Roll("detail:" + seed)
        let spacing = Double(roll(105, 126)) / 10
        let tint = Double(roll(-42, 42))
        func paint(_ lightness: Double, _ intensity: Double, _ shift: Double = 0) -> Paint {
            Paint(lightness: lightness, chroma: intensity / 100, hue: stone.hue + shift)
        }
        path = curve(stone.outline, closed: true)
        width = stone.width
        height = stone.height
        angle = stone.angle
        self.spacing = spacing
        highlight = paint(stone.lightness + 4, stone.chroma)
        body = paint(stone.lightness, stone.chroma)
        shadow = paint(stone.lightness - 10, stone.chroma, 6)
        accent = paint(stone.lightness - 23, stone.chroma, tint)
        quartz = paint(97, 3, tint)
        markings = Self.markings(seed: seed, stone: stone, spacing: spacing)
        opacity = Double(roll(43, 68)) / 100
        let (w, h) = (Int(stone.width), Int(stone.height))
        specks = (0..<48).map { _ in
            let x = Double(roll(-w, w)) / 2
            let y = Double(roll(-h, h)) / 2
            return "M\(Self.text(x)) \(Self.text(y))h.1"
        }.joined()
    }

    static func text(_ n: Double) -> String {
        Int(exactly: n).map(String.init) ?? "\(n)"
    }

    private static func markings(seed: String, stone: Traits, spacing: Double) -> [Band] {
        var roll = Roll("veins:" + seed)
        let turn = stone.angle * .pi / 180
        let (cos, sin) = (cos(turn), sin(turn))
        let rotated = stone.outline.map { Point(x: $0.x * cos + $0.y * sin, y: $0.y * cos - $0.x * sin) }
        let peak = rotated.dropFirst().reduce(rotated[0]) { $0.y > $1.y ? $0 : $1 }
        let edge = peak.y * 0.96
        let inner = abs(sin) * spacing + 5.5
        let room = max(5, edge - inner)
        var bands: [Band] = []
        let phase = Double(roll(0, 359)) * .pi / 180
        let frequency = Double(roll(6, 18)) / 100
        func wave(_ x: Double) -> Double { Foundation.sin(phase + frequency * x) }
        func stripe(_ offset: Double, _ thickness: Double, dark: Bool = false, bend: Double = 0) {
            let width = thickness * room
            let points = (0..<15).map { i in
                let x = Double(i - 7) * 8
                let y = inner + width / 2 + room * (offset + bend * pow(x / 36, 2) + wave(x) * 0.13 + Double(roll(-4, 4)) / 100)
                return Point(x: x, y: max(inner + width / 2, y))
            }
            let path = curve(points)
            bands.append(Band(path: width == 0 ? path + "V60H-56Z" : path, width: rounded(width), dark: dark))
        }
        switch stone.pattern {
        case .ribbon:
            stripe(0.1, Double(roll(24, 42)) / 100, bend: 0.32)
            stripe(0.65, 0.1, dark: true, bend: 0.32)
        case .tide:
            stripe(0.39, 0, dark: true)
            stripe(0.14, 0.16)
        case .layers:
            stripe(0.1, 0.1)
            stripe(0.32, 0.24)
            stripe(0.67, 0, dark: true)
        case .cap:
            stripe(Double(roll(15, 38)) / 100, 0)
            stripe(0.67, 0, dark: true, bend: -0.2)
        case .strata:
            stripe(0.08, 0.12, dark: true, bend: 0.26)
            stripe(0.29, 0.16, bend: 0.26)
            stripe(0.55, 0.12, bend: 0.26)
        case .vein:
            let split = roundedHalfUp(peak.x * 0.5) + Double(roll(-7, 7))
            let join = Point(x: split, y: inner + max(2, room * 0.3)).text
            let first = split + Double(roll(-14, 14))
            let second = split + Double(roll(-22, 22))
            bands.append(Band(path: "M\(join)Q\(text(first)) \(text(rounded(edge * 0.86))) \(text(second)) 56", width: Double(roll(2, 4)), dark: false))
            bands.append(Band(path: "M-55 23Q-26 \(text(rounded(inner + 2))) \(join)T55 30", width: 4, dark: false))
        case .arcs, .agate:
            let x = roundedHalfUp(peak.x * 0.7) + Double(roll(-5, 5))
            let y = edge + Double(roll(1, 9))
            let radius = y - inner - 2
            func ring(_ r: Double) -> String {
                "M\(text(rounded(x - r))) \(text(rounded(y)))a\(text(rounded(r))) \(text(rounded(r))) 0 0 1 \(text(rounded(r * 2))) 0"
            }
            bands.append(Band(path: ring(radius), width: 3.5, dark: false))
            bands.append(Band(path: ring(radius * 0.67), width: 2, dark: stone.pattern == .agate))
            if stone.pattern == .agate { stripe(0.72, 0, dark: true) } else { stripe(0.04, 0.12, dark: true, bend: 0.25) }
        case .flecks:
            let count = roll(4, 7)
            for i in 0..<count {
                let radius = Double(roll(18, 45)) / 10
                let x = rounded(peak.x * 0.5 + (Double(i) - Double(count - 1) / 2) * 9 + Double(roll(-2, 2)))
                let y = inner + radius + room * Double(roll(2, 35)) / 100
                bands.append(Band(path: "M\(text(x)) \(text(rounded(y)))h.01", width: radius * 2, dark: roll(0, 3) == 0))
            }
        }
        if room < 12 || stone.pattern == .flecks || stone.pattern == .vein || roll(0, 2) == 0 {
            let opposite = -(rotated.map(\.y).min() ?? 0)
            let depth = max(4, opposite - inner)
            let line = curve((0..<9).map { i in
                let x = Double(i - 4) * 12
                return Point(x: x, y: -inner - depth * (0.5 + 0.18 * wave(x) + Double(roll(-10, 10)) / 100))
            })
            let cap = roll(0, 1) == 1
            bands.append(Band(path: cap ? line + "V-55H-48Z" : line, width: cap ? 0 : rounded(depth * 0.32), dark: roll(0, 1) == 1))
        }
        return bands
    }
}

private struct Roll {
    private var state: UInt32 = 0x811c9dc5

    init(_ seed: String) {
        for scalar in seed.unicodeScalars { state = (state ^ scalar.value) &* 0x01000193 }
    }

    mutating func callAsFunction(_ min: Int, _ max: Int) -> Int {
        state = state &* 1664525 &+ 1013904223
        return min + Int((Double(state) / 4_294_967_296 * Double(max - min + 1)).rounded(.down))
    }
}

private func roundedHalfUp(_ n: Double) -> Double { (n + 0.5).rounded(.down) }
private func rounded(_ n: Double) -> Double { roundedHalfUp(n * 100) / 100 }

private struct Point: Hashable {
    var x: Double
    var y: Double

    var text: String { "\(StoneDesign.text(rounded(x))) \(StoneDesign.text(rounded(y)))" }

    static func mid(_ a: Point, _ b: Point) -> Point { Point(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2) }
}

private func curve(_ points: [Point], closed: Bool = false) -> String {
    let (first, last) = (points[0], points[points.count - 1])
    var path = "M" + (closed ? Point.mid(last, first) : first).text
    for i in (closed ? 0 : 1)..<(points.count - 1) { path += "Q\(points[i].text) \(Point.mid(points[i], points[i + 1]).text)" }
    return path + (closed ? "Q\(last.text) \(Point.mid(last, first).text)Z" : "L\(last.text)")
}

/// Fits the quadratic curve's extrema, since its control points can sit outside the painted stone.
private func fitted(_ values: [Double], _ size: Double) -> [Double] {
    let extrema = values.enumerated().map { i, control in
        let start = (values[(i + values.count - 1) % values.count] + control) / 2
        let end = (control + values[(i + 1) % values.count]) / 2
        let t = (start - control) / (start - 2 * control + end)
        return t > 0 && t < 1 ? start + t * (control - start) : start
    }
    let (low, high) = (extrema.min()!, extrema.max()!)
    return values.map { (($0 - low) / (high - low) - 0.5) * size }
}

private struct Traits {
    enum Pattern: CaseIterable { case ribbon, tide, layers, agate, flecks, vein, cap, arcs, strata }

    var width: Double
    var height: Double
    var outline: [Point]
    var hue: Double
    var lightness: Double
    var chroma: Double
    var pattern: Pattern
    var angle: Double

    init(seed: String) {
        var shape = Roll("shape:" + seed)
        let width = shape(51, 81)
        let height = shape(max(42, 111 - width), min(74, 139 - width))
        let lobes = shape(2, 5)
        let depth = Double(shape(2, 24 - 2 * lobes)) / 100
        let phase = Double(shape(0, 359)) * .pi / 180
        let taper = Double(shape(-26, 26)) / 100
        let lean = Double(shape(-20, 20)) / 100
        let exponent = Double(shape(18, 38)) / 10
        let points = (0..<16).map { i in
            let angle = Double(i) * .pi / 8
            let (x, y) = (cos(angle), sin(angle))
            let radius = pow(pow(abs(x), exponent) + pow(abs(y), exponent), -1 / exponent)
            let r = radius * (1 + depth * cos(Double(lobes) * angle + phase) + Double(shape(-4, 4)) / 100)
            return Point(x: r * (x * (1 + taper * y) + lean * y), y: r * y)
        }
        self.width = Double(width)
        self.height = Double(height)
        outline = zip(fitted(points.map(\.x), self.width), fitted(points.map(\.y), self.height)).map(Point.init)

        var color = Roll("color:" + seed)
        hue = Double(color(0, 359))
        lightness = Double(color(55, 79)) + max(0, roundedHalfUp(9 - abs(hue - 92) / 6))
        chroma = Double(color(5, 19))

        var marks = Roll("pattern:" + seed)
        pattern = Pattern.allCases[marks(0, Pattern.allCases.count - 1)]
        angle = Double(marks(0, 359))
    }

    /// How alike two stones look, from 0.
    func similarity(to other: Traits) -> Double {
        func apart(_ a: Double, _ b: Double) -> Double { min(abs(a - b), 360 - abs(a - b)) }
        func lab(_ t: Traits) -> (Double, Double) { (t.chroma * cos(t.hue * .pi / 180), t.chroma * sin(t.hue * .pi / 180)) }
        let (a, b) = (lab(self), lab(other))
        let distance = sqrt(pow(a.0 - b.0, 2) + pow(a.1 - b.1, 2) + pow(lightness - other.lightness, 2))
        let color = max(0, 1 - distance / 19, 1 - apart(hue, other.hue) / 60)
        let displacement = zip(outline, other.outline).reduce(0) { $0 + hypot($1.0.x - $1.1.x, $1.0.y - $1.1.y) }
        let shape = max(0, 1 - displacement / Double(outline.count) / 10)
        let direction = max(0, 1 - apart(angle, other.angle) / 65)
        return pow(color + shape + (pattern == other.pattern ? 1 : 0) + direction * 0.5, 2)
    }
}

extension StoneDesign {
    /// A hint of a stone's color, for what lies behind it.
    public static func tint(of seed: String, isDark: Bool = false) -> Paint {
        let stone = Traits(seed: seed)
        // Between these a tint that light looks pink, not brown.
        let clay = 52.0
        return Paint(lightness: isDark ? 24 : 96.4, chroma: (stone.chroma + 4) * 0.0009, hue: stone.hue > 10 && stone.hue < clay ? clay : stone.hue)
    }

    /// A seed whose stone looks unlike those the owner has.
    public static func newSeed(besides seeds: [String], generate: () -> String = { UUID().uuidString.lowercased() }) -> String {
        let used = seeds.filter { !$0.isEmpty }.map(Traits.init)
        var best = ""
        var lowest = Double.infinity
        for _ in 0..<32 {
            let seed = generate()
            let stone = Traits(seed: seed)
            let score = used.reduce(0) { $0 + stone.similarity(to: $1) }
            if score == 0 { return seed }
            if score < lowest { (best, lowest) = (seed, score) }
        }
        return best
    }
}
