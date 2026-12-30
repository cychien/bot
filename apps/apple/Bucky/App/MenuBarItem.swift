#if os(macOS)
import BuckyKit
import SwiftUI

/// While Bucky has a reason to run without a window: it shows that it does, what the bots may use of this Mac, and stops it.
struct MenuBarItem: Scene {
    let app: AppModel

    var body: some Scene {
        MenuBarExtra("Bucky", image: "MenuBar", isInserted: .constant(app.phase == .signedIn && (app.mac.isLending || app.loginItem.isOn))) { MenuBarItems(app: app) }
    }
}

private struct MenuBarItems: View {
    let app: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Button("Open Bucky") {
            openWindow(id: "main")
            NSApp.activate()
        }
        Divider()
        Toggle("Let Bots Use This Mac’s Connection", isOn: Binding { app.mac.isLending } set: { app.mac.lend($0) })
        if app.mac.isLending { Text(app.mac.shortLine) }
        Divider()
        Toggle("Open at Login", isOn: Binding { app.loginItem.isOn } set: { app.problem = app.loginItem.turn($0) })
        Divider()
        Button("Quit Bucky") { NSApp.terminate(nil) }
    }
}
#endif
