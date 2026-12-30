import Foundation

/// Times as the app writes them, on this device's own clock.
public enum Moments {
    static func clock(_ date: Date, _ calendar: Calendar) -> String {
        date.formatted(Date.VerbatimFormatStyle(format: "\(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased)):\(minute: .twoDigits)", timeZone: calendar.timeZone, calendar: calendar))
    }

    private static func days(to date: Date, from now: Date, _ calendar: Calendar) -> Int {
        calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: date)).day ?? 0
    }

    private static func day(_ date: Date, _ now: Date, weekday: Bool, _ calendar: Calendar) -> String {
        var style = Date.FormatStyle(locale: Locale(identifier: "en_US"), calendar: calendar, timeZone: calendar.timeZone).month(.abbreviated).day()
        if weekday { style = style.weekday(.abbreviated) }
        if !calendar.isDate(date, equalTo: now, toGranularity: .year) { style = style.year() }
        return date.formatted(style)
    }

    /// "Today at 21:57", "Tomorrow at 09:00", "Thu, Dec 31 at 09:00".
    public static func moment(_ at: Milliseconds, now: Date = .now, calendar: Calendar = .current) -> String {
        let date = Date(milliseconds: at)
        let near = [-1: "Yesterday", 0: "Today", 1: "Tomorrow"][days(to: date, from: now, calendar)]
        return "\(near ?? day(date, now, weekday: true, calendar)) at \(clock(date, calendar))"
    }

    /// The same in the middle of a sentence: "today at 21:57".
    public static func momentWithin(_ at: Milliseconds, now: Date = .now, calendar: Calendar = .current) -> String {
        let said = moment(at, now: now, calendar: calendar)
        return ["Yesterday", "Today", "Tomorrow"].contains(where: said.hasPrefix) ? said.prefix(1).lowercased() + said.dropFirst() : said
    }

    /// The same in a narrow list: "21:57" today, else "Dec 31".
    public static func short(_ at: Milliseconds, now: Date = .now, calendar: Calendar = .current) -> String {
        let date = Date(milliseconds: at)
        return calendar.isDate(date, inSameDayAs: now) ? clock(date, calendar) : day(date, now, weekday: false, calendar)
    }

    /// How long ago it was, in the short form of a list: "now", "18m", "2h", "3d", "5w", "2y".
    public static func ago(_ at: Milliseconds, now: Date = .now) -> String {
        let minutes = max(0, Int(now.timeIntervalSince(Date(milliseconds: at)) / 60))
        let units = [(365 * 24 * 60, "y"), (7 * 24 * 60, "w"), (24 * 60, "d"), (60, "h"), (1, "m")]
        return units.first { minutes >= $0.0 }.map { "\(minutes / $0.0)\($0.1)" } ?? "now"
    }

    /// The same as part of a sentence: "just now", "2h ago".
    public static func agoWithin(_ at: Milliseconds, now: Date = .now) -> String {
        let past = ago(at, now: now)
        return past == "now" ? "just now" : "\(past) ago"
    }

    /// How long something took or goes on: "1h 5m", "42s".
    public static func active(_ seconds: Int) -> String {
        let parts = [(seconds / 3600, "h"), (seconds / 60 % 60, "m"), (seconds % 60, "s")].filter { $0.0 > 0 }
        return parts.isEmpty ? "0s" : parts.map { "\($0)\($1)" }.joined(separator: " ")
    }
}

public enum FileSize {
    public static func text(_ bytes: Int) -> String {
        let size = Double(bytes)
        if bytes < 1024 { return "\(bytes) B" }
        if bytes < 1024 * 1024 { return "\(Int((size / 1024).rounded())) KB" }
        if bytes < 1024 * 1024 * 1024 { return String(format: "%.1f MB", size / 1024 / 1024) }
        return String(format: "%.1f GB", size / 1024 / 1024 / 1024)
    }
}
