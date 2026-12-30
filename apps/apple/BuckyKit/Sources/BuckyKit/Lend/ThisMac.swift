#if os(macOS)
import AppKit
import Network
import Observation

/// What the owner lets their bots use of this Mac: its internet connection, for the websites that turn away whoever comes
/// from a data center. It is theirs to say once on each Mac, and holds for the account they said it with.
@MainActor @Observable public final class ThisMac {
    private struct Kept: Codable {
        var id = UUID().uuidString.lowercased()
        var account: String?
        var isLending = false
        var wasAsked = false
        /// The server may have it that this Mac lends something.
        var isKnown = false
        var use = LentUse()
    }

    /// Why the bots cannot use the connection for now: there is none, or it is a phone's.
    public enum Rest: Sendable { case offline, metered }

    private static let key = "this-mac"
    private static let betweenSaves = Duration.seconds(5)

    public let name: String
    public private(set) var rest: Rest? = .offline
    private var kept: Kept
    @ObservationIgnored private let shelf: UserDefaults
    @ObservationIgnored private let lender: Lender
    @ObservationIgnored private var link: ComputerLink?
    @ObservationIgnored private var isLinked = false
    @ObservationIgnored private var network = ""
    @ObservationIgnored private var monitor: NWPathMonitor?
    @ObservationIgnored private var sleep: [any NSObjectProtocol] = []
    @ObservationIgnored private var awake: (any NSObjectProtocol)?
    @ObservationIgnored private var saving: Task<Void, Never>?

    public convenience init(name: String) { self.init(name: name, shelf: .standard, lender: Lender()) }

    init(name: String, shelf: UserDefaults, lender: Lender) {
        (self.name, self.shelf, self.lender) = (name, shelf, lender)
        kept = shelf.data(forKey: Self.key).flatMap { try? JSONDecoder().decode(Kept.self, from: $0) } ?? Kept()
    }

    public var id: String { kept.id }
    public var isLending: Bool { kept.isLending }
    public var wasAsked: Bool { kept.wasAsked }

    /// What the connection was used for, or why it is not.
    public var line: String {
        if !isLending { return "Your bots can’t use it" }
        return switch rest {
        case .offline: "Waiting for this Mac to be online"
        case .metered: "Paused on a phone hotspot or a low data connection"
        case nil: kept.use.line() ?? "On · Not used today"
        }
    }

    /// The same in a few words, for a menu.
    public var shortLine: String {
        switch rest {
        case .offline: "This Mac is offline"
        case .metered: "Paused on a metered connection"
        case nil: "\(kept.use.size()) used today"
        }
    }

    /// The owner's own answer to whether their bots may use this Mac's connection.
    public func lend(_ on: Bool) {
        (kept.isLending, kept.wasAsked) = (on, true)
        if on { kept.isKnown = true }
        save()
        follow()
    }

    /// The app is signed in. What one account's owner lent is not lent to another account's bots.
    public func begin(client: Client, account: String) {
        if account != kept.account {
            kept = Kept(id: kept.id, account: account)
            save()
        }
        guard link == nil else { return }
        let used: @Sendable (String, Int) -> Void = { [weak self] host, bytes in Task { @MainActor in self?.used(bytes, of: host) } }
        link = ComputerLink(client: client, lender: lender, says: { [unowned self] in frame }, onKnown: { [weak self] in self?.known($0) }, onForgotten: { [weak self] in self?.forgotten() }, used: used)
        watchNetwork()
        watchSleep()
    }

    public func end() {
        monitor?.cancel()
        monitor = nil
        for observer in sleep { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        sleep = []
        link?.stop()
        link = nil
        (isLinked, rest, network) = (false, .offline, "")
        stayAwake()
    }

    private var frame: ComputerLink.Frame { ComputerLink.Frame(id: kept.id, name: name, lends: isLending ? ["network"] : [], ready: rest == nil) }

    /// Linked while it lends something, or while the server has to hear yet that it lends nothing more.
    private func follow() {
        let wanted = link != nil && (isLending || kept.isKnown)
        if wanted, isLinked { link?.say() } else if wanted { link?.start() } else { link?.stop() }
        isLinked = wanted
        stayAwake()
    }

    private func known(_ frame: ComputerLink.Frame) {
        guard frame.lends.isEmpty, !isLending else { return }
        kept.isKnown = false
        save()
        follow()
    }

    private func forgotten() {
        kept.isLending = false
        save()
        follow()
    }

    private func used(_ bytes: Int, of host: String) {
        kept.use.add(bytes, of: host)
        saving = saving ?? Task { [weak self] in
            try? await Task.sleep(for: Self.betweenSaves)
            self?.save()
        }
    }

    private func save() {
        saving = nil
        shelf.set(try? JSONEncoder().encode(kept), forKey: Self.key)
    }

    // MARK: This Mac's network and sleep

    private func watchNetwork() {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let rest: Rest? = path.status != .satisfied ? .offline : path.isExpensive || path.isConstrained ? .metered : nil
            let network = (path.availableInterfaces.prefix(1).map(\.name) + path.gateways.map { "\($0)" }).joined(separator: " ")
            MainActor.assumeIsolated { self?.moved(rest, to: network) }
        }
        monitor.start(queue: .main)
        self.monitor = monitor
    }

    private func moved(_ rest: Rest?, to network: String) {
        guard link != nil, rest != self.rest || network != self.network else { return }
        // What was dialled over another network, or before this one came back, leads nowhere.
        if rest != .offline, self.rest == .offline || network != self.network { isLinked = false }
        (self.rest, self.network) = (rest, network)
        follow()
    }

    private func watchSleep() {
        let center = NSWorkspace.shared.notificationCenter
        sleep = [
            center.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.link?.stop() } },
            center.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.isLinked = false
                    self?.follow()
                }
            },
        ]
    }

    /// Without a window macOS would let the app nap, and the server take this Mac for gone.
    private func stayAwake() {
        if isLinked, awake == nil {
            awake = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Your bots may use this Mac’s connection")
        } else if !isLinked, let awake {
            ProcessInfo.processInfo.endActivity(awake)
            self.awake = nil
        }
    }
}
#endif
