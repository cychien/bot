import BuckyKit
import SwiftUI

/// What bots finished and what they need. Like mail: what was seen stays, and only loses its dot.
struct InboxView: View {
    @Environment(AppModel.self) private var app
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var width
    private let insets = EdgeInsets(top: 13, leading: 20, bottom: 13, trailing: 16)
    #else
    @State private var width: CGFloat = 0
    /// A list adds the rest of its own accord.
    private var margin: CGFloat { max(PageColumn.margin, (width - PageColumn.width) / 2) - 8 }
    private var insets: EdgeInsets { EdgeInsets(top: 12, leading: margin, bottom: 12, trailing: margin) }
    #endif
    /// What was loaded of each list, so that going from one to the other shows it at once.
    @State private var pages: [Bool: InboxPage] = [:]
    @State private var problem = false
    @State private var isLoading = false

    private var isFiltered: Bool { app.route.isInboxFiltered }
    private var page: InboxPage? { pages[isFiltered] }

    var body: some View {
        @Bindable var route = app.route
        List {
            #if os(iOS)
            filter($route.isInboxFiltered).frame(maxWidth: 420)
                .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 8, trailing: 16)).listRowSeparator(.hidden).listRowBackground(Color.clear)
            #else
            VStack(alignment: .leading, spacing: 14) {
                PageTitle(title: "Inbox")
                HStack {
                    Segments(name: "Filter inbox", choices: [("All", false), ("Needs you", true)], choice: $route.isInboxFiltered)
                    Spacer(minLength: 0)
                    if app.store.inboxUnread > 0, !isFiltered { Button("Mark all as read", action: readAll).buttonStyle(.cardGhost).disabled(!app.isOnline) }
                }
            }
            .listRowInsets(EdgeInsets(top: PageColumn.top, leading: margin, bottom: 8, trailing: margin)).listRowSeparator(.hidden).listRowBackground(Color.clear)
            #endif
            Section {
                ForEach(page?.items ?? []) { item in
                    InboxRow(item: item, bot: app.store.bot(item.bot), onOpen: { open(item) }, onDismiss: { dismiss(item) })
                        .listRowInsets(insets)
                        .listRowBackground(Color.clear)
                        .listRowSeparatorTint(.line)
                        .alignmentGuide(.listRowSeparatorTrailing) { $0.width }
                        .swipeActions(edge: .trailing) {
                            if item.isDismissible { Button("Dismiss", systemImage: "xmark") { dismiss(item) }.tint(.inkSoft) } else if !item.read, !item.needsOwner {
                                Button("Read", systemImage: "envelope.open") { read(item) }.tint(.inkSoft)
                            }
                        }
                        .onAppear { if item.id == page?.items.last?.id { more() } }
                }
            } footer: {
                if page != nil, isLoading, page?.more == true { ProgressView().controlSize(.small).frame(maxWidth: .infinity) }
            }
        }
        .listStyle(.plain)
        #if os(macOS)
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
        #endif
        .background(Color.page)
        .overlay { if page?.items.isEmpty != false { empty } }
        .tabTitle("Inbox")
        #if os(iOS)
        .toolbar {
            if app.store.inboxUnread > 0, !isFiltered {
                ToolbarItem(placement: .primaryAction) { Button("Mark all as read", systemImage: "envelope.open", action: readAll).disabled(!app.isOnline).help("Mark all as read") }
            }
        }
        #endif
        .refreshable { await load() }
        .task(id: Reading(isFiltered: isFiltered, revision: app.store.inboxRevision, isOnline: app.isOnline)) { await load() }
    }

    #if os(iOS)
    private func filter(_ isFiltered: Binding<Bool>) -> some View {
        Picker("Filter inbox", selection: isFiltered) {
            Text("All").tag(false)
            Text("Needs you").tag(true)
        }
        .pickerStyle(.segmented).labelsHidden()
    }
    #endif

    private struct Reading: Hashable { let isFiltered: Bool, revision: Int, isOnline: Bool }

    @ViewBuilder private var empty: some View {
        if let page, page.items.isEmpty {
            VStack(spacing: 8) {
                Image(systemName: "tray").font(.system(size: 34, weight: .light)).foregroundStyle(Color.inkFaint).padding(.bottom, 6)
                Text(isFiltered ? "Nothing is waiting for you" : "Your inbox is empty").font(.heading)
                Text(isFiltered ? "Questions, requests and anything else that keeps a bot from going on will appear here." : "Finished work, automation results and anything a bot needs from you will appear here.")
                    .font(.detail).foregroundStyle(Color.inkFaint).multilineTextAlignment(.center).frame(maxWidth: 300)
            }
            .padding(32)
        } else if problem {
            VStack(spacing: 12) {
                Text("Couldn’t load your inbox.").foregroundStyle(Color.inkSoft)
                Button("Try again") { Task { await load() } }.buttonStyle(.cardSecondary)
            }
            .font(.detail)
        } else if !app.isOnline {
            Text("You’re offline. Your inbox shows here once you’re back.").font(.detail).foregroundStyle(Color.inkSoft).multilineTextAlignment(.center).padding(40)
        } else { ProgressView().controlSize(.large) }
    }

    /// Reads again as many as are on screen, since any of them may have changed.
    private func load() async {
        guard app.isOnline else { return }
        let filter = isFiltered
        let wanted = pages[filter]?.items.count ?? 0
        isLoading = true
        defer { isLoading = false }
        do {
            var fresh = try await app.client.inbox(needsYou: filter, before: nil)
            while fresh.more, fresh.items.count < wanted, let last = fresh.items.last { fresh.add(try await app.client.inbox(needsYou: filter, before: last.id)) }
            guard !Task.isCancelled else { return }
            problem = false
            withAnimation(pages[filter] == nil ? nil : .snappy) { pages[filter] = fresh }
        } catch { if !Task.isCancelled { problem = true } }
    }

    private func more() {
        guard !isLoading, app.isOnline, let page, page.more, let last = page.items.last else { return }
        let filter = isFiltered
        isLoading = true
        Task {
            defer { isLoading = false }
            guard let next = try? await app.client.inbox(needsYou: filter, before: last.id), pages[filter]?.items.last?.id == last.id else { return }
            pages[filter]?.add(next)
        }
    }

    private func open(_ item: InboxItem) {
        #if os(iOS)
        let home = width == .compact ? Route.Section.inbox : .bots
        #else
        let home = Route.Section.bots
        #endif
        app.open(item.bot, session: item.tab, message: item.id, from: home)
        mark { $0.id == item.id }
    }

    // These show here at once: the server's answer comes a moment later and says the same.

    private func read(_ item: InboxItem) {
        guard app.send(.inboxRead(id: item.id, through: false)) else { return }
        mark { $0.id == item.id }
    }

    private func readAll() {
        guard let newest = page?.items.first?.id, app.send(.inboxRead(id: newest, through: true)) else { return }
        mark { _ in true }
    }

    private func mark(_ isRead: (InboxItem) -> Bool) {
        withAnimation(.snappy) {
            for (filter, page) in pages { for (at, item) in page.items.enumerated() where !item.read && isRead(item) { pages[filter]?.items[at].read = true } }
        }
    }

    private func dismiss(_ item: InboxItem) {
        guard app.send(.inboxDismiss(id: item.id)) else { return }
        withAnimation(.snappy) { for filter in pages.keys { pages[filter]?.items.removeAll { $0.id == item.id } } }
    }
}

