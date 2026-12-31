#if os(iOS)
import BuckyKit
import SwiftUI

/// Where a chat draws a file, as a picture or as a card: what the viewer grows out of, and goes back to.
final class FilePlace: UIView {
    private static let all = NSHashTable<FilePlace>.weakObjects()

    private(set) var id: UUID?
    private(set) var file: Attachment?
    private(set) var image: CGImage?
    /// How it looked in the chat when it was last taken from there.
    private(set) var likeness: UIView?
    private var cameHome = Date.distantPast
    private var onAway: (Bool) -> Void = { _ in }

    /// The file is on its way out of the chat or back, so the chat leaves its place empty.
    var isAway = false {
        didSet {
            guard isAway != oldValue else { return }
            // The chat may not have drawn again what only just came home.
            if isAway, likeness == nil || Date.now.timeIntervalSince(cameHome) > 0.3 { likeness = picturedInChat() }
            if !isAway { cameHome = .now }
            alpha = isAway ? 0 : 1
            onAway(isAway)
        }
    }

    /// Without its border, which the paper has too.
    private func picturedInChat() -> UIView? {
        guard let chat = scrollView else { return nil }
        let view = chat.resizableSnapshotView(from: convert(bounds.insetBy(dx: 1, dy: 1), to: chat), afterScreenUpdates: false, withCapInsets: .zero)
        view?.clipsToBounds = true
        view?.cornerConfiguration = cornerConfiguration
        return view
    }

    private lazy var picture: UIImageView = {
        let view = UIImageView(frame: bounds)
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.contentMode = .scaleAspectFill
        addSubview(view)
        return view
    }()

    init() {
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        clipsToBounds = true
        Self.all.add(self)
    }

    required init?(coder: NSCoder) { nil }

    func show(_ view: FilePlaceView) {
        if file == nil { Task { WebSheet.warmUp(for: view.file) } }
        (id, file, onAway) = (view.id, view.file, view.onAway)
        if let image = view.image, image !== self.image {
            self.image = image
            picture.image = UIImage(cgImage: image)
        }
        cornerConfiguration = .corners(
            topLeftRadius: .fixed(view.corners.topLeading), topRightRadius: .fixed(view.corners.topTrailing),
            bottomLeftRadius: .fixed(view.corners.bottomLeading), bottomRightRadius: .fixed(view.corners.bottomTrailing)
        )
    }

    static func of(_ id: UUID) -> FilePlace? { all.allObjects.first { $0.id == id && $0.window != nil } }
    static func of(_ file: Attachment) -> FilePlace? { all.allObjects.first { $0.file?.key == file.key && $0.window != nil } }

    /// All of the chat that this one is in, from the first to the last.
    var chat: [FilePlace] {
        guard let chat = scrollView else { return [self] }
        return Self.all.allObjects
            .filter { $0.file != nil && $0.window != nil && $0.scrollView === chat }
            .map { (place: $0, at: $0.convert($0.bounds.origin, to: chat)) }
            .sorted { ($0.at.y, $0.at.x) < ($1.at.y, $1.at.x) }
            .map(\.place)
    }

    /// Of a view that may be in another window.
    func frame(in view: UIView) -> CGRect { view.convert(convert(bounds, to: nil), from: nil) }

    /// Moves the chat, if it must, so that this can be seen in it.
    func reveal() {
        guard let scrollView else { return }
        scrollView.scrollRectToVisible(convert(bounds, to: scrollView).insetBy(dx: 0, dy: -12), animated: false)
    }

    private var scrollView: UIScrollView? { sequence(first: superview, next: { $0?.superview }).lazy.compactMap { $0 as? UIScrollView }.first }
}

struct FilePlaceView: UIViewRepresentable {
    let id: UUID
    let file: Attachment
    var image: CGImage?
    let corners: RectangleCornerRadii
    /// For what the chat draws over this, which has to go with it.
    var onAway: (Bool) -> Void = { _ in }

    func makeUIView(context: Context) -> FilePlace { FilePlace() }
    func updateUIView(_ place: FilePlace, context: Context) { place.show(self) }
}
#endif
