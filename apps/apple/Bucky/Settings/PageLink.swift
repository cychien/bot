import SwiftUI

/// Leads from a page of settings to one beneath it: a push on an iPhone, a dialog on a Mac.
struct PageLink<Page: View, Label: View>: View {
    @ViewBuilder let page: Page
    @ViewBuilder let label: Label
    #if os(macOS)
    @State private var isOpen = false
    #endif

    var body: some View {
        #if os(macOS)
        Button { isOpen = true } label: { label.contentShape(.rect) }.buttonStyle(.plain).sheet(isPresented: $isOpen) { page }
        #else
        NavigationLink { page } label: { label }
        #endif
    }
}

/// What saves a page beneath another.
struct PageSave {
    var isReady: Bool
    var isBusy = false
    let act: () -> Void
}

extension View {
    /// The title of a page beneath another, and what saves it.
    func subpage(_ title: String, width: CGFloat = 560, save: PageSave? = nil) -> some View {
        #if os(macOS)
        modifier(SubpageDialog(title: title, width: width, save: save))
        #else
        navigationTitle(title).toolbarTitleDisplayMode(.inline).toolbar { if let save { ConfirmItem(isReady: save.isReady, isBusy: save.isBusy, act: save.act) } }
        #endif
    }
}

#if os(macOS)
private struct SubpageDialog: ViewModifier {
    let title: String
    let width: CGFloat
    let save: PageSave?
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        AtMostHigh(height: 640) { content }
            .frame(width: width)
            .environment(\.dialog, DialogFrame(title: title, close: { dismiss() }, isBusy: save?.isBusy == true, acts: save.map { save in
                AnyView(Group {
                    Button("Cancel") { dismiss() }.buttonStyle(.cardGhost)
                    Button("Save", action: save.act).buttonStyle(.cardPrimary).disabled(!save.isReady || save.isBusy).keyboardShortcut("s")
                })
            }))
            .dialogSurface()
    }
}
#endif
