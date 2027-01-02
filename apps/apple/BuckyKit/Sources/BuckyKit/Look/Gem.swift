import Foundation

/// The face of a bot that is a gem, the same for a seed as on the web: services/chat/web/src/gemDesign.ts.
public struct GemDesign: Hashable, Sendable {
    public struct Facet: Hashable, Sendable {
        public var path: String
        public var color: StoneDesign.Paint
    }

    public var path: String
    public var width: Double
    public var height: Double
    /// How far its eyes sit below the middle.
    public var eyes: Double
    /// Half the way between its eyes.
    public var spacing: Double
    public var gaze: GazeRoom
    public var facets: [Facet]
    /// The lines between the facets.
    public var edges: String
    /// The large flat front.
    public var table: String
    /// Light across the table, which cuts it off.
    public var glare: String
    public var sparkle: String
    public var highlight: StoneDesign.Paint
    public var body: StoneDesign.Paint
    public var edge: StoneDesign.Paint
    /// The shadow it casts on what it stands on.
    public var cast: StoneDesign.Paint

    /// Where the light on every gem comes from.
    static let light = -125 * Double.pi / 180

    public init(seed: String) {
        let gem = GemTraits(seed: seed)
        let cutting = Cutting(gem)
        var roll = Roll("facets:" + seed)
        let (isDome, isOpal) = (gem.cut == .cabochon, gem.finish == .opal)
        func paint(_ lightness: Double, shift: Double = 0, chroma: Double? = nil) -> StoneDesign.Paint {
            StoneDesign.Paint(lightness: rounded(min(98, lightness)), chroma: rounded(chroma ?? gem.chroma) / 100, hue: rounded(gem.hue + shift))
        }
        facets = cutting.crown.enumerated().map { i, corners in
            let x = corners.reduce(0) { $0 + $1.x } / Double(corners.count)
            let y = corners.reduce(0) { $0 + $1.y } / Double(corners.count)
            let facing = cos(atan2(y - gem.eyes, x) - Self.light)
            let lightness = gem.lightness + facing * (isOpal ? 7 : 13) + (isDome ? -4 : Double(roll(-7, 7)))
            let shift: Double = if isOpal { isDome ? Double(i * 360) / Double(cutting.crown.count) : Double(roll(0, 359)) } else { Double(roll(-9, 9)) + gem.turn * (y / gem.height + 0.5) }
            return Facet(path: polygon(corners), color: paint(lightness, shift: shift, chroma: isOpal ? 9 : nil))
        }
        let spacing = Double(roll(105, 118)) / 10
        self.spacing = spacing
        gaze = GazeRoom(in: cutting.table.map { Point(x: $0.x, y: $0.y - gem.eyes) }, spacing: spacing)
        path = cutting.solids.map(worn).joined()
        (width, height, eyes) = (gem.width, gem.height, gem.eyes)
        edges = isDome ? "" : facets.map(\.path).joined()
        table = polygon(cutting.table)
        glare = isDome ? Self.dome(gem.width, gem.height) : Self.glare(over: cutting.table)
        sparkle = Self.sparkle(at: cutting.sparkle, size: Double(roll(50, 64)) / 10)
        highlight = paint(gem.lightness + (isOpal ? 10 : 15), shift: gem.turn * 0.2, chroma: gem.chroma * (gem.turn == 0 ? 0.6 : 0.8))
        body = paint(gem.lightness + 3, shift: gem.turn * 0.8)
        cast = paint(46, shift: gem.turn * 0.8, chroma: 6)
        edge = paint(gem.lightness + 20, shift: gem.turn * 0.5, chroma: gem.chroma * 0.4)
    }

    /// The window that a dome mirrors, and the light that comes out again below.
    private static func dome(_ width: Double, _ height: Double) -> String {
        let (cosine, sine) = (cos(-14 * Double.pi / 180), sin(-14 * Double.pi / 180))
        func oval(_ x: Double, _ y: Double, _ rx: Double, _ ry: Double) -> String {
            polygon((0..<24).map { i in
                let (u, v) = (cos(Double(i) * .pi / 12) * rx, sin(Double(i) * .pi / 12) * ry)
                return Point(x: x + u * cosine - v * sine, y: y + u * sine + v * cosine)
            })
        }
        return oval(-width * 0.13, -height * 0.26, width * 0.21, height * 0.1) + oval(width * 0.15, -height * 0.33, width * 0.035, height * 0.04) + oval(width * 0.08, height * 0.27, width * 0.2, height * 0.05)
    }

