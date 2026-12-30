#if os(macOS)
import Foundation
import Network
import Testing
@testable import BuckyKit

@Suite("What this Mac lends") struct LendingTests {
    @Test func theInternetIsPublicAndNothingNearThisMacIs() {
        for address in ["1.1.1.1", "151.101.1.140", "172.15.0.1", "172.32.0.1", "192.167.1.1", "223.255.255.1"] { #expect(IPv4(address)?.isPublic(besides: []) == true, "\(address)") }
        for address in ["10.0.0.1", "127.0.0.1", "0.0.0.0", "100.64.1.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.251", "255.255.255.255"] { #expect(IPv4(address)?.isPublic(besides: []) == false, "\(address)") }
        for other in ["::1", "2606:4700::1111", "::ffff:10.0.0.1", "example.com", "1.1", ""] { #expect(IPv4(other) == nil, "\(other)") }
        #expect(IPv4("140.112.8.116")!.isPublic(besides: [Subnet("140.112.0.0", 16)]) == false)
        #expect(IPv4("140.113.8.116")!.isPublic(besides: [Subnet("140.112.0.0", 16)]))
        #expect(Subnet.near()?.contains { $0.holds(IPv4("127.0.0.1")!) } == true)
    }

    @Test func aSiteIsToldFromItsHosts() {
        for (host, site) in [("www.example.com", "example.com"), ("example.com", "example.com"), ("www.shop.com.tw", "shop.com.tw"), ("A.B.co.uk", "b.co.uk"), ("com.tw", nil), ("localhost", nil)] { #expect(LentUse.site(of: host) == site, "\(host)") }
    }

    @Test func whatWasUsedIsCountedByDayAndSite() throws {
        let today = Date(timeIntervalSinceReferenceDate: 800_000_000)
        var use = LentUse()
        #expect(use.line(today) == nil)
        #expect(use.size(today) == "Nothing")
        use.add(400_000, of: "www.shop.com.tw", at: today)
        #expect(use.line(today) == "Under 1 MB used today · shop.com.tw")
        use.add(11_800_000, of: "img.shop.com.tw", at: today)
        for (host, bytes) in [("a.com", 3), ("b.com", 2), ("c.com", 1)] { use.add(bytes, of: host, at: today) }
        #expect(use.line(today) == "12 MB used today · shop.com.tw, a.com, b.com and 1 more")
        use = try JSONDecoder().decode(LentUse.self, from: JSONEncoder().encode(use))
        #expect(use.size(today.addingTimeInterval(2 * 86400)) == "Nothing")
        use.add(2_340_000_000, of: "a.com", at: today.addingTimeInterval(2 * 86400))
        #expect(use.line(today.addingTimeInterval(2 * 86400)) == "2.3 GB used today · a.com")
    }

    @Test(.timeLimit(.minutes(1))) func carriesAConnectionToAWebsiteAndCountsIt() async throws {
        let site = try await FakeSite.echoing()
        let machine = Machine(reaching: site, names: ["www.example.com": ["93.184.215.14"]])
        await machine.open(1, "tcp:www.example.com:443")
        #expect(await machine.next() == .opened(1))
        await machine.say(1, "hello")
        await machine.end(1)
        let all = await machine.all(3)
        #expect(all.contains(.took(1, 5)))
        #expect(all.filter { $0 != .took(1, 5) } == [.data(1, "hello"), .end(1)])
        #expect(await machine.isEmpty())
        #expect(await machine.usedBytes() == ["www.example.com": 10])
        #expect(machine.dialed == ["93.184.215.14:443"])
    }

    @Test(.timeLimit(.minutes(1))) func goesNowhereElseWhateverANameLeadsTo() async throws {
        let site = try await FakeSite.echoing()
        let machine = Machine(reaching: site, names: ["router.example": ["192.168.1.1"], "here.example": ["127.0.0.1"], "both.example": ["10.0.0.7", "93.184.215.14"]])
        let forbidden = ["tcp:router.example:443", "tcp:here.example:80", "tcp:www.example.com:22", "tcp:93.184.215.14:443", "tcp:[::1]:443", "udp:www.example.com:443", "unix:/var/run/docker.sock", "tcp:a b:443", "tcp:both.example:99999"]
        for (id, target) in forbidden.enumerated() {
            await machine.open(UInt32(id), target)
            #expect(await machine.next() == .gone(UInt32(id), "not allowed"), "\(target)")
        }
        await machine.open(50, "tcp:gone.example:443")
        #expect(await machine.next() == .gone(50, "ENOTFOUND"))
        #expect(machine.dialed.isEmpty)
        await machine.open(51, "tcp:both.example:443")
        #expect(await machine.next() == .opened(51))
        await machine.leave(51)
        #expect(await machine.isEmpty())
        #expect(machine.dialed == ["93.184.215.14:443"])
    }

    @Test(.timeLimit(.minutes(1))) func oneThatNobodyTakesHoldsUpNoOtherAndSendsNoMoreThanItsRoom() async throws {
        let site = try await FakeSite.echoing(first: Data(repeating: 7, count: 3 << 20))
        let machine = Machine(reaching: site, names: ["big.example": ["93.184.215.14"]])
        await machine.open(1, "tcp:big.example:443")
        #expect(await machine.next() == .opened(1))
        #expect(await machine.bytes(1 << 20, of: 1) == 1 << 20)
        try await Task.sleep(for: .milliseconds(200))
        #expect(machine.isQuiet)
        await machine.open(2, "tcp:big.example:443")
        #expect(await machine.next() == .opened(2))
        #expect(await machine.bytes(1 << 20, of: 2) == 1 << 20)
        await machine.took(1, 1 << 19)
        #expect(await machine.bytes(1 << 19, of: 1) == 1 << 19)
        await machine.say(2, String(repeating: "x", count: (1 << 20) + 1))
        #expect(await machine.next() == .gone(2, "sent more than there was room for"))
        await machine.finish()
        #expect(await machine.isEmpty())
    }

    @Test(.timeLimit(.minutes(1))) func saysWhyThereIsNone() async throws {
        let site = try await FakeSite.echoing()
        site.close()
        try await Task.sleep(for: .milliseconds(100))
        let machine = Machine(reaching: site, names: ["www.example.com": ["93.184.215.14"]])
        await machine.open(1, "tcp:www.example.com:443")
        #expect(await machine.next() == .gone(1, "ECONNREFUSED"))
        #expect(await machine.isEmpty())
    }
}

/// A website on this Mac: it says something at first, and then the same as it hears.
private final class FakeSite: Sendable {
    private let listener: NWListener
    let port: UInt16

    private init(_ listener: NWListener) { (self.listener, port) = (listener, listener.port!.rawValue) }

    static func echoing(first: Data = Data()) async throws -> FakeSite {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { connection in
            connection.start(queue: .global())
            if !first.isEmpty { connection.send(content: first, completion: .idempotent) }
            echo(connection)
        }
        await withCheckedContinuation { ready in
            listener.stateUpdateHandler = { if $0 == .ready { ready.resume() } }
            listener.start(queue: .global())
        }
        return FakeSite(listener)
    }

    private static func echo(_ connection: NWConnection) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { data, _, isComplete, error in
            guard error == nil else { return connection.cancel() }
            connection.send(content: data, contentContext: isComplete ? .finalMessage : .defaultMessage, isComplete: isComplete, completion: .idempotent)
            if !isComplete { echo(connection) }
        }
    }

    func close() { listener.cancel() }
}

/// The far end, as a bot's machine has it.
private final class Machine: @unchecked Sendable {
    enum Message: Equatable { case opened(UInt32), data(UInt32, String), took(UInt32, Int), end(UInt32), gone(UInt32, String) }

    private let lock = NSLock()
    private var arrived: [Data] = []
    private var dialedTo: [String] = []
    private var used: [String: Int] = [:]
    private var lanes: Lanes!

    init(reaching site: FakeSite, names: [String: [String]]) {
        let lender = Lender(addresses: { host in
            guard let addresses = names[host] else { throw Lender.Refusal(why: "ENOTFOUND") }
            return addresses.compactMap { IPv4($0) }
        }, dial: { [weak self] address, port, _, queue in
            self?.lock.withLock { self?.dialedTo.append("\(address):\(port)") }
            return try await Lender.ready(NWConnection(host: "127.0.0.1", port: .init(rawValue: site.port)!, using: .tcp), on: queue)
        })
        lanes = Lanes(lender: lender, send: { [weak self] message in self?.lock.withLock { self?.arrived.append(message) } }, used: { [weak self] host, bytes in self?.lock.withLock { self?.used[host, default: 0] += bytes } })
    }

    var dialed: [String] { lock.withLock { dialedTo } }
    var isQuiet: Bool { lock.withLock { arrived.isEmpty } }

    func open(_ id: UInt32, _ target: String) async { await tell(1, id, Data(target.utf8)) }
    func say(_ id: UInt32, _ text: String) async { await tell(3, id, Data(text.utf8)) }
    func took(_ id: UInt32, _ bytes: Int) async { await tell(4, id, withUnsafeBytes(of: UInt32(bytes).bigEndian) { Data($0) }) }
    func end(_ id: UInt32) async { await tell(5, id) }
    func leave(_ id: UInt32) async { await tell(6, id) }
    func finish() async { await lanes.end() }

    private func tell(_ kind: UInt8, _ id: UInt32, _ body: Data = Data()) async { await lanes.receive(Data([kind]) + withUnsafeBytes(of: id.bigEndian) { Data($0) } + body) }

    private func nextData() async -> Data {
        while true {
            if let first = lock.withLock({ arrived.isEmpty ? nil : arrived.removeFirst() }) { return first }
            try? await Task.sleep(for: .milliseconds(2))
        }
    }

    func next() async -> Message? {
        let message = await nextData()
        let id = message[1..<5].reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
        let body = message.dropFirst(5)
        return switch message[0] {
        case 2: .opened(id)
        case 3: .data(id, String(decoding: body, as: UTF8.self))
        case 4: .took(id, body.reduce(0) { $0 << 8 | Int($1) })
        case 5: .end(id)
        case 6: .gone(id, String(decoding: body, as: UTF8.self))
        default: nil
        }
    }

    func all(_ count: Int) async -> [Message] {
        var messages: [Message] = []
        while messages.count < count, let next = await next() { messages.append(next) }
        return messages
    }

    /// How much of a connection's data comes until there are `wanted` bytes of it.
    func bytes(_ wanted: Int, of id: UInt32) async -> Int {
        var bytes = 0
        while bytes < wanted, case .data(id, let text)? = await next() { bytes += text.utf8.count }
        return bytes
    }

    func isEmpty() async -> Bool {
        for _ in 0..<500 {
            if await lanes.count == 0 { return true }
            try? await Task.sleep(for: .milliseconds(4))
        }
        return false
    }

    /// What was told of within a while, without an end that would tell it at once.
    func usedBytes() async -> [String: Int] {
        for _ in 0..<500 {
            let told = lock.withLock { self.used }
            if !told.isEmpty { return told }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return [:]
    }
}
#endif
