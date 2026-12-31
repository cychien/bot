import BuckyKit
import SwiftUI
import UniformTypeIdentifiers
import WebKit

nonisolated struct ShownFile: Codable, Hashable {
    let url: URL
    var mime: String?

    var name: String { url.lastPathComponent }
    var kind: FileKind { FileKind(name: name, mime: mime) }

    var isPicture: Bool { type?.conforms(to: .image) == true && type?.conforms(to: .svg) == false }
    /// A film or a sound.
    var isPlayed: Bool { type?.conforms(to: .audiovisualContent) == true }
    private var type: UTType? {
        if let named = UTType(filenameExtension: url.pathExtension), !named.isDynamic { return named }
        return mime.flatMap { UTType(mimeType: $0) }
    }
}

/// What is in a file, as it is best shown.
enum FileContent {
    case markdown(String)
    case table(FileTable)
    case page(String)
    case text(String, isCode: Bool)
    case empty
    /// Only the system knows how to show it.
    case system

    @concurrent static func read(_ file: ShownFile) async -> FileContent {
        let kind = file.kind
        guard kind != .other, let text = try? String(contentsOf: file.url, encoding: .utf8) else { return .system }
        if text.allSatisfy(\.isWhitespace) { return .empty }
        return switch kind {
        case .markdown where text.utf8.count < 250_000: .markdown(text)
        case .table(let separator): .table(FileTable(text, separator: separator))
        case .page: .page(text)
        case .text: .text(text, isCode: false)
        default: .text(text, isCode: true)
        }
    }
}

struct FileContentView: View {
    let content: FileContent

    var body: some View {
        Group {
            switch content {
            case .markdown(let text):
                ScrollView { RichTextView(text: text, isDocument: true).frame(maxWidth: 720, alignment: .leading).padding(20).frame(maxWidth: .infinity) }
            case .table(let table): FileTableView(table: table)
            case .page(let html):
                #if os(macOS)
                HTMLView(html: html)
                #endif
            case .text(let text, let isCode): PlainTextView(text: text, isCode: isCode).ignoresSafeArea()
            case .empty: Text("This file is empty.").foregroundStyle(Color.inkFaint)
            case .system: EmptyView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

#if os(macOS)
/// One file by itself, with its name, a way to share it, and what is in it.
struct FilePage: View {
    let file: ShownFile
    @State private var content: FileContent?

    var body: some View {
        NavigationStack {
            Group { if let content { FileContentView(content: content) } else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) } }
                .background { Color.page.ignoresSafeArea() }
                .navigationTitle(file.name)
                .toolbar {
                    ToolbarItem(placement: .primaryAction) { Button("Save As…", systemImage: "square.and.arrow.down") { Task { await SavePanel.keep(file.url) } }.keyboardShortcut("s").help("Save As…") }
                    ToolbarItem(placement: .primaryAction) { ShareLink(item: file.url) }
                }
        }
        .task { content = await FileContent.read(file) }
    }
}

struct FileWindow: Scene {
    var body: some Scene {
        WindowGroup("File", for: ShownFile.self) { $file in
            if let file { FilePage(file: file).font(.chat).frame(minWidth: 420, minHeight: 320).foregroundStyle(Color.ink).tint(.ink) }
        }
        .defaultSize(width: 820, height: 720)
        .restorationBehavior(.disabled)
        .commandsRemoved()
    }
}
#endif

// MARK: Tables

nonisolated struct FileTable: Sendable {
    static let most = 100
    let header: [String]
    let rows: [[String]]
    let widths: [CGFloat]
    let columns: Int

    init(_ text: String, separator: Character) {
        let all = SeparatedValues.rows(of: text, separator: separator)
        columns = all.prefix(1000).map(\.count).max() ?? 0
        let shown = min(columns, Self.most)
        header = Self.filled(all.first ?? [], to: shown)
        rows = all.dropFirst().map { Self.filled($0, to: shown) }
        let sample = [header] + rows.prefix(200)
        widths = (0..<shown).map { column in
            let longest = sample.map { row in row[column].unicodeScalars.reduce(CGFloat(0)) { $0 + ($1.value > 0x2E80 ? 14 : 7.6) } }.max() ?? 0
            return min(max(longest + 24, 56), 260)
        }
    }

    private static func filled(_ row: [String], to count: Int) -> [String] { row.count >= count ? Array(row.prefix(count)) : row + Array(repeating: "", count: count - row.count) }
}

private struct FileTableView: View {
    let table: FileTable

    var body: some View {
        ScrollView([.horizontal, .vertical]) {
            LazyVStack(alignment: .leading, spacing: 0, pinnedViews: .sectionHeaders) {
                Section {
                    ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in cells(row) }
                } header: {
                    cells(table.header).fontWeight(.semibold).background(Color.page)
                }
            }
            .font(.note).textSelection(.enabled)
            .padding(.bottom, 24)
        }
        .defaultScrollAnchor(.topLeading)
        .safeAreaInset(edge: .bottom) {
            if table.columns > FileTable.most { Text("Showing the first \(FileTable.most) of \(table.columns) columns").font(.note).foregroundStyle(Color.inkFaint).padding(8) }
        }
    }

    private func cells(_ row: [String]) -> some View {
        HStack(alignment: .top, spacing: 0) {
            ForEach(Array(row.enumerated()), id: \.offset) { at, cell in
                Text(cell).monospacedDigit().lineLimit(6).padding(.horizontal, 12).padding(.vertical, 9).frame(width: table.widths[at], alignment: .leading)
            }
        }
        .overlay(alignment: .bottom) { Color.line.frame(height: 1) }
    }
}

// MARK: Pages

/// A page that a bot made, which runs with nothing but itself: no network, no sign-in, no other page.
enum BotPage {
    static let address = URL(string: "about:blank")!
    private static let policy = "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:"

