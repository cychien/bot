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
        MacSheet(title: "History") {
            VStack(spacing: 8) {
                FocusBox {
                    HStack(spacing: 8) {
                        GlyphView(.search, size: 16).foregroundStyle(Color.inkFaint)
                        TextField("Search sessions", text: $search, prompt: .hint("Search sessions")).textFieldStyle(.plain)
                    }
                }
                .padding(.horizontal, DialogHead.margin)
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(days, id: \.title) { day in
                            Text(day.title).font(.small.weight(.medium)).foregroundStyle(Color.inkFaint).padding(.horizontal, 10).padding(.top, 14).padding(.bottom, 4).accessibilityAddTraits(.isHeader)
                            ForEach(day.items) { row($0) }
                        }
                        if next != nil { ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(12).onAppear { Task { await more() } } }
                    }
                    .padding(.horizontal, DialogHead.margin - 10).padding(.bottom, 20)
                }
                .overlay { state }
            }
            .padding(.top, 16)
        } acts: {}
            .frame(width: 560, height: 560)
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

    #if os(iOS)
    private var list: some View {
        List {
            ForEach(days, id: \.title) { day in Section(day.title) { ForEach(day.items) { row($0) } } }
            if next != nil { ProgressView().frame(maxWidth: .infinity).listRowSeparator(.hidden).onAppear { Task { await more() } } }
        }
        .listStyle(.plain)
        .overlay { state }
    }
    #endif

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
            #if os(macOS)
            HistoryRow(title: session.title.isEmpty ? "New session" : session.title, line: item.line, mark: mark, word: session.id == app.route.session ? nil : word(mark), isOpen: session.id == app.route.session, at: session.lastActivityAt)
            #else
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    if let mark { MarkDot(mark: mark) }
                    Text(session.title.isEmpty ? "New session" : session.title).font(.chat.weight(.medium)).lineLimit(1)
                    Spacer(minLength: 8)
                    Text(word(mark) ?? Moments.short(session.lastActivityAt)).font(.note).foregroundStyle(mark == .needs ? Color.attention : mark == .unread ? Color.good : Color.inkFaint)
                }
                if !item.line.isEmpty { Text(item.line).font(.note).foregroundStyle(Color.inkFaint).lineLimit(1) }
            }
            .padding(.vertical, 3).contentShape(.rect)
            #endif
        }
        .buttonStyle(.plain)
        #if os(iOS)
        .swipeActions(edge: .trailing, allowsFullSwipe: true) { if mark == .unread { Button("Read", systemImage: "envelope.open") { app.markRead(session) }.tint(.inkSoft) } }
        #endif
        .contextMenu { if mark == .unread { Button("Mark as read", systemImage: "envelope.open") { app.markRead(session) } } }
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

#if os(macOS)
private struct HistoryRow: View {
    let title: String
    let line: String
    let mark: Store.Mark?
    let word: String?
    let isOpen: Bool
    let at: Milliseconds
    @State private var isOver = false

    var body: some View {
        HStack(spacing: 12) {
            SessionIcon(mark: mark, size: 18)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: title).font(.row).lineLimit(1)
                if !line.isEmpty { Text(verbatim: line).font(.rowDetail).foregroundStyle(Color.inkFaint).lineLimit(1) }
            }
            Spacer(minLength: 8)
            Text(verbatim: isOpen ? "Open" : word ?? Moments.short(at)).font(.small).foregroundStyle(isOpen ? Color.inkFaint : mark == .needs ? Color.attention : mark == .unread ? .good : .inkFaint)
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .background(Color.ink.opacity(isOver || isOpen ? 0.05 : 0), in: .rect(cornerRadius: 10, style: .continuous))
        .contentShape(.rect)
        .onHover { isOver = $0 }
    }
}
#endif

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
