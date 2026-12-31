import BuckyKit
import SwiftUI

/// The app as one signed-in device: its connection, what it sent, and what it has on screen.
@Observable final class AppModel {
    enum Phase { case signedOut, signedIn }

    /// The one that runs, for what the system calls without a view: a share, a notification, an intent.
    private(set) static weak var current: AppModel?

    let site: Site
    #if os(macOS)
    let store = Store(hasTabs: true)
    #else
    let store = Store()
    #endif
    let route = Route()
    let presence = Presence()
    let notices = Notices()
    #if os(macOS)
    let mac = ThisMac(name: Host.current().localizedName ?? "Mac")
    let loginItem = LoginItem()
    #endif
    private(set) var client: Client
    private(set) var files: Files
    private(set) var pictures: Pictures
    private(set) var account: Account
    private(set) var phase: Phase
    private(set) var connection = Connection.State.connecting
    /// What went wrong with something the owner just did, to say once.
    var problem: String?
    private var lost: Set<String> = []
    @ObservationIgnored private var losing: [String: Task<Void, Never>] = [:]

    @ObservationIgnored private let vault: Vault
    @ObservationIgnored private var link: Connection?
    @ObservationIgnored private let shelf: Shelf
    @ObservationIgnored private var faces: Faces
    @ObservationIgnored private var drawing: Task<Void, Never>?
    @ObservationIgnored private var drafts: [String: Draft] = [:]
    @ObservationIgnored private var settings: [String: BotSettings] = [:]
    @ObservationIgnored private var making: [String: CheckedContinuation<Result<Bot, APIError>, Never>] = [:]
    /// The stops sent from here: what they take back returns to the draft.
    @ObservationIgnored private var stops: Set<String> = []
    @ObservationIgnored private var saving: Task<Void, Never>?
    @ObservationIgnored private var told: Focus?
    /// The terminals that show here: those this device opened or took over. One that dials takes it from the others.
    private var terminals = Set(UserDefaults.standard.stringArray(forKey: AppModel.terminalsKey) ?? []) { didSet { UserDefaults.standard.set(Array(terminals), forKey: Self.terminalsKey) } }
    private static let terminalsKey = "terminals"
    @ObservationIgnored private var leaving: Task<Void, Never>?

    init(environment: [String: String] = ProcessInfo.processInfo.environment) {
        var site = Site.production
        var token: String?
        #if DEBUG
        if let origin = environment["BUCKY_ORIGIN"] { site = Site(origin: origin) }
        token = environment["BUCKY_SESSION"]
        #endif
        self.site = site
        vault = Vault(site: site)
        #if DEBUG && os(iOS)
        // For the share extension, which has no environment.
        if let token { vault.keep(token) }
        #endif
        token = token ?? vault.token
        let client = Client(site: site, token: token)
        let files = Files(client: client)
        self.client = client
        self.files = files
        let pictures = Pictures(files: files)
        self.pictures = pictures
        account = Account(client: client)
        Shelf.site = site
        let shelf = Shelf(site: site)
        self.shelf = shelf
        faces = Faces(shelf: shelf, pictures: pictures)
        phase = token == nil ? .signedOut : .signedIn
        #if DEBUG
        if environment["BUCKY_FRESH"] != nil { clearShelf() }
        #endif
        Self.current = self
        notices.app = self
        if phase == .signedIn { connect() }
        #if DEBUG
        if let notice = environment["BUCKY_NOTICE"] { notices.rehearse(notice) }
        #endif
    }

    var isOnline: Bool { connection == .open }

    // MARK: Signing in

    func signIn(with answer: (code: String, verifier: String)) async throws {
        let token = try await client.session(code: answer.code, verifier: answer.verifier, device: Device.name)
        vault.keep(token)
        use(Client(site: site, token: token))
        phase = .signedIn
        connect()
    }

    func signOut() async {
        try? await client.signOut()
        signedOut()
    }

