import SwiftUI

extension EnvironmentValues {
    /// Ends what is being written, before it is used: an input method then leaves the word that it offers, not its sounds.
    @Entry var endWriting: () -> Void = {}
}

/// The one thing to do with a page that one writes in.
struct ConfirmItem: ToolbarContent {
    var title = "Save"
    let isReady: Bool
    let isBusy: Bool
    let act: () -> Void
    @Environment(\.endWriting) private var endWriting

    var body: some ToolbarContent {
        ToolbarItem(placement: .confirmationAction) {
            if isBusy { ProgressView().controlSize(.small) } else {
                #if os(macOS)
                Button(title, action: confirm).prominentButton().disabled(!isReady)
                #else
                Button(action: confirm) { Text(title).foregroundStyle(isReady ? Color.ownInk : .inkFaint) }.prominentButton().tint(isReady ? Color.ink : .subtle).disabled(!isReady)
                #endif
            }
        }
        #if os(macOS)
        .sharedBackgroundVisibility(.hidden)
        #endif
    }

    private func confirm() {
        endWriting()
        act()
    }
}