private extension InboxPage {
    mutating func add(_ next: InboxPage) {
        let known = Set(items.map(\.id))
        items += next.items.filter { !known.contains($0.id) }
        more = next.more && !next.items.isEmpty
    }
}

private struct InboxRow: View {
    let item: InboxItem
    let bot: Bot?
    let onOpen: () -> Void
    let onDismiss: () -> Void

    private static let symbols = [
        "finished": "checkmark.circle", "routine": "clock", "trigger": "bolt", "question": "questionmark.bubble", "review": "arrow.trianglehead.pull", "pull": "arrow.trianglehead.pull",
        "approval": "checkmark.shield", "connection": "link", "error": "exclamationmark.circle", "blocked": "exclamationmark.circle", "native": "exclamationmark.circle",
    ]

    #if os(macOS)
    private static let (side, detail) = (CGFloat(36), Font.note)
    #else
    private static let (side, detail) = (CGFloat(42), Font.detail)
    #endif

    private var isMarked: Bool { item.needsOwner || !item.read }

    var body: some View {
        Button(action: onOpen) {
            HStack(alignment: .top, spacing: 14) {
                face
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        #if os(macOS)
                        Text(verbatim: item.headline).font(.detail.weight(isMarked ? .semibold : .medium)).lineLimit(2)
                        #else
                        Text(verbatim: item.headline).fontWeight(isMarked ? .semibold : .medium).lineLimit(2)
                        #endif
                        Spacer(minLength: 0)
                        Text(Moments.short(item.at)).font(.rowDetail).foregroundStyle(Color.inkFaint)
                    }
                    if !item.detail.isEmpty { Text(verbatim: item.detail).font(Self.detail).foregroundStyle(Color.inkSoft).lineLimit(3) }
                    HStack(spacing: 5) {
                        Image(systemName: Self.symbols[item.kind] ?? "bell").foregroundStyle(item.kind == "error" ? Color.bad : .inkFaint)
                        Text(verbatim: "\(item.source) · \(bot?.name ?? item.bot)").lineLimit(1)
                        if item.isDismissible {
                            Spacer(minLength: 0)
                            Button("Dismiss", action: onDismiss).buttonStyle(.textAction)
                        }
                    }
                    .font(.rowDetail).foregroundStyle(Color.inkFaint).padding(.top, 3)
                }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel([item.needsOwner ? "Needs you" : item.read ? nil : "Unread", item.headline, item.detail, item.source, bot?.name].compactMap(\.self).filter { !$0.isEmpty }.joined(separator: ", "))
    }

    private var face: some View {
        Group { if let bot { BotFace(bot: bot, size: Self.side) } else { Color.clear.frame(width: Self.side, height: Self.side) } }
            .overlay(alignment: .bottomTrailing) {
                Circle().fill(item.needsOwner ? Color.attention : .good).frame(width: 11, height: 11)
                    .padding(2.5).background(Color.page, in: .circle).offset(x: 3, y: 2)
                    .scaleEffect(isMarked ? 1 : 0.01).opacity(isMarked ? 1 : 0)
            }
    }
}
