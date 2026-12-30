import BuckyKit
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// The system's own ways to pick what goes with a message.
enum FilePicker: CaseIterable, Identifiable {
    case photos, camera, files

    static var available: [FilePicker] { allCases.filter { $0 != .camera || hasCamera } }

    static var hasCamera: Bool {
        #if os(iOS)
        UIImagePickerController.isSourceTypeAvailable(.camera)
        #else
        false
        #endif
    }

    var id: Self { self }

    var name: String {
        switch self {
        case .photos: "Photos"
        case .camera: "Camera"
        case .files: "Files"
        }
    }

    var symbol: String {
        switch self {
        case .photos: "photo.on.rectangle"
        case .camera: "camera"
        case .files: "folder"
        }
    }
}

extension View {
    /// Opens the picker that `picker` names. `onPick` gets copies that the app may keep, and whether some could not be read.
    func filePicker(_ picker: Binding<FilePicker?>, onPick: @escaping (_ files: [URL], _ lostSome: Bool) -> Void) -> some View { modifier(FilePickers(picker: picker, onPick: onPick)) }
}

private struct FilePickers: ViewModifier {
    @Binding var picker: FilePicker?
    let onPick: ([URL], Bool) -> Void
    @State private var photos: [PhotosPickerItem] = []

    func body(content: Content) -> some View {
        content
            .photosPicker(isPresented: shows(.photos), selection: $photos, maxSelectionCount: Client.filesInAMessage, matching: .any(of: [.images, .videos]), preferredItemEncoding: .compatible)
            .onChange(of: photos) { _, items in take(items) }
            .onChange(of: picker) { _, picker in if picker != nil { Keyboard.hide() } }
            .fileImporter(isPresented: shows(.files), allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
                guard case .success(let picked) = result else { return }
                Task {
                    let files = await PickedFiles.copies(of: picked)
                    onPick(files, files.count < picked.count)
                }
            }
            #if os(iOS)
            .fullScreenCover(isPresented: shows(.camera)) { CameraView { onPick([$0], false) }.ignoresSafeArea() }
            #endif
    }

    private func shows(_ kind: FilePicker) -> Binding<Bool> { Binding { picker == kind } set: { if !$0, picker == kind { picker = nil } } }

    private func take(_ items: [PhotosPickerItem]) {
        guard !items.isEmpty else { return }
        photos = []
        Task {
            var files: [URL] = []
            for item in items { if let picked = try? await item.loadTransferable(type: PickedMedia.self) { files.append(picked.file) } }
            onPick(files, files.count < items.count)
        }
    }
}

/// A photo or a video from the library, as a file of its own.
private nonisolated struct PickedMedia: Transferable {
    let file: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { try Self(copying: $0.file) }
        FileRepresentation(importedContentType: .image) { try Self(copying: $0.file) }
    }

    private init(copying file: URL) throws {
        guard let copy = PickedFiles.copy(file) else { throw CocoaError(.fileReadUnknown) }
        self.file = copy
    }
}

#if os(iOS)
/// The system's camera.
private struct CameraView: UIViewControllerRepresentable {
    let onPicture: (URL) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let camera = UIImagePickerController()
        camera.sourceType = .camera
        camera.delegate = context.coordinator
        return camera
    }

    func updateUIViewController(_ camera: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        private let parent: CameraView
        init(_ parent: CameraView) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage, let file = PickedFiles.jpeg(image, name: "Photo.jpg") { parent.onPicture(file) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
    }
}
#endif
