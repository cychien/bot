#if os(iOS)
import AVFoundation
import BuckyKit
import SwiftUI

/// A file that lies in the viewer like a sheet of paper, which its card in the chat unfolds into.
class PaperPage: ViewerPage {
    let paper = UIView()
    private(set) var content: UIView?
    private(set) var failure: String? { didSet { tellProgress() } }
    private var arriving: UIView?
    private var likeness: UIView?
    private var isFlying = false
    private var insets = UIEdgeInsets.zero
    private var loading: Task<Void, Never>?

    /// Small enough to load before the owner turns to it.
    private static let soonHere = 2_000_000
    private static let liftedCorner: CGFloat = 32

    /// Its own shape, where it has one. Any other fills the screen.
    var form: CGSize? { nil }
    var ground: UIColor { UIColor(Color.page) }
    var isAlwaysDark: Bool { false }

    override var isReady: Bool { content != nil || failure != nil }

    /// The bars and the edges of the screen lie over this much of the paper.
    func fit(_ insets: UIEdgeInsets) {}

    /// Makes what is on the paper out of the file.
    func draw(_ url: URL) async throws -> UIView { UIView() }

    override func viewDidLoad() {
        super.viewDidLoad()
        paper.backgroundColor = ground
        paper.clipsToBounds = true
        paper.layer.borderColor = UIColor(Color.line).resolvedColor(with: traitCollection).cgColor
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (page: PaperPage, _) in
            page.paper.layer.borderColor = UIColor(Color.line).resolvedColor(with: page.traitCollection).cgColor
        }
        view.addSubview(paper)
        tellProgress()
        if let size = file.size, size < Self.soonHere { load() }
    }

    override func load() {
        guard loading == nil else { return }
        failure = nil
        loading = Task { [weak self, file] in
            do {
                let url = try await file.download.file
                guard let content = try await self?.draw(url) else { return }
                self?.put(content)
            } catch { if !Task.isCancelled { self?.failure = error.localizedDescription } }
        }
    }

    override func turned(_ isFront: Bool) {
        if isFront { load() } else if content == nil { forget() }
    }

    private func forget() {
        loading?.cancel()
        loading = nil
        file.forget()
    }

    private func put(_ content: UIView) {
        loadViewIfNeeded()
        content.layer.anchorPoint = .zero
        self.content = content
        paper.insertSubview(content, at: 0)
        fit(insets)
        tellProgress()
        UIView.performWithoutAnimation {
            put(content, on: isFlying ? paper.frame : rest)
            content.alpha = 0
        }
        UIView.animate(withDuration: 0.2) {
            content.alpha = 1
            if !self.isFlying { self.lay(self.rest) }
        }
    }

    private func tellProgress() {
        guard isViewLoaded else { return }
        arriving?.removeFromSuperview()
        arriving = nil
        guard content == nil else { return }
        let hosted = UIHostingConfiguration { [file, failure] in
            Arriving(file: file, failure: failure) { [weak self] in
                self?.forget()
                self?.load()
            }
        }.margins(.all, 0).makeContentView()
        hosted.backgroundColor = .clear
        if isAlwaysDark { hosted.overrideUserInterfaceStyle = .dark }
        hosted.layer.anchorPoint = .zero
        paper.addSubview(hosted)
        arriving = hosted
        if !isFlying { lay(rest) }
    }

    // MARK: Its place

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        if !isFlying { lay(rest) }
        // Of what stays where it is while this one moves.
        if let insets = parent?.view.safeAreaInsets, insets != self.insets {
            self.insets = insets
            fit(insets)
        }
    }

    private var rest: CGRect {
        guard let form, form.width > 0, form.height > 0 else { return view.bounds }
        return AVMakeRect(aspectRatio: form, insideRect: view.bounds.inset(by: insets))
    }

    /// Only a paper that moves has edges to be seen.
    override func lift(_ isLifted: Bool) {
        paper.cornerConfiguration = .corners(radius: .fixed(isLifted ? Self.liftedCorner : 0))
        paper.layer.borderWidth = isLifted ? 1 : 0
    }

    /// What is on the paper keeps its layout while the paper changes its size.
    private func lay(_ frame: CGRect) {
        paper.frame = frame
        for part in [content, arriving].compactMap({ $0 }) { put(part, on: frame) }
        if let likeness { likeness.frame = CGRect(x: 0, y: 0, width: frame.width, height: frame.width * likeness.bounds.height / max(1, likeness.bounds.width)) }
    }

    private func put(_ part: UIView, on frame: CGRect) {
        let full = rest.size
        let scale = frame.width / max(1, full.width)
        if part.bounds.size != full { part.bounds = CGRect(origin: .zero, size: full) }
        part.center = .zero
        part.transform = scale == 1 ? .identity : CGAffineTransform(scaleX: scale, y: scale)
    }

    // MARK: Between the chat and the viewer

    override func moves(from point: CGPoint) -> Bool {
        guard let touched = view.hitTest(point, with: nil) else { return true }
        for case let scroll as UIScrollView in sequence(first: touched, next: { $0 === self.view ? nil : $0.superview }) {
            if scroll.contentOffset.y > 1 - scroll.adjustedContentInset.top || scroll.zoomScale > scroll.minimumZoomScale * 1.02 { return false }
        }
        return true
    }

    override func take(in room: UIView) {
        guard let place = file.place, let above = view.superview else { return }
        view.layoutIfNeeded()
        isFlying = true
        lift(true)
        let seen = paper.convert(paper.bounds, to: above)
        view.transform = .identity
        if let likeness = place.likeness {
            likeness.alpha = 0
            paper.addSubview(likeness)
            self.likeness = likeness
        }
        lay(view.convert(seen, from: above))
    }

    override func shape(as place: FilePlace?, in room: UIView) {
        guard let place, isFlying else { return super.shape(as: nil, in: room) }
        lay(place.convert(place.bounds, to: view))
        paper.cornerConfiguration = place.cornerConfiguration
        paper.backgroundColor = UIColor(Color.raised)
        likeness?.alpha = 1
        (content ?? arriving)?.alpha = 0
    }

    override func shapeAsItself() {
        super.shapeAsItself()
        lay(rest)
        // The corners of the screen hide them once it is there.
        paper.cornerConfiguration = .corners(radius: .fixed(form == nil ? Self.liftedCorner : 0))
        paper.backgroundColor = ground
        likeness?.alpha = 0
        (content ?? arriving)?.alpha = 1
    }

    override func settle() {
        likeness?.removeFromSuperview()
        likeness = nil
        isFlying = false
        content?.alpha = 1
        lift(false)
        lay(rest)
    }
}

private struct Arriving: View {
    let file: ViewedFile
    let failure: String?
    let onRetry: () -> Void
    @State private var isLong = false

    var body: some View {
        VStack(spacing: 14) {
            if let failure {
                Image(systemName: "exclamationmark.triangle").font(.largeHeading).foregroundStyle(Color.inkFaint)
                Text(failure).font(.detail).foregroundStyle(Color.inkSoft).multilineTextAlignment(.center)
                Button("Try Again", action: onRetry).buttonStyle(.bordered).buttonBorderShape(.capsule).tint(.ink)
            } else if isLong {
                Group {
                    if file.download.fraction > 0 { ProgressRing(fraction: file.download.fraction).padding(4) } else { ProgressView().controlSize(.large) }
                }
                .frame(width: 44, height: 44)
            }
        }
        .padding(24).frame(maxWidth: .infinity, maxHeight: .infinity)
        .task { if (try? await Task.sleep(for: .milliseconds(300))) != nil { withAnimation { isLong = true } } }
    }
}
#endif
