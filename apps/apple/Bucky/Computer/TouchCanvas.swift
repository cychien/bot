#if os(iOS)
import AVFoundation
import BuckyKit
import SwiftUI

/// The bot's screen under the owner's fingers: one finger is its mouse, two zoom in, and a keyboard types there.
struct ScreenCanvas: UIViewRepresentable {
    let screen: RemoteScreen
    /// The owner has the screen, not the bot.
    let isControlled: Bool
    @Binding var isTyping: Bool
    /// The room there is for the screen, which a keyboard does not make smaller.
    let onRoom: (CGSize) -> Void

    func makeUIView(context: Context) -> TouchCanvas { TouchCanvas(screen: screen) }

    func updateUIView(_ canvas: TouchCanvas, context: Context) {
        canvas.onRoom = onRoom
        canvas.onTyping = { if isTyping != $0 { isTyping = $0 } }
        canvas.isControlled = isControlled
        canvas.pixels = screen.pixels
        canvas.setTyping(isTyping && isControlled)
    }
}

final class TouchCanvas: UIView {
    var onRoom: (CGSize) -> Void = { _ in }
    var onTyping: (Bool) -> Void = { _ in }
    var isControlled = false {
        didSet {
            guard !isControlled else { return }
            drop()
        }
    }
    var pixels: CGSize = .zero { didSet { if pixels != oldValue { place.pixels = pixels; place.zoom = .whole; setNeedsLayout() } } }

    /// Between a press and its release, as a mouse has it.
    private static let click = Duration.milliseconds(60)

    private let screen: RemoteScreen
    private let shown = UIView()
    private let picture = AVSampleBufferDisplayLayer()
    private lazy var keys = ScreenKeys(screen: screen) { [weak self] in self?.onTyping($0) }
    private var place = ScreenPlace()

    private var touches: [UITouch] = []
    private var finger: ScreenFinger?
    private var holding: Task<Void, Never>?
    private var pinch: (CGPoint, CGPoint)?
    /// Where the owner last pressed, which a keyboard may not cover.
    private var pressedAt = CGPoint.zero
    private var covered = 0.0

