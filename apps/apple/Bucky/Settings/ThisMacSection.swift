#if os(macOS)
import BuckyKit
import SwiftUI

/// What the owner lends their bots from this Mac.
struct ThisMacSection: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let isAtLogin = app.loginItem.isOn
        Section {
            Toggle(isOn: Binding { app.mac.isLending } set: { app.mac.lend($0) }) { SettingsRow(title: "Internet connection", detail: app.mac.line) }
            Toggle(isOn: Binding { isAtLogin } set: { app.problem = app.loginItem.turn($0) }) {
                SettingsRow(title: "Open at login", detail: isAtLogin ? "Bucky starts with this Mac" : "Your bots can use this Mac only while Bucky is open")
            }
        } header: { Text("This Mac").textCase(nil) } footer: {
            FormNote("Used only for websites that turn your bots’ computers away. Your bots can’t reach your files, your browser or anything else on your network.")
        }
    }
}

/// Asked once on each Mac, when its owner has an agent that could use it.
struct LendingQuestion: ViewModifier {
    @Environment(AppModel.self) private var app

    func body(content: Content) -> some View {
        content.sheet(isPresented: Binding { isDue } set: { if !$0 { app.mac.lend(false) } }) {
            MacSheet(title: "Let your bots use this Mac’s internet?") {
                VStack(alignment: .leading, spacing: 14) {
                    Text("Some websites block visitors that come from a data center, where your bots’ computers are. Through your own connection, those websites open.").foregroundStyle(Color.inkSoft)
                    VStack(alignment: .leading, spacing: 10) {
                        term("globe", "Only for websites that turn your bots’ computers away.")
                        term("lock.shield", "Your bots can’t reach this Mac or other devices at home.")
                        term("wifi", "Paused on a phone hotspot. Turn it off at any time.")
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, DialogHead.margin).padding(.top, 14).padding(.bottom, 20)
            } acts: {
                Button("Not now") { app.mac.lend(false) }.buttonStyle(.cardGhost)
                // It comes by itself, maybe while the owner types, so Return does not answer it.
                Button("Turn on") { app.mac.lend(true) }.prominentButton()
            }
            .frame(width: 440)
        }
    }

    /// Not while the owner is at something else, nor on a Mac that lends it already through the other app.
    private var isDue: Bool {
        app.phase == .signedIn && !app.mac.wasAsked && app.account.isSetUp == true && !app.store.bots.isEmpty && !app.route.isMakingBot
            && !app.store.computers.contains { $0.id != app.mac.id && $0.name == app.mac.name && $0.lends.contains("network") }
    }

    private func term(_ symbol: String, _ words: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: symbol).foregroundStyle(Color.inkFaint).frame(width: 20)
            Text(verbatim: words)
        }
    }
}
#endif
