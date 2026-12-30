import BuckyKit
import SwiftUI

/// The copies of a repository that a bot makes its changes in.
struct WorktreesView: View {
    let bot: Bot
    @Environment(AppModel.self) private var app

    var body: some View {
        let trees = app.store.bot(bot.id)?.worktrees ?? []
        SettingsForm {
            if trees.isEmpty { Section { FormNote("There are none left.") } }
            ForEach(trees) { tree in
                let isWorking = tree.tab.flatMap { app.store.sessions[$0] }?.running == true
                Section {
                    if let session = tree.tab {
                        OpensRow(mark: RowMark("arrow.triangle.branch"), title: tree.name, detail: "\(tree.state(isWorking: isWorking)) · \(tree.repo)") {
                            app.open(bot.id, session: session)
                        }
                    } else { SettingsRow(mark: RowMark("arrow.triangle.branch"), title: tree.name, detail: "\(tree.state(isWorking: isWorking)) · \(tree.repo)") }
                    if let preview = tree.openPreview() { Button("Open preview") { Page.open(preview) }.rowButton() }
                    DangerButton(title: "Delete", question: "Delete \(tree.name)?", hint: tree.removalHint, answer: "Delete", isLocked: isWorking || !app.isOnline) { app.send(.removeWorktree(bot: bot.id, id: tree.id)) }
                }
            }
        }
        .navigationTitle("Worktrees").toolbarTitleDisplayMode(.inline)
    }
}

/// What changed in a bot's settings, and what its abilities reported, the newest first.
struct ActivityView: View {
    let info: BotInfo

    private struct Entry: Identifiable {
        let id: String
        let symbol: String
        let source: String
        let title: String
        let detail: String
        let at: Milliseconds
    }

    private var entries: [Entry] {
        let changes = info.history.map { change in
            Entry(id: "change/\(change.id)", symbol: Self.symbol(of: change), source: change.source, title: info.name(of: change), detail: change.action, at: change.at)
        }
        let reports = info.reports.map { report in
            Entry(id: "report/\(report.id)", symbol: "chevron.left.forwardslash.chevron.right", source: "Ability", title: info.abilities.first { $0.id == report.ability }?.name ?? report.ability, detail: "reported “\(report.text)”", at: report.at)
        }
        return (changes + reports).sorted { $0.at > $1.at }
    }

    private static func symbol(of change: BotChange) -> String {
        switch change.kind {
        case .ability: "chevron.left.forwardslash.chevron.right"
        case .memory: "brain"
        case .skill: "sparkle"
        case .automation: change.rule == true ? "bolt" : "clock"
        case .profile, .role, .unknown: "person.crop.circle"
        }
    }

    var body: some View {
        SettingsForm {
            Section {
                ForEach(entries) { entry in
                    SettingsRow(mark: RowMark(entry.symbol), title: entry.title, detail: entry.title == entry.source ? entry.detail.trimmingPrefix("was ").capitalized : "\(entry.source) \(entry.detail)") { Text(verbatim: Moments.short(entry.at)).font(.footnote).foregroundStyle(Color.inkFaint).monospacedDigit() }
                        .accessibilityElement(children: .combine)
                }
            }
        }
        .navigationTitle("Activity").toolbarTitleDisplayMode(.inline)
    }
}
