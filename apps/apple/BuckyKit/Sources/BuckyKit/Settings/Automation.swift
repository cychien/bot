import Foundation

/// What sets an automation off.
public enum Trigger: Hashable, Sendable {
    public struct Event: Hashable, Sendable {
        public var event: String
        public var connection: String
        public var place: String?
        public var filter: [String: String]
        public var from: String
        public var isSilent: Bool
    }

    case schedule(cron: String, timezone: String)
    /// One run, at a wall-clock time.
    case once(at: Milliseconds)
    case event(Event)
    case unknown

    init(_ json: JSON?) {
        switch json?["on"]?.string {
        case "schedule": self = .schedule(cron: json?["cron"]?.string ?? "", timezone: json?["timezone"]?.string ?? "")
        case "once": self = WallClock.instant(json?["at"]?.string, json?["timezone"]?.string).map(Trigger.once) ?? .unknown
        case "event":
            self = .event(Event(
                event: json?["event"]?.string ?? "", connection: json?["connection"]?.string ?? "", place: json?["place"]?.string,
                filter: json?["filter"]?.object?.compactMapValues(\.string) ?? [:], from: json?["from"]?.string ?? "owner", isSilent: json?["reply"]?.string == "silent"
            ))
        default: self = .unknown
        }
    }
}

extension Trigger.Event {
    private static let who = ["owner": "You", "allowed": "You or the people you allow", "anyone": "Anyone"]
    /// What someone does to set it off, after "Anyone" and after "You".
    private static let does = [
        "slack.mention": ("mentions the bot in Slack", "mention the bot in Slack"),
        "slack.message": ("posts in Slack", "post in Slack"),
        "github.issue": ("opens or changes an issue on GitHub", "open or change an issue on GitHub"),
        "github.pull_request": ("opens or changes a pull request on GitHub", "open or change a pull request on GitHub"),
        "google.mail": ("sends you mail in Gmail", "send you mail in Gmail"),
        "google.event_soon": ("has an event coming up on Google Calendar", "have an event coming up on Google Calendar"),
    ]

    func words(connection: String?) -> String {
        var fields = filter
        func only() -> String {
            let said = fields.sorted { $0.key < $1.key }.map { "\($0.key) is \($0.value)" }
            return said.isEmpty ? "" : ", where \(said.joined(separator: " and "))"
        }
        let name = connection ?? self.connection.capitalizedFirst
        if event == "webhook.received" { return "\(name) sends a notification\(only())" }
        if event == "mail.received" { return "\(name) sends mail\(only())" }
        let (one, many) = Self.does[event] ?? ("sets off \(event)", "set off \(event)")
        var channel = "", messages = ""
        if event == "google.mail", fields.removeValue(forKey: "thread_id")?.isEmpty == false { messages = " · One mail thread only" }
        if event == "slack.message" || event == "slack.mention" {
            if let name = fields.removeValue(forKey: "channel_name") { channel = " #\(name)" }
            if let thread = fields["thread"], thread == "yes" || thread == "no" {
                fields["thread"] = nil
                messages = thread == "yes" ? " · Thread replies only" : " · Top-level messages only"
            }
        }
        let place = place.map { ", in \($0)" } ?? ""
        return "\(Self.who[from] ?? from) \(from == "anyone" ? one : many)\(channel)\(place)\(only())\(messages)\(isSilent ? " · No reply to source" : "")"
    }

    /// Whether what others do starts its runs.
    var isByOthers: Bool { from != "owner" }
}

/// A trigger and what the bot does when it goes off.
public struct Automation: Hashable, Sendable, Identifiable {
    public struct Alert: Hashable, Sendable {
        public enum Repeat: String, Hashable, Sendable, CaseIterable { case change, each, once }

        public var when: String
        public var repeats: Repeat

        public init(when: String, repeats: Repeat) { (self.when, self.repeats) = (when, repeats) }
    }

    public let id: String
    public internal(set) var body: [String: JSON]

    init?(_ item: BotItem) {
        guard item.kind == .automation else { return nil }
        (id, body) = (item.key, item.body)
    }

    public var item: BotItem { BotItem(kind: .automation, key: id, body: body) }
    public var title: String { body["title"]?.string ?? "" }
    public var prompt: String { body["prompt"]?.string ?? "" }
    public var check: String { body["check"]?.string ?? "" }
    public var trigger: Trigger { Trigger(body["trigger"]) }
    var conversation: String { body["conversation"]?.string ?? "new" }

