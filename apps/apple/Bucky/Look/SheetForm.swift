import SwiftUI

/// A sheet that does one thing: what it is about, and the button that does it.
struct SheetForm<Content: View>: View {
    let title: String
    var action: String?
    var isBusy = false
    var isReady = true
    /// There is so much to read that it opens at its full height.
    var isLong = false
    /// One writes in it, so its button stays clear of the keyboard, at the top.
    var isWritten = false
    var onAct: () -> Void = {}
    @ViewBuilder let content: Content
    @Environment(\.dismiss) private var dismiss
    @Environment(\.endWriting) private var endWriting

    var body: some View {
        #if os(macOS)
        MacSheet(title: title, leaving: action == nil ? "Done" : "Cancel") { AtMost(height: 620) { form } } act: {
            if action != nil { act.keyboardShortcut(.defaultAction) }
        }
        .frame(width: 460)
        #else
        NavigationStack {
            form
                .contentMargins(.top, 12, for: .scrollContent)
                .mask { FadeUnderButton(isOn: action != nil && !isWritten).ignoresSafeArea(.container) }
                .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button(role: .close) { dismiss() }.disabled(isBusy) }
                    if let action, isWritten { ConfirmItem(title: action, isReady: isReady, isBusy: isBusy, act: onAct) }
                }
                .safeAreaBar(edge: .bottom) {
                    if action != nil, !isWritten { act.controlSize(.large).padding(.horizontal, 20).padding(.bottom, 10) }
                }
        }
        .presentationDetents(isLong || isWritten ? [.large] : [.medium, .large])
        .presentationBackground { Color.clear.glassEffect(.regular.tint(Color.page.opacity(0.72)), in: .rect) }
        .interactiveDismissDisabled(isBusy)
        #endif
    }

    private var form: some View {
        Form { Group { content }.listRowBackground(Color.field) }
            .ownForm()
            .scrollContentBackground(.hidden)
            .softEdges()
    }

    private var act: some View {
        Button {
            endWriting()
            onAct()
        } label: {
            ZStack {
                Text(action ?? "").opacity(isBusy ? 0 : 1)
                if isBusy { Spinner(color: .inkFaint).frame(width: 18, height: 18) }
            }
            #if os(iOS)
            .font(.headline).frame(maxWidth: .infinity, minHeight: 28)
            .foregroundStyle(isReady ? Color.ownInk : .inkSoft)
            #endif
        }
        .prominentButton()
        .disabled(isBusy || !isReady)
    }
}

extension View {
    func ownForm() -> some View {
        #if os(macOS)
        formStyle(.grouped).textFieldStyle(BareField())
        #else
        formStyle(.grouped)
        #endif
    }

    /// For a button that is a row of its own. On a Mac a row is no button, so it is as small as its words there.
    func rowButton() -> some View {
        #if os(macOS)
        buttonStyle(.cardSecondary)
        #else
        self
        #endif
    }
}

#if os(macOS)
/// A Mac's sheet: its title, what it holds, and its buttons at the end.
struct MacSheet<Content: View, Act: View>: View {
    let title: String
    var leaving = "Done"
    @ViewBuilder let content: Content
    @ViewBuilder let act: Act
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            Text(title).font(.headline).frame(maxWidth: .infinity).padding(.top, 20)
            content
            HStack(spacing: 10) {
                Spacer()
                Button(leaving, role: .cancel) { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(.cardSecondary)
                act
            }
            .padding([.horizontal, .bottom], 20).padding(.top, 8)
        }
    }
}

/// The group a field lies in says what it is for. A Mac would say it again beside the field.
private struct BareField: TextFieldStyle {
    func _body(configuration: TextField<_Label>) -> some View { configuration.textFieldStyle(.plain).labelsHidden() }
}

/// As high as its content wants, up to a limit.
private nonisolated struct AtMost: Layout {
    let height: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let ideal = subviews[0].sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        return CGSize(width: proposal.width ?? ideal.width, height: min(ideal.height, height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews[0].place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}
#else
/// What scrolls under the button at the end fades out, which a form does not do by itself.
private struct FadeUnderButton: View {
    let isOn: Bool

    var body: some View {
        VStack(spacing: 0) {
            Rectangle()
            if isOn { LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: 44); Color.clear.frame(height: 64) }
        }
    }
}
#endif

/// What a sheet is about, where there is nothing to choose yet.
struct FormLead: View {
    let logo: Image
    let text: String.LocalizationValue

    var body: some View {
        VStack(spacing: 14) {
            logo.resizable().scaledToFit().frame(width: 32, height: 32).frame(width: 64, height: 64).background(Color.field, in: .rect(cornerRadius: 18, style: .continuous))
            Text(marked: text).font(.subheadline).foregroundStyle(Color.inkSoft).multilineTextAlignment(.center).frame(maxWidth: 300)
        }
        .frame(maxWidth: .infinity)
        .listRowBackground(Color.clear).listRowInsets(.init())
    }
}

extension Text {
    /// What an empty field could hold.
    static func hint(_ words: String) -> Text { Text(verbatim: words).foregroundStyle(Color.inkFaint) }

    /// Words with Markdown in them. Their links are underlined, since no color tells them apart.
    init(marked words: String.LocalizationValue) {
        var text = AttributedString(localized: words)
        for run in text.runs where run.link != nil { text[run.range].underlineStyle = .single }
        self.init(text)
    }
}

/// Words under or between the fields of a form.
struct FormNote: View {
    private let text: Text
    private var isProblem = false

    init(_ text: String.LocalizationValue) { self.text = Text(marked: text) }

    init(styled text: AttributedString) { self.text = Text(text) }

    init(problem: String) {
        text = Text(verbatim: problem)
        isProblem = true
    }

    var body: some View {
        text.font(.footnote).foregroundStyle(isProblem ? Color.bad : .inkSoft).fixedSize(horizontal: false, vertical: true)
    }
}
