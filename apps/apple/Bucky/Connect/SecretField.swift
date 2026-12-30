import SwiftUI

/// A field for a secret, never shown. One of several lines, such as a private key, keeps them, which a plain field drops.
struct SecretField: View {
    let label: String
    var hint = "Paste it here"
    @Binding var value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).font(.footnote.weight(.medium)).foregroundStyle(Color.inkSoft)
            HStack(spacing: 8) {
                field.frame(minHeight: 24)
                if value.isEmpty { PasteButton(payloadType: String.self) { pasted in if let first = pasted.first { value = first.trimmingCharacters(in: .whitespacesAndNewlines) } }.labelStyle(.titleOnly).buttonBorderShape(.capsule).controlSize(.small).tint(.paste) } else {
                    Button("Clear", systemImage: "xmark.circle.fill") { value = "" }.labelStyle(.iconOnly).buttonStyle(.plain).foregroundStyle(Color.inkFaint)
                }
            }
            .padding(.leading, 14).padding(.trailing, 8).frame(minHeight: 44)
            .background(Color.subtle, in: .rect(cornerRadius: 12, style: .continuous))
        }
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder private var field: some View {
        #if os(iOS)
        SecretTextField(label: label, hint: hint, value: $value)
        #else
        SecureField(label, text: $value, prompt: Text(hint)).textFieldStyle(.plain).labelsHidden()
        #endif
    }
}

#if os(iOS)
private struct SecretTextField: UIViewRepresentable {
    let label: String
    let hint: String
    @Binding var value: String

    func makeUIView(context: Context) -> PastingTextField {
        let field = PastingTextField()
        field.isSecureTextEntry = true
        field.autocorrectionType = .no
        field.autocapitalizationType = .none
        field.spellCheckingType = .no
        field.textContentType = .init(rawValue: "")
        field.returnKeyType = .done
        field.clearsOnBeginEditing = false
        field.font = .preferredFont(forTextStyle: .body)
        field.adjustsFontForContentSizeCategory = true
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        field.addAction(UIAction { [weak field] _ in if let field { context.coordinator.view.value = field.text ?? "" } }, for: .editingChanged)
        field.addAction(UIAction { [weak field] _ in field?.resignFirstResponder() }, for: .editingDidEndOnExit)
        field.onPaste = { context.coordinator.view.value = $0 }
        return field
    }

    func updateUIView(_ field: PastingTextField, context: Context) {
        context.coordinator.view = self
        if field.text != value { field.text = value }
        field.accessibilityLabel = label
        field.attributedPlaceholder = NSAttributedString(string: hint, attributes: [.foregroundColor: UIColor(Color.inkFaint)])
    }

    func makeCoordinator() -> Coordinator { Coordinator(view: self) }

    final class Coordinator {
        var view: SecretTextField
        init(view: SecretTextField) { self.view = view }
    }
}

private final class PastingTextField: UITextField {
    var onPaste: ((String) -> Void)?

    override func paste(_ sender: Any?) {
        guard let pasted = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines), pasted.contains(where: \.isNewline) else { return super.paste(sender) }
        onPaste?(pasted)
    }
}
#endif
