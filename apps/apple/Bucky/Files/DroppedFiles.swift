import BuckyKit
import SwiftUI
import UniformTypeIdentifiers

/// Files dropped anywhere on a chat go into its next message.
struct TakesFiles: ViewModifier {
    let draft: Draft
    let bot: Bot
    @Environment(AppModel.self) private var app

    func body(content: Content) -> some View {
        content.dropDestination(for: DroppedFile.self) { files, _ in
            guard bot.takesMessages else { return false }
            draft.problem = app.attach(files.map(\.copy), to: draft, of: bot.id)
            return true
        } isTargeted: { draft.isUnderFiles = $0 && bot.takesMessages }
    }
}

private nonisolated struct DroppedFile: Transferable {
    let copy: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .item) { received in
            guard let copy = PickedFiles.copy(received.file) else { throw CocoaError(.fileReadUnknown) }
            return Self(copy: copy)
        }
    }
}
