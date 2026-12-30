import CoreVideo
import Foundation
import Observation

/// The owner's look at a bot's screen, opened again when it drops (the web's screenLink.ts). What the owner does there
/// goes the other way.
@MainActor @Observable public final class RemoteScreen {
    public enum State: Hashable, Sendable {
        case opening
        /// The machine gets its desktop, once.
        case installing
        case live
        /// Nobody used it for a while.
        case paused
        case failed(String)
    }

    public private(set) var state = State.opening
    /// The site that a page there waits for the owner's own computer to open, if one does.
    public private(set) var waitsFor: String?
    /// Its size in its own pixels.
    public private(set) var pixels = CGSize.zero
    /// The last picture, and who draws the next ones.
    @ObservationIgnored public private(set) var picture: CVPixelBuffer?
    @ObservationIgnored public var onPicture: ((CVPixelBuffer) -> Void)?

    /// Waits before a dropped look is opened again. After the last one the owner decides, since each may wake the machine.
    private static let again: [Duration] = [.milliseconds(500), .seconds(2), .seconds(5)]
    /// A look that held this long was no failed try.
    private static let held = Duration.seconds(30)
    private static let lost = "The connection to the screen was lost."
    /// How the machine closes a look (services/chat/src/wire.ts).
    private static let (normal, failed, idle) = (1000, 4000, "idle")
    private static let largestMessage = 64 * 1024 * 1024
    /// How much of the page one notch of a wheel scrolls in Chrome, in the screen's pixels.
    private static let notch = 120.0

    private let client: Client
    private let bot: String
    @ObservationIgnored private var look: Task<Void, Never>?
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var size: ScreenSize?
    /// Whether this device could show the pictures so far. Without, the machine sends plain pixels.
    @ObservationIgnored private var decodes = true
    @ObservationIgnored private var buttons: UInt8 = 0
    @ObservationIgnored private var turned = 0.0
    @ObservationIgnored private var isDrawn = false
    @ObservationIgnored private var isAway = false
    @ObservationIgnored private var hasMissed = false

    public init(bot: String, client: Client) { (self.bot, self.client) = (bot, client) }

    /// Opens it, from the beginning where it is open already.
    public func start() {
        stop()
        hasMissed = false
        look = Task { [weak self] in
            var tries = 0
            var wait = Duration.zero
            while !Task.isCancelled {
                guard let self else { return }
                (state, waitsFor) = (.opening, nil)
                try? await Task.sleep(for: wait)
                guard !Task.isCancelled else { return }
                let began = ContinuousClock.now
                let end = await watch()
                guard !Task.isCancelled else { return }
                if let end {
                    state = end
                    look = nil
                    return
                }
                if state == .live, .now - began >= Self.held { tries = 0 }
                guard tries < Self.again.count else {
                    state = .failed(Self.lost)
                    look = nil
                    return
                }
                wait = Self.again[tries]
                tries += 1
            }
        }
    }

    /// The machine waits for nobody once it hears that the owner left.
    public func stop() {
        look?.cancel()
        look = nil
        socket?.cancel(with: .normalClosure, reason: Data("left".utf8))
        socket = nil
    }

    /// The app is out of view, where no device decodes video: what comes now is passed over.
    public func leave() { isAway = true }

    /// It is back, and what it missed or let go of opens anew.
    public func comeBack() {
        isAway = false
        switch state {
        case .paused, .failed: break
        case .opening, .installing, .live: if look == nil || hasMissed { start() }
        }
    }

    /// The size that the machine's screen should have.
    public func fit(_ size: ScreenSize) {
        guard size != self.size else { return }
        self.size = size
        tell()
    }

    // What the owner does.

    public func press(_ sym: UInt32, isDown: Bool) { send(RFB.key(sym, isDown: isDown)) }

    public func press(_ sym: UInt32) {
        press(sym, isDown: true)
        press(sym, isDown: false)
    }

    /// Types it, as keys where there are some for it.
    public func type(_ text: String) {
        switch Typing(text) {
        case .keys(let keys): for key in keys { press(key) }
        case .text(let text): send(TextFrame(text: text))
        }
    }

