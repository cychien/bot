import Foundation

/// What the makers of Bucky tell everyone: on a card until the account puts it away on any of its devices, and then on
/// the page of all updates.
public struct Announcement: Decodable, Hashable, Sendable, Identifiable {
    public var id: Int
    public var title: String
    public var body: String
    /// More to read, in Markdown, on the page of all updates.
    public var details: String?
    public var image: String?
    /// Nil for a draft, which only the founder gets.
    public var publishedAt: Milliseconds?

    /// Where its picture is, on the client's own site.
    public var picture: String? { image.map { "/v1/client/announcement/images/\($0)" } }
}

extension Client {
    private struct Newest: Decodable { var announcement: Announcement? }
    private struct All: Decodable { var announcements: [Announcement] }

    public func announcement() async throws -> Announcement? { try await call("GET", "/v1/client/announcement?on=ios", as: Newest.self).announcement }

    /// The newest first.
    public func announcements() async throws -> [Announcement] { try await call("GET", "/v1/client/announcements?on=ios", as: All.self).announcements }

    public func putAway(_ announcement: Announcement) async throws {
        try await run("POST", "/v1/client/announcement/away", body: ["id": .number(Double(announcement.id))])
    }
}
