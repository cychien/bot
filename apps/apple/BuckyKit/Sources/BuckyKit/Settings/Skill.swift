import Foundation

/// A skill's files: the rules of services/chat/src/skill.ts.
public struct SkillFiles: Hashable, Sendable {
    public struct File: Hashable, Sendable, Identifiable {
        public var path: String
        public var text: String
        public var id: String { path }

        public init(path: String, text: String) { (self.path, self.text) = (path, text) }
    }

    public static let manifest = "SKILL.md"
    public static let most = 40
    public static let mostBytes = 400_000
    public static let namePattern = "Use up to 40 lowercase letters, numbers and dashes. Start with a letter or number."

    public var files: [File]

    public init(files: [File]) { self.files = files }

    public init(_ item: BotItem) {
        files = item.body["files"]?.array?.compactMap { file in
            guard let path = file["path"]?.string, let text = file["text"]?.string else { return nil }
            return File(path: path, text: text)
        } ?? []
    }

    /// A new skill, ready for its words.
    public init(name: String, description: String, instructions: String) {
        files = [File(path: Self.manifest, text: "---\nname: \(name)\ndescription: \(description.replacing(/\s+/, with: " "))\n---\n\n\(instructions)\n")]
    }

    public var paths: [String] { [Self.manifest] + files.map(\.path).filter { $0 != Self.manifest }.sorted() }

    public subscript(path: String) -> String {
        get { files.first { $0.path == path }?.text ?? "" }
        set { if let at = files.firstIndex(where: { $0.path == path }) { files[at].text = newValue } else { files.append(File(path: path, text: newValue)) } }
    }

    private var frontmatter: Substring? { self[Self.manifest].firstMatch(of: /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.1 }

    private func field(_ name: String) -> String? {
        guard let line = frontmatter?.split(whereSeparator: \.isNewline).first(where: { $0.hasPrefix("\(name):") }) else { return nil }
        let value = line.dropFirst(name.count + 1).trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
        return value.isEmpty ? nil : value
    }

    public var description: String? { field("description") }
    /// What its own file calls it, for one that is imported.
    public var name: String? { field("name") }

    public static func isName(_ text: String) -> Bool { text.wholeMatch(of: /[a-z0-9][a-z0-9-]{0,39}/) != nil }

    private static func isSafe(_ path: String) -> Bool {
        path.count <= 240 && path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy { $0.wholeMatch(of: /[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}/) != nil }
    }

    /// Why the server would refuse it, or nil.
    public var problem: String? {
        if files.isEmpty || files.count > Self.most { return "A skill needs 1 to \(Self.most) files." }
        if let file = files.first(where: { !Self.isSafe($0.path) }) { return "“\(file.path)” is not a name a skill’s file can have." }
        if Set(files.map { $0.path.lowercased() }).count != files.count { return "Two of its files have the same name." }
        if files.reduce(0, { $0 + $1.text.utf8.count }) > Self.mostBytes { return "A skill cannot exceed 400,000 bytes." }
        if description == nil { return "Add a description to the top of SKILL.md." }
        return nil
    }

    public func item(key: String, keeping item: BotItem? = nil) -> BotItem {
        var body = item?.body ?? [:]
        body["description"] = .string(description ?? "")
        body["files"] = .array(files.map { ["path": .string($0.path), "text": .string($0.text)] })
        return BotItem(kind: .skill, key: key, body: body)
    }
}

extension SkillFiles {
    /// Reads a skill from what the owner picked: its folder, or its files.
    public init(reading picked: [URL]) throws {
        var read: [File] = []
        for url in picked {
            let isOpen = url.startAccessingSecurityScopedResource()
            defer { if isOpen { url.stopAccessingSecurityScopedResource() } }
            if try url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true {
                let base = url.standardizedFileURL.path(percentEncoded: false)
                let walk = FileManager.default.enumerator(at: url, includingPropertiesForKeys: [.isRegularFileKey], options: [.skipsHiddenFiles, .skipsPackageDescendants])
                while let file = walk?.nextObject() as? URL {
                    guard try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else { continue }
                    read.append(try Self.read(file, as: String(file.standardizedFileURL.path(percentEncoded: false).dropFirst(base.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/"))))
                }
            } else { read.append(try Self.read(url, as: url.lastPathComponent)) }
        }
        // The folder may hold the skill one level down, as an unpacked archive does.
        if !read.contains(where: { $0.path == Self.manifest }), let manifest = read.first(where: { $0.path.hasSuffix("/\(Self.manifest)") }) {
            let folder = manifest.path.dropLast(Self.manifest.count)
            read = read.compactMap { $0.path.hasPrefix(folder) ? File(path: String($0.path.dropFirst(folder.count)), text: $0.text) : nil }
        }
        guard read.contains(where: { $0.path == Self.manifest }) else { throw APIError("Choose a folder or files with a SKILL.md among them.") }
        self.init(files: read)
    }

    private static func read(_ url: URL, as path: String) throws -> File {
        guard let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= mostBytes else { throw APIError("“\(url.lastPathComponent)” is too large for a skill.") }
        guard let text = String(data: try Data(contentsOf: url), encoding: .utf8) else { throw APIError("“\(url.lastPathComponent)” is not a text file.") }
        return File(path: path, text: text)
    }
}
