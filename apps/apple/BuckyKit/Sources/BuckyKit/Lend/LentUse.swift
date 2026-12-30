#if os(macOS)
import Foundation

/// What the bots used of a Mac's connection on one day, by website.
public struct LentUse: Codable, Hashable, Sendable {
    private var day = Date.distantPast
    private var sites: [String: Int] = [:]

    public init() {}

    mutating func add(_ bytes: Int, of host: String, at now: Date = .now) {
        if !Calendar.current.isDate(day, inSameDayAs: now) { (day, sites) = (now, [:]) }
        sites[Self.site(of: host) ?? host, default: 0] += bytes
    }

    /// Those of today, the largest first.
    func today(_ now: Date = .now) -> [(site: String, bytes: Int)] {
        guard Calendar.current.isDate(day, inSameDayAs: now) else { return [] }
        return sites.map { ($0.key, $0.value) }.sorted { ($0.bytes, $1.site) > ($1.bytes, $0.site) }
    }

    func line(_ now: Date = .now) -> String? {
        let today = today(now)
        guard !today.isEmpty else { return nil }
        let named = today.prefix(3).map(\.site).joined(separator: ", ")
        return "\(size(now)) used today · \(named)\(today.count > 3 ? " and \(today.count - 3) more" : "")"
    }

    func size(_ now: Date = .now) -> String {
        let megabytes = Double(today(now).reduce(0) { $0 + $1.bytes }) / 1e6
        return switch megabytes {
        case 0: "Nothing"
        case ..<1: "Under 1 MB"
        case ..<1000: "\(Int(megabytes.rounded())) MB"
        default: String(format: "%.1f GB", megabytes / 1000)
        }
    }

    /// Under a country's domain these are not sites, but hold some.
    private static let shared: Set = ["ac", "co", "com", "edu", "go", "gov", "idv", "ne", "net", "or", "org"]

    /// `www.shop.com.tw` belongs to `shop.com.tw`.
    static func site(of host: String) -> String? {
        let labels = host.lowercased().split(separator: ".").map(String.init)
        guard labels.count >= 2, let top = labels.last else { return nil }
        let isShared = top.count == 2 && shared.contains(labels[labels.count - 2])
        let site = labels.suffix(isShared ? 3 : 2)
        return isShared && site.count == 2 ? nil : site.joined(separator: ".")
    }
}
#endif
