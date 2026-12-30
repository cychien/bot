#if os(macOS)
import ServiceManagement
import SwiftUI

/// Whether macOS opens Bucky as its owner signs in to this Mac. They can say so in System Settings as well.
@Observable final class LoginItem {
    private(set) var isOn = SMAppService.mainApp.status == .enabled

    func look() { isOn = SMAppService.mainApp.status == .enabled }

    /// Gives what went wrong. Once the owner turned it off in System Settings, only they can turn it on there.
    func turn(_ on: Bool) -> String? {
        defer { look() }
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
        } catch where SMAppService.mainApp.status != .requiresApproval {
            return error.localizedDescription
        } catch {}
        if on, SMAppService.mainApp.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
        return nil
    }

    /// Whether macOS did open it so, which nobody asked for just now.
    static var openedApp: Bool {
        let event = NSAppleEventManager.shared().currentAppleEvent
        return event?.eventID == AEEventID(kAEOpenApplication) && event?.paramDescriptor(forKeyword: AEKeyword(keyAEPropData))?.enumCodeValue == OSType(keyAELaunchedAsLogInItem)
    }
}
#endif
