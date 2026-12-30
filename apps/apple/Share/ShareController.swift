import BuckyKit
import Intents
import SwiftUI

/// What the system shows when the owner picks Bucky, or one of their bots, in a share sheet.
#if os(macOS)
@objc(ShareController) final class ShareController: NSViewController {
    private lazy var share = ShareModel(suggested: extensionContext?.suggestedBot)

    override func loadView() {
        view = NSHostingView(rootView: page)
        read(into: share)
    }
}
#else
@objc(ShareController) final class ShareController: UIViewController {
    private lazy var share = ShareModel(suggested: extensionContext?.suggestedBot)

    override func viewDidLoad() {
        super.viewDidLoad()
        let host = UIHostingController(rootView: page)
        addChild(host)
        host.view.frame = view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(host.view)
        host.didMove(toParent: self)
        read(into: share)
    }
}
#endif

private extension ShareController {
    var page: some View {
        ShareView(share: share) { [weak self] in self?.close() }.environment(\.endWriting) { [weak self] in
            #if os(macOS)
            self?.view.window?.makeFirstResponder(nil)
            #else
            self?.view.endEditing(true)
            #endif
        }
    }

    func read(into share: ShareModel) {
        let items = extensionContext?.inputItems.compactMap { $0 as? NSExtensionItem } ?? []
        Task { await share.read(items) }
    }

    func close() {
        if share.step == .sent { extensionContext?.completeRequest(returningItems: nil) } else { extensionContext?.cancelRequest(withError: CocoaError(.userCancelled)) }
    }
}

private extension NSExtensionContext {
    var suggestedBot: String? {
        #if os(macOS)
        nil
        #else
        (intent as? INSendMessageIntent)?.conversationIdentifier
        #endif
    }
}
