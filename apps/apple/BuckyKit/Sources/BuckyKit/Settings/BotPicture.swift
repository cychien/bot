import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A bot's picture is stored with the bot, so it is made small before it leaves the device.
public enum BotPicture {
    static let side = 256
    /// Of the whole data URL, as the server counts it.
    static let limit = 100 * 1024

    public static func dataURL(from data: Data) throws -> String {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 1024] as CFDictionary),
              let square = square(image) else { throw APIError("Could not read this image.") }
        for quality in [0.86, 0.6] {
            let url = jpeg(square, quality).map { "data:image/jpeg;base64,\($0.base64EncodedString())" }
            if let url, url.utf8.count <= limit { return url }
        }
        throw APIError("This image has too much detail. Choose another one.")
    }

    /// Its middle, on white: JPEG has no transparency and would turn it black.
    private static func square(_ image: CGImage) -> CGImage? {
        guard let context = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        context.setFillColor(CGColor(gray: 1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: side, height: side))
        context.interpolationQuality = .high
        let scale = CGFloat(side) / CGFloat(min(image.width, image.height))
        let size = CGSize(width: CGFloat(image.width) * scale, height: CGFloat(image.height) * scale)
        context.draw(image, in: CGRect(x: (CGFloat(side) - size.width) / 2, y: (CGFloat(side) - size.height) / 2, width: size.width, height: size.height))
        return context.makeImage()
    }

    private static func jpeg(_ image: CGImage, _ quality: Double) -> Data? {
        let data = NSMutableData()
        guard let target = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(target, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        return CGImageDestinationFinalize(target) ? data as Data : nil
    }
}
