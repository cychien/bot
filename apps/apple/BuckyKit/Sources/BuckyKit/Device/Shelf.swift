import Foundation

/// What the app keeps on this device, where its extensions find it too: the chats, so it opens to them at once and
/// without a network, and the bots' faces.
public struct Shelf: Sendable {
    /// The App Group, named in each Info.plist. A build without a team has none.
    private static let group = (Bundle.main.object(forInfoDictionaryKey: "BuckyAppGroup") as? String).flatMap { $0.isEmpty ? nil : $0 }
    private static let root = group.flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) } ?? .applicationSupportDirectory.appending(path: Bundle.main.bundleIdentifier ?? "Bucky")
    private static let queue = DispatchQueue(label: "com.hirebucky.app.shelf", qos: .utility)
    private static let origin = "origin"
    private static let shared = "last-shared"

    private static var settings: UserDefaults { group.flatMap { UserDefaults(suiteName: $0) } ?? .standard }

    /// The server that the app talks to, for its extensions.
    public static var site: Site {
        get { settings.string(forKey: origin).map(Site.init(origin:)) ?? .production }
        set { newValue == .production ? settings.removeObject(forKey: origin) : settings.set(newValue.origin, forKey: origin) }
    }

    /// The bot that the owner last shared something with.
    public static var lastShared: String? {
        get { settings.string(forKey: shared) }
        set { settings.set(newValue, forKey: shared) }
    }

    private let folder: URL
    private var chats: URL { folder.appending(path: "chats.json") }

    public init(site: Site = Shelf.site) { self.init(folder: Self.root.appending(path: site.url.host() ?? "site")) }

    init(folder: URL) { self.folder = folder }

    public func read() -> Store.Saved? {
        guard let data = Self.queue.sync(execute: { try? Data(contentsOf: chats) }) else { return nil }
        return try? JSONDecoder().decode(Store.Saved.self, from: data)
    }

    public func write(_ saved: Store.Saved) {
        Self.queue.async { if let data = try? JSONEncoder().encode(saved) { Self.put(data, at: chats) } }
    }

    public func clear() { Self.queue.sync { try? FileManager.default.removeItem(at: folder) } }

    /// A bot's picture, where the system wants one of who a notice is from.
    public func face(of bot: String) -> Data? { try? Data(contentsOf: place(of: bot)) }

    public func keep(face: Data, of bot: String) { Self.put(face, at: place(of: bot)) }

    public func dropFace(of bot: String) { try? FileManager.default.removeItem(at: place(of: bot)) }

    private func place(of bot: String) -> URL { folder.appending(path: "faces/\(bot.pathPart).png") }

    /// Readable while the device is locked, once the owner unlocked it after a restart: a notice comes at any time.
    private static func put(_ data: Data, at place: URL) {
        try? FileManager.default.createDirectory(at: place.deletingLastPathComponent(), withIntermediateDirectories: true)
        #if os(iOS)
        try? data.write(to: place, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try? data.write(to: place, options: .atomic)
        #endif
    }
}
