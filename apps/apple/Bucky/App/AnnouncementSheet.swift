#if os(iOS)
import BuckyKit
import SwiftUI

/// What is new, on a card from the bottom that is as high as its words.
struct AnnouncementSheet: View {
    let news: Announcement
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var height: CGFloat = 420
    @State private var safeBottom: CGFloat = 0

    private static let inset: CGFloat = 10

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                art
                Text(verbatim: news.title).font(.title2.weight(.bold)).foregroundStyle(Color.ink).padding(.top, 22)
                    .accessibilityAddTraits(.isHeader)
                Text(verbatim: news.body).font(.body).foregroundStyle(Color.inkSoft).padding(.top, 8)
                Button {
                    dismiss()
                    app.route.isReadingNews = true
                } label: { Text("Learn more").font(.heading).foregroundStyle(Color.ownInk).frame(maxWidth: .infinity, minHeight: 28) }
                .prominentButton().controlSize(.large)
                .padding(.top, 26).padding(.bottom, 24)
            }
            .multilineTextAlignment(.center)
            .padding(.horizontal, 24)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollIndicators(.hidden)
        .overlay(alignment: .topTrailing) {
            Button("Close", systemImage: "xmark") { dismiss() }
                .labelStyle(.iconOnly).font(.system(size: 15, weight: .semibold)).buttonStyle(.glass).buttonBorderShape(.circle)
                .padding(Self.inset + 10)
        }
        .ignoresSafeArea(.container, edges: .bottom)
        .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.bottom } action: { safeBottom = $0 }
        .presentationDetents([.height(height - safeBottom)])
        .presentationBackground(Color.raised)
    }

    @ViewBuilder private var art: some View {
        if let source = news.picture {
            AnnouncementPicture(source: source, radius: 26).padding(.horizontal, Self.inset - 24).padding(.top, Self.inset)
        } else {
            Image("BuckyNews").resizable().scaledToFit().frame(height: 132).padding(.top, 36).accessibilityHidden(true)
        }
    }
}

/// Keeps its room until it is here, so that nothing moves when it comes.
struct AnnouncementPicture: View {
    let source: String
    let radius: CGFloat
    @Environment(AppModel.self) private var app
    @State private var picture: Image?

    var body: some View {
        Color.subtle.aspectRatio(16 / 9, contentMode: .fit)
            .overlay { picture?.resizable().scaledToFill().transition(.opacity) }
            .animation(.easeOut(duration: 0.2), value: picture == nil)
            .clipShape(.rect(cornerRadius: radius, style: .continuous))
            .accessibilityHidden(true)
            .task { picture = await app.pictures.image(source, side: 1280) }
    }
}
#endif
