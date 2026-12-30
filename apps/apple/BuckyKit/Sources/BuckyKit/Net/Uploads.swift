import Foundation

extension Client {
    public static let smallFile = 25 * 1024 * 1024
    public static let largestFile = 1024 * 1024 * 1024
    public static let filesInAMessage = 10
    private static let part = 16 * 1024 * 1024

    /// Why these files cannot go with one message, said before any is uploaded.
    public static func problem(with files: [(name: String, size: Int)]) -> String? {
        if files.count > filesInAMessage { return "A message holds at most \(filesInAMessage) files." }
        if let big = files.first(where: { $0.size > largestFile }) { return "\(big.name) is over 1 GB." }
        return files.reduce(0) { $0 + $1.size } > largestFile ? "A message holds up to 1 GB of files." : nil
    }

    private struct Started: Decodable { var ok: Bool? }
    private struct Part: Decodable { var etag: String }

    public func upload(_ file: URL, name: String, type: String, to bot: String, id: String = UUID().uuidString.lowercased(), progress: @escaping @Sendable (Double) -> Void) async throws -> Attachment {
        let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        let info = ["bot": bot, "name": name]
        if size <= Self.smallFile {
            return try await retrying { try await send("PUT", info, .file(file), type, progress) }
        }
        let own = ["id": id]
        do {
            let started = try await retrying { try await raw("POST", own.merging(info) { $1 }.merging(["size": String(size)]) { $1 }, .data(Data()), type) }
            if let done = try? JSONDecoder().decode(Attachment.self, from: started) { return done }
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            var parts: [JSON] = []
            var offset = 0
            while let chunk = try handle.read(upToCount: Self.part), !chunk.isEmpty {
                try Task.checkCancellation()
                let (sent, length) = (offset, chunk.count)
                let part: Part = try await retrying {
                    try await send("PUT", own.merging(["part": String(parts.count + 1)]) { $1 }, .data(chunk), type) { progress(min(0.99, (Double(sent) + $0 * Double(length)) / Double(size))) }
                }
                parts.append(.string(part.etag))
                offset += length
            }
            let list = try JSONEncoder().encode(JSON.object(["parts": .array(parts)]))
            return try await retrying { try await send("POST", own, .data(list), "application/json") { _ in } }
        } catch {
            Task.detached { try? await run("DELETE", "/v1/client/uploads", query: own) }
            throw error
        }
    }

    private enum Body { case file(URL), data(Data) }

    private func raw(_ method: String, _ query: [String: String], _ body: Body, _ type: String, _ progress: (@Sendable (Double) -> Void)? = nil) async throws -> Data {
        var request = request(method, site.url("/v1/client/uploads", query))
        request.setValue(type, forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 300
        let watcher = progress.map(UploadWatcher.init)
        let (data, response) = try await Self.reaching {
            switch body {
            case .file(let url): try await session.upload(for: request, fromFile: url, delegate: watcher)
            case .data(let data): try await session.upload(for: request, from: data, delegate: watcher)
            }
        }
        try Self.check(response, data)
        return data
    }

    private func send<T: Decodable>(_ method: String, _ query: [String: String], _ body: Body, _ type: String, _ progress: @escaping @Sendable (Double) -> Void) async throws -> T {
        try JSONDecoder().decode(T.self, from: try await raw(method, query, body, type, progress))
    }

    private func retrying<T>(_ attempt: () async throws -> T) async throws -> T {
        for wait in [0.4, 1.2] {
            do {
                return try await attempt()
            } catch let error as APIError where (400..<500).contains(error.status) && error.status != 408 {
                throw error
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                try await Task.sleep(for: .seconds(wait))
            }
        }
        return try await attempt()
    }
}

private final class UploadWatcher: NSObject, URLSessionTaskDelegate {
    private let progress: @Sendable (Double) -> Void
    init(progress: @escaping @Sendable (Double) -> Void) { self.progress = progress }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        if totalBytesExpectedToSend > 0 { progress(Double(totalBytesSent) / Double(totalBytesExpectedToSend)) }
    }
}
