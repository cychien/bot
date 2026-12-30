import Foundation

/// VNC's protocol (RFC 6143 and its extensions) from the device's side, as far as a bot's machine speaks it: pictures as
/// H.264, or as plain pixels from a machine without an encoder.
struct RFB {
    enum Event: Hashable {
        /// To answer, in its turn with the pictures: a fence is answered once what came before it was shown.
        case send(Data)
        case size(width: Int, height: Int)
        case video(Data, isFresh: Bool)
        case pixels(Data, Place)
        case refused(String)
    }

    struct Place: Hashable { var x, y, width, height: Int }

    private enum Step { case version, security, result, screen, messages }
    private enum Encoding {
        static let raw: Int32 = 0
        static let h264: Int32 = 50
        static let desktopSize: Int32 = -223
        static let last: Int32 = -224
        static let screens: Int32 = -308
        static let fence: Int32 = -312
    }

    private static let version = Data("RFB 003.008\n".utf8)
    private static let noSignIn: UInt8 = 1
    private static let isRequest: UInt32 = 1 << 31
    private static let beforeAndAfter: UInt32 = 0b11

    private var step = Step.version
    private var held = Data()
    /// The rectangles that an update still brings.
    private var left = 0
    private var (width, height) = (0, 0)

    /// What the bytes come to. What is not all there yet waits for more.
    mutating func take(_ data: Data) -> [Event] {
        held.append(data)
        var events: [Event] = []
        var reader = Reader(bytes: held)
        while true {
            var next = reader
            guard let found = left > 0 ? rectangle(&next) : message(&next) else { break }
            events += found
            reader = next
        }
        held = Data(reader.rest)
        return events
    }

    private mutating func message(_ reader: inout Reader) -> [Event]? {
        switch step {
        case .version:
            guard reader.data(12) != nil else { return nil }
            step = .security
            return [.send(Self.version)]
        case .security:
            guard let count = reader.byte() else { return nil }
            if count == 0 { return reader.text().map { [.refused($0)] } }
            guard let kinds = reader.data(Int(count)) else { return nil }
            guard kinds.contains(Self.noSignIn) else { return [.refused("The screen wants a password.")] }
            step = .result
            return [.send(Data([Self.noSignIn]))]
        case .result:
            guard let result = reader.long() else { return nil }
            if result != 0 { return reader.text().map { [.refused($0)] } }
            step = .screen
            let shared: UInt8 = 1
            return [.send(Data([shared]))]
        case .screen:
            guard let width = reader.short(), let height = reader.short(), reader.data(16) != nil, reader.text() != nil else { return nil }
            step = .messages
            (self.width, self.height) = (width, height)
            return [.size(width: width, height: height), .send(Self.pixelFormat), .send(Self.encodings), .send(ask(isFirst: true))]
        case .messages: return next(&reader)
        }
    }

    private mutating func next(_ reader: inout Reader) -> [Event]? {
        guard let kind = reader.byte() else { return nil }
        switch kind {
        case 0:
            guard reader.byte() != nil, let count = reader.short() else { return nil }
            left = count
            return count == 0 ? [.send(ask())] : []
        case 1:
            guard reader.data(3) != nil, let count = reader.short(), reader.data(count * 6) != nil else { return nil }
            return []
        case 2, 150: return []
        case 3:
            guard reader.data(3) != nil, let length = reader.long(), reader.data(Int(Int32(bitPattern: length).magnitude)) != nil else { return nil }
            return []
        case 248:
            guard reader.data(3) != nil, let flags = reader.long(), let length = reader.byte(), let said = reader.data(Int(length)) else { return nil }
            return flags & Self.isRequest == 0 ? [] : [.send(Data([248, 0, 0, 0]) + (flags & Self.beforeAndAfter).bytes + [length] + said)]
        case 250: return reader.data(3).map { _ in [] }
        default: return [.refused("The screen sent something unknown.")]
        }
    }

    private mutating func rectangle(_ reader: inout Reader) -> [Event]? {
        guard let x = reader.short(), let y = reader.short(), let width = reader.short(), let height = reader.short(), let kind = reader.long() else { return nil }
        var events: [Event] = []
        switch Int32(bitPattern: kind) {
        case Encoding.h264:
            guard let length = reader.long(), let flags = reader.long(), let picture = reader.data(Int(length)) else { return nil }
            events = [.video(picture, isFresh: flags & 1 != 0)]
        case Encoding.raw:
            guard let pixels = reader.data(width * height * 4) else { return nil }
            events = [.pixels(pixels, Place(x: x, y: y, width: width, height: height))]
        case Encoding.screens:
            guard let count = reader.byte(), reader.data(3 + Int(count) * 16) != nil else { return nil }
            events = sized(width, height)
        case Encoding.desktopSize: events = sized(width, height)
        case Encoding.last: left = 1
        default: return [.refused("The screen came in a form this app cannot show.")]
        }
        left -= 1
        return left == 0 ? events + [.send(ask())] : events
    }

    private mutating func sized(_ width: Int, _ height: Int) -> [Event] {
        (self.width, self.height) = (width, height)
        return [.size(width: width, height: height)]
    }

    // To the machine.

    /// Four bytes a pixel: blue, green, red, and one unused.
    private static let pixelFormat = Data([0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0])

    private static let encodings = {
        let all = [Encoding.h264, Encoding.raw, Encoding.desktopSize, Encoding.screens, Encoding.last, Encoding.fence]
        return Data([2, 0]) + UInt16(all.count).bytes + all.flatMap { UInt32(bitPattern: $0).bytes }
    }()

    private func ask(isFirst: Bool = false) -> Data {
        Data([3, isFirst ? 0 : 1, 0, 0, 0, 0]) + UInt16(width).bytes + UInt16(height).bytes
    }

    static func key(_ sym: UInt32, isDown: Bool) -> Data { Data([4, isDown ? 1 : 0, 0, 0]) + sym.bytes }

    static func pointer(x: Int, y: Int, buttons: UInt8) -> Data { Data([5, buttons]) + UInt16(clamping: x).bytes + UInt16(clamping: y).bytes }
}

private extension FixedWidthInteger {
    var bytes: [UInt8] { withUnsafeBytes(of: bigEndian) { Array($0) } }
}

/// Reads numbers in the network's byte order. Each answers nil where too little is there.
private struct Reader {
    let bytes: Data
    private var at: Data.Index

    init(bytes: Data) { (self.bytes, at) = (bytes, bytes.startIndex) }

    var rest: Data { bytes[at...] }

    mutating func data(_ count: Int) -> Data? {
        guard bytes.endIndex - at >= count else { return nil }
        defer { at += count }
        return bytes[at..<at + count]
    }

    mutating func byte() -> UInt8? { data(1)?.first }
    mutating func short() -> Int? { data(2).map { $0.reduce(0) { $0 << 8 | Int($1) } } }
    mutating func long() -> UInt32? { data(4).map { $0.reduce(0) { $0 << 8 | UInt32($1) } } }
    mutating func text() -> String? { long().flatMap { data(Int($0)) }.map { String(decoding: $0, as: UTF8.self) } }
}
