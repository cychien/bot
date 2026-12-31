import SwiftUI

extension ContainerValues {
    /// Lies on the page itself, not in a card.
    @Entry var isBare = false
    /// Ends what a dialog is about, so it stands beside the dialog's buttons.
    @Entry var isDanger = false
    #if os(macOS)
    @Entry var lead: DialogLead?
    #endif
}

extension View {
    /// For a section of a form that is no list of rows, such as the picture at its top.
    func bareSection() -> some View {
        listRowBackground(Color.clear).listRowInsets(.init()).containerValue(\.isBare, true)
    }

    /// For what is a row of its own on an iPhone but needs no card on a Mac.
    func bareOnMac() -> some View {
        #if os(macOS)
        containerValue(\.isBare, true)
        #else
        self
        #endif
    }

    /// For the label of a row that opens a page. A form shows that by itself on an iPhone.
    func leadsOn() -> some View {
        #if os(macOS)
        HStack(spacing: 8) { self; Chevron() }.contentShape(.rect)
        #else
        self
        #endif
    }
}

struct Chevron: View {
    var body: some View {
        #if os(macOS)
        GlyphView(.forward, size: 16).foregroundStyle(Color.inkFaint)
        #else
        Image(systemName: "chevron.right").font(.note.weight(.semibold)).foregroundStyle(Color.inkFaint.opacity(0.6)).accessibilityHidden(true)
        #endif
    }
}

#if os(macOS)
/// What a dialog is of, beside its title.
struct DialogLead {
    let logo: Image
    var text: Text?
}

/// The title of a dialog and the buttons that end it, which its form draws around its own sections.
struct DialogFrame {
    let title: String
    var lead: DialogLead?
    var close: () -> Void
    var isBusy = false
    /// What leaves it and what does it, unless there is nothing to do.
    var acts: AnyView?
}

extension EnvironmentValues {
    /// The name of a page that the sidebar opens, at its top.
    @Entry var pageTitle: String?
    @Entry var dialog: DialogFrame?
    @Entry var isInDialog = false
    /// A page about a bot is as wide as the window lets it be.
    @Entry var isWidePage = false
}

enum PageColumn {
    static let width: CGFloat = 656
    static let margin: CGFloat = 32
    static let top: CGFloat = 36
}

/// The name of a page at the top of its column.
struct PageTitle: View {
    let title: String

    var body: some View { Text(verbatim: title).font(.pageTitle).accessibilityAddTraits(.isHeader) }
}

/// One of a few, side by side.
struct Segments<Choice: Hashable>: View {
    let name: String
    let choices: [(title: String, value: Choice)]
    @Binding var choice: Choice

    var body: some View {
        HStack(spacing: 2) {
            ForEach(choices, id: \.value) { title, value in
                Button { choice = value } label: {
                    Text(verbatim: title).font(.note.weight(.medium)).foregroundStyle(choice == value ? Color.ink : .inkFaint)
                        .padding(.horizontal, 12).frame(height: 28)
                        .background { ChosenTile(isOn: choice == value) }
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(choice == value ? .isSelected : [])
            }
        }
        .padding(3)
        .background(Color.subtle, in: .rect(cornerRadius: 10, style: .continuous))
        .accessibilityElement(children: .contain).accessibilityLabel(name)
    }
}

/// A form as Bucky draws it on a Mac: white cards with a hairline, in a page or in a dialog.
struct PageForm: FormStyle {
    func makeBody(configuration: Configuration) -> some View { PageFormBody(content: configuration.content) }
}

private struct PageFormBody<Content: View>: View {
    let content: Content
    @Environment(\.pageTitle) private var title
    @Environment(\.dialog) private var dialog
    @Environment(\.isWidePage) private var isWide

    var body: some View {
        Group { if let dialog { DialogForm(frame: dialog, content: content) } else { page } }
            .buttonStyle(.plain)
            .labeledContentStyle(SpreadContent())
            .menuIndicator(.visible)
            .environment(\.pageTitle, nil).environment(\.dialog, nil).environment(\.isInDialog, dialog != nil)
    }

    private var page: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if let title { PageTitle(title: title).padding(.bottom, 6) }
                ForEach(sections: content) { FormSection(section: $0) }
            }
            .frame(maxWidth: isWide ? 860 : PageColumn.width, alignment: .leading)
            .padding(.horizontal, isWide ? 20 : PageColumn.margin).padding(.top, title == nil ? 16 : PageColumn.top).padding(.bottom, 40)
            .frame(maxWidth: .infinity)
        }
    }
}

private struct FormSection: View {
    let section: SectionConfiguration
    @Environment(\.isInDialog) private var isInDialog

