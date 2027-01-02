import BuckyKit
import SwiftUI

/// Moves one stone, and acts out what its bot does: services/chat/web/src/ui/stoneActor.ts and livelyStone.ts.
@Observable final class StoneActor {
    enum Mood { case glad, wide }

    /// How far its eyes turn, in the stone's units.
    static let reach = CGPoint(x: 5, y: 3.6)

    private(set) var move = StoneMove.nod
    private(set) var plays = 0
    private(set) var gaze = CGPoint.zero
    private(set) var mood: Mood?
    private(set) var isBlinking = false
    private(set) var isWinking = false
    private(set) var isPressed = false
    private(set) var isPetted = false
    private(set) var glints = 0

    @ObservationIgnored var weight = 1.0
    @ObservationIgnored var isAway = false
    @ObservationIgnored var onLanding: (Double) -> Void = { _ in }

    @ObservationIgnored private var life = StoneView.Life.still
    @ObservationIgnored private var isLively = false
    @ObservationIgnored private var isCalm = false
    @ObservationIgnored private var isOn = false
    @ObservationIgnored private var timers: [Timer: Task<Void, Never>] = [:]
    /// Something it watches, from its middle in points.
    @ObservationIgnored private var target: CGVector?
    @ObservationIgnored private var isNoticed = false
    @ObservationIgnored private var pokes = 0
    @ObservationIgnored private var trickEnds = Date.distantPast
    @ObservationIgnored private var lastAct = -1

    private enum Timer { case life, gaze, mood, landing, blink, again, wink, play, combo, target }

    func start(_ life: StoneView.Life, isLively: Bool, isCalm: Bool) {
        stop()
        (self.life, self.isLively, self.isCalm, isOn) = (life, isLively, isCalm, !isCalm)
        guard isOn else { return }
        rest()
        look()
        if life == .asking { ask() }
        guard isLively else { return }
        keepBlinking()
        keepPlaying()
    }

    func stop() {
        timers.values.forEach { $0.cancel() }
        timers = [:]
        Blinker.shared.remove(self)
        (isOn, target, isNoticed, pokes) = (false, nil, false, 0)
        (gaze, mood, isBlinking, isWinking, isPressed, isPetted) = (.zero, nil, false, false, false, false)
    }

    /// What its bot does from now on. A change is acted out; what it did when the stone first showed is not.
    func become(_ life: StoneView.Life) {
        let last = self.life
        self.life = life
        guard isOn else { return }
        cancel(.life)
        rest()
        switch (last, life) {
        case (.making, .awake), (.making, .working), (.making, .asking): cheer([8, 3])
        case (_, .working): perk()
        case (_, .asking): ask()
        case (.working, .awake): after(.life, 0.45) { $0.mood == nil ? $0.hop([6]) : () }
        default: break
        }
        look()
    }

    /// It has something new for the owner.
    func cheer(_ heights: [Double] = [9, 4]) {
        guard isOn else { return }
        hop(heights)
        feel(.glad, for: 1.2)
    }

    /// Greets the look that was just drawn.
    func greet() {
        guard isOn else { return }
        play(.settle)
        after(.again, 0.08) { $0.glints += 1 }
        feel(.glad, for: 0.7)
    }

    /// Looks at the words of its row.
    func notice(_ isOver: Bool) {
        guard isOn, isOver != isNoticed else { return }
        isNoticed = isOver
        look()
    }

    // MARK: The owner

    func watch(_ target: CGVector?, for seconds: Double = 1.6) {
        guard isOn, life != .making, target != nil || self.target != nil else { return }
        self.target = target
        look()
        guard target != nil else { return cancel(.target) }
        after(.target, seconds) { $0.watch(nil) }
    }

    func pet(_ isOver: Bool) {
        guard isOn, life != .making, isOver != isPetted else { return }
        isPetted = isOver
        guard isOver, !isInTrick else { return }
        play(.wiggle)
        glints += 1
    }

    /// Gives way under a finger.
    func press() {
        guard isOn, life != .making else { return }
        pokes += 1
        after(.combo, 1.8) { $0.pokes = 0 }
        guard !isInTrick else { return }
        isPressed = true
        Touch.press()
    }

    /// Springs back. The more it is poked in a row, the more it makes of it.
    func release(isPoke: Bool) {
        guard isPressed else { return }
        isPressed = false
        guard isPoke else { return }
        feel(.glad, for: 1.1)
        if pokes >= 4 {
            pokes = 0
            glints += 1
            play(.flip(clockwise: .random(), weight: weight), isTouched: true)
        } else { hop([[9], [11, 4], [13, 6, 3]][max(pokes, 1) - 1], isTouched: true) }
        trickEnds = .now + move.ms / 1000
    }

    private var isInTrick: Bool { trickEnds > .now }

    // MARK: Moves