    private func signedOut() {
        link?.stop()
        link = nil
        #if os(macOS)
        mac.end()
        #endif
        saving?.cancel()
        vault.forget()
        store.forget()
        drafts = [:]
        settings = [:]
        terminals = []
        clearShelf()
        notices.forget()
        Account.forget()
        files.clear()
        route.reset()
        use(Client(site: site, token: nil))
        phase = .signedOut
    }

    private func use(_ client: Client) {
        self.client = client
        files = Files(client: client)
        pictures = Pictures(files: files)
        account = Account(client: client)
        faces = Faces(shelf: shelf, pictures: pictures)
    }

    private func clearShelf() {
        shelf.clear()
        Faces.forget()
    }

    // MARK: The connection

    private func connect() {
        if let saved = shelf.read() { store.restore(saved) }
        let store = store
        link = Connection(client: client, cursor: { Connection.Cursor(seq: store.seq, account: store.account) }, onState: { [weak self] in self?.connected($0) }, onFrame: { [weak self] in self?.take($0) })
        link?.start()
    }

    private func connected(_ state: Connection.State) {
        connection = state
        switch state {
        case .signedOut: signedOut()
        case .open:
            told = nil
            // Any of these may have arrived already: the server takes each client id once.
            for pending in store.unconfirmed { link?.send(pending.frame) }
            tellFocus()
            if account.isSetUp != true { Task { await account.loadLogins() } }
            Task { await notices.refresh() }
        case .connecting, .offline: break
        }
    }

    private func take(_ frame: ServerFrame) {
        store.apply(frame)
        #if os(macOS)
        if let account = store.account { mac.begin(client: client, account: account) }
        #endif
        watchReach()
        switch frame {
        case .made(let clientId, let bot): making.removeValue(forKey: clientId)?.resume(returning: .success(bot))
        case .refused(let clientId, let reason):
            if let clientId, let waits = making.removeValue(forKey: clientId) { waits.resume(returning: .failure(APIError(reason))) } else if clientId.map({ id in !store.isPending(id) }) ?? true { problem = reason }
        case .event(_, .unsent(let message, let by)):
            if let by, stops.contains(by) { draft(for: message.tab).putBack(message) }
        case .view(_, _, let ticket, let reason):
            if let ticket { hold(ticket) } else if let reason { problem = reason }
            return
        case .event(_, .botGone(let bot)):
            ChatDonations.forget(bot)
            shelf.dropFace(of: bot)
        case .event, .snapshot, .ready, .sent: break
        default: return
        }
        scheduleSave()
        tellFocus()
        notices.clearSeen()
        notices.count(store.needs.count)
        keepFaces()
    }

    @discardableResult func send(_ frame: ClientFrame) -> Bool { link?.send(frame) ?? false }

    private func keepFaces() {
        guard drawing == nil else { return }
        drawing = Task(priority: .utility) {
            await faces.keep(store.bots)
            drawing = nil
        }
    }

    /// A bot's link that is back within a moment was never missed.
    private func watchReach() {
        for bot in store.bots {
            let isOut = !bot.online && bot.state == .ready && !bot.isHeld
            if !isOut {
                losing.removeValue(forKey: bot.id)?.cancel()
                if lost.contains(bot.id) { lost.remove(bot.id) }
            } else if losing[bot.id] == nil {
                losing[bot.id] = Task { [weak self] in
                    try? await Task.sleep(for: TurnProgress.lostAfter)
                    if !Task.isCancelled { self?.lost.insert(bot.id) }
                }
            }
        }
    }

    /// The app came to the front, or left it. Its socket stays a while after, for whoever only looks something up elsewhere.
    func moved(to phase: ScenePhase) {
        guard self.phase == .signedIn else { return }
        presence.isInFront = phase == .active
        tellFocus()
        switch phase {
        case .active:
            leaving?.cancel()
            leaving = nil
            if let link { link.isRunning ? link.check() : link.start() }
            notices.clearSeen()
            Task { await notices.refresh() }
            #if os(macOS)
            loginItem.look()
            #endif
        case .background:
            save()
            #if os(iOS)
            leave()
            #endif
        default: break
        }
    }

