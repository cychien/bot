import Foundation

/// Tool calls in words, as services/chat/web/src/toolGroups.ts puts them.
public enum Tools {
    private static func verb(_ name: String) -> String {
        switch name {
        case "MultiEdit", "NotebookEdit": "Edit"
        case "Grep", "Glob": "Search"
        case "Task": "Agent"
        default: name
        }
    }

    /// What the bot does right now, for someone who does not know its tools; nil while it only thinks.
    public static func doing(_ steps: [Step]) -> String? {
        guard case .tool(_, let name, _, _) = steps.last(where: { !$0.isMark }) else { return nil }
        return switch verb(name) {
        case "Read", "Search": "Looking through files"
        case "Write", "Edit": "Making changes"
        case "WebSearch": "Searching the web"
        case "WebFetch": "Reading a web page"
        case "Agent": "Working on several things at once"
        case "chat.open_screen": "Using its computer"
        case "chat.attach_file": "Preparing a file"
        case "bucky.search_context": "Looking things up"
        case "bucky.read_conversation": "Looking back at earlier messages"
        case "bucky.change_setting": "Updating its settings"
        default: "Working"
        }
    }

    public struct Call: Hashable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public let summary: String
        public let failed: Bool?
    }

    /// A turn's work as its details list it: what the bot said until its last tool call, and each run of calls between.
    public enum Part: Hashable, Sendable {
        case text(String)
        case calls([Call])
    }

    /// All of the work, with the steps that the server left out of it read back from the transcript.
    public static func parts(of work: Work, reply: String, transcript: [TranscriptStep]) -> [Part] {
        parts(of: transcript.prefix(work.omitted).map(\.step) + work.steps, reply: reply)
    }

    public static func parts(of steps: [Step], reply: String) -> [Part] {
        guard let last = steps.lastIndex(where: { if case .tool = $0 { true } else { false } }) else { return [] }
        var parts: [Part] = []
        for (index, step) in steps[...last].enumerated() {
            switch step {
            case .text(let text, _): parts.append(.text(text))
            case .said(let from, let to): parts.append(.text(reply.slice(from, to)))
            case .tool(let id, let name, let summary, let failed):
                let call = Call(id: id ?? "\(index)", name: name, summary: summary, failed: failed)
                if case .calls(let calls) = parts.last { parts[parts.count - 1] = .calls(calls + [call]) } else { parts.append(.calls([call])) }
            case .result, .file, .message, .unknown: break
            }
        }
        return parts
    }

    private static func plural(_ n: Int, _ one: String, _ many: String? = nil) -> String { "\(n) \(n == 1 ? one : many ?? one + "s")" }
    private static func times(_ n: Int) -> String { n == 1 ? "" : " \(n) times" }

    /// What a run of tool calls did: "Ran 2 shell commands · Read 1 file".
    public static func phrase(_ calls: [Call]) -> String {
        var counts: [(key: String, n: Int)] = []
        var skills: [String] = []
        for call in calls {
            if call.name == "Skill" {
                if !call.summary.isEmpty, !skills.contains(call.summary) { skills.append(call.summary) }
                continue
            }
            let key = verb(call.name)
            if let at = counts.firstIndex(where: { $0.key == key }) { counts[at].n += 1 } else { counts.append((key, 1)) }
        }
        var said = counts.map { say($0.key, $0.n) }
        if !skills.isEmpty { said.insert("Used \(skills.joined(separator: ", "))", at: 0) }
        else if calls.contains(where: { $0.name == "Skill" }) { said.insert("Used a skill", at: 0) }
        return said.joined(separator: " · ")
    }

    private static func say(_ key: String, _ n: Int) -> String {
        switch key {
        case "Bash": "Ran \(plural(n, "shell command"))"
        case "Read": "Read \(plural(n, "file"))"
        case "Write": "Wrote \(plural(n, "file"))"
        case "Edit": "Edited \(plural(n, "file"))"
        case "Search": "Searched for \(plural(n, "pattern"))"
        case "WebFetch": "Fetched \(plural(n, "page"))"
        case "WebSearch": "Searched the web\(times(n))"
        case "Agent": "Ran \(plural(n, "agent"))"
        case "TodoWrite", "TaskCreate", "TaskUpdate": "Updated the task list"
        case "context compaction": "Compacted the conversation\(times(n))"
        case "chat.ask_user": n == 1 ? "Asked you a question" : "Asked you \(n) questions"
        case "bucky.list_settings": "Checked settings"
        case "bucky.change_setting": "Requested a settings change"
        case "bucky.read_conversation": "Read earlier messages"
        case "bucky.search_context": "Looked up saved information"
        case "chat.notify_user": n == 1 ? "Notified you" : "Notified you \(n) times"
        case "chat.open_screen": "Turned on the screen"
        case "chat.attach_file": "Attached \(plural(n, "file"))"
        case "chat.open_worktree": "Opened \(n == 1 ? "a worktree" : "\(n) worktrees")"
        default: "Used \(key)\(times(n))"
        }
    }

    /// What a call that still runs does: "Reading package.json".
    public static func active(_ call: Call) -> String {
        let target = call.summary.isEmpty ? "a file" : call.summary
        return switch verb(call.name) {
        case "Read": "Reading \(target)"
        case "Write": "Writing \(target)"
        case "Edit": "Editing \(target)"
        case "Search": "Searching files"
        case "WebSearch": "Searching the web"
        case "WebFetch": "Reading \(call.summary.isEmpty ? "a page" : call.summary)"
        case "Bash": "Running a command"
        case "Agent": "Running an agent"
        case "Skill": "Using \(call.summary.isEmpty ? "a skill" : call.summary)"
        case "context compaction": "Compacting the conversation"
        case "bucky.list_settings": "Checking settings"
        case "bucky.change_setting": "Updating settings"
        case "bucky.read_conversation": "Reading earlier messages"
        case "bucky.search_context": "Looking up saved information"
        case "chat.open_worktree": "Opening a worktree"
        default: "Using \(call.name)"
        }
    }

    private static let targets = [("Edit", "Edited"), ("Write", "Wrote"), ("WebFetch", "Visited"), ("Read", "Read"), ("Skill", "Used")]

    /// All of a turn's work in a few words: "Edited cart.ts · 3 other actions".
    public static func summary(_ work: Work, reply: String) -> String {
        let parts = parts(of: work.steps, reply: reply)
        let calls = parts.flatMap { part -> [Call] in if case .calls(let calls) = part { calls } else { [] } }
        if work.omitted > 0 { return plural(work.steps.count + work.omitted, "step") }
        for (key, verb) in targets {
            let matches = calls.filter { $0.failed == false && Self.verb($0.name) == key && !$0.summary.isEmpty }
            guard !matches.isEmpty else { continue }
            var names: [String] = []
            for call in matches where !names.contains(call.summary) { names.append(call.summary) }
            let joined = names.joined(separator: " and ")
            let label = names.count <= 2 && joined.count <= 32 ? "\(verb) \(joined)" : key == "Skill" ? "Used \(plural(names.count, "skill"))" : phrase(matches)
            let others = calls.count - matches.count
            return others > 0 ? "\(label) · \(plural(others, "other action"))" : label
        }
        let label = calls.contains { $0.failed == true } ? "" : phrase(calls)
        return !label.isEmpty && label.count <= 48 ? label : plural(calls.count, "tool call")
    }
}
