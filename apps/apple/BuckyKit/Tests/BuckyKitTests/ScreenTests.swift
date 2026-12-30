import CoreVideo
import Foundation
import Testing
@testable import BuckyKit

/// A bot's screen: the cases of the web client's own tests (services/chat/test/screenMoves.test.ts), and what a machine
/// sends.
@Suite("Screen") struct ScreenTests {
    // The size of the screen.

    @Test func fillsTheSpaceNoNarrowerThanItsPagesCanBeReadAt() {
        #expect(ScreenSize(filling: CGSize(width: 390, height: 702), isTouch: true, density: 1) == ScreenSize(width: 500, height: 900, scale: 1))
        #expect(ScreenSize(filling: CGSize(width: 700, height: 800), isTouch: false, density: 1) == ScreenSize(width: 1024, height: 1170, scale: 1))
        #expect(ScreenSize(filling: CGSize(width: 390, height: 702), isTouch: true, density: 3) == ScreenSize(width: 500, height: 900, scale: 2))
        #expect(ScreenSize(filling: CGSize(width: 2000, height: 1250), isTouch: false, density: 2) == ScreenSize(width: 1440, height: 900, scale: 2))
        #expect(ScreenSize(filling: CGSize(width: 1200, height: 90), isTouch: false, density: 1) == ScreenSize(width: 1200, height: 320, scale: 1))
        #expect(ScreenSize(filling: CGSize(width: 200, height: 1900), isTouch: true, density: 2) == ScreenSize(width: 369, height: 1920, scale: 2))
        #expect(ScreenSize(filling: .zero, isTouch: false, density: 1) == nil)
    }

    @Test func pressesKeysForWhatHasThem() {
        #expect(Typing("Hi ~") == .keys([72, 105, 32, 126]))
        #expect(Typing("\r\n") == .keys([0xFF0D]))
        #expect(Typing("你好") == .text("你好"))
        #expect(Typing("naïve") == .text("naïve"))
        #expect(Typing("a\r\nb") == .text("a\nb"))
        #expect(Typing(String(repeating: "x", count: 65)) == .text(String(repeating: "x", count: 65)))
    }

    // Fingers.

    private let start = CGPoint(x: 100, y: 100)

    @Test func clicksWhereAFingerTaps() {
        var finger = ScreenFinger(at: start)
        #expect(finger.moved(to: CGPoint(x: 104, y: 97)) == [])
        #expect(finger.lifted() == [.move(start), .down(start), .up(start)])
    }

    @Test func scrollsThePageAlongWithAFinger() {
        var finger = ScreenFinger(at: start)
        #expect(finger.moved(to: CGPoint(x: 103, y: 80)) == [.wheel(at: start, by: 20)])
        #expect(finger.moved(to: CGPoint(x: 160, y: 85)) == [.wheel(at: start, by: -5)])
        #expect(finger.held() == [])
        #expect(finger.lifted() == [])
    }

    @Test func dragsSideways() {
        var finger = ScreenFinger(at: start)
        #expect(finger.moved(to: CGPoint(x: 115, y: 102)) == [.move(start), .down(start), .move(CGPoint(x: 115, y: 102))])
        #expect(finger.moved(to: CGPoint(x: 180, y: 140)) == [.move(CGPoint(x: 180, y: 140))])
        #expect(finger.lifted() == [.up(CGPoint(x: 180, y: 140))])
    }

    @Test func takesHoldOfWhatAFingerStaysOn() {
        var finger = ScreenFinger(at: start)
        #expect(finger.held() == [.move(start), .down(start)])
        #expect(finger.moved(to: CGPoint(x: 100, y: 60)) == [.move(CGPoint(x: 100, y: 60))])
        #expect(finger.left() == [.up(CGPoint(x: 100, y: 60))])
        #expect(ScreenFinger(at: start).left() == [])
    }

    private let box = CGSize(width: 400, height: 600)

    private func around(_ x: Double, _ y: Double, _ apart: Double) -> (CGPoint, CGPoint) { (CGPoint(x: x - apart / 2, y: y), CGPoint(x: x + apart / 2, y: y)) }

    @Test func zoomsAroundWhatLiesBetweenTwoFingers() {
        let close = ScreenZoom.whole.pinched(in: box, from: around(300, 200, 100), to: around(300, 200, 200))
        #expect(close == ScreenZoom(zoom: 2, corner: CGPoint(x: -300, y: -200)))
        let middle = ScreenZoom.whole.pinched(in: box, from: around(200, 300, 100), to: around(200, 300, 200))
        #expect(middle.pinched(in: box, from: around(200, 300, 100), to: around(150, 340, 100)) == ScreenZoom(zoom: 2, corner: CGPoint(x: middle.corner.x - 50, y: middle.corner.y + 40)))
        #expect(middle.pinched(in: box, from: around(200, 300, 100), to: around(900, -900, 100)) == ScreenZoom(zoom: 2, corner: CGPoint(x: 0, y: -600)))
        #expect(middle.pinched(in: box, from: around(200, 300, 400), to: around(20, 30, 40)) == .whole)
        #expect(ScreenZoom.whole.pinched(in: box, from: around(200, 300, 10), to: around(200, 300, 400)).zoom == 5)
    }

    // What the machine sends.

    private func short(_ number: Int) -> Data { Data([UInt8(number >> 8), UInt8(number & 0xFF)]) }
    private func long(_ number: Int32) -> Data { withUnsafeBytes(of: number.bigEndian) { Data($0) } }
    private func rectangle(_ width: Int, _ height: Int, _ encoding: Int32) -> Data { short(0) + short(0) + short(width) + short(height) + long(encoding) }

