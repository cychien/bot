import Foundation

/// The models a session can run on: services/chat/web/src/models.ts.
public struct ModelChoice: Hashable, Sendable, Identifiable {
    public var harness: String
    public var option: ModelOption
    public var name: String
    public var isSelected: Bool
    /// The effort it runs at when picked; nil for the model's own choice.
    public var effort: String?

    public var id: String { "\(harness):\(option.value)" }
}

public enum Models {
    static let standard = "default"

    /// The listed option a session's model is, or nil when its harness does not list it.
    static func option(_ models: [ModelOption], _ model: String?) -> ModelOption? {
        models.first { $0.value == model ?? standard } ?? (model == nil ? models.first : nil)
    }

    public static func effortLabel(_ effort: String) -> String {
        ["low": "Low", "medium": "Medium", "high": "High", "xhigh": "Extra high", "max": "Max"][effort] ?? effort.prefix(1).uppercased() + effort.dropFirst()
    }

    /// The model's own name, the start of Claude Code's description of it, so the default reads as the model it is.
    public static func name(_ models: [ModelOption], _ model: String?) -> String {
        option(models, model).map(name) ?? model ?? "Default model"
    }

    private static func name(_ option: ModelOption) -> String {
        let parts = (option.description ?? "").components(separatedBy: " · ")
        return parts.count > 1 && !parts[0].trimmed.isEmpty ? parts[0].trimmed : option.name
    }

    /// The effort last picked for a model, while it still takes it.
    static func remembered(_ option: ModelOption, _ efforts: [String: String]) -> String? {
        efforts[option.value].flatMap { option.efforts?.contains($0) == true ? $0 : nil }
    }

    public static func choices(_ catalogs: Catalogs, for bot: Bot, _ session: Session) -> [ModelChoice] {
        let current = option(catalogs[session.harness] ?? [], session.model)
        let known = bot.harnesses ?? [bot.harness]
        return (known.contains(session.harness) ? known : [session.harness] + known).flatMap { harness in
            (catalogs[harness] ?? []).map { option in
                let isSelected = harness == session.harness && option == current
                let name = name(option)
                return ModelChoice(
                    harness: harness, option: option, name: option.value == standard && name != option.name ? "\(name) (default)" : name,
                    isSelected: isSelected, effort: isSelected ? session.effort : remembered(option, bot.efforts ?? [:])
                )
            }
        }
    }

    public enum Command: Hashable, Sendable {
        case pick
        case use(model: String, effort: String?)
    }

    private static let typed = Pattern(#"^/(model|effort)(?:\s+(\S+))?$"#, [.caseInsensitive])

    /// What `/model` or `/effort` typed as a message asks for; nil for any other message.
    public static func command(_ text: String, _ models: [ModelOption], _ session: Session, efforts: [String: String]) -> Command? {
        guard let match = typed.groups(in: text.trimmed) else { return nil }
        guard let name = match[2]?.lowercased() else { return .pick }
        if match[1]?.lowercased() == "model" {
            guard let option = models.first(where: { $0.value.lowercased() == name || $0.name.lowercased() == name }) else { return .pick }
            return .use(model: option.value, effort: remembered(option, efforts))
        }
        guard let option = option(models, session.model) else { return .pick }
        if name == "auto" { return .use(model: option.value, effort: nil) }
        return option.efforts?.contains(name) == true ? .use(model: option.value, effort: name) : .pick
    }
}