    #if os(iOS)
    private func leave() {
        var task = UIBackgroundTaskIdentifier.invalid
        let end: @MainActor @Sendable () -> Void = { [weak self] in
            self?.leaving?.cancel()
            self?.leaving = nil
            self?.link?.stop()
            UIApplication.shared.endBackgroundTask(task)
            task = .invalid
        }
        task = UIApplication.shared.beginBackgroundTask(expirationHandler: end)
        leaving = Task {
            try? await Task.sleep(for: .seconds(20))
            if !Task.isCancelled { end() } else if task != .invalid { UIApplication.shared.endBackgroundTask(task) }
        }
    }
    #endif

    // MARK: Talking

    func draft(for session: String) -> Draft {
        if let draft = drafts[session] { return draft }
        let draft = Draft(session: session)
        drafts[session] = draft
        return draft
    }

    /// A bot's settings, the same wherever they show.
    func settings(of bot: String) -> BotSettings {
        if let known = settings[bot] { return known }
        let new = BotSettings(bot: bot, client: client)
        settings[bot] = new
        return new
    }

    /// Puts files into a draft and starts to upload them, or says what went wrong.
    func attach(_ files: [URL], lostSome: Bool = false, to draft: Draft, of bot: String) -> String? {
        guard isOnline else { return "You’re offline. Attach files once you’re back." }
        let added = files.map { DraftFile($0) }
        if let problem = Client.problem(with: (draft.files + added).map { ($0.name, $0.size) }) { return problem }
        draft.files += added
        for file in added { file.start(to: bot, with: client) }
        return lostSome ? "Some of these could not be read." : nil
    }

    func say(_ text: String, attachments: [Attachment] = [], mentions: [Mention] = [], position: SharedPosition? = nil, in session: Session) {
        let pending = Pending(bot: session.bot, tab: session.id, text: text, attachments: attachments, mentions: mentions, position: position)
        store.add(pending)
        send(pending.frame)
        scheduleSave()
        if let bot = store.bot(session.bot) { ChatDonations.wrote(to: bot, face: shelf.face(of: bot.id)) }
    }

    /// Says something for the owner while the app may be closed. Whether the server has it; if not, it goes once the app
    /// is open.
    func deliver(_ text: String, to bot: String, in session: String) async -> Bool {
        guard phase == .signedIn, let link else { return false }
        let pending = Pending(bot: bot, tab: session, text: text)
        store.add(pending)
        link.isRunning ? link.check() : link.start()
        send(pending.frame)
        let end = ContinuousClock.now + Self.toDeliver
        while store.isPending(pending.clientId), .now < end { try? await Task.sleep(for: .milliseconds(120)) }
        save()
        #if os(iOS)
        if UIApplication.shared.applicationState == .background { link.stop() }
        #endif
        return !store.isPending(pending.clientId)
    }

    /// The system gives an app some 30 seconds for what the owner did in a notice.
    private static let toDeliver = Duration.seconds(20)

    func resend(_ pending: Pending) {
        var again = pending
        again.failed = nil
        store.add(again)
        send(again.frame)
    }

    /// Whether the session can move between the chat and its agent's own terminal now.
    func canSwitchTerminal(_ session: Session, of bot: Bot) -> Bool {
        isOnline && bot.state == .ready && session.view != .returning && (session.view == .terminal || !store.conversation(session).standing.isBusy)
    }

    func openTerminal(of session: Session) {
        let size = TerminalCanvas.size(filling: route.room)
        send(.view(bot: session.bot, session: session.id, terminal: true, columns: size.cols, rows: size.rows))
    }

    func closeTerminal(of session: Session) { send(.view(bot: session.bot, session: session.id, terminal: false, columns: RemoteTerminal.Size.columns.lowerBound, rows: RemoteTerminal.Size.rows.lowerBound)) }

