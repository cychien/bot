import CoreGraphics

/// How wide the tabs beside each other are: as wide as their names while there is room, then the longest give way first,
/// down to a width that still shows a few letters. The open one keeps more of its name.
public enum TabWidths {
    public static let range: ClosedRange<CGFloat> = 72...224
    public static let open: CGFloat = 120

    public static func fit(_ wanted: [CGFloat], open: Int?, in room: CGFloat) -> [CGFloat] {
        let ideal = wanted.map { min(max($0, range.lowerBound), range.upperBound) }
        let least = ideal.enumerated().map { $0 == open ? min($1, Self.open) : range.lowerBound }
        func widths(upTo cap: CGFloat) -> [CGFloat] { zip(ideal, least).map { max($1, min($0, cap)) } }
        guard ideal.reduce(0, +) > room else { return ideal }
        var (low, high) = (range.lowerBound, range.upperBound)
        for _ in 0..<20 {
            let cap = (low + high) / 2
            if widths(upTo: cap).reduce(0, +) > room { high = cap } else { low = cap }
        }
        return widths(upTo: low)
    }
}
