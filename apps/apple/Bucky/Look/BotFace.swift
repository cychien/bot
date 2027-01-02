import BuckyKit
import SwiftUI

/// A bot's picture, or the stone it was made with.
struct BotFace: View {
    /// A list cuts off what leaves its row, so a large face that plays keeps this much free above it.
    static let jump: CGFloat = 32

    let bot: Bot
    var size: CGFloat = 40
    var news: Int?
    /// What its owner should know of it, which it acts out.
    var doing: BotStatus.Kind?
    var isLively = false
    var isNoticed = false

    @Environment(AppModel.self) private var app
    @State private var picture: Image?

    var body: some View {
        Group {
            if bot.avatar != nil, let picture {
                picture.resizable().scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(.rect(cornerRadius: size * 0.26, style: .continuous))
                    .overlay { RoundedRectangle(cornerRadius: size * 0.26, style: .continuous).strokeBorder(.black.opacity(0.08)) }
            } else {
                StoneView(seed: bot.seed, life: life, news: news, isLively: isLively, isNoticed: isNoticed)
                    .frame(width: size, height: size)
            }
        }
        .task(id: bot.avatar) { picture = await bot.avatar.asyncMap { await app.pictures.image($0) } ?? nil }
        .accessibilityHidden(true)
    }

    private var life: StoneView.Life {
        switch bot.state {
        case .making: .making
        case .ready: doing == .working ? .working : doing == .needs ? .asking : .awake
        default: .still
        }
    }
}

extension Optional {
    func asyncMap<T>(_ transform: (Wrapped) async -> T) async -> T? {
        if let self { return await transform(self) }
        return nil
    }
}
