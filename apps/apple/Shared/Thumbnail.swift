import Foundation
import ImageIO

/// Pictures decoded no larger than they are drawn.
enum Thumbnail {
    /// `side`: the longest side, in pixels.
    static func of(_ file: URL, side: Int) async -> CGImage? { await decode(CGImageSourceCreateWithURL(file as CFURL, nil), side: side) }

    @concurrent static func decode(_ source: sending CGImageSource?, side: Int) async -> sending CGImage? {
        guard let source else { return nil }
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: side, kCGImageSourceShouldCacheImmediately: true]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}
