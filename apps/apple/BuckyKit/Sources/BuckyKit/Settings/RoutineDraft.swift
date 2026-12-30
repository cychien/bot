import Foundation

/// A routine while the owner makes or edits it.
public struct RoutineDraft: Hashable, Sendable {
    public enum Frequency: String, CaseIterable, Hashable, Sendable, Identifiable {
        case once, day, weekdays, week, hour, custom

        public var id: Self { self }
        public var label: String {
            switch self {
            case .once: "Once"
            case .day: "Every day"
            case .weekdays: "Weekdays"
            case .week: "Every week"
            case .hour: "Every hour"
            case .custom: "Custom (cron)"
            }
        }
    }

    public static let weekdays = Cron.weekdays

    private let saved: Automation?
    public var title = ""
    public var prompt = ""
    public var check = ""
    public var frequency = Frequency.day { didSet { if frequency == .once, oldValue != .once { (moment, timezone) = (Self.nextHour(), TimeZone.current.identifier) } } }
    /// When a one-time routine runs. For one on a schedule only its time of day counts.
    public var moment: Date
    public var weekday = 1
    public var minute = 0
    public var cron = "0 9 * * *"
    public var timezone = TimeZone.current.identifier
    public var alert: Automation.Alert?
    public var inbox: Bool?
    public var acts: Bool?
    public var keepsChat: Bool

    public init(_ saved: Automation? = nil) {
        self.saved = saved
        moment = Self.time(9, 0, TimeZone.current.identifier)
        keepsChat = saved.map { $0.conversation != "new" } ?? false
        guard let saved else { return }
        (title, prompt, check, alert, inbox, acts) = (saved.title, saved.prompt, saved.check, saved.alert, saved.body["inbox"]?.bool, saved.acts)
        switch saved.trigger {
        case .once(let at): (frequency, moment) = (.once, Date(milliseconds: at))
        case .schedule(let cron, let timezone):
            (self.cron, self.timezone, frequency) = (cron, timezone, .custom)
            if let timed = cron.wholeMatch(of: /(\d{1,2}) (\d{1,2}) \* \* (\*|[0-6]|1-5)/) {
                moment = Self.time(Int(timed.2)!, Int(timed.1)!, timezone)
                frequency = timed.3 == "*" ? .day : timed.3 == "1-5" ? .weekdays : .week
                if frequency == .week { weekday = Int(timed.3)! }
            } else if let hourly = cron.wholeMatch(of: /(\d{1,2}) \* \* \* \*/) {
                (frequency, minute) = (.hour, Int(hourly.1)!)
            }
        case .event, .unknown: break
        }
    }

    public var isNew: Bool { saved == nil }
    public var hadCheck: Bool { saved?.check.isEmpty == false }
    public var asksFirst: Bool? { saved?.acts == nil ? nil : acts != true }
    public var zone: TimeZone { TimeZone(identifier: timezone) ?? .current }

    public var sendsToInbox: Bool {
        get { inbox ?? (alert == nil) }
        set { inbox = newValue }
    }

    public var isComplete: Bool { !title.trimmed.isEmpty && !(prompt.trimmed.isEmpty && check.trimmed.isEmpty) }

    public func usage(_ run: AutomationRun?) -> String? {
        guard frequency != .once else { return nil }
        return ExpectedUsage.words(cron: schedule, prompt: prompt.trimmed, check: check.trimmed, tookMs: run?.tookMs).map {
            $0 + (check.trimmed.isEmpty ? " Your bot can add a check, so that it runs only when there is something to do." : "")
        }
    }

    /// Why it cannot be saved yet.
    public func problem(now: Date = .now) -> String? {
        frequency == .once && moment <= now ? "That time has passed. Choose a later one." : nil
    }

    var schedule: String {
        let parts = WallClock.calendar(timezone)?.dateComponents([.hour, .minute], from: moment)
        let time = "\(parts?.minute ?? 0) \(parts?.hour ?? 9)"
        return switch frequency {
        case .day: "\(time) * * *"
        case .weekdays: "\(time) * * 1-5"
        case .week: "\(time) * * \(weekday)"
        case .hour: "\(minute) * * * *"
        case .custom, .once: cron.trimmed
        }
    }

    public func item(besides taken: Set<String>) -> BotItem {
        var body = saved?.body ?? ["harness": .null, "model": .null, "effort": .null]
        let kind = frequency == .once ? "once" : "schedule"
        let isSameKind = body["trigger"]?["on"]?.string == kind
        body["title"] = .string(title)
        body["prompt"] = .string(prompt)
        body["check"] = check.trimmed.isEmpty ? nil : .string(check)
        body["trigger"] = frequency == .once
            ? ["on": "once", "at": .string(WallClock.text(moment, timezone) ?? ""), "timezone": .string(timezone)]
            : ["on": "schedule", "cron": .string(schedule), "timezone": .string(timezone)]
        // What it says depends on the kind of trigger, so one that changes starts over.
        body["conversation"] = isSameKind && (keepsChat || kind == "once") ? body["conversation"] ?? "new" : "new"
        body["inbox"] = inbox.map(JSON.bool)
        body["alert"] = alert?.json
        body["acts"] = acts.map(JSON.bool)
        body["enabled"] = .bool(frequency == .once || saved?.isEnabled != false)
        return BotItem(kind: .automation, key: saved?.id ?? Self.key(for: title, besides: taken), body: body)
    }

    /// A routine's id from its name: lowercase words joined by dashes, unlike those the bot has.
    static func key(for title: String, besides taken: Set<String>) -> String {
        let words = title.lowercased().split { !($0.isASCII && ($0.isLetter || $0.isNumber)) }.joined(separator: "-").prefix(32)
        let base = words.isEmpty ? "routine" : String(words)
        return taken.contains(base) ? (2...).lazy.map { "\(base)-\($0)" }.first { !taken.contains($0) }! : base
    }

    private static func time(_ hour: Int, _ minute: Int, _ timezone: String) -> Date {
        (WallClock.calendar(timezone) ?? .current).date(bySettingHour: hour, minute: minute, second: 0, of: .now) ?? .now
    }

    static func nextHour(after now: Date = .now) -> Date {
        Calendar.current.nextDate(after: now, matching: DateComponents(minute: 0, second: 0), matchingPolicy: .nextTime) ?? now
    }
}