    var body: some View {
        // A dialog shows these beside its buttons.
        let rows = section.content.filter { !(isInDialog && $0.containerValues.isDanger) && $0.containerValues.lead == nil }
        if !rows.isEmpty || !section.header.isEmpty || !section.footer.isEmpty {
            VStack(alignment: .leading, spacing: isInDialog ? 6 : 8) {
                if !section.header.isEmpty { section.header.font(isInDialog ? .note.weight(.medium) : .small.weight(.medium)).foregroundStyle(isInDialog ? Color.ink : .inkFaint).accessibilityAddTraits(.isHeader) }
                if rows.contains(where: { !$0.containerValues.isBare }) { FormCard(rows: rows, isField: isInDialog && rows.count == 1) } else if !rows.isEmpty {
                    VStack(alignment: .leading, spacing: isInDialog ? 12 : 10) { ForEach(rows) { $0 } }.frame(maxWidth: .infinity, alignment: .leading)
                }
                section.footer
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct FormCard: View {
    let rows: [Subview]
    /// One field in a dialog is a box of its own.
    let isField: Bool
    @FocusState private var isFocused: Bool

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: isField ? 10 : 14, style: .continuous)
        VStack(spacing: 0) {
            ForEach(rows) { row in
                if row.id != rows.first?.id { Color.line.frame(height: 1) }
                row.padding(.horizontal, 12).padding(.vertical, 8).frame(maxWidth: .infinity, minHeight: isField ? 40 : 44, alignment: .leading)
            }
        }
        .font(.detail)
        .focused($isFocused)
        .background(Color.raised, in: shape)
        .overlay { shape.strokeBorder(isField && isFocused ? Color.ink.opacity(0.6) : .edge).allowsHitTesting(false) }
        .background { if isField, isFocused { shape.inset(by: -3).fill(Color.ink.opacity(0.08)) } }
    }
}

/// A dialog: what it is of, its sections, which scroll when there are too many, and its buttons.
private struct DialogForm<Content: View>: View {
    let frame: DialogFrame
    let content: Content

    var body: some View {
        Group(sections: content) { sections in
            let rows = sections.flatMap { Array($0.content) }
            let dangers = rows.filter(\.containerValues.isDanger)
            VStack(spacing: 0) {
                DialogHead(title: frame.title, lead: rows.lazy.compactMap(\.containerValues.lead).first ?? frame.lead, close: frame.close).disabled(frame.isBusy)
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) { ForEach(sections) { FormSection(section: $0) } }
                        .padding(.horizontal, DialogHead.margin).padding(.top, 20).padding(.bottom, 4)
                }
                .scrollBounceBehavior(.basedOnSize)
                if frame.acts != nil || !dangers.isEmpty {
                    DialogActs {
                        ForEach(dangers) { $0 }
                        Spacer(minLength: 0)
                        frame.acts
                    }
                    .padding(.top, 12)
                } else { Color.clear.frame(height: 20) }
            }
        }
    }
}

/// The buttons that end a dialog.
struct DialogActs<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View { HStack(spacing: 8) { content }.controlSize(.large).padding(.horizontal, DialogHead.margin).padding(.bottom, 20) }
}

struct DialogHead: View {
    static let margin: CGFloat = 24
    let title: String
    var lead: DialogLead?
    let close: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            if let lead { lead.logo.resizable().scaledToFit().frame(width: 22, height: 22).tile(side: 40, radius: 10) }
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: title).font(.system(size: 17, weight: .semibold)).accessibilityAddTraits(.isHeader)
                if let text = lead?.text { text.font(.note).foregroundStyle(Color.inkFaint).fixedSize(horizontal: false, vertical: true) }
            }
            Spacer(minLength: 0)
            GlyphButton("Close", .close, size: 14, act: close).keyboardShortcut(.cancelAction).frame(maxHeight: .infinity, alignment: .top).offset(x: 4, y: -2)
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, Self.margin).padding(.top, 22)
    }
}

/// A name at the start of a row and its value at the end.
private struct SpreadContent: LabeledContentStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 12) {
            configuration.label
            Spacer(minLength: 0)
            configuration.content.foregroundStyle(Color.inkSoft).buttonStyle(.automatic)
        }
    }
}

extension View {
    /// A white tile with a hairline, on which a service's mark lies.
    func tile(side: CGFloat, radius: CGFloat) -> some View {
        frame(width: side, height: side).background(Color.raised, in: .rect(cornerRadius: radius, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(Color.edge) }
    }
}

/// One of a dialog's fields, where two stand side by side.
struct FieldBox<Content: View>: View {
    let title: String
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(verbatim: title).font(.note.weight(.medium))
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A choice as a dialog shows it: the chosen one in a box, which opens the others.
struct ChoiceBox<Value: Hashable, Options: View>: View {
    let title: String
    let shown: String
    var logo: Image?
    @Binding var selection: Value
    @ViewBuilder let options: Options
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        Menu { Picker(title, selection: $selection) { options }.pickerStyle(.inline).labelsHidden() } label: {
            HStack(spacing: 8) {
                logo?.resizable().scaledToFit().frame(width: 16, height: 16)
                Text(verbatim: shown).lineLimit(1)
                Spacer(minLength: 0)
                GlyphView(.down, size: 16).foregroundStyle(Color.inkFaint)
            }
            .font(.detail).foregroundStyle(isEnabled ? Color.ink : .inkFaint)
            .padding(.horizontal, 12).frame(maxWidth: .infinity, minHeight: 40).boxed().contentShape(.rect)
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
        .accessibilityLabel(title).accessibilityValue(shown)
    }
}

/// A field that is a box of its own, for a dialog's row of two.
struct FocusBox<Content: View>: View {
    @ViewBuilder let content: Content
    @FocusState private var isFocused: Bool

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        content.font(.detail).padding(.horizontal, 12).frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
            .focused($isFocused)
            .background(Color.raised, in: shape)
            .overlay { shape.strokeBorder(isFocused ? Color.ink.opacity(0.6) : .edge).allowsHitTesting(false) }
            .background { if isFocused { shape.inset(by: -3).fill(Color.ink.opacity(0.08)) } }
    }
}

extension View {
    func boxed() -> some View {
        background(Color.raised, in: .rect(cornerRadius: 10, style: .continuous)).overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.edge).allowsHitTesting(false) }
    }
}
#endif