    func holds(_ ticket: String) -> Bool { terminals.contains(ticket) }
    func hold(_ ticket: String) { terminals.insert(ticket) }
    func letGo(of ticket: String) { terminals.remove(ticket) }

    func stop(_ session: Session) {
        let clientId = UUID().uuidString.lowercased()
        stops.insert(clientId)
        send(.stop(bot: session.bot, session: session.id, clientId: clientId))
    }

    /// Shown at once; the bot's own model moves with it where the session runs on the bot's harness.
    func use(_ model: String, effort: String?, harness: String, in session: Session, of bot: Bot) {
        guard send(.model(bot: bot.id, session: session.id, model: model, effort: effort, harness: harness)) else { return }
        var session = store.sessions[session.id] ?? session
        (session.model, session.effort, session.harness) = (model, effort, harness)
        store.take(session)
        guard harness == bot.harness else { return }
        var bot = bot
        bot.model = model
        bot.efforts = (bot.efforts ?? [:]).merging([model: effort ?? ""]) { $1 }.filter { !$0.value.isEmpty }
        store.take(bot)
    }

    /// Puts words in the bot's chat for the owner to send, and leads there.
    func suggest(_ words: String, to bot: Bot) {
        route.settings = []
        if route.bot != bot.id { open(bot.id) }
        guard let session = route.session else { return }
        draft(for: session).say(words)
    }

    func newSession(with bot: Bot) {
        let session = store.addSession(of: bot)
        send(.openSession(bot: bot.id, id: session.id))
        open(bot.id, session: session.id)
    }

    #if os(macOS)
    /// The last tab gives way to a new session, so that a bot always has one to write in.
    func closeTab(_ session: Session) {
        guard let bot = store.bot(session.bot), canCloseTab(session) else { return }
        let next = store.closeTab(session)
        send(.leaveSession(bot: bot.id, id: session.id))
        guard route.session == session.id else { return }
        if let next { open(bot.id, session: next.id) } else { newSession(with: bot) }
    }

    #if os(macOS)
    /// The tab that is open in front of its owner, where others would stay beside it.
    var tabInFront: Session? {
        guard route.isInFront, route.settings.isEmpty, let bot = openBot, store.tabs(of: bot.id).count > 1 else { return nil }
        return route.session.flatMap { store.sessions[$0] }.flatMap { canCloseTab($0) ? $0 : nil }
    }
    #endif

    func canCloseTab(_ session: Session) -> Bool {
        store.tabs(of: session.bot).count > 1 || (store.isInHistory(session) && store.bot(session.bot)?.state == .ready)
    }

    func openTab(beside session: Session, by step: Int) {
        let tabs = store.tabs(of: session.bot)
        guard let at = tabs.firstIndex(where: { $0.id == session.id }), tabs.count > 1 else { return }
        open(session.bot, session: tabs[(at + step + tabs.count) % tabs.count].id)
    }
    #endif

    /// `seed` is what its stone grows from, so the bot keeps the face it was made with.
    func make(seed clientId: String, name: String, job: String, specialty: String, harness: Harness, provider: String?, avatar: String?) async throws -> Bot {
        return try await withCheckedContinuation { waits in
            making[clientId] = waits
            if !send(.make(clientId: clientId, name: name, job: job, specialty: specialty, harness: harness.rawValue, provider: provider, avatar: avatar)) {
                making.removeValue(forKey: clientId)?.resume(returning: .failure(APIError("You’re offline, so the bot was not created.")))
            }
        }.get()
    }

    func older(than conversation: Conversation, onArrival: () -> Void = {}) async throws {
        let page = try await client.messages(bot: conversation.bot, session: conversation.id, before: conversation.messages.first?.id)
        onArrival()
        store.addOlder(page, to: conversation.id, of: conversation.bot, complete: page.count < Client.page)
    }

    func arrangeBots(from: IndexSet, to: Int) {
        var ids = store.bots.map(\.id)
        ids.move(fromOffsets: from, toOffset: to)
        store.arrange(ids)
        send(.order(ids))
    }

