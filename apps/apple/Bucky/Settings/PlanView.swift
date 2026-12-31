import BuckyKit
import SwiftUI

/// What the account's plan includes, and what its bots used of it.
struct PlanView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        SettingsForm {
            if let plan = app.account.plan {
                Section {
                    HStack(spacing: 12) {
                        Image("BuckyMark").resizable().scaledToFit().frame(height: 32).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: plan.name).font(.heading)
                            Text(verbatim: plan.botsLine).font(.note).foregroundStyle(Color.inkFaint)
                        }
                        Spacer(minLength: 0)
                        if plan.beta { Pill(text: "Beta") }
                    }
                    Hours(plan: plan)
                } footer: {
                    VStack(alignment: .leading, spacing: 6) {
                        if plan.beta { FormNote("Plus is free during the beta.") }
                        if plan.paymentDue { FormNote(problem: "The last payment for Plus failed. Until it goes through, your bots run on Free’s hours.") }
                    }
                }
                UseSection(plan: plan)
                if let space = plan.space { SpaceSection(space: space) }
                Section {} footer: { FormNote("All your bots share these hours. They go by what a bot’s computer uses while it is on: processor, memory and disk. Everyday work takes one to two for each hour, light work less, and big builds or video more.") }
            } else { Section { LoadingRow(problem: app.account.problem) } }
        }
        #if os(macOS)
        .tabTitle("Plan and usage")
        #else
        .navigationTitle("Plan and usage").toolbarTitleDisplayMode(.inline)
        #endif
        .task { await app.account.loadPlan() }
        .refreshable { await app.account.loadPlan() }
    }
}

private struct Hours: View {
    let plan: Plan

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text(verbatim: plan.usedLine).font(.largeHeading.weight(.semibold))
                Text(verbatim: plan.includedSeconds.map { "/ \(Plan.hours($0)) of compute time" } ?? "of compute time this month").foregroundStyle(Color.inkFaint)
            }
            .monospacedDigit()
            if let share = plan.share { Meter(share: share, isShort: plan.isShort).accessibilityLabel("Compute hours used") }
            Group {
                Text(verbatim: plan.hoursLine())
                if let pace = plan.paceLine { Text(verbatim: pace) }
                if let extra = plan.extraLine { Text(verbatim: extra) }
            }
            .font(.note).foregroundStyle(Color.inkSoft)
        }
        .padding(.vertical, 4)
    }
}

private struct Meter: View {
    let share: Double
    var isShort = false

    var body: some View {
        Capsule().fill(Color.subtle)
            .overlay(alignment: .leading) { GeometryReader { box in Capsule().fill(isShort ? Color.attention : .ink).frame(width: share > 0 ? max(6, box.size.width * share) : 0) } }
            .frame(height: 6)
            .accessibilityElement().accessibilityValue(share.formatted(.percent.precision(.fractionLength(0))))
    }
}

/// What the hours went to.
private struct UseSection: View {
    let plan: Plan
    @Environment(AppModel.self) private var app

    var body: some View {
        let uses = plan.uses(of: app.store.bots)
        let space = plan.space?.seconds ?? 0
        let most = max(space, uses.map(\.seconds).max() ?? 0)
        if most >= 60 {
            Section {
                ForEach(uses, id: \.bot) { use in
                    let bot = use.bot.flatMap(app.store.bot)
                    UseRow(name: bot?.name ?? "Deleted bots", seconds: use.seconds, most: most, line: use.line) {
                        if let bot { BotFace(bot: bot, size: 32) } else { Image("GhostStone").resizable().frame(width: 32, height: 32).accessibilityHidden(true) }
                    }
                }
                if space >= 60 { UseRow(name: "Space past your plan", seconds: space, most: most) { RowMark("externaldrive") } }
            } header: { Text("This month").textCase(nil) }
        }
    }
}

private struct UseRow<Mark: View>: View {
    let name: String
    let seconds: Double
    let most: Double
    var line: String?
    @ViewBuilder var mark: Mark

    var body: some View {
        HStack(spacing: 12) {
            mark
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text(verbatim: name).lineLimit(1)
                    Spacer(minLength: 8)
                    Text(verbatim: Plan.hours(seconds)).foregroundStyle(Color.inkSoft).monospacedDigit()
                }
                Meter(share: seconds / most).accessibilityHidden(true)
                if let line { Text(verbatim: line).font(.note).foregroundStyle(Color.inkFaint) }
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}

private struct SpaceSection: View {
    let space: Plan.Space

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Files and computers")
                    Spacer(minLength: 8)
                    Text(verbatim: "\(Plan.size(space.bytes)) of \(Plan.size(space.includedBytes))").foregroundStyle(Color.inkSoft).monospacedDigit()
                }
                Meter(share: min(1, space.bytes / max(1, space.includedBytes)), isShort: space.bytes > space.includedBytes).accessibilityLabel("Space used")
                if let over = space.overLine() { Text(verbatim: over).font(.note).foregroundStyle(Color.inkSoft) }
            }
            .padding(.vertical, 4)
        } header: { Text("Space").textCase(nil) }
    }
}
