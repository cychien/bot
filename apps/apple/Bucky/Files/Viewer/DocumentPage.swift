#if os(iOS)
import BuckyKit
import PDFKit
import QuickLook
import SwiftUI

/// A document, shown as its kind is best shown.
final class DocumentPage: PaperPage {
    private let app: AppModel
    private let room = Room()
    private var source: FileSource?

    init(_ file: ViewedFile, index: Int, app: AppModel) {
        self.app = app
        super.init(file, index: index)
    }

    required init?(coder: NSCoder) { nil }

    override func fit(_ insets: UIEdgeInsets) {
        room.insets = EdgeInsets(top: insets.top, leading: insets.left, bottom: insets.bottom, trailing: insets.right)
        (content as? any FittingContent)?.fit(insets)
    }

    override func draw(_ url: URL) async throws -> UIView {
        if let document = PDFDocument(url: url), !document.isLocked { return PDFSheets(document) }
        if WebSheet.draws(url), let sheet = try? await WebSheet.document(url) { return sheet }
        return switch await FileContent.read(ShownFile(url: url, mime: file.mime)) {
        case .system: other(url)
        case .page(let html): try await WebSheet.page(html)
        case let content: hold(FileContentView(content: content))
        }
    }

    private func other(_ url: URL) -> UIView {
        hold(OtherFile(file: file) { [weak self] in
            guard let self else { return }
            let source = FileSource(url: url)
            self.source = source
            let viewer = QLPreviewController()
            viewer.dataSource = source
            present(viewer, animated: true)
        })
    }

    private func hold(_ content: some View) -> UIView {
        let child = UIHostingController(rootView: Fitted(room: room, content: content).foregroundStyle(Color.ink).tint(.ink).environment(app))
        // They would change all the way while the paper moves.
        child.safeAreaRegions = []
        addChild(child)
        child.view.backgroundColor = .clear
        child.didMove(toParent: self)
        return child.view
    }

    private final class FileSource: NSObject, QLPreviewControllerDataSource {
        let url: URL
        init(url: URL) { self.url = url }

        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem { url as NSURL }
    }
}

/// What draws under the bars, and scrolls out from under them.
@MainActor protocol FittingContent { func fit(_ insets: UIEdgeInsets) }

/// What the bars and the edges of the screen take.
@Observable private final class Room { var insets = EdgeInsets() }

private struct Fitted<Content: View>: View {
    let room: Room
    let content: Content

    var body: some View { content.safeAreaPadding(room.insets).environment(\.barInsets, room.insets) }
}

/// What only the system may know how to show. Its preview keeps every drag to itself, so it opens by itself.
private struct OtherFile: View {
    let file: ViewedFile
    let onOpen: () -> Void

    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: FileSymbol.of(file.name, mime: file.mime)).font(.system(size: 34)).foregroundStyle(Color.inkSoft)
                .frame(width: 84, height: 84)
                .background(Color.subtle, in: .rect(cornerRadius: 20, style: .continuous))
                .padding(.bottom, 10)
            Text(file.name).font(.headline).multilineTextAlignment(.center)
            if let size = file.size { Text(FileSize.text(size)).font(.subheadline).foregroundStyle(Color.inkFaint) }
            Button("Open Preview", action: onOpen).buttonStyle(.bordered).buttonBorderShape(.capsule).padding(.top, 14)
        }
        .padding(24).frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
#endif