    private static func glare(over table: [Point]) -> String {
        let (left, right) = (table.map(\.x).min()!, table.map(\.x).max()!)
        let (top, bottom) = (table.map(\.y).min()!, table.map(\.y).max()!)
        let wide = right - left
        let lean = (bottom - top) * 0.6
        func band(_ from: Double, _ to: Double) -> String {
            polygon([Point(x: left + wide * from + lean, y: top), Point(x: left + wide * to + lean, y: top), Point(x: left + wide * to, y: bottom), Point(x: left + wide * from, y: bottom)])
        }
        return band(-0.18, 0.12) + band(0.2, 0.28)
    }

    static func sparkle(at middle: Point, size: Double) -> String {
        func star(_ x: Double, _ y: Double, _ reach: Double) -> String { Point(x: middle.x + x * reach, y: middle.y + y * reach).text }
        let tips = [star(0, -1, size), star(1, 0, size), star(0, 1, size), star(-1, 0, size)]
        let waist = [star(1, -1, size * 0.14), star(1, 1, size * 0.14), star(-1, 1, size * 0.14), star(-1, -1, size * 0.14)]
        return "M\(tips[0])" + waist.enumerated().map { "Q\($1) \(tips[($0 + 1) % 4])" }.joined() + "Z"
    }
}

struct GemTraits {
    enum Cut: CaseIterable { case round, oval, cushion, pear, heart, hexagon, star, trillion, shield, kite, emerald, baguette, diamond, crystal, cluster, cabochon }
    enum Finish { case plain, twoTone, opal, clear }

    private static let finishes: [Finish] = [.plain, .plain, .plain, .plain, .plain, .twoTone, .twoTone, .twoTone, .opal, .clear]

    var cut: Cut
    var finish: Finish
    var width: Double
    var height: Double
    var eyes: Double
    var hue: Double
    /// How far the hue turns from its top to its foot.
    var turn: Double
    var lightness: Double
    var chroma: Double

    init(seed: String) {
        var shape = Roll("cut:" + seed)
        cut = Cut.allCases[shape(0, Cut.allCases.count - 1)]
        let size = Self.size(of: cut)
        width = Double(shape(size.width.0, size.width.1))
        height = cut == .round ? width : Double(shape(size.height.0, size.height.1))
        eyes = size.eyes
        var color = Roll("color:" + seed)
        hue = Double(color(0, 359))
        finish = Self.finishes[color(0, Self.finishes.count - 1)]
        let rich = (lightness: Double(color(62, 71)) + max(0, roundedHalfUp(13 - abs(hue - 95) / 5)), chroma: Double(color(14, 19)))
        let by = Double(color(55, 110))
        let way = color(0, 1) == 1 ? 1.0 : -1
        turn = finish == .twoTone || finish == .opal ? by * way : 0
        (lightness, chroma) = switch finish {
        case .clear: (86, 2)
        case .opal: (85, 7)
        default: rich
        }
    }

    /// The least and most width and height of a cut, and how far its eyes sit from the middle.
    private static func size(of cut: Cut) -> (width: (Int, Int), height: (Int, Int), eyes: Double) {
        switch cut {
        case .round: ((66, 72), (66, 72), 0)
        case .oval: ((74, 82), (56, 62), 0)
        case .cushion: ((66, 76), (60, 68), 0)
        case .pear: ((62, 68), (74, 80), 9)
        case .heart: ((74, 80), (66, 72), -6)
        case .hexagon: ((72, 78), (62, 68), 0)
        case .star: ((82, 88), (78, 84), 2)
        case .trillion: ((76, 82), (68, 74), -8)
        case .shield: ((64, 70), (72, 78), -7)
        case .kite: ((74, 80), (78, 84), -9)
        case .emerald: ((64, 80), (58, 70), 0)
        case .baguette: ((58, 62), (76, 82), 0)
        case .diamond: ((78, 84), (64, 70), -5)
        case .crystal: ((56, 62), (80, 86), 9)
        case .cluster: ((84, 88), (78, 84), 9)
        case .cabochon: ((66, 80), (56, 64), 0)
        }
    }
}

/// A gem's solid parts, its large flat front, the facets around that, and where it sparkles.
private struct Cutting {
    var solids: [[Point]]
    var table: [Point]
    var crown: [[Point]]
    var sparkle: Point

    init(_ gem: GemTraits) {
        switch gem.cut {
        case .emerald, .baguette: self.init(stepped: gem)
        case .diamond: self.init(profile: gem)
        case .crystal, .cluster: self.init(grown: gem)
        case .cabochon: self.init(domed: gem)
        default: self.init(brilliant: gem)
        }
    }

