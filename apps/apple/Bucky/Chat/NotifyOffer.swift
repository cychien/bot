import BuckyKit
import SwiftUI

/// Offers to tell of the running work's end on a device that would not.
struct NotifyOffer: View {
    @Environment(AppModel.self) private var app
    @AppStorage("notify-offer-hidden") private var isHidden = false
    @State private var isAccepted = false

    private var status: Notices.Status { app.notices.status }

    var body: some View {
        Group {
            if !isHidden, isAccepted || status == .off { offer.transition(.move(edge: .bottom).combined(with: .opacity)) }
        }
        .animation(.snappy(duration: 0.25), value: status)
        .animation(.snappy(duration: 0.25), value: isHidden)
    }

    @ViewBuilder private var offer: some View {
        HStack(spacing: 10) {
            Text(words).font(.note).frame(maxWidth: .infinity, alignment: .leading)
            switch status {
            case .on: EmptyView()
            case .blocked: Button("OK") { isHidden = true }.buttonStyle(.card(isPrimary: false))
            default:
                Button("Not now") { isHidden = true }.buttonStyle(.textAction).font(.note)
                Button { accept() } label: { if status == .registering { ProgressView().controlSize(.small) } else { Text("Notify me") } }.buttonStyle(.card(isPrimary: true)).disabled(status == .registering)
            }
        }
        .padding(.leading, 16).padding(.trailing, 8).padding(.vertical, 8).frame(minHeight: 54)
        .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
    }

    private var words: String {
        switch status {
        #if os(iOS)
        case .on: "Touch and hold a notification to reply without opening Bucky."
        #else
        case .on: "You’ll be notified when it’s done, so you can leave."
        #endif
        case .blocked: "Notifications are off for Bucky. You can turn them on in Settings."
        case .failed(let why): why
        default: "Notify you when it’s done?"
        }
    }

    private func accept() {
        isAccepted = true
        Task {
            await app.notices.turnOn()
            await app.account.notify(finished: true)
        }
    }
}
