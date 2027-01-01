import BuckyKit
import ImageIO
import SwiftUI

/// Pictures at the size they are shown, kept while there is memory for them.
final class Pictures {
    static let face = 256
    private let files: Files
    private let kept = NSCache<NSString, CGImage>()

    init(files: Files) {
        self.files = files
        kept.totalCostLimit = 96 * 1024 * 1024
    }

    /// A bot's picture, from its address or the data in it. `side`: the longest side to draw, in pixels.
    func image(_ source: String, side: Int = face) async -> Image? {
        let name = side == Self.face ? source : "\(source)@\(side)"
        if let known = kept.object(forKey: name as NSString) { return Image(decorative: known, scale: 1) }
        let data: Data? = if source.hasPrefix("data:"), let comma = source.firstIndex(of: ",") {
            Data(base64Encoded: String(source[source.index(after: comma)...]))
        } else {
            try? await Data(contentsOf: files.get(files.avatar(source), key: source, name: "avatar").file)
        }
        guard let data, let image = await Thumbnail.decode(CGImageSourceCreateWithData(data as CFData, nil), side: side) else { return nil }
        keep(image, name)
        return Image(decorative: image, scale: 1)
    }

    func holds(_ source: String) -> Bool { kept.object(forKey: source as NSString) != nil }

    /// A bot's face to stand among words. Nil until `image` has loaded its picture.
    func face(seed: String, picture: String?, side: CGFloat, scale: CGFloat) -> Image? {
        let name = "\(picture ?? seed)@\(side)x\(scale)"
        if let known = kept.object(forKey: name as NSString) { return Image(decorative: known, scale: scale) }
        let loaded = picture.flatMap { kept.object(forKey: $0 as NSString) }
        if picture != nil, loaded == nil { return nil }
        let renderer = ImageRenderer(content: ZStack {
            if let loaded { Image(decorative: loaded, scale: 1).resizable().scaledToFill().frame(width: side, height: side).clipShape(.rect(cornerRadius: side * 0.26, style: .continuous)) } else { StoneView(seed: seed) }
        }.frame(width: side, height: side))
        renderer.scale = scale
        guard let image = renderer.cgImage else { return nil }
        keep(image, name)
        return Image(decorative: image, scale: scale)
    }

    /// `side`: the longest side to draw, in pixels.
    func picture(_ attachment: Attachment, side: Int) async throws -> CGImage {
        let name = "\(attachment.key)@\(side)"
        if let known = kept.object(forKey: name as NSString) { return known }
        let file = try await files.get(attachment).file
        guard let image = await Thumbnail.decode(CGImageSourceCreateWithURL(file as CFURL, nil), side: side) else { throw APIError("This picture can’t be shown.") }
        keep(image, name)
        return image
    }

    func known(_ attachment: Attachment, side: Int) -> CGImage? { kept.object(forKey: "\(attachment.key)@\(side)" as NSString) }

    private func keep(_ image: CGImage, _ name: String) { kept.setObject(image, forKey: name as NSString, cost: image.bytesPerRow * image.height) }
}
