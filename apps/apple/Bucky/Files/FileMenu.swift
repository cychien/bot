import BuckyKit
import SwiftUI
import UniformTypeIdentifiers

extension View {
    /// What the owner can do with a file besides opening it.
    func fileMenu(_ file: Attachment) -> some View { modifier(FileMenu(file: file)) }
}

private struct FileMenu: ViewModifier {
    let file: Attachment
    @Environment(\.fileActions) private var actions
    @State private var shared: URL?

    func body(content: Content) -> some View {
        if file.expired == true { content } else {
            content
                .background { if let shared { ShareSheet(file: shared) { self.shared = nil } } }
                .draggable(DraggedFile(file: file))
                .contextMenu {
                    Button("Open", systemImage: "eye") { actions.open(file, nil) }
                    // A ShareLink would hold up the app until the file is here.
                    Button("Share…", systemImage: "square.and.arrow.up") { Task { shared = await actions.fetch(file) } }
                    #if os(macOS)
                    Button("Save As…", systemImage: "square.and.arrow.down") { Task { if let here = await actions.fetch(file) { await SavePanel.keep(here) } } }
                    #endif
                }
        }
    }
}

#if os(macOS)
enum SavePanel {
    /// Puts a copy of a file where the owner wants it.
    static func keep(_ file: URL) async {
        let window = NSApp.keyWindow
        let panel = NSSavePanel()
        panel.nameFieldStringValue = file.lastPathComponent
        let answer = if let window { await panel.beginSheetModal(for: window) } else { await panel.begin() }
        guard answer == .OK, let place = panel.url else { return }
        do {
            if FileManager.default.fileExists(atPath: place.path) { try FileManager.default.removeItem(at: place) }
            try FileManager.default.copyItem(at: file, to: place)
        } catch { NSAlert(error: error).runModal() }
    }
}
#endif

/// The system's sheet to share a file, out of the view that this stands behind.
private struct ShareSheet: PlatformViewRepresentable {
    let file: URL
    let onDone: () -> Void

    #if os(iOS)
    func makeUIView(context: Context) -> Anchor { Anchor(file: file, onDone: onDone) }
    func updateUIView(_ view: Anchor, context: Context) {}
    #else
    func makeNSView(context: Context) -> Anchor { Anchor(file: file, onDone: onDone) }
    func updateNSView(_ view: Anchor, context: Context) {}
    #endif

    final class Anchor: PlatformView {
        private let file: URL
        private let onDone: () -> Void
        private var isShown = false

        init(file: URL, onDone: @escaping () -> Void) {
            (self.file, self.onDone) = (file, onDone)
            super.init(frame: .zero)
        }

        required init?(coder: NSCoder) { nil }

        #if os(iOS)
        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard !isShown, let top = window?.topController else { return }
            isShown = true
            let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
            sheet.popoverPresentationController?.sourceView = self
            sheet.completionWithItemsHandler = { [onDone] _, _, _, _ in onDone() }
            top.present(sheet, animated: true)
        }
        #else
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard !isShown, window != nil else { return }
            isShown = true
            // Once the layout gave this view its size, which the picker points at.
            Task {
                let picker = NSSharingServicePicker(items: [file])
                picker.delegate = self
                picker.show(relativeTo: bounds, of: self, preferredEdge: .maxX)
            }
        }
        #endif
    }
}

#if os(macOS)
extension ShareSheet.Anchor: NSSharingServicePickerDelegate {
    func sharingServicePicker(_ picker: NSSharingServicePicker, didChoose service: NSSharingService?) { onDone() }
}
#endif

/// A file of a chat on its way to another app, which has it once it is dropped there.
private nonisolated struct DraggedFile: Transferable {
    let file: Attachment

    /// Other apps take these only by their own type, from which the system also makes the end of the name.
    private static let kinds: [UTType] = [.png, .jpeg, .gif, .heic, .webP, .pdf, .mpeg4Movie, .quickTimeMovie]
    private var kind: UTType { UTType(mimeType: file.mime).flatMap { Self.kinds.contains($0) ? $0 : nil } ?? .data }
    private var name: String { kind == .data ? file.name : (file.name as NSString).deletingPathExtension }

    static var transferRepresentation: some TransferRepresentation {
        exported(as: .png)
        exported(as: .jpeg)
        exported(as: .gif)
        exported(as: .heic)
        exported(as: .webP)
        exported(as: .pdf)
        exported(as: .mpeg4Movie)
        exported(as: .quickTimeMovie)
        exported(as: .data)
    }

    private static func exported(as type: UTType) -> some TransferRepresentation<DraggedFile> {
        FileRepresentation(exportedContentType: type) { dragged in
            guard let download = await MainActor.run(body: { AppModel.current?.files.get(dragged.file) }) else { throw APIError("Sign in to use this file.") }
            return SentTransferredFile(try await download.file)
        }
        .suggestedFileName(\.name)
        .exportingCondition { $0.kind == type }
    }
}
