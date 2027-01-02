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
    /// What it is of, beside its title on a Mac.
    var logo: Image?
    /// On a Mac.
    var width: CGFloat = 480
    /// As in `SettingsForm`.
    var headroom: CGFloat = 0
    var onAct: () -> Void = {}
    @ViewBuilder let content: Content
    @Environment(\.dismiss) private var dismiss
    @Environment(\.endWriting) private var endWriting

    var body: some View {
        #if os(macOS)
        AtMostHigh(height: 660) { form }
            .frame(width: width)
            .environment(\.dialog, DialogFrame(title: title, lead: logo.map { DialogLead(logo: $0) }, close: { dismiss() }, isBusy: isBusy, acts: action == nil ? nil : AnyView(acts)))
            .dialogSurface()
        #else
        NavigationStack {
            form
                .contentMargins(.top, 12 - headroom, for: .scrollContent)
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

    #if os(macOS)
    @ViewBuilder private var acts: some View {
        Button("Cancel") { dismiss() }.buttonStyle(.cardGhost).disabled(isBusy)
        act.keyboardShortcut(.defaultAction)
    }
    #endif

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
            .font(.heading).frame(maxWidth: .infinity, minHeight: 28)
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
        formStyle(PageForm()).textFieldStyle(BareField())
        #else
        formStyle(.grouped).leavesWritingAtTap()
        #endif
    }

    /// For a button that is a row of its own. On a Mac a row is no button, so it is as small as its words there.
    func rowButton() -> some View {
        #if os(macOS)
        buttonStyle(RowButtonStyle()).bareOnMac()
        #else
        self
        #endif
    }
}

#if os(macOS)
/// A dialog that is no form: its title, what it holds, and its buttons.
struct MacSheet<Content: View, Acts: View>: View {
    let title: String
    @ViewBuilder let content: Content
    @ViewBuilder let acts: Acts
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            DialogHead(title: title) { dismiss() }
            content.environment(\.isInDialog, true)
            if Acts.self != EmptyView.self { DialogActs { Spacer(minLength: 0); acts } }
        }
        .dialogSurface()
    }
}

extension View {
    func dialogSurface() -> some View { font(.detail).foregroundStyle(Color.ink).tint(.ink).toggleStyle(OwnSwitch()).presentationBackground(Color.page) }
}

/// In a dialog a button of its own is a few underlined words, since the buttons at its end come first.
private struct RowButtonStyle: ButtonStyle {
    @Environment(\.isInDialog) private var isInDialog
    @Environment(\.isEnabled) private var isEnabled

    @ViewBuilder func makeBody(configuration: Configuration) -> some View {
        if isInDialog { configuration.label.font(.note).underline().foregroundStyle(Color.ink).opacity(isEnabled ? configuration.isPressed ? 0.6 : 1 : 0.45).contentShape(.rect) } else { CardButtonStyle(kind: .secondary).makeBody(configuration: configuration) }
    }
}

/// The group a field lies in says what it is for. A Mac would say it again beside the field.
private struct BareField: TextFieldStyle {
    func _body(configuration: TextField<_Label>) -> some View { configuration.textFieldStyle(.plain).labelsHidden() }
}

/// As high as its content wants, up to a limit.
nonisolated struct AtMostHigh: Layout {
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
        #if os(macOS)
        Color.clear.frame(height: 0).containerValue(\.lead, DialogLead(logo: logo, text: Text(marked: text)))
        #else
        VStack(spacing: 14) {
            logo.resizable().scaledToFit().frame(width: 32, height: 32).frame(width: 64, height: 64).background(Color.field, in: .rect(cornerRadius: 18, style: .continuous))
            Text(marked: text).font(.detail).foregroundStyle(Color.inkSoft).multilineTextAlignment(.center).frame(maxWidth: 300)
        }
        .frame(maxWidth: .infinity)
        .bareSection()
        #endif
    }
}

/// One of several steps, and what it takes.
struct FormStep<Content: View>: View {
    static var inset: CGFloat { 34 }
    let number: Int
    let text: String.LocalizationValue
    @ViewBuilder let content: Content

    #if os(macOS)
    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Text("\(number)").font(.small.weight(.medium)).foregroundStyle(Color.inkSoft).monospacedDigit().frame(width: 22, height: 22).background(Color.bubble, in: .circle)
            VStack(alignment: .leading, spacing: 8) {
                Text(marked: text).font(.detail).fixedSize(horizontal: false, vertical: true).padding(.top, 2)
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .bareOnMac()
    }
    #else
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text("\(number)").font(.note.weight(.semibold)).monospacedDigit().frame(width: 24, height: 24).background(Color.ink.opacity(0.08), in: .circle)
            Text(marked: text).font(.detail)
        }
    }
    #endif
}

extension FormStep where Content == EmptyView {
    init(number: Int, text: String.LocalizationValue) { self.init(number: number, text: text) { EmptyView() } }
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
        #if os(macOS)
        text.font(.small).foregroundStyle(isProblem ? Color.bad : .inkFaint).lineSpacing(2).fixedSize(horizontal: false, vertical: true)
        #else
        text.font(.note).foregroundStyle(isProblem ? Color.bad : .inkSoft).fixedSize(horizontal: false, vertical: true)
        #endif
    }
}
