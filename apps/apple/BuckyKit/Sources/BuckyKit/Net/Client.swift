import Foundation

public struct APIError: LocalizedError, Hashable, Sendable {
    public var message: String
    /// 0 without an answer.
    public var status: Int
    public var errorDescription: String? { message }

    public init(_ message: String, status: Int = 0) {
        self.message = message
        self.status = status
    }

    static let unreachable = APIError("Bucky could not be reached. Check your connection and try again.")
    static let unreadable = APIError("This version of the app cannot read Bucky’s answer. Update it and try again.")
}

/// The server's HTTP side, as one signed-in device.
public struct Client: Sendable {
    public let site: Site
    public let token: String?
    let session: URLSession

    static let cookie = "__Host-session"

    /// Cookies are ours to send: a shared jar would hold them back from a development server without TLS.
    public static let transport: URLSession = {
        let settings = URLSessionConfiguration.default
        settings.httpShouldSetCookies = false
        settings.httpCookieAcceptPolicy = .never
        settings.httpCookieStorage = nil
        settings.urlCache = nil
        settings.timeoutIntervalForRequest = 30
        settings.waitsForConnectivity = false
        return URLSession(configuration: settings)
    }()

    public init(site: Site, token: String?, session: URLSession = Client.transport) {
        self.site = site
        self.token = token
        self.session = session
    }

    public func request(_ method: String, _ url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue(site.origin, forHTTPHeaderField: "Origin")
        if let token { request.setValue("\(Self.cookie)=\(token)", forHTTPHeaderField: "Cookie") }
        return request
    }

    /// A WebSocket with a transport of its own, which ends with it.
    func socket(_ path: String, _ query: [String: String] = [:]) -> URLSessionWebSocketTask {
        let settings = URLSessionConfiguration.default
        settings.httpCookieStorage = nil
        let session = URLSession(configuration: settings)
        defer { session.finishTasksAndInvalidate() }
        return session.webSocketTask(with: request("GET", Site(origin: site.socket.absoluteString).url(path, query)))
    }

    private struct Refusal: Decodable { var error: String? }

    static func check(_ response: URLResponse, _ data: Data) throws {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard !(200..<300).contains(status) else { return }
        throw APIError((try? JSONDecoder().decode(Refusal.self, from: data))?.error ?? "Bucky could not do this (\(status)). Try again.", status: status)
    }

