#if os(macOS)
import Foundation
import Network

/// The connections to websites that one bot's machine has through this Mac, all over one WebSocket. This is the side that
/// is asked for them, and services/box/src/companion/mux.ts the one that asks. Each sends only as much of a connection as
/// the other has room for, so one that stalls holds up no other and fills no memory on the way.
///
/// A message is its kind (1 byte), the number of its connection (4 bytes), and what belongs to it.
actor Lanes {
    private enum Kind: UInt8 { case open = 1, opened, data, took, end, gone }

    private final class Lane {
        var host = ""
        var connection: NWConnection?
        var dialing: Task<Void, Never>?
        /// Sent, and not taken by the machine yet.
        var under = 0
        /// Arrived from the machine, and not on its way to the website yet.
        var unread = 0
        /// Came from the website, and there was no room for it yet.
        var waiting = Data()
        var hasReadAll = false
        var hasToldEnd = false
        var hasWrittenAll = false

        func close() {
            dialing?.cancel()
            connection?.cancel()
        }
    }

    private static let head = 5
    /// How much may be on its way before the other side took it: of one connection, and of all together.
    private static let ofOne = 1 << 20
    private static let ofAll = 8 << 20
    private static let piece = 1 << 16
    private static let most = 512
    private static let betweenCounts = Duration.seconds(1)

    /// The connections tell of what they do on it as well, in order.
    private let queue = DispatchSerialQueue(label: "com.hirebucky.lanes")
    nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }

    private let lender: Lender
    private let send: @Sendable (Data) -> Void
    /// Hears of what each website took, in bytes both ways, about once a second.
    private let used: @Sendable (_ host: String, _ bytes: Int) -> Void
    private var lanes: [UInt32: Lane] = [:]
    private var under = 0
    private var counted: [String: Int] = [:]
    private var telling: Task<Void, Never>?

    init(lender: Lender, send: @escaping @Sendable (Data) -> Void, used: @escaping @Sendable (_ host: String, _ bytes: Int) -> Void) {
        (self.lender, self.send, self.used) = (lender, send, used)
    }

    var count: Int { lanes.count }

    func receive(_ message: Data) {
        let bytes = [UInt8](message.prefix(Self.head))
        guard bytes.count == Self.head, let kind = Kind(rawValue: bytes[0]) else { return }
        let id = Self.number(bytes[1...])
        let body = message.dropFirst(Self.head)
        if kind == .open { return open(id, String(decoding: body, as: UTF8.self)) }
        guard let lane = lanes[id] else { return }
        switch kind {
        case .data: deliver(body, id, lane)
        case .took: took(Int(Self.number(body)), lane)
        case .end: finishWriting(id, lane)
        case .gone: drop(id, nil)
        case .open, .opened: break
        }
    }

    /// The WebSocket is gone, and all of its connections with it.
    func end() {
        for lane in lanes.values { lane.close() }
        lanes = [:]
        telling?.cancel()
        tell()
    }

    // MARK: Coming and going

    private func open(_ id: UInt32, _ target: String) {
        guard lanes[id] == nil, lanes.count < Self.most else { return say(.gone, id, Data("too many".utf8)) }
        let lane = Lane()
        lanes[id] = lane
        lane.dialing = Task { await dial(id, target) }
    }

    private func dial(_ id: UInt32, _ target: String) async {
        do {
            let (host, connection) = try await lender.reach(target, on: queue)
            guard let lane = lanes[id] else { return connection.cancel() }
            (lane.host, lane.connection) = (host, connection)
            say(.opened, id)
            read(id, lane, connection)
        } catch {
            drop(id, Lender.reason(error))
        }
    }

    /// `why` is nil when the machine knows.
    private func drop(_ id: UInt32, _ why: String?) {
        guard let lane = lanes.removeValue(forKey: id) else { return }
        lane.close()
        under -= lane.under
        if let why { say(.gone, id, Data(why.utf8)) }
        carryAll()
    }

    private func dropIfWhole(_ id: UInt32, _ lane: Lane) {
        if lane.hasToldEnd, lane.hasWrittenAll { drop(id, nil) }
    }

    // MARK: From the machine to the website

    private func deliver(_ body: Data, _ id: UInt32, _ lane: Lane) {
        guard let connection = lane.connection else { return }
        guard lane.unread + body.count <= Self.ofOne else { return drop(id, "sent more than there was room for") }
        lane.unread += body.count
        connection.send(content: body, completion: .contentProcessed { [weak self] error in
            self?.assumeIsolated { $0.delivered(body.count, id, error) }
        })
    }

    private func delivered(_ bytes: Int, _ id: UInt32, _ error: NWError?) {
        guard let lane = lanes[id] else { return }
        if let error { return drop(id, Lender.reason(error)) }
        lane.unread -= bytes
        count(bytes, of: lane.host)
        say(.took, id, withUnsafeBytes(of: UInt32(bytes).bigEndian) { Data($0) })
    }

    private func finishWriting(_ id: UInt32, _ lane: Lane) {
        lane.connection?.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self] _ in
            self?.assumeIsolated { lanes in
                guard let lane = lanes.lanes[id] else { return }
                lane.hasWrittenAll = true
                lanes.dropIfWhole(id, lane)
            }
        })
    }

    // MARK: From the website to the machine

    /// Asks for more only once all of the last piece is on its way, so what the machine does not take stays at the website.
    private func read(_ id: UInt32, _ lane: Lane, _ connection: NWConnection) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: Self.piece) { [weak self] data, _, isComplete, error in
            self?.assumeIsolated { $0.arrived(data ?? Data(), isAll: isComplete, id, error) }
        }
    }

    private func arrived(_ data: Data, isAll: Bool, _ id: UInt32, _ error: NWError?) {
        guard let lane = lanes[id] else { return }
        if let error { return drop(id, Lender.reason(error)) }
        count(data.count, of: lane.host)
        (lane.waiting, lane.hasReadAll) = (data, isAll)
        carry(id, lane)
    }

    private func carry(_ id: UInt32, _ lane: Lane) {
        while !lane.waiting.isEmpty {
            let room = min(Self.ofOne - lane.under, Self.ofAll - under)
            guard room > 0 else { return }
            let piece = lane.waiting.prefix(room)
            lane.waiting = lane.waiting.dropFirst(room)
            lane.under += piece.count
            under += piece.count
            say(.data, id, piece)
        }
        guard lane.hasReadAll else { return lane.connection.map { read(id, lane, $0) } ?? () }
        lane.hasToldEnd = true
        say(.end, id)
        dropIfWhole(id, lane)
    }

    private func took(_ bytes: Int, _ lane: Lane) {
        let taken = min(bytes, lane.under)
        lane.under -= taken
        under -= taken
        carryAll()
    }

    private func carryAll() {
        for id in lanes.keys {
            if let lane = lanes[id], !lane.waiting.isEmpty { carry(id, lane) }
        }
    }

    // MARK: Messages and counts

    private func say(_ kind: Kind, _ id: UInt32, _ body: Data = Data()) {
        send(Data([kind.rawValue]) + withUnsafeBytes(of: id.bigEndian) { Data($0) } + body)
    }

    private static func number(_ bytes: some Sequence<UInt8>) -> UInt32 { bytes.prefix(4).reduce(0) { $0 << 8 | UInt32($1) } }

    private func count(_ bytes: Int, of host: String) {
        guard bytes > 0 else { return }
        counted[host, default: 0] += bytes
        telling = telling ?? Task {
            try? await Task.sleep(for: Self.betweenCounts)
            tell()
        }
    }

    private func tell() {
        for (host, bytes) in counted { used(host, bytes) }
        counted = [:]
        telling = nil
    }
}
#endif