    private init(brilliant gem: GemTraits) {
        var rim = gem.cut.rim
        let sides = rim.count / 2
        if gem.cut == .hexagon { for i in stride(from: 0, to: rim.count, by: 2) { rim[i] = between(rim[(i + rim.count - 1) % rim.count], rim[i + 1], 0.5) } }
        let outline = Self.fit(rim, gem.width, gem.height)
        let middle = Point(x: 0, y: gem.eyes)
        let table = (0..<sides).map { between(middle, outline[2 * $0], 0.6) }
        let waist = (0..<sides).map { between(middle, outline[2 * $0 + 1], 0.76) }
        crown = (0..<sides).flatMap { i -> [[Point]] in
            let (before, after) = (waist[(i + sides - 1) % sides], waist[i])
            let (main, half, next) = (outline[2 * i], outline[2 * i + 1], outline[(2 * i + 2) % outline.count])
            return [[table[i], after, table[(i + 1) % sides]], [table[i], before, main, after], [after, main, half], [after, half, next]]
        }
        (solids, self.table) = ([outline], table)
        sparkle = between(middle, outline[gem.cut == .pear || gem.cut == .heart ? 3 : 2], 0.8)
    }

    private init(stepped gem: GemTraits) {
        let corner = min(gem.width, gem.height) * (gem.cut == .emerald ? 0.27 : 0.1)
        func ring(_ inset: Double) -> [Point] {
            let (x, y, c) = (gem.width / 2 - inset, gem.height / 2 - inset, max(1.5, corner - inset * 0.586))
            let corners: [(Double, Double)] = [(c - x, -y), (x - c, -y), (x, c - y), (x, y - c), (x - c, y), (c - x, y), (-x, y - c), (-x, c - y)]
            return corners.map(Point.init)
        }
        let rings = [ring(0), ring(7), ring(13.5)]
        crown = zip(rings, rings.dropFirst()).flatMap { outer, inner -> [[Point]] in
            (0..<8).map { i in [outer[i], outer[(i + 1) % 8], inner[(i + 1) % 8], inner[i]] }
        }
        (solids, table) = ([rings[0]], rings[2])
        sparkle = between(Point(x: 0, y: 0), rings[0][2], 0.8)
    }

    private init(profile gem: GemTraits) {
        let (x, top) = (gem.width / 2, -gem.height / 2)
        let rim = top + gem.height * 0.29
        let (a, b, c) = (Point(x: -0.6 * x, y: top), Point(x: 0, y: top), Point(x: 0.6 * x, y: top))
        let (d, e, f, g) = (Point(x: -x, y: rim), Point(x: -0.58 * x, y: rim), Point(x: 0.58 * x, y: rim), Point(x: x, y: rim))
        let tip = Point(x: 0, y: gem.height / 2)
        solids = [[a, c, g, tip, d]]
        table = [e, f, tip]
        crown = [[d, a, e], [a, b, e], [e, b, f], [b, c, f], [f, c, g], [d, e, tip], [f, g, tip]]
        sparkle = between(Point(x: 0, y: gem.eyes), c, 0.8)
    }

    private init(grown gem: GemTraits) {
        let (x, top, foot) = (gem.cut == .cluster ? 27 : gem.width / 2, -gem.height / 2, gem.height / 2)
        let shoulder = top + gem.height * 0.3
        let apex = Point(x: x * 0.12, y: top)
        let (a, b, c, d) = (Point(x: -x, y: shoulder), Point(x: -x * 0.6, y: shoulder + 5), Point(x: x * 0.6, y: shoulder + 5), Point(x: x, y: shoulder))
        let (e, f, g, h) = (Point(x: x * 0.94, y: foot - 5), Point(x: x * 0.6, y: foot), Point(x: -x * 0.6, y: foot), Point(x: -x * 0.94, y: foot - 5))
        let main = [a, apex, d, e, f, g, h]
        let faces = [[a, apex, b], [b, apex, c], [c, apex, d], [a, b, g, h], [c, d, e, f]]
        table = [b, c, f, g]
        sparkle = Point(x: x * 0.4, y: shoulder + 4)
        guard gem.cut == .cluster else {
            (solids, crown) = ([main], faces)
            return
        }
        func side(_ to: Double, _ rise: Double) -> (solid: [Point], faces: [[Point]]) {
            func at(_ across: Double, _ up: Double) -> Point { Point(x: to * across * (gem.width / 2), y: foot - up * gem.height) }
            let (tip, inner, ridge, outer) = (at(0.9, rise), at(0.5, rise - 0.08), at(0.78, rise - 0.2), at(1, rise - 0.17))
            let (low, mid, end) = (at(0.1, 0.02), at(0.5, 0), at(0.72, 0.05))
            let solid = [inner, tip, outer, end, mid, low]
            return (to > 0 ? solid : solid.reversed(), [[inner, tip, ridge], [tip, outer, ridge], [inner, ridge, mid, low], [ridge, outer, end, mid]])
        }
        let (left, right) = (side(-1, 0.56), side(1, 0.68))
        solids = [left.solid, right.solid, main]
        crown = left.faces + right.faces + [main] + faces
    }

