import Foundation

/// Something of the owner's device that a question asks for.
public enum ShareRequest: String, Hashable, Sendable {
    case location, photo, files

    public init?(_ card: Card) {
        guard card.ability == Card.builtIn, card.card == "question", let kind = card.data["share"]?.string.flatMap(ShareRequest.init(rawValue:)) else { return nil }
        self = kind
    }

    /// The answer of an owner who would rather not.
    public var refusal: String {
        self == .location ? "Please continue without asking for my location or a landmark for this request." : "Continue without the requested \(rawValue)."
    }
}

extension SharedPosition {
    /// The words of the owner's message that carries one. The chat keeps no coordinates.
    public static let label = "Shared an approximate location for this request."
    /// The server takes one no older than this.
    public static let staysFresh: TimeInterval = 5 * 60

    /// A place rounded to three decimals, which moves it by up to 79 m, within a radius that still holds the true one.
    public init?(latitude: Double, longitude: Double, accuracy: Double, at date: Date, for card: String) {
        guard latitude.isFinite, abs(latitude) <= 90, longitude.isFinite, abs(longitude) <= 180, accuracy.isFinite, accuracy >= 0, accuracy < 10_000_000 else { return nil }
        func rounded(_ value: Double) -> Double { (value * 1000).rounded() / 1000 }
        self.init(latitude: rounded(latitude), longitude: rounded(longitude), timestamp: Int(date.milliseconds), radius: Int(((accuracy + 79) / 100).rounded(.up)) * 100, card: card)
    }

    public var words: String { "\(String(format: "%.3f, %.3f", latitude, longitude)) (±\(radius) m)" }
}
