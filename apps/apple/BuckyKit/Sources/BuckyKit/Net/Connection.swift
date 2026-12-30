import Foundation
import Network

/// The app's one socket to the server: it says hello on every open and connects again until stopped.
@MainActor public final class Connection {
    public enum State: Hashable, Sendable { case connecting, open, offline, signedOut }

    /// The last event this device has, and the account whose log it counts in.
    public struct Cursor: Sendable {
        public var seq: Int?
        public var account: String?
        public init(seq: Int?, account: String?) {
            self.seq = seq
            self.account = account
        }
    }

    private static let longestRetry = 5.0
    private static let toOpen = Duration.seconds(10)
    /// The first answer can bring every chat, which takes a slow network a while.
    private static let toFirstAnswer = Duration.seconds(60)
    private static let toAnswer = Duration.seconds(5)
    /// A socket whose network went away, or that its device slept through, looks open for minutes.
    private static let betweenPings = Duration.seconds(15)
    /// A drop shorter than this, as when the server restarts, is not worth a word.
    private static let beforeOffline = Duration.seconds(3)

    private let client: Client
    private let onFrame: @MainActor (ServerFrame) -> Void
    private let onState: @MainActor (State) -> Void
    private let cursor: @MainActor () -> Cursor

    private var socket: Socket?
    private var retries = 0
    public private(set) var isRunning = false
    private var isOffline = false
    private var again: Task<Void, Never>?
    private var silence: Task<Void, Never>?
    private var pings: Task<Void, Never>?
    private var dropping: Task<Void, Never>?
    private var network: NWPathMonitor?

    public init(client: Client, cursor: @escaping @MainActor () -> Cursor, onState: @escaping @MainActor (State) -> Void, onFrame: @escaping @MainActor (ServerFrame) -> Void) {
        self.client = client
        self.cursor = cursor
        self.onState = onState
        self.onFrame = onFrame
    }

    public func start() {
        guard !isRunning else { return }
        isRunning = true
        open()
        pings = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.betweenPings)
                guard !Task.isCancelled else { return }
                self?.check()
            }
        }
        let network = NWPathMonitor()
        network.pathUpdateHandler = { [weak self] path in
            let isThere = path.status == .satisfied
            Task { @MainActor in isThere ? self?.connectNow() : self?.giveUp() }
        }
        network.start(queue: .main)
        self.network = network
    }

    public func stop() {
        isRunning = false
        network?.cancel()
        network = nil
        for task in [again, silence, pings, dropping] { task?.cancel() }
        (again, silence, pings, dropping) = (nil, nil, nil, nil)
        socket?.close()
        socket = nil
        retries = 0
        isOffline = false
    }

    /// Whether it went. A socket that only looks open says so too, until the check it gets here.
    @discardableResult public func send(_ frame: ClientFrame) -> Bool {
        guard isRunning else { return false }
        let isOpen = socket?.isOpen == true
        if isOpen { socket?.send(frame.encoded()) }
        check()
        return isOpen
    }

    /// Asks whether the socket still leads anywhere, as when the app comes back to the front.
    public func check() {
        guard isRunning, silence == nil else { return }
        guard let socket, socket.isOpen else { return connectNow() }
        socket.send("ping")
        expectAnswer(within: Self.toAnswer)
    }

    private func connectNow() {
        guard isRunning, socket?.isOpen != true else { return }
        retries = 0
        open()
    }

    private func giveUp() {
        guard let socket else { return }
        self.socket = nil
        socket.close()
        dropped()
    }

    private func expectAnswer(within time: Duration) {
        silence?.cancel()
        silence = Task { [weak self] in
            try? await Task.sleep(for: time)
            guard !Task.isCancelled else { return }
            self?.silence = nil
            self?.giveUp()
        }
    }

    private func heard() {
        silence?.cancel()
        silence = nil
    }

    private func dropped() {
        guard isRunning else { return }
        heard()
        if !isOffline { onState(.connecting) }
        dropping = dropping ?? Task { [weak self] in
            try? await Task.sleep(for: Self.beforeOffline)
            guard !Task.isCancelled, let self else { return }
            isOffline = true
            onState(.offline)
        }
        let wait = min(Self.longestRetry, 0.5 * pow(2, Double(retries)))
        retries += 1
        again?.cancel()
        again = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            guard !Task.isCancelled else { return }
            self?.open()
        }
    }

    private func open() {
        again?.cancel()
        if !isOffline { onState(.connecting) }
        socket?.close()
        let cursor = cursor()
        var query = ["hello": "info"]
        if let seq = cursor.seq { query["since"] = String(seq) }
        if let account = cursor.account { query["account"] = account }
        var parts = URLComponents(url: client.site.socket.appending(path: "/v1/client/connect"), resolvingAgainstBaseURL: false)!
        parts.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
        let socket = Socket(request: client.request("GET", parts.url!))
        self.socket = socket
        expectAnswer(within: Self.toOpen)
        socket.onOpen = { [weak self, weak socket] in
            guard let self, let socket, self.socket === socket else { return }
            retries = 0
            dropping?.cancel()
            dropping = nil
            isOffline = false
            expectAnswer(within: Self.toFirstAnswer)
            onState(.open)
            socket.send(ClientFrame.hello(since: cursor.seq, timezone: TimeZone.current.identifier, language: Locale.preferredLanguages.first ?? "en").encoded())
        }
        socket.onFrame = { [weak self, weak socket] frame in
            guard let self, let socket, self.socket === socket else { return }
            heard()
            if let frame { onFrame(frame) }
        }
        socket.onClose = { [weak self, weak socket] end in
            guard let self, let socket, self.socket === socket else { return }
            self.socket = nil
            if end == .signedOut {
                stop()
                onState(.signedOut)
            } else {
                dropped()
            }
        }
        socket.start()
    }
}