    /// Whether a bot's machine has been out of reach long enough to say so.
    func isLost(_ bot: Bot) -> Bool { lost.contains(bot.id) }

    // MARK: What is on screen

    /// The bot whose chat or settings the owner has before them.
    var openBot: Bot? { phase == .signedIn && (route.section == .bots || route.section == route.home) ? route.bot.flatMap(store.bot) : nil }

    /// Opens a bot where it left off, or at one of its sessions and messages.
    func open(_ bot: String, session: String? = nil, message: Int? = nil, from home: Route.Section = .bots) {
        let landing = session == nil ? store.landing(of: bot) : nil
        route.open(bot, session: session ?? landing?.session, message: message ?? landing?.message, from: home)
        if let id = route.session, let known = store.sessions[id] { show(known) } else if let id = route.session { find(id, of: bot) }
        if let message = route.message { send(.inboxRead(id: message, through: false)) }
    }

    /// A chat as the system knows it: a bot, or the place of one of its sessions.
    func open(chat: String) {
        if let place = URL(string: site.origin + chat).flatMap(site.place) { open(place.bot, session: place.session) } else if store.bot(chat) != nil { open(chat) }
    }

    @discardableResult func open(_ url: URL) -> Bool {
        guard let place = site.place(in: url) else { return false }
        open(place.bot, session: place.session, message: place.message)
        return true
    }

    private func show(_ session: Session) {
        if session.closedAt != nil {
            send(.reopenSession(bot: session.bot, id: session.id))
            var open = session
            open.closedAt = nil
            store.take(open)
        }
        store.show(session)
    }

    /// A session this device does not hold, such as one from a notification.
    private func find(_ id: String, of bot: String) {
        Task {
            do {
                let session = try await client.session(bot: bot, id: id)
                store.take(session)
                show(session)
            } catch let error as APIError where error.status == 404 {
                if route.session == id { route.open(bot, session: store.currentSession(of: bot)?.id, message: nil, from: route.home) }
                problem = "That session was deleted."
            } catch {}
        }
    }

    private struct Focus: Equatable {
        var session: Session.ID?
        var bot: String?
        var isHere: Bool
        var newest: Int
    }

    /// Tells the server which chat the owner looks at, so it notifies them of the others only, and marks that chat read.
    func tellFocus() {
        let session = presence.isInFront ? route.visible.flatMap { store.sessions[$0] } : nil
        let isHere = session != nil && presence.isHere
        let newest = session.map { store.conversation($0).messages.last?.id ?? 0 } ?? 0
        if let session, isHere, store.seen(in: session.id) < newest {
            store.see(newest, in: session.id)
            notices.clearSeen()
        }
        let focus = Focus(session: session?.id, bot: session?.bot, isHere: isHere, newest: newest)
        guard focus != told else { return }
        let isNew = focus.session != nil && (told?.session != focus.session || told?.isHere != true) && isHere
        if send(.focus(bot: focus.bot, session: focus.session, here: isHere, opened: isNew)) { told = focus }
    }

    func markRead(_ session: Session) {
        guard send(.seen(bot: session.bot, session: session.id)) else { return }
        store.see(store.conversation(session).messages.last?.id ?? 0, in: session.id)
        notices.clearSeen()
    }

    // MARK: On disk

    private func scheduleSave() {
        saving = saving ?? Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            self?.save()
        }
    }

    private func save() {
        saving = nil
        guard store.isLoaded, phase == .signedIn else { return }
        shelf.write(store.saved)
    }
}

enum Device {
    /// How this device is called in the owner's list of them.
    static var name: String {
        #if os(macOS)
        "Bucky for Mac"
        #else
        "Bucky for \(UIDevice.current.model)"
        #endif
    }

    /// How the browser that signed it in is called there.
    static var browser: String {
        #if os(macOS)
        "Mac browser"
        #else
        "\(UIDevice.current.model) Safari"
        #endif
    }
}
