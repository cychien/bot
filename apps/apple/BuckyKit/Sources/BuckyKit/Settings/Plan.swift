import Foundation

/// The account's plan and the compute time its bots used of it.
public struct Plan: Decodable, Hashable, Sendable {
    public struct Extra: Decodable, Hashable, Sendable { public var limitUsd: Double; public var usd: Double; public var seconds: Double }
    public struct Forecast: Decodable, Hashable, Sendable { public var runsOutAt: Milliseconds? }
    public struct Parts: Decodable, Hashable, Sendable { public var cpu: Double; public var memory: Double; public var disk: Double }

    public struct Use: Decodable, Hashable, Sendable {
        /// Nil for a bot that is gone.
        public var bot: String?
        public var seconds: Double
        public var onSeconds: Double
        public var cloudSeconds: Double
        public var parts: Parts?
    }

    public struct Space: Decodable, Hashable, Sendable {
        public var bytes: Double
        public var includedBytes: Double
        public var seconds: Double?
        public var countsFrom: Milliseconds?
    }

    public var name: String
    public var periodEnd: Milliseconds
    public var endsAt: Milliseconds?
    public var paymentDue: Bool
    public var beta: Bool
    public var usedSeconds: Double
    public var includedSeconds: Double?
    public var extra: Extra?
    public var forecast: Forecast?
    public var running: Int?
    public var bots: Int?
    public var byBot: [Use]
    public var space: Space?
}

extension Plan {
    /// To the whole minute, so what is used and what is left add up to what the plan includes.
    public static func hours(_ seconds: Double) -> String {
        let minutes = Int(seconds / 60)
        let parts = [minutes >= 60 ? "\(minutes / 60)h" : nil, minutes % 60 > 0 ? "\(minutes % 60)m" : nil].compactMap(\.self)
        return parts.isEmpty ? "0h" : parts.joined(separator: " ")
    }

    public static func size(_ bytes: Double) -> String {
        let gigabytes = bytes / 1_073_741_824
        if gigabytes > 0, gigabytes < 0.05 { return "under 0.1 GB" }
        let text = gigabytes < 9.95 ? tenths(gigabytes) : String(Int(gigabytes.rounded()))
        return "\(text.hasSuffix(".0") ? String(text.dropLast(2)) : text) GB"
    }

    /// A half goes up, as the web rounds it.
    fileprivate static func tenths(_ number: Double) -> String { String(format: "%.1f", (number * 10).rounded() / 10) }

    private static func day(_ at: Milliseconds) -> String { Date(milliseconds: at).formatted(Date.FormatStyle(locale: Locale(identifier: "en_US")).month(.abbreviated).day()) }
    private static func dollars(_ usd: Double) -> String { usd == usd.rounded() ? "$\(Int(usd))" : String(format: "$%.2f", usd) }

    private var wholeUsed: Double { (usedSeconds / 60).rounded(.down) * 60 }
    private var left: Double { includedSeconds.map { max(0, $0 - wholeUsed) } ?? .infinity }
    /// No bot can run: extra hours, where there are any, are used as well.
    private var isUsedUp: Bool { includedSeconds.map { $0 + (extra?.seconds ?? 0) <= wholeUsed } ?? false }

    /// How much of the included hours is used, from 0 to 1.
    public var share: Double? { includedSeconds.map { min(1, usedSeconds / max(1, $0)) } }
    public var isShort: Bool { (share ?? 0) >= 0.9 && !((extra?.limitUsd ?? 0) > 0 && !isUsedUp) }

    /// What used a minute or more, the most first. Bots that are gone share one line, at the end.
    public func uses(of bots: [Bot]) -> [Use] {
        let there = Set(bots.map(\.id))
        let gone = byBot.filter { !there.contains($0.bot ?? "") }.reduce(Use(bot: nil, seconds: 0, onSeconds: 0, cloudSeconds: 0)) {
            Use(bot: nil, seconds: $0.seconds + $1.seconds, onSeconds: $0.onSeconds + $1.onSeconds, cloudSeconds: $0.cloudSeconds + $1.cloudSeconds)
        }
        return (byBot.filter { there.contains($0.bot ?? "") }.sorted { $0.seconds > $1.seconds } + [gone]).filter { $0.seconds >= 60 }
    }

    public var usedLine: String { Self.hours(includedSeconds.map { min($0, usedSeconds) } ?? usedSeconds) }

    public var botsLine: String {
        let most = bots.map { "Up to \($0) bots" } ?? "Unlimited bots"
        return running.map { "\(most), \($0) running at once" } ?? most
    }

    /// What is left of the hours, and what comes next.
    public func hoursLine(now: Date = .now) -> String {
        let (what, at) = endsAt.map { ("\(name) ends", $0) } ?? ("Resets", periodEnd)
        let next = "\(what) \(Self.comesIn(at, now: now)), on \(Self.day(at))."
        guard includedSeconds != nil else { return next }
        if isUsedUp { return "All used, so your bots are paused and their work is saved. \(next)" }
        return "\(left > 0 ? "\(Self.hours(left)) left." : "All used, so your bots go on with extra hours.") \(next)"
    }

    private static func comesIn(_ at: Milliseconds, now: Date) -> String {
        let hours = Date(milliseconds: at).timeIntervalSince(now) / 3600
        if hours < 1 { return "within the hour" }
        if hours >= 36 { return "in \(Int((hours / 24).rounded())) days" }
        return hours.rounded() == 1 ? "in 1 hour" : "in \(Int(hours.rounded())) hours"
    }

    /// Whether the hours last at the recent pace; nil while there is nothing to say.
    public var paceLine: String? {
        guard let forecast, includedSeconds != nil, left > 0 else { return nil }
        return "At the pace of the last 7 days, your hours \(forecast.runsOutAt.map { "run out around \(Self.day($0))" } ?? "last until then")."
    }

    /// What hours past the plan's cost so far; nil while they are off and cost nothing.
    public var extraLine: String? {
        guard let extra, extra.limitUsd > 0 || extra.usd > 0 else { return nil }
        return "\(Self.dollars(extra.usd))\(extra.limitUsd > 0 ? " of \(Self.dollars(extra.limitUsd))" : "") used for extra hours this month."
    }
}

extension Plan.Use {
    /// How long the bot's computer was on, and how many compute hours each of those hours took.
    public var line: String {
        let cloud = cloudSeconds >= 60 ? "\(Plan.hours(cloudSeconds)) in the cloud" : nil
        if onSeconds < 60 { return cloud.map { "\($0)." } ?? "On for less than a minute." }
        let speed = (seconds - cloudSeconds) / onSeconds
        return "On for \(Plan.hours(onSeconds)) at \(speed < 0.1 ? "under 0.1" : Plan.tenths(speed))x\(cloud.map { ", and \($0)" } ?? "")."
    }
}

extension Plan.Space {
    /// What storing more than the plan includes means; nil while it fits.
    public func overLine(now: Date = .now) -> String? {
        let over = bytes - includedBytes
        guard over > 0 else { return nil }
        let seconds = (over / 1_073_741_824 * 20).rounded(.up)
        let uses = "\(seconds < 60 ? "\(Int(seconds))s" : Plan.hours(seconds)) of compute time a day"
        let more = "You store \(Plan.size(over)) more than your plan includes"
        if let countsFrom, Date(milliseconds: countsFrom) > now { return "\(more). From \(Plan.day(countsFrom)), it uses \(uses). Nothing is deleted." }
        return "\(more), which uses \(uses). Nothing is deleted."
    }
}
