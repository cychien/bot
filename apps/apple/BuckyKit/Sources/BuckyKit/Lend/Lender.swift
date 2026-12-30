#if os(macOS)
import Foundation
import Network

/// Lends this Mac's internet connection to the owner's own bots, as the other app does (apps/mac/src/lender.ts). A bot's
/// machine names a website, and a connection to it is made from here. Nothing else can be reached this way: not this Mac,
/// not another device near it.
struct Lender: Sendable {
    /// Why there is no connection, in the words that the bot's machine knows.
    struct Refusal: Error, Hashable {
        let why: String
        static let notAllowed = Refusal(why: "not allowed")
    }

    private static let ports: Set<UInt16> = [80, 443]
    private static let reachedWithin = 15.0
    private static let oneAddress = 3.0

    var addresses: @Sendable (_ host: String) async throws -> [IPv4] = Self.lookUp
    var dial: @Sendable (_ address: IPv4, _ port: UInt16, _ within: Double, _ queue: DispatchQueue) async throws -> NWConnection = Self.connect

    /// A connection to `target`, such as `tcp:www.example.com:443`.
    func reach(_ target: String, on queue: DispatchQueue) async throws -> (host: String, connection: NWConnection) {
        guard let (_, name, number) = target.wholeMatch(of: /tcp:([A-Za-z0-9._-]{1,253}):(\d{1,5})/)?.output, let port = UInt16(number), Self.ports.contains(port), IPv4(String(name)) == nil else { throw Refusal.notAllowed }
        let host = String(name)
        let all = try await addresses(host)
        guard let near = Subnet.near() else { throw Refusal.notAllowed }
        let reachable = all.filter { $0.isPublic(besides: near) }
        guard !reachable.isEmpty else { throw Refusal.notAllowed }
        let until = Date.now.addingTimeInterval(Self.reachedWithin)
        for address in reachable.dropLast() where until.timeIntervalSinceNow > Self.oneAddress {
            if let connection = try? await dial(address, port, Self.oneAddress, queue) { return (host, connection) }
            try Task.checkCancellation()
        }
        return (host, try await dial(reachable.last!, port, max(1, until.timeIntervalSinceNow), queue))
    }

    static func reason(_ error: any Error) -> String {
        switch error {
        case let refusal as Refusal: refusal.why
        case NWError.posix(.ECONNREFUSED): "ECONNREFUSED"
        case NWError.posix(.ETIMEDOUT): "ETIMEDOUT"
        default: "closed"
        }
    }

    /// Each waits for an answer on a thread of its own.
    private static let lookups = {
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 8
        return queue
    }()

    private static func lookUp(_ host: String) async throws -> [IPv4] {
        try await withCheckedThrowingContinuation { found in
            lookups.addOperation {
                var wanted = addrinfo()
                (wanted.ai_family, wanted.ai_socktype) = (AF_INET, SOCK_STREAM)
                var first: UnsafeMutablePointer<addrinfo>?
                let status = getaddrinfo(host, nil, &wanted, &first)
                guard status == 0 else { return found.resume(throwing: Refusal(why: status == EAI_NONAME ? "ENOTFOUND" : "EAI_AGAIN")) }
                defer { freeaddrinfo(first) }
                found.resume(returning: sequence(first: first) { $0?.pointee.ai_next }.compactMap { IPv4($0?.pointee.ai_addr) })
            }
        }
    }

    /// Goes to the address that was looked at, never by its name: the next answer for that could lead elsewhere. macOS
    /// itself keeps it off a phone's connection, also when this Mac moves to one in between.
    private static func connect(_ address: IPv4, _ port: UInt16, within seconds: Double, on queue: DispatchQueue) async throws -> NWConnection {
        let options = NWProtocolTCP.Options()
        options.noDelay = true
        options.enableKeepalive = true
        options.keepaliveIdle = 60
        options.connectionTimeout = Int(seconds.rounded(.up))
        let parameters = NWParameters(tls: nil, tcp: options)
        parameters.prohibitExpensivePaths = true
        parameters.prohibitConstrainedPaths = true
        parameters.preferNoProxies = true
        return try await ready(NWConnection(host: .init(address.description), port: .init(integerLiteral: port), using: parameters), on: queue)
    }

    static func ready(_ connection: NWConnection, on queue: DispatchQueue) async throws -> NWConnection {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { settled in
                connection.stateUpdateHandler = { state in
                    let failed: any Error
                    switch state {
                    case .ready:
                        connection.stateUpdateHandler = nil
                        return settled.resume(returning: connection)
                    // Else it waits for another network, for as long as that takes.
                    case .waiting(let error), .failed(let error): failed = error
                    case .cancelled: failed = CancellationError()
                    default: return
                    }
                    connection.stateUpdateHandler = nil
                    connection.cancel()
                    settled.resume(throwing: failed)
                }
                connection.start(queue: queue)
            }
        } onCancel: {
            connection.cancel()
        }
    }
}
#endif