/// One connection, which reads its frames in order and off the main thread.
@MainActor private final class Socket: NSObject, URLSessionWebSocketDelegate {
    enum End { case dropped, signedOut }

    private(set) var isOpen = false
    var onOpen: (() -> Void)?
    /// Nil for the answer to a ping.
    var onFrame: ((ServerFrame?) -> Void)?
    var onClose: ((End) -> Void)?

    private let request: URLRequest
    private var session: URLSession?
    private var task: URLSessionWebSocketTask?
    private var reading: Task<Void, Never>?

    /// A first answer brings every recent chat.
    private static let largestFrame = 64 * 1024 * 1024

    init(request: URLRequest) { self.request = request }

    func start() {
        let settings = URLSessionConfiguration.default
        settings.httpShouldSetCookies = false
        settings.httpCookieStorage = nil
        let session = URLSession(configuration: settings, delegate: self, delegateQueue: .main)
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = Self.largestFrame
        self.session = session
        self.task = task
        reading = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    let frame = try await Self.next(task)
                    guard !Task.isCancelled else { return }
                    self?.onFrame?(frame)
                } catch {
                    self?.end(task)
                    return
                }
            }
        }
        task.resume()
    }

    private nonisolated static func next(_ task: URLSessionWebSocketTask) async throws -> ServerFrame? {
        let data = switch try await task.receive() {
        case .string(let text): Data(text.utf8)
        case .data(let data): data
        @unknown default: Data()
        }
        if data == Data("pong".utf8) { return nil }
        return (try? JSONDecoder().decode(ServerFrame.self, from: data)) ?? .unknown
    }

    func send(_ text: String) { task?.send(.string(text)) { _ in } }

    func close() {
        onClose = nil
        reading?.cancel()
        task?.cancel(with: .normalClosure, reason: nil)
        session?.invalidateAndCancel()
        (session, task) = (nil, nil)
        isOpen = false
    }

    private func end(_ task: URLSessionWebSocketTask) {
        let refused = (task.response as? HTTPURLResponse)?.statusCode == 401
        let end: End = refused || task.closeCode == .policyViolation ? .signedOut : .dropped
        let tell = onClose
        close()
        tell?(end)
    }

    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        MainActor.assumeIsolated {
            guard webSocketTask === task else { return }
            isOpen = true
            onOpen?()
        }
    }
}
