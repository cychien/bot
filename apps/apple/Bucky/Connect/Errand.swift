import AuthenticationServices
import BuckyKit
import SwiftUI

/// One piece of work at a time, and what went wrong with the last.
@Observable final class Errand {
    private(set) var isBusy = false
    var problem: String?

    func run(_ work: @escaping () async throws -> Void) {
        guard !isBusy else { return }
        isBusy = true
        problem = nil
        Task {
            do { try await work() } catch is CancellationError {} catch { problem = error.localizedDescription }
            isBusy = false
        }
    }
}

/// A service's own page, over the app, which leads back here once the owner is done with it.
struct ServicePage {
    let browser: WebAuthenticationSession

    /// What its link back says; nil for a page the owner closed, whether or not they were done.
    func open(_ address: String) async throws -> [String: String]? {
        guard let url = URL(string: address) else { throw APIError("That page could not be opened.") }
        do {
            let back = try await browser.authenticate(using: url, callback: .customScheme(BrowserSignIn.scheme), additionalHeaderFields: [:])
            let items = URLComponents(url: back, resolvingAgainstBaseURL: false)?.queryItems ?? []
            return Dictionary(items.map { ($0.name, $0.value ?? "") }) { $1 }
        } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin { return nil }
    }
}
