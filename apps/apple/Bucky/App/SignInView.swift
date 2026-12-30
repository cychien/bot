import AuthenticationServices
import BuckyKit
import SwiftUI

struct SignInView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.webAuthenticationSession) private var browser
    @State private var isBusy = false
    @State private var problem: String?

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            Image("BuckyMark").resizable().scaledToFit().frame(width: 104).accessibilityHidden(true)
            Text("Bucky").font(.largeTitle.weight(.bold)).padding(.top, 20)
            Text("Your bots, each on its own computer.").foregroundStyle(Color.inkSoft).padding(.top, 6)
            // A thumb wants the button low; a pointer wants it near.
            #if os(iOS)
            Spacer()
            #else
            Color.clear.frame(height: 28)
            #endif
            if let problem { Text(problem).font(.note).foregroundStyle(Color.bad).multilineTextAlignment(.center).padding(.bottom, 14) }
            Button { Task { await signIn() } } label: {
                ZStack {
                    Text("Sign in").opacity(isBusy ? 0 : 1)
                    if isBusy { ProgressView().tint(Color.ownInk) }
                }
                .font(.headline).foregroundStyle(Color.ownInk)
                #if os(iOS)
                .frame(maxWidth: 340, minHeight: 34)
                #else
                .frame(minWidth: 120, minHeight: 22)
                #endif
            }
            .prominentButton()
            .controlSize(.large)
            .disabled(isBusy)
            Text("New here? Bucky is invite-only for now. Without an invite, you join the waitlist.")
                .font(.note).foregroundStyle(Color.inkFaint).multilineTextAlignment(.center).frame(maxWidth: 300).padding(.top, 18)
            #if os(macOS)
            Spacer()
            #endif
        }
        .padding(.horizontal, 28).padding(.bottom, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.page)
        #if os(macOS)
        .toolbar(removing: .title)
        .toolbarBackgroundVisibility(.hidden, for: .windowToolbar)
        #endif
    }

    private func signIn() async {
        isBusy = true
        problem = nil
        defer { isBusy = false }
        let attempt = BrowserSignIn(site: app.site)
        do {
            let back = try await browser.authenticate(using: attempt.url, callback: .customScheme(BrowserSignIn.scheme), additionalHeaderFields: [:])
            guard let answer = attempt.answer(from: back) else { throw APIError("Bucky did not sign you in. Try again.") }
            try await app.signIn(with: answer)
        } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
        } catch {
            problem = error.localizedDescription
        }
    }
}