    init(screen: RemoteScreen) {
        self.screen = screen
        super.init(frame: .zero)
        clipsToBounds = true
        isMultipleTouchEnabled = true
        picture.videoGravity = .resizeAspect
        picture.anchorPoint = .zero
        shown.isUserInteractionEnabled = false
        shown.isAccessibilityElement = true
        shown.accessibilityLabel = "The bot’s screen"
        shown.accessibilityTraits = [.allowsDirectInteraction]
        shown.layer.addSublayer(picture)
        addSubview(shown)
        addSubview(keys)
        if let last = screen.picture { picture.show(last) }
        screen.onPicture = { [weak picture] in picture?.show($0) }
        addGestureRecognizer(UIHoverGestureRecognizer(target: self, action: #selector(hovered)))
        let wheel = UIPanGestureRecognizer(target: self, action: #selector(turned))
        wheel.allowedScrollTypesMask = .all
        wheel.allowedTouchTypes = []
        addGestureRecognizer(wheel)
        NotificationCenter.default.addObserver(self, selector: #selector(keyboardMoved), name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func setTyping(_ isTyping: Bool) {
        if isTyping, !keys.isFirstResponder { keys.becomeFirstResponder() } else if !isTyping, keys.isFirstResponder { keys.resignFirstResponder() }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        shown.frame = bounds
        if place.box != bounds.size {
            place.box = bounds.size
            place.zoom = .whole
            onRoom(bounds.size)
        }
        lay()
    }

    private func lay(animated: Bool = false) {
        place.lift = min(covered, max(0, pressedAt.y - (bounds.height - covered) / 2))
        CATransaction.begin()
        CATransaction.setDisableActions(!animated)
        CATransaction.setAnimationDuration(0.25)
        let (fitted, zoom, corner) = (place.fitted, place.zoom.zoom, place.zoom.corner)
        picture.bounds = CGRect(origin: .zero, size: fitted.size)
        picture.position = CGPoint(x: corner.x + fitted.minX * zoom, y: corner.y + fitted.minY * zoom - place.lift)
        picture.setAffineTransform(CGAffineTransform(scaleX: zoom, y: zoom))
        // Where the screen does not fill the room, one sees where it ends.
        picture.borderWidth = fitted.height < bounds.height - 1 || fitted.width < bounds.width - 1 ? 1 / traitCollection.displayScale : 0
        picture.borderColor = UIColor(Color.inkFaint).resolvedColor(with: traitCollection).withAlphaComponent(0.4).cgColor
        CATransaction.commit()
        keys.lie(in: bounds, above: covered)
    }

    @objc private func keyboardMoved(_ note: Notification) {
        guard let window, let end = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue else { return }
        let hidden = max(0, convert(bounds, to: window).maxY - window.convert(end, from: window.screen.coordinateSpace).minY)
        covered = keys.isFirstResponder ? min(bounds.height, hidden + KeyBar.height) : 0
        lay(animated: true)
    }

    // Fingers.

    private func act(_ moves: [ScreenMove]) { if isControlled { screen.act(place.inPixels(moves)) } }

    private func drop() {
        holding?.cancel()
        if let finger { screen.act(place.inPixels(finger.left())) }
        finger = nil
    }

    override func touchesBegan(_ began: Set<UITouch>, with event: UIEvent?) {
        touches += began
        guard let first = touches.first else { return }
        let at = first.location(in: self)
        if first.type == .indirectPointer {
            pressedAt = CGPoint(x: at.x, y: at.y + place.lift)
            if isControlled { screen.hold(button(event), isDown: true, at: place.pixel(under: at)) }
            return
        }
        guard touches.count == 1 else {
            drop()
            pinch = touches.count == 2 ? (touches[0].location(in: self), touches[1].location(in: self)) : nil
            return
        }
        finger = ScreenFinger(at: at)
        holding = Task { [weak self] in
            try? await Task.sleep(for: ScreenFinger.toHold)
            guard !Task.isCancelled, let self, let moves = finger?.held(), !moves.isEmpty, isControlled else { return }
            UIImpactFeedbackGenerator(style: .medium, view: self).impactOccurred(at: at)
            act(moves)
        }
    }

    override func touchesMoved(_ moved: Set<UITouch>, with event: UIEvent?) {
        guard let first = touches.first else { return }
        if first.type == .indirectPointer { return act([.move(first.location(in: self))]) }
        if touches.count == 2, let was = pinch {
            let now = (touches[0].location(in: self), touches[1].location(in: self))
            let raised = { (point: CGPoint) in CGPoint(x: point.x, y: point.y + self.place.lift) }
            place.zoom = place.zoom.pinched(in: bounds.size, from: (raised(was.0), raised(was.1)), to: (raised(now.0), raised(now.1)))
            pinch = now
            lay()
        }
        guard touches.count == 1, let moves = finger?.moved(to: first.location(in: self)), !moves.isEmpty else { return }
        holding?.cancel()
        act(moves)
    }

    override func touchesEnded(_ ended: Set<UITouch>, with event: UIEvent?) {
        if let first = touches.first, first.type == .indirectPointer, ended.contains(first) {
            if isControlled { for button: UInt8 in [1, 4] { screen.hold(button, isDown: false, at: place.pixel(under: first.location(in: self))) } }
        } else if let finger {
            holding?.cancel()
            self.finger = nil
            let moves = finger.lifted()
            act(Array(moves.prefix(2)))
            if moves.count == 3, case .down(let at) = moves[1] {
                let release = place.inPixels(Array(moves.suffix(1)))
                pressedAt = CGPoint(x: at.x, y: at.y + place.lift)
                if covered > 0 { lay(animated: true) }
                Task { [screen, isControlled] in
                    try? await Task.sleep(for: Self.click)
                    if isControlled { screen.act(release) }
                }
            }
        }
        touches.removeAll(where: ended.contains)
        if touches.count < 2 { pinch = nil }
    }

    override func touchesCancelled(_ cancelled: Set<UITouch>, with event: UIEvent?) {
        drop()
        pinch = nil
        touches.removeAll(where: cancelled.contains)
    }

    // A mouse or a trackpad.

    private func button(_ event: UIEvent?) -> UInt8 { event?.buttonMask.contains(.secondary) == true ? 4 : 1 }

    @objc private func hovered(_ hover: UIHoverGestureRecognizer) { if hover.state == .changed { act([.move(hover.location(in: self))]) } }

    @objc private func turned(_ wheel: UIPanGestureRecognizer) {
        act([.wheel(at: wheel.location(in: self), by: -wheel.translation(in: self).y)])
        wheel.setTranslation(.zero, in: self)
    }
}
#endif
