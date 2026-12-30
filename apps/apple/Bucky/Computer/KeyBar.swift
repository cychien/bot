#if os(iOS)
import BuckyKit
import SwiftUI

/// The Control key of a keyboard that has none: held for the next key.
@Observable final class ControlKey {
    var isHeld = false { didSet { if isHeld != oldValue { onChange(isHeld) } } }
    @ObservationIgnored var onChange: (Bool) -> Void = { _ in }
}

/// What a phone's keyboard has no keys for. It is a part of the page and no `inputAccessoryView`: the system forgets how
/// high that one is as soon as the device turns.
struct KeyBar: View {
    static let height = 56.0

    var control: ControlKey?
    /// Takes an X keysym.
    let press: (UInt32) -> Void
    let paste: (String) -> Void
    let onDone: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            HStack(spacing: 0) {
                key("Escape", Keysym.escape) { Text(verbatim: "esc") }
                if let control {
                    Button { control.isHeld.toggle() } label: {
                        label { Text(verbatim: "ctrl") }.foregroundStyle(control.isHeld ? Color.ownInk : .ink).background { if control.isHeld { Capsule().fill(Color.ownBubble).padding(.vertical, 7) } }
                    }
                    .accessibilityLabel("Control").accessibilityAddTraits(control.isHeld ? .isSelected : [])
                }
                key("Tab", Keysym.tab) { Image(systemName: "arrow.right.to.line") }
                key("Left", Keysym.left) { Image(systemName: "arrow.left") }
                key("Up", Keysym.up) { Image(systemName: "arrow.up") }
                key("Down", Keysym.down) { Image(systemName: "arrow.down") }
                key("Right", Keysym.right) { Image(systemName: "arrow.right") }
            }
            .padding(.horizontal, 6)
            .glassEffect(.regular.interactive(), in: .capsule)
            Spacer(minLength: 0)
            PasteButton(payloadType: String.self) { texts in
                guard let text = texts.first else { return }
                Task { @MainActor in paste(text) }
            }
            .labelStyle(.iconOnly).buttonBorderShape(.capsule).tint(.paste)
            Button(action: onDone) { Image(systemName: "keyboard.chevron.compact.down").frame(width: 44, height: 44) }
                .glassEffect(.regular.interactive(), in: .circle)
                .accessibilityLabel("Hide keyboard")
        }
        .font(.subheadline.weight(.medium))
        .foregroundStyle(Color.ink)
        .buttonStyle(.plain)
        .padding(.horizontal, 12)
        .frame(height: Self.height)
    }

    private func key(_ name: String, _ sym: UInt32, @ViewBuilder face: () -> some View) -> some View {
        Button { press(sym) } label: { label(face) }
            .buttonRepeatBehavior(.enabled)
            .accessibilityLabel(name)
    }

    private func label(_ face: () -> some View) -> some View {
        face().frame(minWidth: 28, maxWidth: 40).frame(height: 44).contentShape(.rect)
    }
}
#endif
