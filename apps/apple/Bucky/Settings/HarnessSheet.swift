import AuthenticationServices
import BuckyKit
import SwiftUI

extension Harness {
    var logo: Image { Image(self == .claude ? "ClaudeLogo" : "OpenAILogo") }
}

/// Connects an agent to the owner's own plan. The server keeps what it gets, and no bot sees it.
struct HarnessSheet: View {
    let harness: Harness
    @Environment(AppModel.self) private var app
    @Environment(\.webAuthenticationSession) private var browser
    @Environment(\.dismiss) private var dismiss
    @State private var key = ""
    @State private var device: DeviceCode?
    @State private var waiting: Task<Void, Never>?
    @State private var page: Task<Void, Never>?
    @State private var errand = Errand()

    private var isAgain: Bool { app.account.logins?.current(of: harness) != nil }
    private var hasKey: Bool { !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        SheetForm(title: "\(isAgain ? "Reconnect" : "Connect") \(harness.name)", action: action, isBusy: errand.isBusy, isReady: app.isOnline && (harness == .codex || hasKey), isLong: true, onAct: act) {
            if harness == .claude { claude } else if let device { code(device) } else { chatGPT }
        }
        .onDisappear { waiting?.cancel(); page?.cancel() }
    }

    private var action: String {
        if harness == .claude { return isAgain ? "Reconnect" : "Connect" }
        return device != nil ? "Copy code and open ChatGPT" : hasKey ? "Use API key" : "Sign in with ChatGPT"
    }

    @ViewBuilder private var claude: some View {
        FormLead(logo: harness.logo, text: "Your bots run Claude Code on your Claude Pro or Max plan, or on an API key.")
        #if os(macOS)
        Section {
            FormStep(number: 1, text: "For a subscription, run this in a terminal") { CopyLine(text: "claude setup-token", name: "command") }
            FormStep(number: 2, text: "Paste the token it prints or your Claude API key") { SecretField(label: "", hint: "sk-ant-…", value: $key) }
        } footer: { note.padding(.leading, FormStep<EmptyView>.inset) }
        #else
        Section {
            VStack(alignment: .leading, spacing: 10) {
                Text("For a subscription, run this in a terminal on your computer")
                CopyLine(text: "claude setup-token", name: "command")
            }
        } header: { Text("1").textCase(nil) }
        Section {
            SecretField(label: "Paste the token it prints, or a Claude API key", hint: "sk-ant-…", value: $key)
        } header: { Text("2").textCase(nil) } footer: { note }
        #endif
    }

    @ViewBuilder private var chatGPT: some View {
        FormLead(logo: harness.logo, text: "Your bots run Codex on your ChatGPT Plus or Pro plan. You confirm a code on OpenAI’s site.")
        Section { SecretField(label: "Or paste an OpenAI API key", hint: "sk-…", value: $key) } footer: { note }
    }

    private func code(_ device: DeviceCode) -> some View {
        Section {
            VStack(spacing: 14) {
                Text("Sign in to ChatGPT, then enter this code there").font(.detail).foregroundStyle(Color.inkSoft).multilineTextAlignment(.center)
                Text(verbatim: device.code).font(.system(.largeTitle, design: .monospaced, weight: .semibold)).textSelection(.enabled).minimumScaleFactor(0.6).lineLimit(1)
                HStack(spacing: 8) { Spinner().frame(width: 14, height: 14); Text("Waiting for ChatGPT…").font(.note).foregroundStyle(Color.inkSoft) }
            }
            .frame(maxWidth: .infinity).padding(.vertical, 18)
        } footer: { if let problem = errand.problem { FormNote(problem: problem) } }
    }

    private var note: some View {
        VStack(alignment: .leading, spacing: 6) {
            FormNote("Sealed on the server. Bots never see it.")
            if let problem = errand.problem { FormNote(problem: problem) }
        }
    }

    private func act() {
        if let device { return open(device) }
        errand.run {
            if hasKey {
                try await keep(try await app.client.addModelKey(key.trimmingCharacters(in: .whitespacesAndNewlines), for: harness))
            } else {
                let started = try await app.client.startChatGPT()
                device = started
                wait(for: started)
            }
        }
    }

    /// The page stays in the app, so the wait for its answer goes on behind it, and closes it once the answer is there.
    private func open(_ device: DeviceCode) {
        guard let url = URL(string: device.url) else { return }
        Clipboard.copy(device.code)
        page = Task { _ = try? await browser.authenticate(using: url, callback: .customScheme(BrowserSignIn.scheme), additionalHeaderFields: [:]) }
    }

    private func wait(for device: DeviceCode) {
        waiting = Task {
            do {
                try await keep(try await app.client.finishChatGPT(device))
            } catch is CancellationError {
            } catch {
                self.device = nil
                errand.problem = error.localizedDescription
            }
            page?.cancel()
        }
    }

    private func keep(_ login: ModelLogin) async throws {
        if isAgain { try await app.client.use(login: login.id, of: harness) }
        key = ""
        await app.account.loadLogins()
        Haptics.done()
        dismiss()
    }
}

/// A line to take elsewhere.
struct CopyLine: View {
    let text: String
    let name: String
    @State private var isCopied = false

    #if os(macOS)
    private static let (height, radius, fill, side) = (CGFloat(40), CGFloat(10), Color.canvas, CGFloat(28))
    #else
    private static let (height, radius, fill, side) = (CGFloat(44), CGFloat(12), Color.subtle, CGFloat(36))
    #endif

    var body: some View {
        HStack(spacing: 8) {
            Text(verbatim: text).font(.code).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
            Button(isCopied ? "Copied" : "Copy \(name)", systemImage: isCopied ? "checkmark" : "doc.on.doc") {
                Clipboard.copy(text)
                isCopied = true
            }
            .labelStyle(.iconOnly).buttonStyle(.plain).contentTransition(.symbolEffect(.replace)).frame(width: Self.side, height: Self.side).contentShape(.rect)
        }
        .padding(.leading, 14).padding(.trailing, 6).frame(minHeight: Self.height)
        .background(Self.fill, in: .rect(cornerRadius: Self.radius, style: .continuous))
        .task(id: isCopied) {
            guard isCopied else { return }
            try? await Task.sleep(for: .seconds(1.6))
            isCopied = false
        }
    }
}
