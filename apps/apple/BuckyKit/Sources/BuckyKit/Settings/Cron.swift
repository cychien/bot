import Foundation

/// A schedule of five fields: minute, hour, day of month, month, day of week.
public struct Cron: Hashable, Sendable {
    private let minutes, hours: Int
    private let days, months, weekdays: Set<Int>
    private let anyDay, anyWeekday: Bool

    private static let monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
    private static let dayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]

    init?(_ text: String) {
        let parts = text.split(whereSeparator: \.isWhitespace).map(String.init)
        guard parts.count == 5, let minutes = Self.field(parts[0], 0...59), let hours = Self.field(parts[1], 0...23), let days = Self.field(parts[2], 1...31),
              let months = Self.field(parts[3], 1...12, Self.monthNames, from: 1), let weekdays = Self.field(parts[4], 0...7, Self.dayNames) else { return nil }
        self.minutes = minutes.count
        self.hours = hours.count
        self.days = days
        self.months = months
        self.weekdays = Set(weekdays.map { $0 % 7 })
        (anyDay, anyWeekday) = (parts[2] == "*", parts[4] == "*")
    }

    private static func field(_ text: String, _ range: ClosedRange<Int>, _ names: [String] = [], from first: Int = 0) -> Set<Int>? {
        func number(_ token: Substring) -> Int? {
            let value = names.firstIndex(of: token.lowercased()).map { $0 + first } ?? (token.count <= 2 && token.allSatisfy(\.isASCII) ? Int(token) : nil)
            return value.flatMap { range.contains($0) ? $0 : nil }
        }
        var values = Set<Int>()
        for item in text.split(separator: ",", omittingEmptySubsequences: false) {
            guard let match = item.wholeMatch(of: /(\*|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)?)(?:\/(\d{1,2}))?/) else { return nil }
            let step = match.2.flatMap { Int($0) } ?? 1
            guard step > 0 else { return nil }
            var (from, to) = (range.lowerBound, range.upperBound)
            if match.1 != "*" {
                let ends = match.1.split(separator: "-", maxSplits: 1)
                guard let start = number(ends[0]), let end = ends.count > 1 ? number(ends[1]) : match.2 == nil ? start : to, end >= start else { return nil }
                (from, to) = (start, end)
            }
            values.formUnion(stride(from: from, through: to, by: step))
        }
        return values
    }

    /// How often it runs in an average month, and on how many days.
    var timesAMonth: (runs: Double, days: Double) {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let days = (0..<365).count { day in
            let parts = calendar.dateComponents([.month, .day, .weekday], from: Date(timeIntervalSince1970: Double(day) * 86_400))
            guard months.contains(parts.month!) else { return false }
            let (onDay, onWeekday) = (self.days.contains(parts.day!), weekdays.contains(parts.weekday! - 1))
            return anyDay ? anyWeekday || onWeekday : anyWeekday ? onDay : onDay || onWeekday
        }
        return (Double(days * hours * minutes) / 12, Double(days) / 12)
    }

    static let weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

    /// A schedule in words: "Weekdays at 09:00".
    public static func words(_ cron: String) -> String {
        func two(_ digits: Substring) -> String { digits.count < 2 ? "0\(digits)" : String(digits) }
        if let timed = cron.wholeMatch(of: /(\d{1,2}) (\d{1,2}) \* \* (\*|[0-6]|1-5)/) {
            let at = "\(two(timed.2)):\(two(timed.1))"
            return timed.3 == "*" ? "Every day at \(at)" : timed.3 == "1-5" ? "Weekdays at \(at)" : "Every \(weekdays[Int(timed.3)!]) at \(at)"
        }
        if let hourly = cron.wholeMatch(of: /(\d{1,2}) \* \* \* \*/) { return "Every hour at :\(two(hourly.1))" }
        if let minutes = cron.wholeMatch(of: /\*\/(\d{1,2}) \* \* \* \*/) { return "Every \(minutes.1) minutes" }
        if let hours = cron.wholeMatch(of: /(\d{1,2}) \*\/(\d{1,2}) \* \* \*/) { return "Every \(hours.2) hours at :\(two(hours.1))" }
        return "Cron \(cron)"
    }
}

/// What a schedule comes to in the account's compute hours, so its owner knows before it runs.
enum ExpectedUsage {
    private static let hour = 3_600_000.0
    /// A program in the cloud, for a run and for each day it has any.
    private static let program = (run: 1_000.0, day: 60_000.0)
    /// Stands in for a run that nobody has seen yet, and for starting and stopping a computer.
    private static let (unseen, around) = (60_000.0, 5_000.0)

    /// Nil for one that takes under an hour a month.
    static func words(cron: String, prompt: String, check: String, tookMs: Double?) -> String? {
        guard let month = Cron(cron)?.timesAMonth else { return nil }
        let inCloud = !check.isEmpty && !check.hasPrefix("#!")
        let each = inCloud ? program.run : check.isEmpty ? (tookMs ?? unseen) + around : around
        let hours = (month.runs * each + (inCloud ? month.days * program.day : 0)) / hour
        guard hours >= 1 else { return nil }
        let often = "runs about \(grouped(month.runs.rounded())) times a month"
        let rounded = hours < 10 ? (hours * 10).rounded() / 10 : hours.rounded()
        let time = "\(grouped(rounded)) \(inCloud ? "compute " : "")\(rounded == 1 ? "hour" : "hours")"
        let uses = inCloud ? "uses about \(time)" : "keeps the computer on for about \(time)"
        if !check.isEmpty { return "Its check \(often) and \(uses).\(prompt.isEmpty ? "" : " Runs it starts add to that.")" }
        return "It \(often). At \(tookMs == nil ? "one minute a run" : "the length of its last runs") that \(uses)."
    }

    private static func grouped(_ number: Double) -> String { number.formatted(.number.locale(Locale(identifier: "en_US")).precision(.fractionLength(0...1))) }
}
