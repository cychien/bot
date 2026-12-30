import Foundation
import Observation

/// A conversation in its agent's own terminal on the bot's computer, dialled again when it drops (the web's
/// Terminal.tsx). One device holds it at a time; one that dials takes it from the one before.
@MainActor @Observable public final class RemoteTerminal {
    public enum State: Hashable, Sendable {
        case opening, live, reconnecting
        /// Its program ended, or nobody used it for a while.
        case ended
        /// Another device of the owner took it.
        case elsewhere
    }

    public struct Size: Codable, Hashable, Sendable {
        public static let (columns, rows) = (20...400, 8...200)

        public var cols: Int
        public var rows: Int

        public init(columns: Int, rows: Int) {
            (cols, self.rows) = (min(max(columns, Self.columns.lowerBound), Self.columns.upperBound), min(max(rows, Self.rows.lowerBound), Self.rows.upperBound))
        }
    }

    public private(set) var state = State.opening
    /// What the program draws, for whoever shows it.
    @ObservationIgnored public var onBytes: (([UInt8]) -> Void)?

    /// Waits before a dropped terminal is dialled again; the last one repeats.
    private static let again: [Duration] = [.milliseconds(500), .seconds(1), .seconds(3), .seconds(10)]
    /// The machine's side says whether it is there (services/chat/src/wire.ts), and how it closes for good.
    private static let (ready, waiting) = (#"{"ready":true}"#, #"{"ready":false}"#)
    private static let (normal, replaced) = (1000, "replaced")

    public let ticket: String
    private let client: Client
    @ObservationIgnored private var line: Task<Void, Never>?
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var size: Size?

    public init(ticket: String, client: Client) { (self.ticket, self.client) = (ticket, client) }

    public func start() {
        stop()
        state = .opening
        line = Task { [weak self] in
            var tries = 0
            while !Task.isCancelled {
                guard let self else { return }
                let (end, wasOpen) = await watch()
                guard !Task.isCancelled else { return }
                if let end {
                    state = end
                    line = nil
                    return
                }
                if wasOpen { tries = 0 }
                state = .reconnecting
                try? await Task.sleep(for: Self.again[min(tries, Self.again.count - 1)])
                tries += 1
            }
        }
    }

    /// Leaves it. The machine then ends the program, unless a device dials again soon.
    public func stop() {
        line?.cancel()
        line = nil
        socket?.cancel(with: .normalClosure, reason: Data("left".utf8))
        socket = nil
    }

    public func fit(_ size: Size) {
        guard size != self.size else { return }
        self.size = size
        tell()
    }

    /// What the owner typed, as a terminal says it.
    public func send(_ bytes: some Sequence<UInt8>) {
        guard state == .live else { return }
        socket?.send(.data(Data(bytes))) { _ in }
    }

    private func tell() {
        guard let size, let data = try? JSONEncoder().encode(size) else { return }
        socket?.send(.string(String(decoding: data, as: UTF8.self))) { _ in }
    }

    /// One line from its dial to its end, and whether it was open. No end when it dropped.
    private func watch() async -> (end: State?, wasOpen: Bool) {
        let socket = client.socket("/v1/client/terminal/\(ticket)")
        self.socket = socket
        socket.resume()
        tell()
        defer { if self.socket === socket { self.socket = nil } }
        var wasOpen = false
        do {
            while true {
                let message = try await socket.receive()
                wasOpen = true
                switch message {
                case .string(Self.ready): state = .live
                case .string(Self.waiting): state = .reconnecting
                case .data(let data): onBytes?([UInt8](data))
                default: break
                }
            }
        } catch {
            if (socket.response as? HTTPURLResponse)?.statusCode == Self.gone { return (.ended, wasOpen) }
            guard socket.closeCode.rawValue == Self.normal else { return (nil, wasOpen) }
            return (socket.closeReason.map { String(decoding: $0, as: UTF8.self) } == Self.replaced ? .elsewhere : .ended, wasOpen)
        }
    }

    /// Dialled after it ended.
    private static let gone = 410
}
