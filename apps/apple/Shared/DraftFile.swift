import BuckyKit
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

/// A file on its way to a message: it uploads as soon as it is picked.
@Observable final class DraftFile: Identifiable {
    let id = UUID()
    let name: String
    let type: String
    let size: Int
    /// Nil for one that is on the server already.
    let local: URL?
    private(set) var progress = 0.0
    private(set) var attachment: Attachment?
    private(set) var problem: String?
    @ObservationIgnored private var upload: Task<Void, Never>?

    init(_ file: URL, name: String? = nil) {
        local = file
        self.name = name ?? file.lastPathComponent
        type = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        size = (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    }

    init(_ attachment: Attachment) {
        self.attachment = attachment
        (name, type, size, local) = (attachment.name, attachment.mime, attachment.size, nil)
    }

    var isImage: Bool { type.hasPrefix("image/") }

    func start(to bot: String, with client: Client) {
        guard let local, attachment == nil else { return }
        problem = nil
        progress = 0
        upload = Task {
            do {
                attachment = try await client.upload(local, name: name, type: type, to: bot) { [weak self] done in
                    Task { @MainActor in if let self, self.progress < done { self.progress = done } }
                }
            } catch is CancellationError {
            } catch {
                problem = error.localizedDescription
            }
        }
    }

    func cancel() { upload?.cancel() }

    /// Once it is on the server.
    func uploaded() async throws -> Attachment {
        await upload?.value
        guard let attachment else { throw APIError(problem ?? "\(name) was not uploaded.") }
        return attachment
    }
}

/// The files that go with a message, in front of its words.
struct DraftFiles: View {
    let files: [DraftFile]
    let onRemove: (DraftFile) -> Void
    let onRetry: (DraftFile) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ScrollView(.horizontal) {
                HStack(spacing: 8) { ForEach(files) { DraftFileChip(file: $0, onRemove: onRemove, onRetry: onRetry) } }.padding(.top, 6).padding(.trailing, 6)
            }
            .scrollIndicators(.hidden)
            if let problem = files.lazy.compactMap(\.problem).first { Text(problem).font(.footnote).foregroundStyle(Color.bad) }
        }
    }
}

private struct DraftFileChip: View {
    let file: DraftFile
    let onRemove: (DraftFile) -> Void
    let onRetry: (DraftFile) -> Void
    @State private var picture: CGImage?

    var body: some View {
        Group {
            if let picture {
                Image(decorative: picture, scale: 1).resizable().scaledToFill().frame(width: 64, height: 64)
                    .overlay { if file.attachment == nil { Color.black.opacity(0.4) } }
                    .overlay { state.foregroundStyle(.white) }
            } else {
                HStack(spacing: 9) {
                    Image(systemName: "doc.text").foregroundStyle(Color.inkSoft)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(file.name).font(.footnote.weight(.medium)).lineLimit(1).truncationMode(.middle)
                        Text(file.problem == nil ? file.attachment == nil ? "\(Int(file.progress * 100))%" : FileSize.text(file.size) : "Not uploaded")
                            .font(.caption2).monospacedDigit().foregroundStyle(file.problem == nil ? Color.inkFaint : Color.bad)
                    }
                    if file.problem != nil { retry }
                }
                .padding(.horizontal, 12).frame(maxWidth: 190, minHeight: 64)
                .background(Color.ink.opacity(0.05))
            }
        }
        .clipShape(.rect(cornerRadius: 14, style: .continuous))
        .overlay { if picture != nil { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(.primary.opacity(0.08)) } }
        .overlay(alignment: .topTrailing) {
            Button("Remove \(file.name)", systemImage: "xmark") { onRemove(file) }
                .labelStyle(.iconOnly).font(.system(size: 9, weight: .bold)).foregroundStyle(Color.ownInk)
                .frame(width: 20, height: 20).background(Color.ownBubble, in: .circle)
                .contentShape(.circle.inset(by: -10))
                .buttonStyle(.plain)
                .offset(x: 6, y: -6)
        }
        .task { if file.isImage, let local = file.local { picture = await Thumbnail.of(local, side: 200) } }
        .help(file.problem ?? file.name)
    }

    @ViewBuilder private var state: some View {
        if file.problem != nil { retry } else if file.attachment == nil {
            ProgressRing(fraction: file.progress).frame(width: 26, height: 26)
        }
    }

    private var retry: some View {
        Button("Upload again", systemImage: "arrow.clockwise") { onRetry(file) }.labelStyle(.iconOnly).buttonStyle(.plain).fontWeight(.semibold)
    }
}
