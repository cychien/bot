import BuckyKit
import QuickLook
import SwiftUI

/// What a chat does with its files, each downloaded first.
struct FileActions {
    /// Shows a file, out of the place where it is drawn.
    var open: (_ file: Attachment, _ place: UUID?) -> Void = { _, _ in }
    /// Nil once it could not be had, which the owner was told, or the owner did not want to wait.
    var fetch: (_ file: Attachment) async -> URL? = { _ in nil }
}

struct OpenWorkspaceFile {
    let open: (_ bot: String, _ path: String) -> Void
}

extension EnvironmentValues {
    @Entry var fileActions = FileActions()
    @Entry var openWorkspaceFile: OpenWorkspaceFile?
    @Entry fileprivate var filePlaces: Namespace.ID?
}

extension View {
    func opensFrom(_ place: UUID) -> some View { modifier(OpensFrom(place: place)) }
}

private struct OpensFrom: ViewModifier {
    let place: UUID
    @Environment(\.filePlaces) private var places

    func body(content: Content) -> some View {
        #if os(iOS)
        if let places { content.matchedTransitionSource(id: place, in: places) } else { content }
        #else
        content
        #endif
    }
}

/// Shows the files of a chat, each as its kind is best shown.
struct FileViewer: ViewModifier {
    @Environment(AppModel.self) private var app
    #if os(iOS)
    @State private var shown: Shown?
    @Namespace private var places

    private struct Shown: Identifiable {
        let id: UUID
        let file: ShownFile
    }
    #else
    @Environment(\.openWindow) private var openWindow
    @State private var shown: URL?
    #endif
    @State private var awaited: Download?
    @State private var problem: String?

    func body(content: Content) -> some View {
        content
            .environment(\.fileActions, FileActions(
                open: { file, place in open(app.files.get(file), mime: file.mime, from: place) },
                fetch: { file in await fetch(app.files.get(file)) }
            ))
            .environment(\.openWorkspaceFile, OpenWorkspaceFile { bot, path in open(app.files.get(bot: bot, path: path)) })
            #if os(iOS)
            .environment(\.filePlaces, places)
            .fullScreenCover(item: $shown) { shown in FilePage(file: shown.file).navigationTransition(.zoom(sourceID: shown.id, in: places)) }
            #else
            .quickLookPreview($shown)
            #endif
            .overlay { if let awaited { DownloadSign(download: awaited).transition(.opacity) } }
            .alert("Couldn’t load this file", isPresented: Binding { problem != nil } set: { if !$0 { problem = nil } }) {} message: { Text(problem ?? "") }
    }

    private func open(_ download: Download, mime: String? = nil, from place: UUID? = nil) {
        Task {
            guard let url = await fetch(download) else { return }
            let file = ShownFile(url: url, mime: mime)
            #if os(iOS)
            shown = Shown(id: place ?? UUID(), file: file)
            #else
            if file.kind == .other { shown = url } else { openWindow(value: file) }
            #endif
        }
    }

    private func fetch(_ download: Download) async -> URL? {
        // A file that is here already opens without a word.
        let sign = Task { if (try? await Task.sleep(for: .milliseconds(250))) != nil { withAnimation { awaited = download } } }
        defer {
            sign.cancel()
            withAnimation { awaited = nil }
        }
        do { return try await download.file } catch {
            if !(error is CancellationError) { problem = error.localizedDescription }
            return nil
        }
    }
}

private struct DownloadSign: View {
    let download: Download

    var body: some View {
        VStack(spacing: 14) {
            Group {
                if download.fraction > 0 { ProgressRing(fraction: download.fraction).padding(4) } else { ProgressView().controlSize(.large) }
            }
            .frame(width: 44, height: 44)
            Button("Cancel") { download.cancel() }.buttonStyle(.textAction).font(.note)
        }
        .padding(.horizontal, 26).padding(.top, 22).padding(.bottom, 16)
        .glassEffect(.regular, in: .rect(cornerRadius: 24, style: .continuous))
    }
}
