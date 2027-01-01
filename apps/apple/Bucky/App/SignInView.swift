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
            Image("BuckyBuilding").resizable().scaledToFit().frame(height: 200).accessibilityHidden(true)
            Text("Bucky").font(.largeTitle.weight(.bold)).padding(.top, 28)
            Text("Your bots, each on its own computer.").foregroundStyle(Color.inkSoft).padding(.top, 6)
            // A thumb wants the button low; a pointer wants it near.
            #if os(iOS)
            Spacer()
            #else
            Color.clear.frame(height: 28)
            #endif
            if let problem { Text(problem).font(.note).foregroundStyle(Color.bad).multilineTextAlignment(.center).padding(.bottom, 14) }
            Button { Task { await signIn() } } label: { Text("Sign in with Google") }
                .buttonStyle(GoogleButtonStyle(isBusy: isBusy)).disabled(isBusy)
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
        let attempt = BrowserSignIn(site: app.site, browser: Device.browser)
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

/// Google's own button, in the colors and measures of its guidelines: developers.google.com/identity/branding-guidelines.
private struct GoogleButtonStyle: ButtonStyle {
    let isBusy: Bool
    #if os(iOS)
    private static let (height, width, font) = (CGFloat(50), CGFloat(340), Font.body.weight(.medium))
    #else
    private static let (height, width, font) = (CGFloat(40), CGFloat(240), Font.system(size: 14, weight: .medium))
    #endif

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 12) {
            Image("GoogleLogo").resizable().scaledToFit().frame(width: 20, height: 20).accessibilityHidden(true)
            configuration.label.font(Self.font).foregroundStyle(Color(light: 0x1F1F1F, dark: 0xE3E3E3))
        }
        .opacity(isBusy ? 0 : 1)
        .overlay { if isBusy { ProgressView().controlSize(.small) } }
        .padding(.horizontal, 16).frame(maxWidth: Self.width, minHeight: Self.height)
        .background(Color(light: 0xFFFFFF, dark: 0x131314), in: .capsule)
        .overlay { Capsule().strokeBorder(Color(light: 0x747775, dark: 0x8E918F)) }
        .opacity(configuration.isPressed ? 0.7 : 1)
        .contentShape(.capsule)
    }
}
