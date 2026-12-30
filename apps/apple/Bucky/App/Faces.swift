import BuckyKit
import SwiftUI

/// The bots' faces as pictures on this device, which notices and the share sheet show beside their names.
final class Faces {
    private static let side = 192.0
    private static let drawn = "faces-drawn"

    private let shelf: Shelf
    private let pictures: Pictures

    init(shelf: Shelf, pictures: Pictures) { (self.shelf, self.pictures) = (shelf, pictures) }

    static func forget() { UserDefaults.standard.removeObject(forKey: drawn) }

    /// Draws those that changed.
    func keep(_ bots: [Bot]) async {
        var known = UserDefaults.standard.dictionary(forKey: Self.drawn) as? [String: String] ?? [:]
        for bot in bots where known[bot.id] != bot.avatar ?? bot.avatarSeed {
            guard !Task.isCancelled else { return }
            let picture = await bot.avatar.asyncMap { await pictures.image($0) } ?? nil
            if bot.avatar != nil, picture == nil { continue }
            let renderer = ImageRenderer(content: face(bot, picture))
            renderer.isOpaque = true
            guard let image = renderer.cgImage, let data = Self.png(image) else { continue }
            shelf.keep(face: data, of: bot.id)
            known[bot.id] = bot.avatar ?? bot.avatarSeed
            UserDefaults.standard.set(known, forKey: Self.drawn)
        }
    }

    /// The system cuts it into a circle, so a stone stands clear of the edge.
    private func face(_ bot: Bot, _ picture: Image?) -> some View {
        ZStack {
            Color(white: 0.95)
            if let picture { picture.resizable().scaledToFill() } else { StoneView(seed: bot.avatarSeed).frame(width: Self.side * 0.68, height: Self.side * 0.68) }
        }
        .frame(width: Self.side, height: Self.side).clipped()
        .environment(\.colorScheme, .light)
    }

    private static func png(_ image: CGImage) -> Data? {
        #if os(macOS)
        NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
        #else
        UIImage(cgImage: image).pngData()
        #endif
    }
}
