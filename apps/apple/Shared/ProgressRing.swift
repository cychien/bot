import SwiftUI

struct ProgressRing: View {
    let fraction: Double
    private static let line = StrokeStyle(lineWidth: 2.5, lineCap: .round)

    var body: some View {
        Circle().trim(from: 0, to: max(0.04, fraction)).stroke(style: Self.line).rotationEffect(.degrees(-90))
            .background { Circle().stroke(style: Self.line).opacity(0.15) }
            .animation(.linear(duration: 0.2), value: fraction)
    }
}
