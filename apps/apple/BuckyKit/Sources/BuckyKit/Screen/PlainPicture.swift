import CoreVideo
import Foundation

/// The screen of a machine that sends pixels rather than video, put together from the parts that changed.
struct PlainPicture {
    private static let bytesPerPixel = 4

    private var (width, height) = (0, 0)
    private var pixels: [UInt8] = []
    private var isChanged = false

    mutating func resize(width: Int, height: Int) {
        guard (width, height) != (self.width, self.height) else { return }
        (self.width, self.height) = (width, height)
        pixels = []
        isChanged = false
    }

    mutating func draw(_ bytes: Data, at place: RFB.Place) {
        guard place.x + place.width <= width, place.y + place.height <= height else { return }
        if pixels.isEmpty { pixels = [UInt8](repeating: 0, count: width * height * Self.bytesPerPixel) }
        let row = place.width * Self.bytesPerPixel
        for line in 0..<place.height {
            let from = bytes.startIndex + line * row
            let to = ((place.y + line) * width + place.x) * Self.bytesPerPixel
            pixels.replaceSubrange(to..<to + row, with: bytes[from..<from + row])
        }
        isChanged = true
    }

    /// What an update came to, or nil when it brought no pixels.
    mutating func finished() -> CVPixelBuffer? {
        guard isChanged else { return nil }
        isChanged = false
        var made: CVPixelBuffer?
        CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as CFDictionary, &made)
        guard let made else { return nil }
        CVPixelBufferLockBaseAddress(made, [])
        defer { CVPixelBufferUnlockBaseAddress(made, []) }
        guard let base = CVPixelBufferGetBaseAddress(made) else { return nil }
        let (row, stride) = (width * Self.bytesPerPixel, CVPixelBufferGetBytesPerRow(made))
        pixels.withUnsafeBytes { from in for line in 0..<height { memcpy(base + line * stride, from.baseAddress! + line * row, row) } }
        return made
    }
}
