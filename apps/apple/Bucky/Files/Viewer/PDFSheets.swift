#if os(iOS)
import PDFKit
import SwiftUI

/// The pages of a PDF under each other, as wide as the screen.
final class PDFSheets: PDFView, FittingContent {
    private var isTouched = false
    private var insets = UIEdgeInsets.zero
    private var laidOut = CGSize.zero
    private var scroll: UIScrollView?
    private let number = UILabel()
    private let glass = UIVisualEffectView(effect: UIGlassEffect())
    private var hiding: Task<Void, Never>?
    private var moving: NSKeyValueObservation?

    init(_ document: PDFDocument) {
        super.init(frame: CGRect(x: 0, y: 0, width: 375, height: 700))
        backgroundColor = UIColor(Color.subtle)
        pageShadowsEnabled = false
        pageBreakMargins = UIEdgeInsets(top: 0, left: 0, bottom: 8, right: 0)
        self.document = document
        autoScales = true
        scroll = firstScrollView
        scroll?.contentInsetAdjustmentBehavior = .never
        scroll?.panGestureRecognizer.addTarget(self, action: #selector(touched))
        addGestureRecognizer(SideDrag())
        number.font = .monospacedDigitSystemFont(ofSize: 13, weight: .medium)
        number.textColor = UIColor(Color.ink)
        glass.cornerConfiguration = .capsule()
        glass.isUserInteractionEnabled = false
        glass.alpha = 0
        glass.contentView.addSubview(number)
        addSubview(glass)
        moving = scroll?.observe(\.contentOffset) { [weak self] _, _ in MainActor.assumeIsolated { self?.tellPage() } }
    }

    required init?(coder: NSCoder) { nil }

    func fit(_ insets: UIEdgeInsets) {
        self.insets = insets
        laidOut = .zero
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        minScaleFactor = scaleFactorForSizeToFit
        bringSubviewToFront(glass)
        glass.center = CGPoint(x: bounds.midX, y: bounds.maxY - insets.bottom - 28)
        guard laidOut != bounds.size, let scroll else { return }
        laidOut = bounds.size
        scroll.contentInset = insets
        scroll.verticalScrollIndicatorInsets = insets
        if !isTouched { scroll.contentOffset.y = -insets.top }
    }

    @objc private func touched() { isTouched = true }

    private func tellPage() {
        guard let document, document.pageCount > 1, let page = page(for: CGPoint(x: bounds.midX, y: bounds.midY), nearest: true), scroll?.isTracking == true || scroll?.isDecelerating == true else { return }
        number.text = "Page \(document.index(for: page) + 1) of \(document.pageCount)"
        number.sizeToFit()
        glass.bounds.size = CGSize(width: number.bounds.width + 24, height: 32)
        number.center = CGPoint(x: glass.bounds.midX, y: glass.bounds.midY)
        UIView.animate(withDuration: 0.15) { self.glass.alpha = 1 }
        hiding?.cancel()
        hiding = Task { [weak self] in
            guard (try? await Task.sleep(for: .seconds(1.5))) != nil else { return }
            UIView.animate(withDuration: 0.3) { self?.glass.alpha = 0 }
        }
    }

}

/// Goes to the next file. PDFKit's own scrolling would keep every drag to the side, also when there is nothing there.
private final class SideDrag: UIPanGestureRecognizer, UIGestureRecognizerDelegate {
    init() {
        super.init(target: nil, action: nil)
        delegate = self
        cancelsTouchesInView = false
    }

    func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
        guard let sheets = view as? PDFView else { return false }
        let speed = velocity(in: sheets)
        return abs(speed.x) > abs(speed.y) && sheets.scaleFactor <= sheets.scaleFactorForSizeToFit * 1.02
    }

    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        other is UIPanGestureRecognizer && isWithin(other)
    }

    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { !isWithin(other) }

    private func isWithin(_ other: UIGestureRecognizer) -> Bool { view.map { other.view?.isDescendant(of: $0) == true } ?? false }
}

private extension UIView {
    var firstScrollView: UIScrollView? { self as? UIScrollView ?? subviews.lazy.compactMap(\.firstScrollView).first }
}
#endif
