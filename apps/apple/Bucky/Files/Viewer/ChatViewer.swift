#if os(iOS)
import SwiftUI

/// The files of a chat, one at a time. Each grows out of its place there and goes back to it.
final class ChatViewer: UIViewController {
    private let files: [ViewedFile]
    private let app: AppModel
    private let pages = UIPageViewController(transitionStyle: .scroll, navigationOrientation: .horizontal, options: [.interPageSpacing: 24])
    private let label: UILabel = {
        let label = UILabel()
        label.numberOfLines = 2
        return label
    }()
    private lazy var flight = Flight(self)
    private var isBare = false { didSet { if isBare != oldValue { dress() } } }

    var page: ViewerPage? { pages.viewControllers?.first as? ViewerPage }

    /// A file that is soon here opens with what is in it, and one that takes longer tells how far it is.
    private static let patience = 15
    private static var isOpening = false

    static func open(_ files: [ViewedFile], at start: Int, in app: AppModel) {
        guard !isOpening else { return }
        isOpening = true
        let viewer = ChatViewer(files, at: start, app: app)
        viewer.page?.load()
        Task {
            defer { isOpening = false }
            for _ in 0..<patience where viewer.page?.isReady == false { try? await Task.sleep(for: .milliseconds(10)) }
            guard let top = UIApplication.shared.topController else { return }
            let frame = UINavigationController(rootViewController: viewer)
            frame.modalPresentationStyle = .custom
            frame.modalPresentationCapturesStatusBarAppearance = true
            frame.transitioningDelegate = viewer.flight
            top.present(frame, animated: true)
        }
    }

