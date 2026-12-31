#if os(iOS)
import BuckyKit
import WebKit

/// What WebKit draws in the viewer: a page that a bot made, or a document from Word, Excel or PowerPoint.
/// Quick Look would keep every drag to itself.
final class WebSheet: WKWebView, WKNavigationDelegate, FittingContent {
    private var onDrawn: CheckedContinuation<Void, any Error>?

    private static let office: Set = ["doc", "docx", "xls", "xlsx", "ppt", "pptx", "rtf"]
    static func draws(_ file: URL) -> Bool { office.contains(file.pathExtension.lowercased()) }

    private static var warm: WebSheet?

    /// The first page of all takes WebKit long to start, so it starts once a chat shows a file that needs it.
    static func warmUp(for file: Attachment) {
        guard warm == nil, FileKind(name: file.name, mime: file.mime) == .page || draws(URL(filePath: "/\(file.name)")) else { return }
        let sheet = WebSheet(runsScripts: false)
        warm = sheet
        sheet.loadHTMLString("", baseURL: nil)
    }

    static func page(_ html: String) async throws -> WebSheet {
        let sheet = WebSheet(runsScripts: true)
        try await sheet.draw { $0.loadHTMLString(BotPage.document(html), baseURL: BotPage.address) }
        return sheet
    }

    static func document(_ file: URL) async throws -> WebSheet {
        let sheet = WebSheet(runsScripts: false)
        try await sheet.draw { $0.loadFileURL(file, allowingReadAccessTo: file) }
        return sheet
    }

    private init(runsScripts: Bool) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = runsScripts
        super.init(frame: CGRect(x: 0, y: 0, width: 375, height: 700), configuration: configuration)
        navigationDelegate = self
        scrollView.contentInsetAdjustmentBehavior = .never
    }

    required init?(coder: NSCoder) { nil }

    func fit(_ insets: UIEdgeInsets) {
        let isAtTop = scrollView.contentOffset.y <= 1 - scrollView.contentInset.top
        obscuredContentInsets = insets
        scrollView.contentInset = insets
        scrollView.verticalScrollIndicatorInsets = insets
        if isAtTop { scrollView.contentOffset.y = -insets.top }
    }

    private func draw(_ load: (WebSheet) -> Void) async throws {
        try await withCheckedThrowingContinuation { drawn in
            onDrawn = drawn
            load(self)
        }
    }

    private func end(_ result: Result<Void, any Error>) {
        onDrawn?.resume(with: result)
        onDrawn = nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { end(.success(())) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) { end(.failure(error)) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) { end(.failure(error)) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { end(.failure(CocoaError(.fileReadCorruptFile))) }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url, url.scheme != "about", !url.isFileURL else { return .allow }
        if action.navigationType == .linkActivated, ["http", "https", "mailto"].contains(url.scheme) { await UIApplication.shared.open(url) }
        return .cancel
    }
}
#endif
