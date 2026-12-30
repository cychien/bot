import BuckyKit
import SwiftUI

/// A new account's first steps: an agent for its bots to think with, then its first bot.
struct WelcomeView: View {
    @Environment(AppModel.self) private var app
    @State private var connecting: Harness?

    private var isConnected: Bool { app.account.logins?.isConnected == true }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Image("BuckyMark").resizable().scaledToFit().frame(width: 84).accessibilityHidden(true)
                Text("Welcome to Bucky").font(.title.weight(.bold)).padding(.top, 20)
                Text("Each bot works on a computer of its own. Two steps to your first one.").foregroundStyle(Color.inkSoft).padding(.top, 6)
                VStack(alignment: .leading, spacing: 0) {
                    Step(number: 1, title: "Connect an agent", isDone: isConnected, isNext: !isConnected) {
                        Text("Bots run on your own Claude or ChatGPT subscription. The server keeps the sign-in, and no bot’s computer ever holds it.").font(.subheadline).foregroundStyle(Color.inkSoft)
                        VStack(spacing: 0) { ForEach(Harness.allCases) { row($0) } }.padding(.top, 4)
                        if let problem = app.account.problem { FormNote(problem: problem) }
                    }
                    Divider().overlay(Color.line)
                    Step(number: 2, title: "Make your first bot", isDone: false, isNext: isConnected) {
                        Text("Give it a name and say what it does. It is ready in about half a minute.").font(.subheadline).foregroundStyle(Color.inkSoft)
                        Button("New bot") { app.route.isMakingBot = true }.buttonStyle(.cardPrimary).disabled(!isConnected || !app.isOnline).padding(.top, 6)
                    }
                }
                .card(padding: 0)
                .padding(.top, 28)
            }
            .frame(maxWidth: 520, alignment: .leading)
            .padding(.horizontal, 20).padding(.vertical, 28)
            .frame(maxWidth: .infinity)
        }
        .background(Color.page)
        .sheet(item: $connecting) { HarnessSheet(harness: $0) }
        .task { await app.account.loadLogins() }
    }

    private func row(_ harness: Harness) -> some View {
        let connection = app.account.logins?.connection(of: harness)
        return SettingsRow(mark: RowMark(logo: harness.logo), title: harness.name) {
            switch connection {
            case .connected: Pill(text: "Connected", color: .good)
            case .expired: Button("Reconnect") { connecting = harness }.buttonStyle(.cardSecondary)
            case Harness.Connection.none?: Button("Connect") { connecting = harness }.buttonStyle(.cardSecondary)
            case nil: EmptyView()
            }
        }
        .frame(minHeight: 52)
        .disabled(!app.isOnline)
    }
}

private struct Step<Content: View>: View {
    let number: Int
    let title: String
    let isDone: Bool
    let isNext: Bool
    @ViewBuilder let content: Content

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            Group { if isDone { Image(systemName: "checkmark").fontWeight(.bold) } else { Text(verbatim: "\(number)").fontWeight(.semibold) } }
                .font(.footnote).foregroundStyle(isDone ? .white : isNext ? Color.ownInk : .inkSoft)
                .frame(width: 26, height: 26).background(isDone ? Color.good : isNext ? .ownBubble : .subtle, in: .circle)
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: title).font(.headline).foregroundStyle(isDone || isNext ? Color.ink : .inkSoft).padding(.top, 2)
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(18)
        .accessibilityElement(children: .contain)
    }
}