    private init(_ files: [ViewedFile], at start: Int, app: AppModel) {
        (self.files, self.app) = (files, app)
        super.init(nibName: nil, bundle: nil)
        pages.setViewControllers([makePage(start)], direction: .forward, animated: false)
        pages.dataSource = self
        pages.delegate = self
    }

    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(Color.page)
        addChild(pages)
        pages.view.frame = view.bounds
        pages.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(pages.view)
        pages.didMove(toParent: self)
        blurUnderBars()
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .action, primaryAction: UIAction { [weak self] _ in self?.share() })
        navigationController?.navigationBar.tintColor = UIColor(Color.ink)
        let drag = UIPanGestureRecognizer(target: self, action: #selector(dragged))
        drag.delegate = self
        drag.maximumNumberOfTouches = 1
        view.addGestureRecognizer(drag)
        tell()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        page?.file.place?.reveal()
        page?.turned(true)
    }

    /// Words that scroll under the bars would run into theirs. A tall picture stays clear.
    private func blurUnderBars(_ isOn: Bool = true) {
        for case let scroll as UIScrollView in pages.view.subviews { scroll.topEdgeEffect.isHidden = !(isOn && page is DocumentPage) }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        guard navigationController?.isBeingDismissed == true else { return }
        blurUnderBars(false)
        page?.turned(false)
    }

    override var prefersStatusBarHidden: Bool { isBare }
    override var prefersHomeIndicatorAutoHidden: Bool { isBare }
    override var preferredStatusBarUpdateAnimation: UIStatusBarAnimation { .fade }

    // MARK: Coming and going

    /// How much of the chat is covered, from nothing to all of it.
    func setGround(_ share: CGFloat) {
        view.backgroundColor = ground.withAlphaComponent(share)
        navigationController?.navigationBar.alpha = isBare ? 0 : max(0, 1 - (1 - share) * 4)
    }

    private var ground: UIColor { isBare ? .black : UIColor(Color.page) }

    @objc private func dragged(_ drag: UIPanGestureRecognizer) {
        guard let page else { return }
        let (moved, speed) = (drag.translation(in: view), drag.velocity(in: view))
        let share = min(1, max(0, moved.y) / (view.bounds.height * 0.5))
        switch drag.state {
        case .began:
            page.file.place?.isAway = true
            blurUnderBars(false)
            UIView.animate(withDuration: 0.15) { page.lift(true) }
        case .changed:
            page.view.transform = CGAffineTransform(translationX: moved.x, y: moved.y).scaledBy(x: 1 - share * 0.35, y: 1 - share * 0.35)
            setGround(1 - share)
        case .ended where moved.y > 90 || speed.y > 700: dismiss(animated: true)
        default:
            UIView.animate(springDuration: 0.35, bounce: 0.15) {
                page.view.transform = .identity
                page.lift(false)
                self.setGround(1)
            } completion: { _ in
                page.file.place?.isAway = false
                self.blurUnderBars()
            }
        }
    }

    private func makePage(_ index: Int) -> ViewerPage {
        let file = files[index]
        if file.kind.isPlayed { return FilmPage(file, index: index) }
        guard file.kind.isPicture else { return DocumentPage(file, index: index, app: app) }
        let page = PicturePage(file, index: index)
        // Without the buttons VoiceOver would find no way out.
        page.onTap = { [weak self] in if !UIAccessibility.isVoiceOverRunning { self?.isBare.toggle() } }
        page.onCloser = { [weak self] in if !UIAccessibility.isVoiceOverRunning { self?.isBare = true } }
        return page
    }

    private func dress() {
        UIView.animate(withDuration: 0.25) {
            self.setGround(1)
            self.setNeedsStatusBarAppearanceUpdate()
        }
        setNeedsUpdateOfHomeIndicatorAutoHidden()
    }

    private func tell() {
        guard let page else { return }
        let place = files.count > 1 ? "\(page.index + 1) of \(files.count)" : nil
        let words = NSMutableAttributedString()
        // A picture speaks for itself.
        if !(page is PicturePage) { words.append(NSAttributedString(string: page.file.name, attributes: [.font: UIFont.systemFont(ofSize: 14, weight: .semibold), .foregroundColor: UIColor(Color.ink)])) }
        if let place {
            let isAlone = words.length == 0
            words.append(NSAttributedString(string: isAlone ? place : "\n\(place)", attributes: [
                .font: UIFont.monospacedDigitSystemFont(ofSize: isAlone ? 15 : 11, weight: isAlone ? .semibold : .regular), .foregroundColor: UIColor(isAlone ? Color.ink : .inkFaint),
            ]))
        }
        guard words.length > 0 else { return navigationItem.titleView = nil }
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingMiddle
        style.alignment = .center
        words.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: words.length))
        label.attributedText = words
        let size = label.sizeThatFits(CGSize(width: CGFloat.infinity, height: .infinity))
        let glass = UIVisualEffectView(effect: UIGlassEffect())
        glass.frame.size = CGSize(width: min(size.width, view.bounds.width - 190) + 32, height: words.string.contains("\n") ? 44 : 36)
        glass.cornerConfiguration = .capsule()
        label.frame = glass.bounds.insetBy(dx: 16, dy: 0)
        glass.contentView.addSubview(label)
        navigationItem.titleView = glass
    }

    private func share() {
        guard let page else { return }
        Task {
            guard let file = try? await page.file.download.file else { return }
            let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
            sheet.popoverPresentationController?.barButtonItem = navigationItem.rightBarButtonItem
            present(sheet, animated: true)
        }
    }
}

extension ChatViewer: UIGestureRecognizerDelegate {
    func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
        guard let drag = recognizer as? UIPanGestureRecognizer, let page else { return false }
        let speed = drag.velocity(in: view)
        return speed.y > abs(speed.x) && page.moves(from: drag.location(in: page.view))
    }

    /// What scrolls within a document waits to hear whether the finger takes the document itself.
    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        other is UIPanGestureRecognizer && other.view is UIScrollView
    }
}

extension ChatViewer: UIPageViewControllerDataSource, UIPageViewControllerDelegate {
    func pageViewController(_ pages: UIPageViewController, viewControllerBefore page: UIViewController) -> UIViewController? { beside(page, -1) }
    func pageViewController(_ pages: UIPageViewController, viewControllerAfter page: UIViewController) -> UIViewController? { beside(page, 1) }

    private func beside(_ page: UIViewController, _ step: Int) -> UIViewController? {
        guard let page = page as? ViewerPage, files.indices.contains(page.index + step) else { return nil }
        return makePage(page.index + step)
    }

    func pageViewController(_ pages: UIPageViewController, didFinishAnimating finished: Bool, previousViewControllers: [UIViewController], transitionCompleted completed: Bool) {
        guard completed, let page else { return }
        for case let page as ViewerPage in previousViewControllers { page.turned(false) }
        if !(page is PicturePage) { isBare = false }
        tell()
        page.file.place?.reveal()
        page.turned(true)
        blurUnderBars()
    }
}
#endif
