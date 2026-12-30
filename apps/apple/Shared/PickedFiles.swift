import ImageIO
import SwiftUI
import UniformTypeIdentifiers

/// Files the owner picked, pasted or dropped, copied to where the app can read them until they are sent.
nonisolated enum PickedFiles {
    private static func place(for name: String) -> URL? {
        let folder = URL.temporaryDirectory.appending(path: "Picked").appending(path: UUID().uuidString)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            return folder.appending(path: name.replacingOccurrences(of: "/", with: ":"))
        } catch { return nil }
    }

    /// A file of another app may be read only for a moment. Of a folder it is a ZIP.
    static func copy(_ file: URL) -> URL? {
        let isLent = file.startAccessingSecurityScopedResource()
        defer { if isLent { file.stopAccessingSecurityScopedResource() } }
        var copy: URL?
        NSFileCoordinator().coordinate(readingItemAt: file, options: .forUploading, error: nil) { ready in
            let isPacked = (try? file.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true
            guard let place = place(for: isPacked ? file.lastPathComponent + ".zip" : file.lastPathComponent) else { return }
            if (try? FileManager.default.copyItem(at: ready, to: place)) != nil { copy = place }
        }
        return copy
    }

    @concurrent static func copies(of files: [URL]) async -> [URL] { files.compactMap(copy) }

    static func write(_ data: Data, as name: String) -> URL? {
        guard let place = place(for: name) else { return nil }
        do {
            try data.write(to: place)
            return place
        } catch { return nil }
    }

    #if os(iOS)
    static func jpeg(_ image: UIImage, name: String) -> URL? { image.jpegData(compressionQuality: 0.9).flatMap { write($0, as: name) } }
    #endif

    static func png(_ image: PlatformImage) -> URL? {
        #if os(macOS)
        let data = image.tiffRepresentation.flatMap(NSBitmapImageRep.init(data:))?.representation(using: .png, properties: [:])
        #else
        let data = image.pngData()
        #endif
        return data.flatMap { write($0, as: "Image.png") }
    }

    /// A photo as an iPhone takes it becomes a JPEG, which every bot can read. No larger than an extension has memory for.
    static func readable(_ file: URL) -> URL {
        guard let type = UTType(filenameExtension: file.pathExtension), type.conforms(to: .heic) || type.conforms(to: .heif),
              let photo = CGImageSourceCreateWithURL(file as CFURL, nil), let place = place(for: file.deletingPathExtension().lastPathComponent + ".jpg"),
              let target = CGImageDestinationCreateWithURL(place as CFURL, UTType.jpeg.identifier as CFString, 1, nil)
        else { return file }
        CGImageDestinationAddImageFromSource(target, photo, 0, [kCGImageDestinationLossyCompressionQuality: 0.9, kCGImageDestinationImageMaxPixelSize: 4096] as CFDictionary)
        return CGImageDestinationFinalize(target) ? place : file
    }

    static func files(of providers: [NSItemProvider]) async -> [URL] {
        var files: [URL] = []
        for provider in providers { if let file = await file(of: provider) { files.append(file) } }
        return files
    }

    private static func file(of provider: NSItemProvider) async -> URL? {
        let content = provider.registeredTypeIdentifiers.first { UTType($0).map { $0.conforms(to: .item) && !$0.conforms(to: .url) } == true }
        if let content, let file = await withCheckedContinuation({ done in
            provider.loadFileRepresentation(forTypeIdentifier: content) { file, _ in done.resume(returning: file.flatMap(copy)) }
        }) { return file }
        // A folder may say only where it is.
        guard provider.has(.fileURL) else { return nil }
        return await withCheckedContinuation { done in _ = provider.loadObject(ofClass: URL.self) { file, _ in done.resume(returning: file.flatMap(copy)) } }
    }
}

nonisolated extension NSItemProvider {
    func has(_ type: UTType) -> Bool { hasItemConformingToTypeIdentifier(type.identifier) }

    /// Words and links come from other apps this way too, without a name.
    var isFile: Bool { has(.fileURL) || !has(.url) && (suggestedName != nil || !has(.text)) }
}