    private init(domed gem: GemTraits) {
        func ring(_ scale: Double) -> [Point] {
            (0..<32).map { i in
                let turn = Double(i) * .pi / 16
                return Point(x: sin(turn) * scale * (gem.width / 2), y: -cos(turn) * scale * (gem.height / 2))
            }
        }
        let (outer, inner) = (ring(1), ring(0.86))
        (solids, table) = ([outer], inner)
        crown = (0..<32).map { i in [outer[i], outer[(i + 1) % 32], inner[(i + 1) % 32], inner[i]] }
        sparkle = Point(x: gem.width * 0.3, y: -gem.height * 0.2)
    }

    private static func fit(_ points: [Point], _ width: Double, _ height: Double) -> [Point] {
        func axis(_ all: [Double], _ size: Double) -> [Double] {
            let (low, high) = (all.min()!, all.max()!)
            return all.map { (($0 - low) / (high - low) - 0.5) * size }
        }
        return zip(axis(points.map(\.x), width), axis(points.map(\.y), height)).map(Point.init)
    }
}

extension GemTraits.Cut {
    /// The outline around the gem's middle, within about one unit of it.
    var rim: [Point] {
        let sides = switch self {
        case .hexagon, .trillion: 6
        case .star: 5
        case .kite: 4
        default: 8
        }
        return (0..<sides * 2).map { rim($0, sides: sides) }
    }

    /// The right half of a cut that no formula gives, from the top to the bottom.
    private static let halves: [Self: [(Double, Double)]] = [
        .heart: [(0, -0.66), (0.34, -0.97), (0.68, -0.98), (0.95, -0.7), (1, -0.3), (0.86, 0.1), (0.6, 0.45), (0.3, 0.76), (0, 1)],
        .shield: [(0, -0.9), (0.5, -0.92), (0.95, -1), (0.99, -0.5), (0.95, 0), (0.82, 0.36), (0.58, 0.66), (0.3, 0.86), (0, 1)],
        .kite: [(0, -1), (0.52, -0.66), (1, -0.28), (0.54, 0.34), (0, 1)],
    ]

    private func rim(_ i: Int, sides: Int) -> Point {
        if let half = Self.halves[self] {
            let (x, y) = half[i > sides ? 2 * sides - i : i]
            return Point(x: i > sides ? -x : x, y: y)
        }
        let turn = Double(i) * .pi / Double(sides)
        let (x, y) = (sin(turn), -cos(turn))
        func out(_ r: Double) -> Point { Point(x: r * x, y: r * y) }
        switch self {
        case .cushion: return out(pow(pow(abs(x), 3.2) + pow(abs(y), 3.2), -1 / 3.2))
        case .star: return out(i % 2 == 1 ? 0.64 : 1)
        case .trillion: return out([0.66, 0.75, 1, 0.75][i % 4])
        case .pear: return Point(x: x * pow(sin(turn / 2), 0.9), y: y)
        default: return Point(x: x, y: y)
        }
    }
}

func polygon(_ points: [Point]) -> String { "M" + points.map(\.text).joined(separator: "L") + "Z" }

func between(_ a: Point, _ b: Point, _ t: Double) -> Point { Point(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t) }

/// The polygon with its corners worn round.
private func worn(_ corners: [Point]) -> String {
    func toward(_ from: Point, _ to: Point) -> Point { between(from, to, min(0.4, 3.5 / hypot(to.x - from.x, to.y - from.y))) }
    return corners.enumerated().map { i, corner in
        let (before, after) = (corners[(i + corners.count - 1) % corners.count], corners[(i + 1) % corners.count])
        return "\(i == 0 ? "M" : "L")\(toward(corner, before).text)Q\(corner.text) \(toward(corner, after).text)"
    }.joined() + "Z"
}
