#if os(iOS)
import ImageIO
import UIKit

/// One picture, to be looked at closely.
final class PicturePage: ViewerPage, UIScrollViewDelegate {
    var onTap: () -> Void = {}
    /// The owner looks closer.
    var onCloser: () -> Void = {}
    private let scroll = UIScrollView()
    private let drawn = UIImageView()
    private var laidOut = CGSize.zero
    private var loading: Task<Void, Never>?
    private var flying: UIImageView?
    private var likeness: UIView?
    private var home = CGRect.zero

    /// Sharp enough for the closest look, within what a phone's memory holds.
    private static let sharpness = 4096

    override init(_ file: ViewedFile, index: Int) {
        super.init(file, index: index)
        if let image = file.place?.image { drawn.image = UIImage(cgImage: image) }
    }

    required init?(coder: NSCoder) { nil }

    private var isWhole: Bool { scroll.zoomScale <= scroll.minimumZoomScale }

    override var isReady: Bool { drawn.image != nil }
    override func moves(from point: CGPoint) -> Bool { isWhole }

    override func viewDidLoad() {
        super.viewDidLoad()
        scroll.frame = view.bounds
        scroll.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        scroll.delegate = self
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.decelerationRate = .fast
        view.addSubview(scroll)
        drawn.contentMode = .scaleAspectFit
        drawn.isAccessibilityElement = true
        drawn.accessibilityLabel = file.name
        drawn.accessibilityTraits = .image
        scroll.addSubview(drawn)
        let double = UITapGestureRecognizer(target: self, action: #selector(tappedTwice))
        double.numberOfTapsRequired = 2
        let single = UITapGestureRecognizer(target: self, action: #selector(tapped))
        single.require(toFail: double)
        view.addGestureRecognizer(double)
        view.addGestureRecognizer(single)
        load()
    }

    override func load() {
        guard loading == nil else { return }
        loading = Task { [weak self] in await self?.sharpen() }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        if laidOut != view.bounds.size { fit() }
    }

    private func sharpen() async {
        let waits = drawn.image == nil ? UIActivityIndicatorView(style: .large) : nil
        if let waits {
            waits.center = CGPoint(x: view.bounds.midX, y: view.bounds.midY)
            waits.autoresizingMask = [.flexibleTopMargin, .flexibleBottomMargin, .flexibleLeftMargin, .flexibleRightMargin]
            waits.startAnimating()
            view.addSubview(waits)
        }
        defer { waits?.removeFromSuperview() }
        guard let file = try? await file.download.file, let image = await Thumbnail.of(file, side: Self.sharpness) else { return }
        let wasEmpty = drawn.image == nil
        drawn.image = UIImage(cgImage: image)
        if wasEmpty { fit() } else { scroll.maximumZoomScale = closest }
        play(file)
    }

    private func play(_ file: URL) {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil), CGImageSourceGetCount(source) > 1, !UIAccessibility.isReduceMotionEnabled else { return }
        CGAnimateImageAtURLWithBlock(file as CFURL, nil) { [weak self] _, frame, stop in
            guard let self, view.window != nil || parent != nil else { return stop.pointee = true }
            drawn.image = UIImage(cgImage: frame)
        }
    }

    // MARK: Between the chat and the viewer

    override func take(in room: UIView) {
        view.layoutIfNeeded()
        guard file.place != nil, let image = drawn.image else { return }
        let flying = UIImageView(image: image)
        flying.contentMode = .scaleAspectFill
        flying.clipsToBounds = true
        flying.frame = drawn.convert(drawn.bounds, to: room)
        home = flying.frame
        // A card in the chat does not show the picture.
        if file.place?.image == nil, let likeness = file.place?.likeness {
            likeness.frame = flying.bounds
            likeness.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            likeness.alpha = 0
            flying.addSubview(likeness)
            self.likeness = likeness
        }
        room.addSubview(flying)
        self.flying = flying
        view.isHidden = true
    }

    override func shape(as place: FilePlace?, in room: UIView) {
        guard let place, let flying else { return super.shape(as: nil, in: room) }
        flying.frame = place.convert(place.bounds, to: room)
        flying.cornerConfiguration = place.cornerConfiguration
        likeness?.alpha = 1
    }

    override func shapeAsItself() {
        guard let flying else { return super.shapeAsItself() }
        flying.frame = home
        flying.cornerConfiguration = .corners(radius: .fixed(0))
        likeness?.alpha = 0
    }

    override func settle() {
        flying?.removeFromSuperview()
        (flying, likeness) = (nil, nil)
        view.isHidden = false
    }

    // MARK: Closeness

    private var pixels: CGSize { drawn.image?.cgImage.map { CGSize(width: $0.width, height: $0.height) } ?? .zero }

    /// Each pixel of the picture as one point at the closest, and at least three times as close as the whole.
    private var closest: CGFloat { max(3, pixels.width / max(1, drawn.bounds.width)) }

    private func fit() {
        laidOut = view.bounds.size
        guard pixels.width > 0, laidOut.width > 0 else { return }
        scroll.zoomScale = 1
        let ratio = min(laidOut.width / pixels.width, laidOut.height / pixels.height)
        drawn.frame = CGRect(x: 0, y: 0, width: pixels.width * ratio, height: pixels.height * ratio)
        scroll.contentSize = drawn.frame.size
        scroll.maximumZoomScale = closest
        center()
    }

    private func center() {
        let (width, height) = (max(0, (scroll.bounds.width - scroll.contentSize.width) / 2), max(0, (scroll.bounds.height - scroll.contentSize.height) / 2))
        scroll.contentInset = UIEdgeInsets(top: height, left: width, bottom: height, right: width)
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { drawn }
    func scrollViewWillBeginZooming(_ scrollView: UIScrollView, with view: UIView?) { onCloser() }
    func scrollViewDidZoom(_ scrollView: UIScrollView) { center() }

    @objc private func tapped() { onTap() }

    @objc private func tappedTwice(_ tap: UITapGestureRecognizer) {
        guard isWhole else { return scroll.setZoomScale(1, animated: true) }
        let (at, scale) = (tap.location(in: drawn), min(closest, max(2.5, scroll.bounds.height / max(1, drawn.bounds.height))))
        let size = CGSize(width: scroll.bounds.width / scale, height: scroll.bounds.height / scale)
        scroll.zoom(to: CGRect(x: at.x - size.width / 2, y: at.y - size.height / 2, width: size.width, height: size.height), animated: true)
    }
}
#endif