    static func document(_ html: String) -> String {
        "<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"\(policy)\"><meta name=\"referrer\" content=\"no-referrer\">\(html)"
    }
}

#if os(macOS)
private struct HTMLView: View {
    let html: String
    @State private var page: WebPage?

    var body: some View {
        Group { if let page { WebView(page) } else { Color.clear } }
            .onAppear {
                guard page == nil else { return }
                var configuration = WebPage.Configuration()
                configuration.websiteDataStore = .nonPersistent()
                let page = WebPage(configuration: configuration, navigationDecider: LinksOutside())
                page.load(html: BotPage.document(html), baseURL: BotPage.address)
                self.page = page
            }
    }

    private struct LinksOutside: WebPage.NavigationDeciding {
        func decidePolicy(for action: WebPage.NavigationAction, preferences: inout WebPage.NavigationPreferences) async -> WKNavigationActionPolicy {
            guard let url = action.request.url, url.scheme != "about" else { return .allow }
            if action.navigationType == .linkActivated, ["http", "https", "mailto"].contains(url.scheme) { NSWorkspace.shared.open(url) }
            return .cancel
        }
    }
}
#endif

// MARK: Text

#if os(iOS)
extension EnvironmentValues { @Entry var barInsets = EdgeInsets() }

private struct PlainTextView: UIViewRepresentable {
    let text: String
    let isCode: Bool

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.alwaysBounceVertical = true
        view.contentInsetAdjustmentBehavior = .never
        view.backgroundColor = .clear
        view.textColor = UIColor(Color.ink)
        view.font = isCode ? .monospacedSystemFont(ofSize: UIFont.preferredFont(forTextStyle: .footnote).pointSize, weight: .regular) : .preferredFont(forTextStyle: .callout)
        view.textContainerInset = UIEdgeInsets(top: 12, left: 14, bottom: 24, right: 14)
        view.text = text
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        let bars = context.environment.barInsets
        let insets = UIEdgeInsets(top: bars.top, left: bars.leading, bottom: bars.bottom, right: bars.trailing)
        guard view.contentInset != insets else { return }
        let isAtTop = view.contentOffset.y <= 1 - view.contentInset.top
        view.contentInset = insets
        view.verticalScrollIndicatorInsets = insets
        if isAtTop { view.contentOffset.y = -insets.top }
    }
}
#else
private struct PlainTextView: NSViewRepresentable {
    let text: String
    let isCode: Bool

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        scroll.drawsBackground = false
        guard let view = scroll.documentView as? NSTextView else { return scroll }
        view.isEditable = false
        view.drawsBackground = false
        view.textColor = NSColor(Color.ink)
        view.font = isCode ? .monospacedSystemFont(ofSize: 13, weight: .regular) : .systemFont(ofSize: Font.chatSize)
        view.textContainerInset = NSSize(width: 16, height: 16)
        view.string = text
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {}
}
#endif
