import SwiftUI
#if os(iOS)
import SafariServices
#endif

/// A page the owner comes back from, such as an approval or a preview: it opens over the app on an iPhone, and in the
/// browser on a Mac. Every other link goes to their browser, where they are signed in.
enum Page {
    #if os(iOS)
    /// It goes by itself once what it was opened for is done.
    static func open(_ url: URL, until isDone: @escaping @MainActor () -> Bool = { false }) {
        guard let top = UIApplication.shared.topController else { return }
        let page = SFSafariViewController(url: url)
        page.dismissButtonStyle = .close
        top.present(page, animated: true)
        Task { [weak page] in
            // The compiler of Swift 6.3 ends with an error on `Observations(isDone)`.
            for await done in Observations({ isDone() }) {
                guard page?.presentingViewController != nil else { return }
                guard done else { continue }
                // The owner sees there that it went through.
                try? await Task.sleep(for: .seconds(1.2))
                page?.presentingViewController?.dismiss(animated: true)
                return
            }
        }
    }
    #else
    static func open(_ url: URL, until isDone: () -> Bool = { false }) { NSWorkspace.shared.open(url) }
    #endif
}

#if os(iOS)
extension UIApplication {
    /// The one in front of the window that the owner uses now.
    var topController: UIViewController? {
        let scenes = connectedScenes.compactMap { $0 as? UIWindowScene }
        return (scenes.first { $0.activationState == .foregroundActive } ?? scenes.first)?.keyWindow?.topController
    }
}

extension UIWindow {
    /// The one that is in front, which alone can present another.
    var topController: UIViewController? {
        guard var top = rootViewController else { return nil }
        while let next = top.presentedViewController { top = next }
        return top
    }
}
#endif
