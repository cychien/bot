import BuckyKit
import SwiftUI

/// Every session of a bot, by when it was last used, found by its name or by anything said in it.
struct HistoryView: View {
    let bot: Bot
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var items: [SessionItem]?
    @State private var next: String?
    @State private var problem: String?
    @State private var isLoading = false

    var body: some View {
        page.task(id: search) {
            if !search.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
            if !Task.isCancelled { await load() }
        }
    }

    #if os(macOS)
    private var page: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(Color.inkFaint).accessibilityHidden(true)
                TextField("Search sessions", text: $search, prompt: .hint("Search sessions")).textFieldStyle(.plain)
            }
            .padding(.horizontal, 12).frame(height: 34).background(Color.field, in: .capsule).padding(12)
            list
        }
        .frame(width: 380, height: 480)
    }
    #else
    private var page: some View {
        NavigationStack {
            list
                .searchable(text: $search, prompt: "Search sessions")
                .navigationTitle("History").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done", role: .close) { dismiss() } } }
        }
    }
    #endif

    private var list: some View {
        List {
            ForEach(days, id: \.title) { day in
                Section(day.title) { ForEach(day.items) { row($0) } }
            }
            if next != nil { ProgressView().frame(maxWidth: .infinity).listRowSeparator(.hidden).onAppear { Task { await more() } } }
        }
        .listStyle(.plain)
        #if os(macOS)
        .scrollContentBackground(.hidden)
        #endif
        .overlay { state }
    }

    @ViewBuilder private var state: some View {
        if let problem, items?.isEmpty != false {
            ContentUnavailableView { Label("Couldn’t load sessions", systemImage: "wifi.slash") } description: { Text(problem) } actions: { Button("Try again") { Task { await load() } }.buttonStyle(.cardSecondary) }
        } else if items == nil { ProgressView().controlSize(.large) } else if items?.isEmpty == true {
            if search.isEmpty { ContentUnavailableView("No sessions yet", systemImage: "clock") } else { ContentUnavailableView.search(text: search) }
        }
    }

    private func row(_ item: SessionItem) -> some View {
        let session = app.store.sessions[item.tab.id] ?? item.tab
        let mark = app.store.mark(of: session)
        return Button {
            app.store.take(session)
            app.open(bot.id, session: session.id, message: item.message)
            dismiss()
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    if let mark { MarkDot(mark: mark) }
                    Text(session.title.isEmpty ? "New session" : session.title).font(.body.weight(.medium)).lineLimit(1)
                    Spacer(minLength: 8)
                    Text(word(mark) ?? Moments.short(session.lastActivityAt)).font(.footnote).foregroundStyle(mark == .needs ? Color.attention : mark == .unread ? Color.good : Color.inkFaint)
                }
                if !item.line.isEmpty { Text(item.line).font(.footnote).foregroundStyle(Color.inkFaint).lineLimit(1) }
            }
            .padding(.vertical, 3).contentShape(.rect)
        }
        .buttonStyle(.plain)
    }

    private func word(_ mark: Store.Mark?) -> String? {
        switch mark {
        case .needs: "Needs you"
        case .running: "Working"
        case .queued: "Waiting"
        case .unread: "New reply"
        case nil: nil
        }
    }

    private struct Day { let title: String; let items: [SessionItem] }

    private var days: [Day] {
        let calendar = Calendar.current
        let groups = Dictionary(grouping: items ?? []) { item in
            let date = Date(milliseconds: item.tab.lastActivityAt)
            return calendar.isDateInToday(date) ? 0 : calendar.isDateInYesterday(date) ? 1 : 2
        }
        return ["Today", "Yesterday", "Earlier"].enumerated().compactMap { at, title in groups[at].map { Day(title: title, items: $0) } }
    }

    private func load() async {
        do {
            let page = try await app.client.sessions(bot: bot.id, list: .history, before: nil, search: search.trimmingCharacters(in: .whitespaces))
            guard !Task.isCancelled else { return }
            (items, next, problem) = (page.items, page.next, nil)
        } catch is CancellationError {
        } catch { problem = error.localizedDescription; items = items ?? [] }
    }

    private func more() async {
        guard let next, !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        guard let page = try? await app.client.sessions(bot: bot.id, list: .history, before: next, search: search.trimmingCharacters(in: .whitespaces)) else { return }
        items = (items ?? []) + page.items
        self.next = page.next
    }
}

struct MarkDot: View {
    let mark: Store.Mark

    var body: some View {
        Group {
            switch mark {
            case .needs: Circle().fill(Color.attention)
            case .running: Spinner(color: .hat, line: 2)
            case .queued: Circle().strokeBorder(Color.inkFaint, lineWidth: 1.5)
            case .unread: Circle().fill(Color.good)
            }
        }
        .frame(width: 9, height: 9)
    }
}
