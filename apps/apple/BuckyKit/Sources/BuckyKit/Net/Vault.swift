import Foundation
import Security

/// The session of the account this device is signed in to, in the keychain that the app shares with its extensions.
public struct Vault: Sendable {
    private let service = "com.hirebucky.app.session"
    private let site: Site

    public init(site: Site) { self.site = site }

    public var token: String? {
        var item: CFTypeRef?
        let status = perform { SecItemCopyMatching($0.merging([kSecReturnData: true, kSecMatchLimit: kSecMatchLimitOne]) { _, new in new } as CFDictionary, &item) }
        return status == errSecSuccess ? (item as? Data).map { String(decoding: $0, as: UTF8.self) } : nil
    }

    @discardableResult public func keep(_ token: String) -> Bool {
        forget()
        // An extension reads it while the device is locked, once the owner unlocked it after a restart.
        let value: [CFString: Any] = [kSecValueData: Data(token.utf8), kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlock]
        return perform { SecItemAdd($0.merging(value) { _, new in new } as CFDictionary, nil) } == errSecSuccess
    }

    public func forget() { _ = perform { SecItemDelete($0 as CFDictionary) } }

    private func perform(_ work: ([CFString: Any]) -> OSStatus) -> OSStatus {
        var query: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: site.origin]
        query[kSecUseDataProtectionKeychain] = true
        let status = work(query)
        #if os(macOS)
        // A build without a team has no keychain of its own.
        if status == errSecMissingEntitlement {
            query[kSecUseDataProtectionKeychain] = nil
            return work(query)
        }
        #endif
        return status
    }
}
