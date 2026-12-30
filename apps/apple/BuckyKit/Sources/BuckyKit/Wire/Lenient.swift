import Foundation

/// A kind that reads a value it does not know as `otherwise`.
protocol Lenient: RawRepresentable, Codable, Hashable, Sendable where RawValue == String {
    static var otherwise: Self { get }
}

extension Lenient {
    public init(from decoder: any Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .otherwise
    }
}

private struct Skipped: Decodable {}

/// The elements of a list that this app can read.
struct Readable<Element: Decodable>: Decodable {
    private(set) var elements: [Element] = []

    init(from decoder: any Decoder) throws {
        var list = try decoder.unkeyedContainer()
        while !list.isAtEnd {
            if let element = try? list.decode(Element.self) { elements.append(element) } else { _ = try list.decode(Skipped.self) }
        }
    }
}

extension KeyedDecodingContainer {
    /// An absent list is empty.
    func readable<T: Decodable>(_ type: T.Type, forKey key: Key) throws -> [T] {
        try decodeIfPresent(Readable<T>.self, forKey: key)?.elements ?? []
    }
}
