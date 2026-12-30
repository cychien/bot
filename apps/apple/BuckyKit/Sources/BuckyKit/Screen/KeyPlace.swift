/// What a key has on a US keyboard, by its place. A shortcut goes by that while another script is on: with Zhuyin, the key of
/// "c" says "ㄏ".
public enum KeyPlace {
    /// In the order of USB's usage table, from its first letter on.
    private static let usb: [Int: Character] = {
        var all: [Int: Character] = [:]
        for (first, keys) in [(0x04, "abcdefghijklmnopqrstuvwxyz1234567890"), (0x2D, "-=[]\\"), (0x33, ";'`,./")] {
            for (at, key) in keys.enumerated() { all[first + at] = key }
        }
        return all
    }()
    /// In the order of a Mac's own numbers.
    private static let mac = Array("asdfhgzxcv§bqweryt123465=97-80]ou[ip\rlj'k;\\,/nm.\t `")

    /// `said`: what the key writes now, which holds when it is a letter or sign of a US keyboard, or none.
    public static func latin(_ said: String, usage: Int) -> String { isLatin(said) ? said : usb[usage].map(String.init) ?? said }

    public static func latin(_ said: String, macKey: UInt16) -> String {
        isLatin(said) || !mac.indices.contains(Int(macKey)) ? said : String(mac[Int(macKey)])
    }

    /// Function keys say something of their own, from Unicode's private area.
    public static func isLatin(_ said: String) -> Bool { said.unicodeScalars.allSatisfy { $0.isASCII || (0xF700...0xF8FF).contains($0.value) } }
}
