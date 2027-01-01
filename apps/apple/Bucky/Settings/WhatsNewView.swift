#if os(iOS)
import BuckyKit
import SwiftUI

/// Every update there was, the newest first.
struct WhatsNewView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 32) {
                if let updates = app.account.updates {
                    if updates.isEmpty { Text("Updates to Bucky will show here.").foregroundStyle(Color.inkFaint) }
                    ForEach(updates) { update in
                        if update.id != updates.first?.id { Divider().overlay(Color.line) }
                        UpdateView(update: update)
                    }
                } else { LoadingRow(problem: app.account.problem) }
            }
            .frame(maxWidth: 640, alignment: .leading)
            .padding(.horizontal, 20).padding(.vertical, 12)
            .frame(maxWidth: .infinity)
        }
        .background(Color.page.ignoresSafeArea())
        .navigationTitle("What’s new").toolbarTitleDisplayMode(.inline)
        .task(id: app.isOnline) { if app.isOnline { await app.account.loadUpdates() } }
        .refreshable { await app.account.loadUpdates() }
    }
}

private struct UpdateView: View {
    let update: Announcement

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: day).font(.note).foregroundStyle(Color.inkFaint)
            Text(verbatim: update.title).font(.title3.weight(.semibold)).padding(.top, 4).accessibilityAddTraits(.isHeader)
            Text(verbatim: update.body).foregroundStyle(Color.inkSoft).padding(.top, 6)
            if let source = update.picture { AnnouncementPicture(source: source, radius: 16).padding(.top, 16) }
            if let details = update.details { RichTextView(text: details).padding(.top, 16) }
        }
    }

    private var day: String {
        update.publishedAt.map { Date(timeIntervalSince1970: Double($0) / 1000).formatted(.dateTime.year().month(.wide).day().locale(Locale(identifier: "en_US"))) } ?? "Draft"
    }
}
#endif