    private var greeting: Data {
        Data("RFB 003.008\n".utf8) + Data([1, 1]) + long(0) + short(1000) + short(1616) + Data(count: 16) + long(4) + Data("desk".utf8)
    }

    private var picture: Data {
        Data([0, 0]) + short(2) + rectangle(500, 808, -223) + rectangle(500, 808, 50) + long(3) + long(1) + Data([7, 8, 9])
    }

    private var fence: Data { Data([248, 0, 0, 0]) + long(Int32(bitPattern: 1 << 31 | 0b101)) + Data([2, 5, 6]) }

    private func isAsk(_ event: RFB.Event) -> Bool { if case .send(let data) = event { data.first == 3 } else { false } }

    @Test func meetsAMachineAndShowsItsPictures() throws {
        var rfb = RFB()
        let met = rfb.take(greeting)
        #expect(met.prefix(4) == [.send(Data("RFB 003.008\n".utf8)), .send(Data([1])), .send(Data([1])), .size(width: 1000, height: 1616)])
        guard case .send(let encodings) = met[5] else { Issue.record("no encodings"); return }
        #expect(encodings.starts(with: Data([2, 0, 0, 6, 0, 0, 0, 50])))
        #expect(met.last == .send(Data([3, 0, 0, 0, 0, 0]) + short(1000) + short(1616)))

        let shown = rfb.take(picture + fence)
        #expect(shown.filter { !isAsk($0) } == [.size(width: 500, height: 808), .video(Data([7, 8, 9]), isFresh: true), .send(Data([248, 0, 0, 0, 0, 0, 0, 1, 2, 5, 6]))])
        #expect(shown.filter(isAsk) == [.send(Data([3, 1, 0, 0, 0, 0]) + short(500) + short(808))])
    }

    @Test func readsWhatComesInPieces() {
        let sent = greeting + picture + fence + Data([2]) + Data([3, 0, 0, 0]) + long(3) + Data("cut".utf8)
        var whole = RFB()
        let expected = whole.take(sent)
        for size in [1, 2, 7, 64] {
            var rfb = RFB()
            var events: [RFB.Event] = []
            for from in stride(from: 0, to: sent.count, by: size) { events += rfb.take(sent.subdata(in: from..<min(sent.count, from + size))) }
            #expect(events == expected, "\(size) bytes at a time")
        }
    }

    @Test func showsThePixelsOfAMachineWithoutVideo() throws {
        var rfb = RFB()
        _ = rfb.take(greeting)
        let events = rfb.take(Data([0, 0]) + short(1) + short(1) + short(0) + short(1) + short(2) + long(0) + Data([1, 2, 3, 0, 4, 5, 6, 0]))
        guard case .pixels(let pixels, let place)? = events.first else { Issue.record("no pixels"); return }
        #expect(place == RFB.Place(x: 1, y: 0, width: 1, height: 2))
        var plain = PlainPicture()
        let before = plain.finished()
        #expect(before == nil)
        plain.resize(width: 2, height: 2)
        plain.draw(pixels, at: place)
        let drawn = plain.finished()
        let made = try #require(drawn)
        let again = plain.finished()
        #expect(again == nil)
        CVPixelBufferLockBaseAddress(made, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(made, .readOnly) }
        let base = try #require(CVPixelBufferGetBaseAddress(made))
        let second = base + CVPixelBufferGetBytesPerRow(made)
        #expect([4, 5, 6].map { base.load(fromByteOffset: $0, as: UInt8.self) } == [1, 2, 3])
        #expect([4, 5, 6].map { second.load(fromByteOffset: $0, as: UInt8.self) } == [4, 5, 6])
    }

    @Test func saysWhyThereIsNoScreen() {
        var rfb = RFB()
        #expect(rfb.take(Data("RFB 003.008\n".utf8) + Data([1, 2])).last == .refused("The screen wants a password."))
        var other = RFB()
        #expect(other.take(Data("RFB 003.008\n".utf8) + Data([0]) + long(4) + Data("full".utf8)).last == .refused("full"))
    }

    @Test func decodesPicturesOfSeveralSlices() async throws {
        let url = try #require(Bundle.module.url(forResource: "screen", withExtension: "h264", subdirectory: "Fixtures"))
        let stream = try Data(contentsOf: url)
        let marks = stream.indices.dropLast(5).filter { stream[$0..<$0 + 5] == Data([0, 0, 0, 1, 9]) }
        #expect(marks.count == 3)
        #expect(AnnexB.units(of: stream).filter(AnnexB.isSlice).count == 12)
        let video = ScreenVideo()
        for (index, mark) in marks.enumerated() {
            let picture = try await video.picture(from: Data(stream[mark..<(index + 1 < marks.count ? marks[index + 1] : stream.endIndex)]), isFresh: index == 0)
            let made = try #require(picture)
            #expect(CVPixelBufferGetWidth(made) == 64)
            CVPixelBufferLockBaseAddress(made, .readOnly)
            defer { CVPixelBufferUnlockBaseAddress(made, .readOnly) }
            let light = try #require(CVPixelBufferGetBaseAddressOfPlane(made, 0)).load(fromByteOffset: 32 * CVPixelBufferGetBytesPerRowOfPlane(made, 0) + 32, as: UInt8.self)
            // Red, green and blue, as light as each is.
            #expect(abs(Int(light) - [76, 150, 29][index]) < 24, "picture \(index) is \(light)")
        }
    }
}
