import Foundation

/// What a seed looks like, as services/chat/web/src/botLook.ts has it: a gem when it starts with `gem-`, else a river stone.
public enum BotLook {
    private static let gem = "gem-"
    private static let gemOdds = 1.0 / 3

    public static func isGem(_ seed: String) -> Bool { seed.hasPrefix(gem) }

    /// A hint of the bot's color, for what lies behind it.
    public static func tint(of seed: String, isDark: Bool = false) -> StoneDesign.Paint {
        let ground = ground(of: seed)
        return StoneDesign.Paint(lightness: isDark ? 24 : 96.4, chroma: ground.chroma * 0.0009, hue: ground.hue)
    }

    /// Laid thinly over that tint, it lights up a control with more of the bot's color, where the usual grey looks dirty.
    public static func light(of seed: String, isDark: Bool = false) -> StoneDesign.Paint {
        let ground = ground(of: seed)
        return StoneDesign.Paint(lightness: isDark ? 80 : 50, chroma: ground.chroma * 0.0044, hue: ground.hue)
    }

    private static func ground(of seed: String) -> (hue: Double, chroma: Double) {
        let pigment = Look(seed).pigment
        // Between these a tint that light looks pink, not brown.
        let clay = 52.0
        return (pigment.hue > 10 && pigment.hue < clay ? clay : pigment.hue, pigment.chroma + 4)
    }

    /// Draws a look at random, a gem one time in three, unlike those in `seeds`.
    public static func draw(besides seeds: [String]) -> String {
        let kind = Double.random(in: 0..<1) < gemOdds ? gem : ""
        return seed(unlike: seeds) { kind + UUID().uuidString.lowercased() }
    }

    /// The generated seed whose look is least like those of `seeds`.
    static func seed(unlike seeds: [String], generate: () -> String) -> String {
        let used = seeds.filter { !$0.isEmpty }.map(Look.init)
        var best = ""
        var lowest = Double.infinity
        for _ in 0..<32 {
            let seed = generate()
            let look = Look(seed)
            let score = used.reduce(0) { $0 + look.similarity(to: $1) }
            if score == 0 { return seed }
            if score < lowest { (best, lowest) = (seed, score) }
        }
        return best
    }
}

private enum Look {
    case stone(StoneTraits), gem(GemTraits)

    init(_ seed: String) { self = BotLook.isGem(seed) ? .gem(GemTraits(seed: seed)) : .stone(StoneTraits(seed: seed)) }

    var pigment: (hue: Double, lightness: Double, chroma: Double) {
        switch self {
        case .stone(let stone): (stone.hue, stone.lightness, stone.chroma)
        case .gem(let gem): (gem.hue, gem.lightness, gem.chroma)
        }
    }

    /// How alike two looks are, from 0.
    func similarity(to other: Look) -> Double {
        let shape: Double = switch (self, other) {
        case (.stone(let a), .stone(let b)): Self.shape(a, b)
        case (.gem(let a), .gem(let b)): a.cut == b.cut ? 1.5 : 0
        default: 0
        }
        return pow(color(other) + shape, 2)
    }

    private func color(_ other: Look) -> Double {
        func lab(_ p: (hue: Double, lightness: Double, chroma: Double)) -> (Double, Double) { (p.chroma * cos(p.hue * .pi / 180), p.chroma * sin(p.hue * .pi / 180)) }
        let (a, b) = (lab(pigment), lab(other.pigment))
        let distance = sqrt(pow(a.0 - b.0, 2) + pow(a.1 - b.1, 2) + pow(pigment.lightness - other.pigment.lightness, 2))
        return max(0, 1 - distance / 19, 1 - Self.apart(pigment.hue, other.pigment.hue) / 60)
    }

    private static func shape(_ a: StoneTraits, _ b: StoneTraits) -> Double {
        let displacement = zip(a.outline, b.outline).reduce(0) { $0 + hypot($1.0.x - $1.1.x, $1.0.y - $1.1.y) }
        return max(0, 1 - displacement / Double(a.outline.count) / 10) + (a.pattern == b.pattern ? 1 : 0) + max(0, 1 - apart(a.angle, b.angle) / 65) * 0.5
    }

    private static func apart(_ a: Double, _ b: Double) -> Double { min(abs(a - b), 360 - abs(a - b)) }
}
