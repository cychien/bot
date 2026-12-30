import CoreGraphics

/// The path data that stones are drawn with: `M L H V Q T Z`, `h`, and `a` with one radius.
public enum SVGPath {
    public static func path(_ data: String) -> CGPath {
        let path = CGMutablePath()
        var reader = Reader(data)
        var command: Character = "M"
        var at = CGPoint.zero
        var control: CGPoint?
        while let next = reader.command(after: command) {
            command = next
            var bend: CGPoint?
            switch command {
            case "M":
                at = reader.point()
                path.move(to: at)
            case "L":
                at = reader.point()
                path.addLine(to: at)
            case "H":
                at.x = reader.number()
                path.addLine(to: at)
            case "h":
                at.x += reader.number()
                path.addLine(to: at)
            case "V":
                at.y = reader.number()
                path.addLine(to: at)
            case "Q":
                let middle = reader.point()
                at = reader.point()
                path.addQuadCurve(to: at, control: middle)
                bend = middle
            case "T":
                let middle = control.map { CGPoint(x: 2 * at.x - $0.x, y: 2 * at.y - $0.y) } ?? at
                at = reader.point()
                path.addQuadCurve(to: at, control: middle)
                bend = middle
            case "a":
                let radius = reader.number()
                _ = (reader.number(), reader.number())
                let (isLarge, isClockwise) = (reader.number() != 0, reader.number() != 0)
                let by = reader.point()
                let end = CGPoint(x: at.x + by.x, y: at.y + by.y)
                arc(in: path, from: at, to: end, radius: radius, isLarge: isLarge, isClockwise: isClockwise)
                at = end
            case "Z", "z":
                path.closeSubpath()
                at = path.currentPoint
            default:
                return path
            }
            control = bend
        }
        return path
    }

    private static func arc(in path: CGMutablePath, from start: CGPoint, to end: CGPoint, radius: CGFloat, isLarge: Bool, isClockwise: Bool) {
        let half = CGPoint(x: (end.x - start.x) / 2, y: (end.y - start.y) / 2)
        let reach = (half.x * half.x + half.y * half.y).squareRoot()
        guard reach > 0 else { return }
        let radius = max(radius, reach)
        let away = (radius * radius - reach * reach).squareRoot() / reach * (isLarge == isClockwise ? -1 : 1)
        let center = CGPoint(x: start.x + half.x - half.y * away, y: start.y + half.y + half.x * away)
        path.addArc(center: center, radius: radius, startAngle: atan2(start.y - center.y, start.x - center.x), endAngle: atan2(end.y - center.y, end.x - center.x), clockwise: !isClockwise)
    }

    private struct Reader {
        private let text: [Character]
        private var i = 0

        init(_ text: String) { self.text = Array(text) }

        /// The next command, or the last one again when only more numbers follow it.
        mutating func command(after last: Character) -> Character? {
            skip()
            guard i < text.count else { return nil }
            guard text[i].isLetter else { return last == "M" ? "L" : last }
            defer { i += 1 }
            return text[i]
        }

        mutating func point() -> CGPoint {
            let x = number()
            return CGPoint(x: x, y: number())
        }

        mutating func number() -> CGFloat {
            skip()
            let start = i
            var hasPoint = false
            while i < text.count {
                let c = text[i]
                if c == "." {
                    if hasPoint { break }
                    hasPoint = true
                } else if c == "-" {
                    if i > start { break }
                } else if !c.isNumber {
                    break
                }
                i += 1
            }
            return Double(String(text[start..<i])).map { CGFloat($0) } ?? 0
        }

        private mutating func skip() { while i < text.count, text[i] == " " || text[i] == "," || text[i] == "\n" { i += 1 } }
    }
}
