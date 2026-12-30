import BuckyKit
import SwiftUI
import UniformTypeIdentifiers

/// One share: what it brings, and which of the owner's bots it goes to.
@Observable final class ShareModel {
    enum Step { case reading, writing, sending, sent }

    struct Link: Hashable {
        let title: String?
        let url: URL
        var text: String { title.map { "\($0)\n\(url.absoluteString)" } ?? url.absoluteString }
    }

    private static let sessionsToPick = 8

    private(set) var step = Step.reading
    private(set) var problem: String?
    private(set) var bot: Bot?
    /// Nil for a new one.
    var session: Session?
    var text = ""
    private(set) var links: [Link] = []
    private(set) var files: [DraftFile] = []

    let shelf: Shelf
    private let store = Store()
    private let client: Client
    /// The same through every try, so the server takes the message once.
    @ObservationIgnored private var message = UUID().uuidString.lowercased()

    /// `suggested`: the chat that the owner picked in the share sheet's own row, a bot or the place of one of its sessions.
    init(suggested: String?) {
        let site = Shelf.site
        shelf = Shelf(site: site)
        client = Client(site: site, token: Vault(site: site).token)
        if let saved = shelf.read() { store.restore(saved) }
        let place = suggested.flatMap { URL(string: site.origin + $0) }.flatMap(site.place)
        if let first = bots.first(where: { $0.id == place?.bot ?? suggested }) ?? bots.first(where: { $0.id == Shelf.lastShared }) ?? bots.first { choose(first) }
        if let picked = place?.session.flatMap({ store.sessions[$0] }), picked.bot == bot?.id { session = picked }
    }

    var isSignedIn: Bool { client.token != nil }
    var bots: [Bot] { store.bots }
    var canSend: Bool { step == .writing && bot != nil && !files.contains { $0.problem != nil } && !(text.trimmed.isEmpty && links.isEmpty && files.isEmpty) }

    var sessions: [Session] {
        guard let bot else { return [] }
        return store.openSessions(of: bot.id).filter(store.isInHistory).sorted { $0.lastActivityAt > $1.lastActivityAt }.prefix(Self.sessionsToPick).map(\.self)
    }

    /// Files belong to the bot they are uploaded to.
    func choose(_ bot: Bot) {
        guard bot.id != self.bot?.id else { return }
        self.bot = bot
        session = store.currentSession(of: bot.id)
        message = UUID().uuidString.lowercased()
        for file in files { file.cancel() }
        files = files.compactMap(\.local).map { DraftFile($0) }
        upload(files)
    }

    func read(_ items: [NSExtensionItem]) async {
        var lost = 0
        for item in items {
            let title = (item.attributedTitle?.string ?? item.attributedContentText?.string)?.trimmed.nonEmpty
            for provider in item.attachments ?? [] {
                switch await Shared.read(provider) {
                case .file(let file): files.append(DraftFile(file))
                case .link(let url): links.append(Link(title: title == url.absoluteString ? nil : title, url: url))
                case .text(let words): text = [text, words].filter { !$0.isEmpty }.joined(separator: "\n")
                case nil: lost += 1
                }
            }
        }
        if lost > 0 { problem = lost == 1 && files.isEmpty && links.isEmpty && text.isEmpty ? "This could not be read." : "Some of it could not be read." }
        if let why = Client.problem(with: files.map { ($0.name, $0.size) }) {
            problem = why
            files = []
        }
        step = .writing
        upload(files)
    }

    func remove(_ file: DraftFile) {
        file.cancel()
        files.removeAll { $0.id == file.id }
    }

    func upload(_ files: [DraftFile]) {
        guard let bot, isSignedIn else { return }
        for file in files { file.start(to: bot.id, with: client) }
    }

    func send() async {
        guard canSend, let bot else { return }
        (step, problem) = (.sending, nil)
        do {
            var attachments: [Attachment] = []
            for file in files { attachments.append(try await file.uploaded()) }
            let words = ([text.trimmed] + links.map(\.text)).filter { !$0.isEmpty }.joined(separator: "\n\n")
            let place = session ?? store.addSession(of: bot)
            try await Courier.bring(
                Pending(clientId: message, bot: bot.id, tab: place.id, text: words, attachments: attachments),
                inNewSession: session == nil, with: client, since: Connection.Cursor(seq: store.seq, account: store.account)
            )
            Shelf.lastShared = bot.id
            step = .sent
        } catch {
            (step, problem) = (.writing, error.localizedDescription)
        }
    }
}

/// Something that another app shares, as a chat can hold it.
nonisolated enum Shared: Sendable {
    case file(URL), link(URL), text(String)

    static func read(_ provider: NSItemProvider) async -> Shared? {
        if !provider.isFile {
            if provider.has(.url), let url = await object(URL.self, of: provider) { return .link(url) }
            if provider.has(.plainText), let words = await object(String.self, of: provider) { return .text(words) }
        }
        if let file = await PickedFiles.files(of: [provider]).first { return .file(PickedFiles.readable(file)) }
        return await picture(of: provider).map(Shared.file)
    }

    private static func object<Value: _ObjectiveCBridgeable & Sendable>(_ kind: Value.Type, of provider: NSItemProvider) async -> Value? where Value._ObjectiveCType: NSItemProviderReading {
        guard provider.canLoadObject(ofClass: kind) else { return nil }
        return await withCheckedContinuation { done in _ = provider.loadObject(ofClass: kind) { value, _ in done.resume(returning: value) } }
    }

    /// One that exists only in memory, such as a screenshot that was not saved.
    private static func picture(of provider: NSItemProvider) async -> URL? {
        guard provider.canLoadObject(ofClass: PlatformImage.self) else { return nil }
        return await withCheckedContinuation { done in
            _ = provider.loadObject(ofClass: PlatformImage.self) { image, _ in done.resume(returning: (image as? PlatformImage).flatMap(PickedFiles.png)) }
        }
    }
}
