import Foundation

public enum PickedOptions {
    /// The options an owner's message picked, as a question card sends them, or nil when they answered in their own words.
    public static func of(_ options: [String], said: String, multi: Bool) -> [String]? {
        if options.contains(said) { return [said] }
        guard multi else { return nil }
        let picked = options.filter { ", \(said), ".contains(", \($0), ") }
        return !picked.isEmpty && picked.joined(separator: ", ").count == said.count ? picked : nil
    }
}