    /// When it stops waiting for its one thing; nil for one that waits for none.
    public var waitsUntil: Milliseconds? {
        guard let trigger = body["trigger"], trigger["on"]?.string != "once", trigger["once"]?.bool == true else { return nil }
        return WallClock.instant(trigger["until"]?.string, trigger["timezone"]?.string)
    }

    /// Set off by an event rather than by a clock.
    public var isRule: Bool { if case .event = trigger { true } else { false } }

    /// When it runs, for one that runs once.
    public var runsOnceAt: Milliseconds? { if case .once(let at) = trigger { at } else { nil } }

    /// When it runs or what it waits for, as a list says it.
    public func line(in info: BotInfo) -> String {
        if let until = waitsUntil { return "Until \(Moments.momentWithin(until))" }
        return switch trigger {
        case .once(let at): "Once · \(Moments.moment(at))"
        case .schedule(let cron, let timezone): timezone == TimeZone.current.identifier ? Cron.words(cron) : "\(Cron.words(cron)) · \(timezone)"
        case .event(let event): info.words(for: event)
        case .unknown: ""
        }
    }

    var isOneTime: Bool { body["trigger"]?["on"]?.string == "once" || body["trigger"]?["once"]?.bool == true }

    public var isEnabled: Bool {
        get { body["enabled"]?.bool ?? true }
        set { body["enabled"] = .bool(newValue) }
    }

    /// Whether its runs act without asking the owner; nil for one from before Bucky asked.
    public var acts: Bool? {
        get { body["acts"]?.bool }
        set { body["acts"] = newValue.map(JSON.bool) }
    }

    public var sendsToInbox: Bool {
        get {
            if let said = body["inbox"]?.bool { return said }
            guard alert == nil else { return false }
            if case .event = trigger { return isOneTime }
            return true
        }
        set { body["inbox"] = .bool(newValue) }
    }

    public var alert: Alert? {
        get { body["alert"].flatMap(Alert.init) }
        set { body["alert"] = newValue?.json }
    }

    /// Whether a Slack rule answers in the thread that set it off.
    public var repliesInThread: Bool {
        get { body["trigger"]?["reply"]?.string != "silent" }
        set {
            guard case .object(var trigger) = body["trigger"] else { return }
            trigger["reply"] = newValue ? "thread" : "silent"
            body["trigger"] = .object(trigger)
        }
    }

    /// Its runs begin with what others did, or with what a wait found, so whether they act alone is for the owner to say.
    public var isSetOffByOthers: Bool {
        if case .event(let event) = trigger { return event.isByOthers }
        return waitsUntil != nil
    }

    /// How its runs keep to a chat, for the owner to end; nil for runs that stand alone.
    public func tie(_ run: AutomationRun?) -> String? {
        guard case .schedule = trigger else { return nil }
        if conversation == "continue" { return "Keep one conversation across runs, so each run remembers the last" }
        guard conversation == "linked", let chat = run?.chat else { return nil }
        return "Start each run from “\(chat.title.isEmpty ? "New session" : chat.title)” and post the result there"
    }

    public static func aboutCheck(prompt: String) -> String {
        "This check runs first. \(prompt.isEmpty ? "What it finds is the result." : "The bot acts only when it finds something.")"
    }
}

extension Automation.Alert {
    init?(_ json: JSON) {
        guard let when = json["when"]?.string else { return nil }
        self.init(when: when, repeats: json["repeat"]?.string.flatMap(Repeat.init) ?? .each)
    }

    var json: JSON { ["when": .string(when), "repeat": .string(repeats.rawValue)] }
}

/// A wall-clock time in a timezone, as automations keep theirs: `2026-12-24T15:00`.
enum WallClock {
    static func calendar(_ timezone: String?) -> Calendar? {
        guard let zone = timezone.flatMap(TimeZone.init(identifier:)) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        return calendar
    }

    static func instant(_ at: String?, _ timezone: String?) -> Milliseconds? {
        guard let parts = at?.split(whereSeparator: { !$0.isNumber }).compactMap({ Int($0) }), parts.count >= 5, let calendar = calendar(timezone) else { return nil }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: parts[3], minute: parts[4], second: parts.count > 5 ? parts[5] : 0))?.milliseconds
    }

    static func text(_ date: Date, _ timezone: String) -> String? {
        guard let parts = calendar(timezone)?.dateComponents([.year, .month, .day, .hour, .minute], from: date), let year = parts.year, let month = parts.month, let day = parts.day, let hour = parts.hour, let minute = parts.minute else { return nil }
        return String(format: "%04d-%02d-%02dT%02d:%02d", year, month, day, hour, minute)
    }
}
