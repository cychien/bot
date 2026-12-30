import BuckyKit
import CryptoKit
import Foundation

/// The files of the owner's chats, downloaded once each: what a key names never changes.
final class Files {
    private let client: Client
    private let folder = URL.cachesDirectory.appending(path: "Files")
    private var running: [String: Download] = [:]

    init(client: Client) { self.client = client }

    func get(_ attachment: Attachment) -> Download { get(client.attachment(attachment.key), key: attachment.key, name: attachment.name) }

    /// A file in the bot's own folder, which may have changed since.
    func get(bot: String, path: String) -> Download {
        get(client.file(bot: bot, path: path), key: "\(bot)/\(path)/\(UUID().uuidString)", name: String(path.split(separator: "/").last ?? "file"))
    }

    func get(_ request: URLRequest, key: String, name: String) -> Download {
        let place = folder.appending(path: SHA256.hash(data: Data(key.utf8)).prefix(12).map { String(format: "%02x", $0) }.joined())
            .appending(path: name.replacingOccurrences(of: "/", with: ":"))
        if FileManager.default.fileExists(atPath: place.path) { return Download(of: place) }
        if let download = running[key] { return download }
        let download = Download(request, to: place)
        running[key] = download
        Task {
            _ = try? await download.file
            running[key] = nil
        }
        return download
    }

    func avatar(_ source: String) -> URLRequest { client.avatar(source) }

    func clear() { try? FileManager.default.removeItem(at: folder) }
}

/// A file on its way to this device, for all who wait for it.
@Observable final class Download {
    private(set) var fraction = 0.0
    @ObservationIgnored private var task: Task<URL, any Error>!

    /// One that is here already.
    fileprivate init(of file: URL) { task = Task { file } }

    fileprivate init(_ request: URLRequest, to place: URL) {
        let watcher = DownloadWatcher { [weak self] done in Task { @MainActor in self?.fraction = done } }
        task = Task {
            let (temporary, response) = try await Client.reaching { try await Client.transport.download(for: request, delegate: watcher) }
            if let status = (response as? HTTPURLResponse)?.statusCode, status != 200 {
                let said = (try? Data(contentsOf: temporary)).flatMap { try? JSONDecoder().decode([String: String].self, from: $0) }?["error"]
                throw APIError(said ?? (status == 404 || status == 410 ? "This file is no longer kept." : "Couldn’t load this file."), status: status)
            }
            try FileManager.default.createDirectory(at: place.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? FileManager.default.removeItem(at: place)
            try FileManager.default.moveItem(at: temporary, to: place)
            return place
        }
    }

    /// Where it is, under its own name, once it is here.
    var file: URL { get async throws { try await task.value } }

    func cancel() { task.cancel() }
}

private nonisolated final class DownloadWatcher: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let onProgress: @Sendable (Double) -> Void
    private var watch: NSKeyValueObservation?

    init(onProgress: @escaping @Sendable (Double) -> Void) { self.onProgress = onProgress }

    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) {
        watch = task.progress.observe(\.fractionCompleted) { [onProgress] progress, _ in onProgress(progress.fractionCompleted) }
    }
}
