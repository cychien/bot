#if os(macOS)
import Darwin

/// An address on the internet, or near this Mac. The newer ones of a home cannot be told from the internet's, so nothing is
/// lent through those.
struct IPv4: Hashable, Sendable, CustomStringConvertible {
    let bits: UInt32

    init(bits: UInt32) { self.bits = bits }

    init?(_ text: String) {
        var address = in_addr()
        guard inet_pton(AF_INET, text, &address) == 1 else { return nil }
        bits = UInt32(bigEndian: address.s_addr)
    }

    var description: String { [24, 16, 8, 0].map { String(bits >> $0 & 255) }.joined(separator: ".") }

    /// Whether it is on the internet and not near this Mac.
    func isPublic(besides near: [Subnet]) -> Bool { !(Subnet.notPublic + near).contains { $0.holds(self) } }
}

struct Subnet: Hashable, Sendable {
    let base: IPv4
    let mask: UInt32

    init(base: IPv4, mask: UInt32) { (self.base, self.mask) = (base, mask) }

    init(_ base: String, _ length: Int) { self.init(base: IPv4(base)!, mask: length == 0 ? 0 : ~0 << (32 - length)) }

    func holds(_ address: IPv4) -> Bool { address.bits & mask == base.bits & mask }

    /// Every range that is not the internet's: https://www.iana.org/assignments/iana-ipv4-special-registry
    static let notPublic = [
        Subnet("0.0.0.0", 8), Subnet("10.0.0.0", 8), Subnet("100.64.0.0", 10), Subnet("127.0.0.0", 8), Subnet("169.254.0.0", 16),
        Subnet("172.16.0.0", 12), Subnet("192.0.0.0", 24), Subnet("192.0.2.0", 24), Subnet("192.88.99.0", 24), Subnet("192.168.0.0", 16),
        Subnet("198.18.0.0", 15), Subnet("198.51.100.0", 24), Subnet("203.0.113.0", 24), Subnet("224.0.0.0", 4), Subnet("240.0.0.0", 4),
    ]

    /// The networks this Mac is in, which can have public addresses, as in many offices. Nil when macOS does not say.
    static func near() -> [Subnet]? {
        var first: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&first) == 0 else { return nil }
        defer { freeifaddrs(first) }
        return sequence(first: first) { $0?.pointee.ifa_next }.compactMap { one in
            guard let one = one?.pointee, one.ifa_addr?.pointee.sa_family == UInt8(AF_INET), let address = IPv4(one.ifa_addr), let mask = IPv4(one.ifa_netmask) else { return nil }
            return Subnet(base: address, mask: mask.bits)
        }
    }
}

extension IPv4 {
    init?(_ address: UnsafeMutablePointer<sockaddr>?) {
        guard let address else { return nil }
        bits = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
    }
}
#endif
