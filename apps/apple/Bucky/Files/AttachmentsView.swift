import BuckyKit
import SwiftUI
import UniformTypeIdentifiers

/// The files of a message: a picture as itself, any other as a card that opens it.
struct AttachmentsView: View {
    let files: [Attachment]
    var side = ChatRow.Side.bot
    var joints = Joints()

    private static let columns = 2

    var body: some View {
        let pictures = files.filter(\.isPicture)
        let others = files.filter { !$0.isPicture }
        let pictureJoints = Joints(above: joints.above, below: joints.below || !others.isEmpty)
        VStack(alignment: side == .owner ? .trailing : .leading, spacing: Spacing.messages) {
            if pictures.count == 1 { PictureTile(file: pictures[0], size: nil, side: side, joints: pictureJoints) } else if !pictures.isEmpty {
                // Not a lazy one: a viewer leads from picture to picture of the whole chat.
                Grid(horizontalSpacing: Spacing.messages, verticalSpacing: Spacing.messages) {
                    ForEach(Array(stride(from: 0, to: pictures.count, by: Self.columns)), id: \.self) { row in
                        GridRow {
                            ForEach(row..<min(row + Self.columns, pictures.count), id: \.self) { at in
                                PictureTile(file: pictures[at], size: 132, side: side, joints: joints(at, of: pictures.count, pictureJoints))
                            }
                        }
                    }
                }
            }
            ForEach(Array(others.enumerated()), id: \.element.id) { at, file in
                FileCard(file: file, side: side, joints: Joints(above: at > 0 || !pictures.isEmpty || joints.above, below: at + 1 < others.count || joints.below))
            }
        }
    }

    /// Of several pictures, those at the speaker's side meet what is above and below.
    private func joints(_ at: Int, of count: Int, _ all: Joints) -> Joints {
        guard at % Self.columns == (side == .owner ? Self.columns - 1 : 0) else { return Joints() }
        return Joints(above: at >= Self.columns || all.above, below: at + Self.columns < count || all.below)
    }
}

extension Attachment {
    /// Drawn in the chat itself, unless it is too big to load there.
    var isPicture: Bool { expired != true && size <= Client.smallFile && ["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic"].contains(mime) }

    var symbol: String { FileSymbol.of(name, mime: mime) }
}

enum FileSymbol {
    static func of(_ name: String, mime: String?) -> String {
        let type = UTType(filenameExtension: (name as NSString).pathExtension) ?? mime.flatMap { UTType(mimeType: $0) } ?? .data
        return switch true {
        case type.conforms(to: .image): "photo"
        case type.conforms(to: .movie): "film"
        case type.conforms(to: .audio): "waveform"
        case type.conforms(to: .pdf): "doc.richtext"
        case type.conforms(to: .spreadsheet), type.conforms(to: .commaSeparatedText): "tablecells"
        case type.conforms(to: .presentation): "rectangle.on.rectangle"
        case type.conforms(to: .html): "globe"
        case type.conforms(to: .sourceCode), type.conforms(to: .json): "chevron.left.forwardslash.chevron.right"
        case type.conforms(to: .archive): "doc.zipper"
        default: "doc.text"
        }
    }
}

private struct PictureTile: View {
    let file: Attachment
    /// The side of a square one among several; nil for one that keeps its shape.
    let size: CGFloat?
    let side: ChatRow.Side
    let joints: Joints
    private static let sharpness = 900

    @Environment(AppModel.self) private var app
    @Environment(\.fileActions) private var actions
    @Environment(\.displayScale) private var scale
    @State private var image: CGImage?
    @State private var isBroken = false
    @State private var place = UUID()

    var body: some View {
        if isBroken { FileCard(file: file, side: side, joints: joints) } else {
            Button { actions.open(file, place) } label: { picture.contentShape(.rect) }
                .buttonStyle(.plain)
                .accessibilityLabel(file.name)
                .fileMenu(file)
                .task(id: file.key) { await load() }
        }
    }

    @ViewBuilder private var picture: some View {
        let shape = joints.shape(Radius.file, side)
        if let size {
            Color.subtle.frame(width: size, height: size)
                .overlay { if let image { drawn(image) } }
                .clipShape(shape).overlay { shape.strokeBorder(.primary.opacity(0.08)) }
        } else if let image {
            let fit = Self.fit(CGSize(width: image.width, height: image.height))
            drawn(image).frame(width: fit.width, height: fit.height)
                .clipShape(shape).overlay { shape.strokeBorder(.primary.opacity(0.08)) }
        } else {
            shape.fill(Color.subtle).frame(width: 260, height: 180)
        }
    }

    private func drawn(_ image: CGImage) -> some View {
        #if os(iOS)
        FilePlaceView(id: place, file: file, image: image, corners: joints.corners(Radius.file, side))
        #else
        Image(decorative: image, scale: scale).resizable().scaledToFill()
        #endif
    }

    private static func fit(_ size: CGSize) -> CGSize {
        let ratio = min(1, 280 / size.width, 320 / size.height)
        return CGSize(width: max(44, size.width * ratio), height: max(44, size.height * ratio))
    }

    private func load() async {
        if let known = app.pictures.known(file, side: Self.sharpness) { return image = known }
        do { image = try await app.pictures.picture(file, side: Self.sharpness) } catch { isBroken = !(error is CancellationError) }
    }
}

private struct FileCard: View {
    let file: Attachment
    let side: ChatRow.Side
    let joints: Joints
    @Environment(\.fileActions) private var actions
    @State private var place = UUID()
    @State private var isAway = false

    var body: some View {
        let shape = joints.shape(Radius.file + 4, side)
        Button { actions.open(file, place) } label: {
            HStack(spacing: 12) {
                Image(systemName: file.symbol).font(.title3).foregroundStyle(Color.inkSoft)
                    .frame(width: 42, height: 42)
                    .background(Color.subtle, in: .rect(cornerRadius: 10, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(file.name).font(.subheadline.weight(.medium)).foregroundStyle(Color.ink).lineLimit(2).truncationMode(.middle).multilineTextAlignment(.leading)
                    Text(file.expired == true ? "File expired" : FileSize.text(file.size)).font(.caption).foregroundStyle(Color.inkFaint)
                }
                Spacer(minLength: 0)
            }
            .padding(9).padding(.trailing, 6)
            .frame(width: 280)
            .background(Color.raised, in: shape)
            .overlay { shape.strokeBorder(Color.line) }
            .contentShape(.rect)
            #if os(iOS)
            .opacity(isAway ? 0 : 1)
            .background { if file.expired != true { FilePlaceView(id: place, file: file, corners: joints.corners(Radius.file + 4, side)) { isAway = $0 } } }
            #endif
        }
        .buttonStyle(.plain)
        .disabled(file.expired == true)
        .fileMenu(file)
        .accessibilityElement(children: .combine)
    }
}
