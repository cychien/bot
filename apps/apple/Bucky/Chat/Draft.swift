import BuckyKit
import SwiftUI
import UniformTypeIdentifiers

/// What the owner writes in one session and has not sent.
@Observable final class Draft {
    let session: String
    private(set) var text: String
    private(set) var mentions: [Mention]
    var files: [DraftFile] = []
    /// Why the last files were not taken.
    var problem: String?
    /// Files hang over the chat and would go in here.
    var isUnderFiles = false

    /// What outlives the app. Files are given to a bot as they are picked, so they do not.
    private struct Kept: Codable {
        var text = ""
        var mentions: [Mention] = []
    }

    private let key: String

    init(session: String, account: String?) {
        self.session = session
        let previous = "draft:\(session)"
        key = account.map { "draft:\($0)/\(session)" } ?? previous
        let defaults = UserDefaults.standard
        if key != previous, let data = defaults.data(forKey: previous), defaults.data(forKey: key) == nil {
            defaults.set(data, forKey: key)
            defaults.removeObject(forKey: previous)
        }
        let kept = defaults.data(forKey: key).flatMap { try? JSONDecoder().decode(Kept.self, from: $0) } ?? Kept()
        (text, mentions) = (kept.text, kept.mentions)
    }

    var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && files.isEmpty }
    var isUploading: Bool { files.contains { $0.attachment == nil && $0.problem == nil } }
    var hasProblem: Bool { files.contains { $0.problem != nil } }

    /// The words as they are now. Bots named before stay named where the edit left them whole, unless `mentions` says who is.
    func write(_ words: String, naming mentions: [Mention]? = nil) {
        let named = mentions ?? Mentions.moved(self.mentions, from: text, to: words)
        guard words != text || named != self.mentions else { return }
        (text, self.mentions) = (words, named)
        keep()
    }

    func clear() {
        write("")
        files = []
        problem = nil
    }

    /// Words from elsewhere in the app, after what is written already.
    func say(_ words: String) { write(isEmpty ? words : "\(text)\n\(words)") }

    /// A message that a stop took back, in front of what was written since.
    func putBack(_ message: Message) {
        let gap = message.text.isEmpty || text.isEmpty ? "" : "\n"
        let shift = (message.text + gap).utf16.count
        write(message.text + gap + text, naming: (message.mentions ?? []) + mentions.map { var mention = $0; mention.start += shift; return mention })
        files = message.attachments.map(DraftFile.init) + files
    }

    private func keep() {
        if text.isEmpty { UserDefaults.standard.removeObject(forKey: key) } else { UserDefaults.standard.set(try? JSONEncoder().encode(Kept(text: text, mentions: mentions)), forKey: key) }
    }
}
