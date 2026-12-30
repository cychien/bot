#if os(macOS)
import Foundation

/// This Mac's link to the server while it lends the owner's bots something: it says what, and hears when a bot's machine
/// wants to come. That one gets a WebSocket of its own.
@MainActor final class ComputerLink {
    struct Frame: Encodable, Hashable, Sendable {
        let t = "computer"
        var id: String
        var name: String
        var lends: [String]
        /// False while it keeps that back for now, as on a phone's hotspot.
        var ready: Bool
    }

    private struct Told: Decodable {
        var t: String
        var ticket: String?
        var wants: String?
    }

    /// Often enough for the server, which takes a computer that says nothing for a minute as gone.
    private static let betweenPings = Duration.seconds(20)
    private static let toAnswer = Duration.seconds(10)
    private static let longestRetry = 60.0

    private let client: Client
    private let lender: Lender
    private let says: () -> Frame
    /// The server has it as this Mac said it last.
    private let onKnown: (Frame) -> Void
    /// The owner had this Mac forgotten from another device.
    private let onForgotten: () -> Void
    private let used: @Sendable (_ host: String, _ bytes: Int) -> Void

    private var line: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?
    private var said: Frame?
    private var isAnswered = true
    /// The bots' machines that are here.
    private var companions: [URLSessionWebSocketTask] = []

    init(client: Client, lender: Lender = Lender(), says: @escaping () -> Frame, onKnown: @escaping (Frame) -> Void, onForgotten: @escaping () -> Void, used: @escaping @Sendable (_ host: String, _ bytes: Int) -> Void) {
        (self.client, self.lender, self.says, self.onKnown, self.onForgotten, self.used) = (client, lender, says, onKnown, onForgotten, used)
    }

    /// Dials, or dials again at once, as after a change of network.
    func start() {
        stop()
        line = Task { [weak self] in
            var tries = 0.0
            while !Task.isCancelled {
                guard let end = await self?.watch(), !Task.isCancelled, end != .signedOut else { return }
                if end == .dropped { tries = 0 }
                try? await Task.sleep(for: .seconds(min(Self.longestRetry, pow(2, tries)) * .random(in: 0.5...1)))
                tries += 1
            }
        }
    }

    func stop() {
        line?.cancel()
        line = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        letGo()
    }

    /// Says again what this Mac lends. What it lends no more ends at once.
    func say() {
        let frame = says()
        if !frame.ready || frame.lends.isEmpty { letGo() }
        guard let socket, let data = try? JSONEncoder().encode(frame) else { return }
        said = frame
        socket.send(.string(String(decoding: data, as: UTF8.self))) { _ in }
        // Its answer comes after what was said has arrived.
        socket.send(.string("ping")) { _ in }
    }

    private func letGo() {
        for companion in companions { companion.cancel(with: .normalClosure, reason: nil) }
        companions = []
    }

    private enum End { case neverOpen, dropped, signedOut }

    private func watch() async -> End {
        let socket = client.socket("/v1/client/computer", ["notices": "off"])
        self.socket = socket
        socket.resume()
        say()
        let pings = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.betweenPings)
                guard !Task.isCancelled else { return }
                self?.isAnswered = false
                socket.send(.string("ping")) { _ in }
                try? await Task.sleep(for: Self.toAnswer)
                if !Task.isCancelled, self?.isAnswered == false { return socket.cancel() }
            }
        }
        defer {
            pings.cancel()
            socket.cancel()
            if self.socket === socket { self.socket = nil }
        }
        var wasOpen = false
        do {
            while true {
                guard case .string(let text) = try await socket.receive() else { continue }
                (wasOpen, isAnswered) = (true, true)
                if text == "pong" { if let said { onKnown(said) } } else { hear(text) }
            }
        } catch {
            if (socket.response as? HTTPURLResponse)?.statusCode == 401 || socket.closeCode == .policyViolation { return .signedOut }
            return wasOpen ? .dropped : .neverOpen
        }
    }

    private func hear(_ text: String) {
        guard let told = try? JSONDecoder().decode(Told.self, from: Data(text.utf8)) else { return }
        switch told.t {
        case "forgotten": onForgotten()
        case "companion":
            let frame = says()
            guard let ticket = told.ticket, let wants = told.wants, frame.ready, frame.lends.contains(wants) else { return }
            Task { await serve(ticket) }
        default: break
        }
    }

    /// Carries what one bot's machine wants from here, until either side ends it.
    private func serve(_ ticket: String) async {
        let socket = client.socket("/v1/client/companion/\(ticket.pathPart)")
        companions.append(socket)
        let lanes = Lanes(lender: lender, send: { socket.send(.data($0)) { _ in } }, used: used)
        socket.resume()
        while let message = try? await socket.receive() {
            switch message {
            case .string("ping"): socket.send(.string("pong")) { _ in }
            case .data(let data): await lanes.receive(data)
            default: break
            }
        }
        await lanes.end()
        socket.cancel()
        companions.removeAll { $0 === socket }
    }
}
#endif
