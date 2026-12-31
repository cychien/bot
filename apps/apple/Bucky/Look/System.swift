import SwiftUI

/// What a phone answers under the finger. A Mac stays still.
enum Haptics {
    static func tap() {
        #if os(iOS)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
    }

    static func done() {
        #if os(iOS)
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        #endif
    }
}

enum Keyboard {
    static func hide() {
        #if os(iOS)
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        #endif
    }
}

/// In the dark, ink is as light as a switch's knob, which would be lost on it.
struct OwnSwitch: ToggleStyle {
    #if os(macOS)
    @Environment(\.labelsVisibility) private var labels
    @Environment(\.isInDialog) private var isInDialog
    @Environment(\.isEnabled) private var isEnabled
    #endif

    func makeBody(configuration: Configuration) -> some View {
        #if os(macOS)
        Button { configuration.isOn.toggle() } label: {
            HStack(spacing: 12) {
                if isInDialog { Tick(isOn: configuration.isOn) }
                if labels != .hidden {
                    VStack(alignment: .leading, spacing: 2) { configuration.label }.multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                }
                if !isInDialog { Knob(isOn: configuration.isOn) }
            }
            .opacity(isEnabled ? 1 : 0.45).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityRepresentation { Toggle(configuration).toggleStyle(.switch) }
        #else
        Toggle(configuration).toggleStyle(.switch).tint(Color(light: 0x1C1C1C, dark: 0x7D7D7D))
        #endif
    }
}

#if os(macOS)
/// A switch works at once, on a page.
private struct Knob: View {
    let isOn: Bool

    var body: some View {
        Capsule().fill(isOn ? Color.ink : Color(light: 0xD4D4D4, dark: 0x4A4A4A)).frame(width: 30, height: 18)
            .overlay(alignment: isOn ? .trailing : .leading) { Circle().fill(isOn ? Color.ownInk : .white).frame(width: 14, height: 14).padding(2) }
            .animation(.snappy(duration: 0.15), value: isOn)
    }
}

/// A tick waits for a dialog's Save.
private struct Tick: View {
    let isOn: Bool

    var body: some View {
        RoundedRectangle(cornerRadius: 4, style: .continuous).fill(isOn ? Color.ink : .raised).strokeBorder(isOn ? Color.ink : .inkFaint).frame(width: 16, height: 16)
            .overlay { if isOn { GlyphView(.tick, size: 14).foregroundStyle(Color.ownInk) } }
    }
}
#endif

enum Clipboard {
    static func copy(_ text: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #else
        UIPasteboard.general.string = text
        #endif
    }
}
