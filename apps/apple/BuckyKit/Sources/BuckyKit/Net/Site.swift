import CryptoKit
import Foundation

/// Where Bucky lives: the product, or a server on the developer's own machine.
public struct Site: Hashable, Sendable {
    public let origin: String

    public static let production = Site(origin: "https://app.hirebucky.com")

    public init(origin: String) {
        self.origin = origin.hasSuffix("/") ? String(origin.dropLast()) : origin
    }

    public var url: URL { URL(string: origin)! }

    public func url(_ path: String, _ query: [String: String] = [:]) -> URL {
        var parts = URLComponents(string: origin + path)!
        if !query.isEmpty { parts.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) } }
        return parts.url!
    }

    var socket: URL { URL(string: origin.replacingOccurrences(of: "http", with: "ws", options: .anchored))! }

    /// The bot and session that a link of this site opens, or nil for any other link.
    public func place(in url: URL) -> (bot: String, session: String?, message: Int?)? {
        let isOurs = url.scheme == "bucky" ? url.host() == "open" : url.absoluteString.hasPrefix(origin + "/")
        let parts = url.pathComponents.filter { $0 != "/" }
        guard isOurs, parts.count >= 2, parts[0] == "bots" else { return nil }
        let message = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "message" }?.value.flatMap(Int.init)
        return (parts[1], parts.count >= 4 && parts[2] == "tabs" ? parts[3] : nil, message)
    }
}

extension String {
    /// One part of a path, with nothing left that could end it.
    var pathPart: String { addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? self }
}

/// A sign-in with Google through the system's browser sheet, which opens at Google itself. The code that comes back is worth nothing without the secret, which stays
/// here: any app could have taken the link.
public struct BrowserSignIn: Sendable {
    public static let scheme = "bucky"

    private let verifier: String
    public let url: URL

    /// `browser` names the sheet's own session in the owner's list of devices.
    public init(site: Site, browser: String) {
        verifier = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }.hex
        url = site.url("/v1/client/signin", ["next": "/open-app?challenge=\(Data(SHA256.hash(data: Data(verifier.utf8))).hex)&direct=1", "device": browser])
    }

    /// What opens a session with the code of `callback`, or nil when the link is not a sign-in's.
    public func answer(from callback: URL) -> (code: String, verifier: String)? {
        guard callback.scheme == Self.scheme, callback.host() == "signed-in",
              let code = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "code" })?.value, !code.isEmpty else { return nil }
        return (code, verifier)
    }
}

extension Data {
    var hex: String { map { String(format: "%02x", $0) }.joined() }
}
