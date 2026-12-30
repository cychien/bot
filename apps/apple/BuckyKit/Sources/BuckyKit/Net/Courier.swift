import Foundation

/// Brings one message to the server without the app, as its share extension does.
@MainActor public enum Courier {
    private static let toDeliver = Duration.seconds(30)

    /// Returns once the server has it. The same message may be brought again after a failure: the server takes it once.
    /// `since`: the last event this device has, so the server does not send every chat first.
    public static func bring(_ message: Pending, inNewSession isNew: Bool, with client: Client, since: Connection.Cursor) async throws {
        let (answers, answer) = AsyncStream.makeStream(of: APIError?.self)
        var link: Connection?
        link = Connection(client: client, cursor: { since }, onState: { state in
            switch state {
            case .open:
                if isNew { link?.send(.openSession(bot: message.bot, id: message.tab)) }
                link?.send(message.frame)
            case .signedOut: answer.yield(APIError("Open Bucky and sign in again.", status: 401))
            case .connecting, .offline: break
            }
        }, onFrame: { frame in
            switch frame {
            case .sent(message.clientId, _): answer.yield(nil)
            case .refused(message.clientId, let why): answer.yield(APIError(why))
            default: break
            }
        })
        let late = Task {
            try await Task.sleep(for: toDeliver)
            answer.yield(.unreachable)
        }
        link?.start()
        defer {
            late.cancel()
            link?.stop()
        }
        for await problem in answers {
            if let problem { throw problem }
            return
        }
        throw CancellationError()
    }
}