    private func after(_ timer: Timer, _ seconds: Double, _ act: @escaping (StoneActor) -> Void) {
        timers[timer]?.cancel()
        timers[timer] = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, let self else { return }
            act(self)
        }
    }

    private func cancel(_ timer: Timer) { timers.removeValue(forKey: timer)?.cancel() }

    private func play(_ move: StoneMove, isTouched: Bool = false) {
        self.move = move
        plays += 1
        cancel(.landing)
        land(move.landings[...], since: 0, isTouched)
    }

    private func hop(_ heights: [Double], isTouched: Bool = false) {
        if heights[0] > 7 { glints += 1 }
        play(.hops(heights, weight: weight), isTouched: isTouched)
    }

    private func land(_ landings: ArraySlice<StoneMove.Landing>, since now: Double, _ isTouched: Bool) {
        guard let landing = landings.first else { return }
        after(.landing, (landing.at - now) / 1000) {
            $0.onLanding(landing.force)
            if isTouched { Touch.land(landing.force) }
            $0.land(landings.dropFirst(), since: landing.at, isTouched)
        }
    }

    private func feel(_ mood: Mood, for seconds: Double) {
        self.mood = mood
        after(.mood, seconds) { $0.mood = nil }
    }

    fileprivate func blink() {
        isBlinking = true
        after(.blink, 0.12) { actor in
            actor.isBlinking = false
            if actor.isLively { actor.keepBlinking() }
        }
    }

    private func wink() {
        isWinking = true
        after(.wink, 0.5) { $0.isWinking = false }
    }

    // MARK: What it does by itself

    /// A ready bot of a list blinks when its turn comes; one that is looked at more closely has its own clock.
    private func rest() {
        if !isLively, life != .making, life != .still { Blinker.shared.add(self) } else { Blinker.shared.remove(self) }
    }

    /// Looks where it has reason to.
    private func look() {
        cancel(.gaze)
        if let target {
            let far = max(1, hypot(target.dx, target.dy))
            let pull = min(1, far / 120)
            gaze = CGPoint(x: target.dx / far * Self.reach.x * pull, y: target.dy / far * Self.reach.y * pull)
        } else if isNoticed {
            gaze = CGPoint(x: 3.4, y: 0)
        } else if life == .working {
            after(.gaze, 0.5) { $0.read() }
        } else if gaze != .zero { gaze = .zero }
    }

    /// Goes over its work line by line, and looks up now and then to think.
    private func read() {
        let y = Double.random(in: 1.6...Self.reach.y)
        glance([-1, -0.35, 0.35, 1].map { CGPoint(x: $0 * Self.reach.x * 0.9, y: y) }[...], hold: 0.23...0.43) { actor in
            if Double.random(in: 0..<1) < 0.6 { return actor.read() }
            actor.gaze = CGPoint(x: .random(in: -3...3), y: -Self.reach.y)
            if !actor.isLively { actor.blink() }
            actor.after(.gaze, .random(in: 1.1...2)) { $0.read() }
        }
    }

    private func glance(_ places: ArraySlice<CGPoint>, hold: ClosedRange<Double>, then: @escaping (StoneActor) -> Void) {
        guard let next = places.first else { return then(self) }
        gaze = next
        after(.gaze, .random(in: hold)) { $0.glance(places.dropFirst(), hold: hold, then: then) }
    }

    /// Takes notice of new work.
    private func perk() {
        play(.nod)
        feel(.wide, for: 0.42)
    }

    /// Waits for the owner's answer with its head to one side, and again each time a while has gone by.
    private func ask() {
        if !isAway {
            play(.tilt(Bool.random() ? -9 : 9, ms: 1700))
            feel(.wide, for: 1.4)
        }
        after(.life, .random(in: 16...26)) { $0.ask() }
    }

    private func keepBlinking() {
        after(.blink, .random(in: 2.2...4.8)) { actor in
            if actor.isAway || actor.life == .making || actor.mood != nil || actor.isPetted { actor.keepBlinking() } else { actor.blink() }
        }
    }

    private var isIdle: Bool { !isAway && !isPetted && !isPressed && mood == nil && target == nil && (life == .awake || life == .asking) }

    /// Plays when left alone.
    private func keepPlaying() {
        after(.play, .random(in: 7...13)) { actor in
            if actor.isIdle {
                actor.lastAct = (0..<8).filter { $0 != actor.lastAct }.randomElement()!
                actor.act(actor.lastAct)
            }
            actor.keepPlaying()
        }
    }

    private func act(_ number: Int) {
        switch number {
        case 0:
            play(.tilt(Bool.random() ? -8 : 8))
            feel(.wide, for: 1.3)
        case 1: glance([CGPoint(x: -Self.reach.x, y: -0.4), CGPoint(x: Self.reach.x, y: -0.4)], hold: 0.62...0.62) { $0.look() }
        case 2: glance([CGPoint(x: 2.6, y: -Self.reach.y)], hold: 1.3...1.3) { $0.look() }
        case 3:
            play(.tilt(5, ms: 760))
            wink()
        case 4:
            play(.wiggle)
            feel(.glad, for: 0.9)
        case 5: hop([6])
        case 6: play(.nod)
        default: glints += 1
        }
    }
}

/// What a finger feels of a stone. A Mac stays still.
private enum Touch {
    #if os(iOS)
    private static let soft = UIImpactFeedbackGenerator(style: .soft)
    #endif

    static func press() {
        #if os(iOS)
        soft.impactOccurred(intensity: 0.5)
        soft.prepare()
        #endif
    }

    static func land(_ force: Double) {
        #if os(iOS)
        soft.impactOccurred(intensity: 0.35 + force * 0.65)
        #endif
    }
}

/// One stone on the screen blinks at a time, so a long list of bots stays calm.
private final class Blinker {
    static let shared = Blinker()

    private var awake: [ObjectIdentifier: StoneActor] = [:]
    private var loop: Task<Void, Never>?

    func add(_ stone: StoneActor) {
        awake[ObjectIdentifier(stone)] = stone
        loop = loop ?? Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(.random(in: 4...9)))
                guard !Task.isCancelled, let self else { return }
                if let stone = awake.values.randomElement(), !stone.isAway { stone.blink() }
            }
        }
    }

    func remove(_ stone: StoneActor) {
        awake[ObjectIdentifier(stone)] = nil
        guard awake.isEmpty else { return }
        loop?.cancel()
        loop = nil
    }
}