    func data(_ method: String, _ path: String, query: [String: String] = [:], body: JSON? = nil, timeout: TimeInterval? = nil) async throws -> (Data, URLResponse) {
        var request = request(method, site.url(path, query))
        if let timeout { request.timeoutInterval = timeout }
        if let body {
            request.httpBody = try JSONEncoder().encode(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await Self.reaching { try await session.data(for: request) }
        try Self.check(response, data)
        return (data, response)
    }

    /// Says in Bucky's words, not the system's, that a request was given up or that no answer came.
    public nonisolated(nonsending) static func reaching<T>(_ request: nonisolated(nonsending) () async throws -> T) async throws -> T {
        do { return try await request() } catch let error as URLError { throw error.code == .cancelled ? CancellationError() : APIError.unreachable }
    }

    public func call<T: Decodable>(_ method: String, _ path: String, query: [String: String] = [:], body: JSON? = nil, as type: T.Type = T.self) async throws -> T {
        let (data, _) = try await data(method, path, query: query, body: body)
        do { return try JSONDecoder().decode(T.self, from: data) } catch { throw APIError.unreadable }
    }

    public func run(_ method: String, _ path: String, query: [String: String] = [:], body: JSON? = nil) async throws {
        _ = try await data(method, path, query: query, body: body)
    }

    static func bot(_ id: String, _ rest: String = "") -> String { "/v1/client/bots/\(id.pathPart)\(rest)" }

    // MARK: Signing in

    /// A session of this app's own, for a sign-in that the browser just finished.
    public func session(code: String, verifier: String, device: String) async throws -> String {
        let (_, response) = try await data("POST", "/v1/client/app/session", body: ["code": .string(code), "verifier": .string(verifier), "device": .string(device)])
        let header = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Set-Cookie") ?? ""
        guard let start = header.range(of: Self.cookie + "=") else { throw APIError("Bucky did not sign you in. Try again.") }
        let token = header[start.upperBound...].prefix { $0 != ";" }
        guard !token.isEmpty else { throw APIError("Bucky did not sign you in. Try again.") }
        return String(token)
    }

    public func signOut() async throws { try await run("DELETE", "/v1/client/session") }

    /// Whether the server still knows this session; nil when it cannot be asked.
    public func isSignedIn() async -> Bool? {
        do {
            try await run("GET", "/v1/client/me")
            return true
        } catch let error as APIError {
            return error.status == 401 ? false : nil
        } catch {
            return nil
        }
    }

    // MARK: Conversations

    public func quickReply(_ text: String, to bot: String, in tab: String, account: String, message: Int, choice: Int? = nil) async throws {
        let clientId = UUID().uuidString
        var body: [String: JSON] = [
            "account": .string(account), "bot": .string(bot), "tab": .string(tab), "message": .number(Double(message)),
            "clientId": .string(clientId), "text": .string(text),
        ]
        if let choice { body["choice"] = .number(Double(choice)) }

        struct Receipt: Decodable { let clientId: String }
        let (data, _) = try await data("POST", "/v1/client/quick-reply", body: .object(body), timeout: 12)
        guard (try? JSONDecoder().decode(Receipt.self, from: data))?.clientId == clientId else { throw APIError.unreadable }
    }

    private struct History: Decodable { var messages: Readable<Message> }
    private struct OneSession: Decodable { var tab: Session }
    private struct Transcript: Decodable { var steps: [TranscriptStep] }

    public static let page = 50

    public func messages(bot: String, session: String, before: Int?) async throws -> [Message] {
        var query = ["tab": session, "limit": String(Self.page)]
        if let before { query["before"] = String(before) }
        return try await call("GET", Self.bot(bot, "/messages"), query: query, as: History.self).messages.elements
    }

    public enum SessionList: String, Sendable { case history, runs }

    public func sessions(bot: String, list: SessionList, before: String?, search: String) async throws -> SessionPage {
        var query = ["list": list.rawValue]
        if let before { query["before"] = before }
        if !search.isEmpty { query["q"] = search }
        return try await call("GET", Self.bot(bot, "/sessions"), query: query)
    }

    public func session(bot: String, id: String) async throws -> Session {
        try await call("GET", Self.bot(bot, "/sessions/\(id.pathPart)"), as: OneSession.self).tab
    }

    public func transcript(turn: String) async throws -> [TranscriptStep] {
        try await call("GET", "/v1/client/turns/\(turn.pathPart)/transcript", as: Transcript.self).steps
    }

    public func composer(bot: String) async throws -> ComposerOffers { try await call("GET", Self.bot(bot, "/composer")) }

    public func act(card: String, action: String, params: [String: JSON]) async throws {
        try await run("POST", "/v1/client/cards/\(card.pathPart)", body: ["action": .string(action), "params": .object(params)])
    }

    public func inbox(needsYou: Bool, before: Int?) async throws -> InboxPage {
        var query: [String: String] = [:]
        if needsYou { query["filter"] = "actions" }
        if let before { query["before"] = String(before) }
        return try await call("GET", "/v1/client/inbox", query: query)
    }

    // MARK: Files

    public func attachment(_ key: String) -> URLRequest { request("GET", site.url("/v1/client/attachments/\(key.pathPart)")) }

    public func file(bot: String, path: String) -> URLRequest { request("GET", site.url(Self.bot(bot, "/file"), ["path": path])) }

    /// A bot's picture; a data URL needs no request.
    public func avatar(_ source: String) -> URLRequest { request("GET", URL(string: source, relativeTo: site.url)!) }
}