    /// Does what a finger or a mouse did, at places in the screen's own pixels.
    public func act(_ moves: [ScreenMove]) {
        for move in moves {
            switch move {
            case .move(let at): point(at)
            case .down(let at): hold(1, isDown: true, at: at)
            case .up(let at): hold(1, isDown: false, at: at)
            case .wheel(let at, let by): turn(by, at: at)
            }
        }
    }

    /// 1 is the first button of a mouse, 4 the second.
    public func hold(_ button: UInt8, isDown: Bool, at place: CGPoint) {
        buttons = isDown ? buttons | button : buttons & ~button
        point(place)
    }

    private func turn(_ by: Double, at place: CGPoint) {
        turned += by / Self.notch
        let button: UInt8 = turned < 0 ? 8 : 16
        while abs(turned) >= 1 {
            hold(button, isDown: true, at: place)
            hold(button, isDown: false, at: place)
            turned -= turned < 0 ? -1 : 1
        }
    }

    private func point(_ at: CGPoint) {
        let (x, y) = (min(max(0, at.x), pixels.width - 1), min(max(0, at.y), pixels.height - 1))
        send(RFB.pointer(x: Int(max(0, x)), y: Int(max(0, y)), buttons: buttons))
    }

    // The connection.

    private struct Device: Encodable { var width, height, scale: Int; var video: Bool }
    private struct TextFrame: Encodable { var text: String }
    private struct Said: Decodable { var installing, ready: Bool?; var waits: String? }

    private func tell() {
        if let size { send(Device(width: size.width, height: size.height, scale: size.scale, video: decodes)) }
    }

    private func send(_ frame: some Encodable) {
        guard let data = try? JSONEncoder().encode(frame) else { return }
        socket?.send(.string(String(decoding: data, as: UTF8.self))) { _ in }
    }

    private func send(_ bytes: Data) {
        guard state == .live else { return }
        socket?.send(.data(bytes)) { _ in }
    }

    /// One look from its ticket to its end. Nil when it dropped, and another may do better.
    private func watch() async -> State? {
        let ticket: String
        do { ticket = try await client.openScreen(of: bot) } catch let error as APIError where error.status != 0 { return .failed(error.message) } catch { return nil }
        guard !Task.isCancelled else { return nil }
        let socket = client.socket("/v1/client/screen/\(ticket)")
        socket.maximumMessageSize = Self.largestMessage
        self.socket = socket
        (buttons, turned, isDrawn) = (0, 0, false)
        socket.resume()
        tell()
        defer { if self.socket === socket { self.socket = nil } }
        let video = ScreenVideo()
        defer { video.end() }
        var rfb = RFB()
        var plain = PlainPicture()
        do {
            while true {
                switch try await socket.receive() {
                case .string(let text): hear(text)
                case .data(let data):
                    for event in rfb.take(data) {
                        guard !Task.isCancelled else { return nil }
                        switch event {
                        case .send(let answer):
                            if let picture = plain.finished() { show(picture) }
                            try await socket.send(.data(answer))
                        case .size(let width, let height):
                            pixels = CGSize(width: width, height: height)
                            plain.resize(width: width, height: height)
                        case .video where isAway: hasMissed = true
                        case .video(let bytes, let isFresh): if let picture = try await video.picture(from: bytes, isFresh: isFresh) { show(picture) }
                        case .pixels(let bytes, let place): plain.draw(bytes, at: place)
                        case .refused(let why): return .failed(why)
                        }
                    }
                @unknown default: break
                }
            }
        } catch is ScreenVideo.Failure {
            // Being away ends every decoder. One that shows nothing even from the start is no use here.
            if isDrawn { return nil }
            decodes = false
            return nil
        } catch {
            let (code, reason) = (socket.closeCode.rawValue, socket.closeReason.map { String(decoding: $0, as: UTF8.self) } ?? "")
            if code == Self.normal, reason == Self.idle { return .paused }
            return code == Self.failed ? .failed(reason) : nil
        }
    }

    private func show(_ picture: CVPixelBuffer) {
        self.picture = picture
        isDrawn = true
        if state != .live { state = .live }
        onPicture?(picture)
    }

    private func hear(_ text: String) {
        guard let said = try? JSONDecoder().decode(Said.self, from: Data(text.utf8)) else { return }
        if said.installing == true { state = .installing }
        if said.installing == nil, said.ready == nil { waitsFor = said.waits }
    }
}
