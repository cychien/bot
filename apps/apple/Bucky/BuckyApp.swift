import SwiftUI

@main struct BuckyApp: App {
    #if os(macOS)
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    #else
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    #endif
    @State private var app = AppModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        #if os(macOS)
        Window("Bucky", id: "main") { root.frame(minWidth: 640, minHeight: 480) }
            .defaultSize(width: 1080, height: 760)
            .windowStyle(.hiddenTitleBar)
            .onChange(of: phase) { _, phase in app.moved(to: phase) }
            .commands { Menus(app: app) }
        MenuBarItem(app: app)
        ComputerWindow(app: app)
        FileWindow()
        #else
        WindowGroup { root }
            .onChange(of: phase) { _, phase in app.moved(to: phase) }
            .commands { Menus(app: app) }
        #endif
    }

    private var root: some View { RootView().font(.chat).environment(app) }
}
