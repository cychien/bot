import CoreGraphics
import Testing
@testable import BuckyKit

@Suite("Path data") struct PathTests {
    @Test func readsWhatStonesUse() {
        #expect(SVGPath.path("M1 2L3 4H10V-5Z").boundingBox == CGRect(x: 1, y: -5, width: 9, height: 9))
        let specks = SVGPath.path("M-16-30.5h.5M-19.5 -27.5h.5").boundingBox
        #expect(specks == CGRect(x: -19.5, y: -30.5, width: 4, height: 3))
        #expect(SVGPath.path("M0 0Q5 10 10 0T20 0").currentPoint == CGPoint(x: 20, y: 0))
    }

    @Test func drawsACircleOfTwoArcs() {
        let circle = SVGPath.path("M-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0").boundingBoxOfPath
        #expect(abs(circle.width - 6) < 0.01 && abs(circle.height - 6) < 0.01)
        #expect(abs(circle.midX) < 0.01 && abs(circle.midY) < 0.01)
    }

    @Test func fillsEveryStone() {
        for seed in 0..<200 {
            let stone = StoneDesign(seed: "\(seed)")
            let box = SVGPath.path(stone.path).boundingBoxOfPath
            #expect(box.width > 40 && box.height > 40 && box.width <= stone.width + 1 && box.height <= stone.height + 1, "\(seed): \(box) in \(stone.width)x\(stone.height)")
        }
    }
}
