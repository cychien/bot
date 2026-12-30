import Foundation

public enum AutomationLine {
    /// When an automation of a card runs: "Every day at 09:00", "Once · Tomorrow at 15:00".
    public static func text(_ data: [String: JSON], now: Date = .now, calendar: Calendar = .current) -> String {
        let at = data["at"]?.number
        if data["on"]?.string == "once" { return "Once" + (at.map { " · \(Moments.moment($0, now: now, calendar: calendar))" } ?? "") }
        let timezone = data["timezone"]?.string.flatMap { $0 == calendar.timeZone.identifier ? nil : $0 }
        return [at.map { "Until \(Moments.momentWithin($0, now: now, calendar: calendar))" }, data["when"]?.string, timezone].compactMap(\.self).filter { !$0.isEmpty }.joined(separator: " · ")
    }
}
