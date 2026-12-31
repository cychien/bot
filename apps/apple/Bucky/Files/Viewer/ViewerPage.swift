#if os(iOS)
import BuckyKit
import UIKit

/// A file to look at, which is only downloaded then.
final class ViewedFile {
    let name: String
    let mime: String?
    let size: Int?
    /// What the chat draws of it.
    private weak var drawn: FilePlace?
    private let start: () -> Download
    private var started: Download?

    init(name: String, mime: String? = nil, size: Int? = nil, place: FilePlace? = nil, download: @escaping () -> Download) {
        (self.name, self.mime, self.size, drawn, start) = (name, mime, size, place, download)
    }

    var download: Download {
        let download = started ?? start()
        started = download
        return download
    }

    func forget() {
        started?.cancel()
        started = nil
    }

    var place: FilePlace? { drawn?.window == nil ? nil : drawn }
    var kind: ShownFile { ShownFile(url: URL(filePath: "/\(name)"), mime: mime) }
}

/// One file in the viewer. It knows how to look like its place in the chat, and like itself.
class ViewerPage: UIViewController {
    let file: ViewedFile
    let index: Int

    init(_ file: ViewedFile, index: Int) {
        (self.file, self.index) = (file, index)
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { nil }

    /// There is something to see of it.
    var isReady: Bool { true }

    func load() {}
    /// It is the one that the owner looks at, or no longer.
    func turned(_ isFront: Bool) {}
    /// A finger that goes down from this point takes the whole file with it.
    func moves(from point: CGPoint) -> Bool { true }

    /// A finger took it, or put it back.
    func lift(_ isLifted: Bool) {}

    // MARK: Between the chat and the viewer

    /// Makes it ready to change its shape, from how it is seen now.
    func take(in room: UIView) {}
    func shape(as place: FilePlace?, in room: UIView) {
        guard place == nil else { return }
        view.alpha = 0
        view.transform = view.transform.scaledBy(x: 0.94, y: 0.94)
    }
    func shapeAsItself() {
        view.alpha = 1
        view.transform = .identity
    }
    func settle() {}
}
#endif
