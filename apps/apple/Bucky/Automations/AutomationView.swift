import BuckyKit
import SwiftUI

/// One automation: what a chat waits for, a rule, or a routine.
struct AutomationView: View {
    let bot: Bot
    let key: String
    @Environment(AppModel.self) private var app
    /// As it was when it opened, so that what the owner changes here stays put.
    @State private var opened: Automation?

    private var settings: BotSettings { app.settings(of: bot.id) }

    var body: some View {
        Group {
            if let automation = opened, let info = settings.info {
                if let until = automation.waitsUntil { WaitView(automation: automation, until: until, info: info, settings: settings) } else if case .event(let event) = automation.trigger {
                    RuleView(saved: automation, event: event, info: info, settings: settings)
                } else { RoutineView(bot: bot, saved: automation) }
            } else {
                SheetForm(title: "Automation") {
                    if settings.info == nil { LoadingRow(problem: settings.problem) } else { Section { FormNote("This automation was removed.") } }
                }
            }
        }
        .task {
            await settings.load()
            opened = settings.info?.automation(key)
        }
    }
}

private struct WaitView: View {
    let automation: Automation
    let until: Milliseconds
    let info: BotInfo
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        SheetForm(title: automation.title) {
            Section { Label("Until \(Moments.momentWithin(until)) · \(awaited)", systemImage: "hourglass").font(.detail).bareOnMac() }
            HowItWorks(automation: automation, run: info.run(of: automation.id))
            if let acts = automation.acts { Section { FormNote(acts ? "It does this without asking you." : "It asks you before it sends or changes anything.") } }
            Section {
                if let chat = info.run(of: automation.id)?.chat, chat.tab != app.route.visible {
                    Button("Open chat") {
                        dismiss()
                        app.open(settings.bot, session: chat.tab)
                    }
                    .rowButton().foregroundStyle(Color.ink)
                }
                RemoveAutomation(key: automation.id, settings: settings, title: "Stop waiting", answer: "Stop waiting")
            }
        }
    }

    private var awaited: String {
        switch automation.trigger {
        case .event(let event): info.words(for: event)
        case .schedule(let cron, _): Cron.words(cron)
        case .once, .unknown: ""
        }
    }
}

private struct RuleView: View {
    let saved: Automation
    let event: Trigger.Event
    let info: BotInfo
    let settings: BotSettings
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var rule: Automation
    @State private var problem: String?

    init(saved: Automation, event: Trigger.Event, info: BotInfo, settings: BotSettings) {
        (self.saved, self.event, self.info, self.settings) = (saved, event, info, settings)
        _rule = State(initialValue: saved)
    }

    var body: some View {
        SheetForm(title: rule.title, action: "Save", isBusy: settings.isBusy, isReady: rule != saved && app.isOnline, isWritten: true, onAct: save) {
            Section { Label(info.words(for: event), systemImage: "bolt").font(.detail).bareOnMac() }
            HowItWorks(automation: rule, run: info.run(of: rule.id))
            AlertFields(alert: $rule.alert, kind: .event, hasCheck: !rule.check.isEmpty)
            Section {
                Toggle(rule.alert == nil ? "Send results to Inbox" : "Send other results to Inbox", isOn: $rule.sendsToInbox).bareOnMac()
                if rule.isSetOffByOthers { Toggle(Self.asks, isOn: Binding { rule.acts == false } set: { rule.acts = !$0 }).bareOnMac() }
                if event.connection == "slack" { Toggle("Reply in Slack threads", isOn: $rule.repliesInThread).bareOnMac() }
            } footer: { if let problem { FormNote(problem: problem) } }
            Section { RemoveAutomation(key: rule.id, settings: settings, title: "Remove trigger") }
        }
    }

    static let asks = "Ask before it sends or changes anything"

    private func save() {
        Task {
            problem = await settings.apply(.put(rule.item))
            if problem == nil { Haptics.done(); dismiss() }
        }
    }
}

/// A routine to edit, or a new one.
struct RoutineView: View {
    let bot: Bot
    private let saved: Automation?
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var draft: RoutineDraft
    @State private var opened: RoutineDraft
    @State private var problem: String?

    init(bot: Bot, saved: Automation? = nil) {
        (self.bot, self.saved) = (bot, saved)
        let draft = RoutineDraft(saved)
        _draft = State(initialValue: draft)
        _opened = State(initialValue: draft)
    }

    #if os(macOS)
    private var name: String { saved?.title ?? "New routine" }
    #else
    private var name: String { draft.isNew ? "New routine" : "Routine" }
    #endif

    private var settings: BotSettings { app.settings(of: bot.id) }
    private var run: AutomationRun? { saved.flatMap { settings.info?.run(of: $0.id) } }
    private var hasCheck: Bool { !draft.check.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        SheetForm(title: name, action: "Save", isBusy: settings.isBusy, isReady: draft.isComplete && draft != opened && settings.info != nil && app.isOnline, isWritten: true, onAct: save) {
            Section { TextField("Name", text: $draft.title, prompt: .hint("Morning brief")) } header: { Text("Name").textCase(nil) }
            Section { schedule } footer: {
                VStack(alignment: .leading, spacing: 6) {
                    FormNote("\(draft.frequency == .custom ? "Minute, hour, day of month, month, day of week. " : "")Times are in \(draft.timezone).")
                    if let usage = draft.usage(run) { FormNote("\(usage)") }
                }
            }
            Section {
                TextField("What it does", text: $draft.prompt, prompt: .hint(hasCheck ? "Leave this empty to post what the check finds." : "Summarize what came into my inbox overnight, and list what needs an answer today."), axis: .vertical).lineLimit(4...14)
            } header: { Text("What it does").textCase(nil) }
            if draft.hadCheck {
                Section {
                    TextField("Check", text: $draft.check, axis: .vertical).lineLimit(3...12).font(.code).autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif
                } header: { Text("Check").textCase(nil) } footer: { AboutCheck(prompt: draft.prompt, run: run) }
            }
            AlertFields(alert: $draft.alert, kind: draft.frequency == .once ? .once : .run, hasCheck: hasCheck)
            Section {
                Toggle(draft.alert == nil ? "Send results to Inbox" : "Send other results to Inbox", isOn: $draft.sendsToInbox).bareOnMac()
                if let asks = draft.asksFirst { Toggle(RuleView.asks, isOn: Binding { asks } set: { draft.acts = !$0 }).bareOnMac() }
                if draft.frequency != .once, let tie = saved?.tie(run) { Toggle(tie, isOn: $draft.keepsChat).bareOnMac() }
            } footer: { if let problem { FormNote(problem: problem) } }
            if let saved { Section { RemoveAutomation(key: saved.id, settings: settings, title: "Remove routine") } }
        }
        .task { if settings.info == nil { await settings.load() } }
    }

    #if os(macOS)
    private var schedule: some View {
        HStack(alignment: .top, spacing: 12) {
            FieldBox(title: "Runs") { ChoiceBox(title: "Runs", shown: draft.frequency.label, selection: $draft.frequency) { ForEach(RoutineDraft.Frequency.allCases) { Text($0.label).tag($0) } } }
            switch draft.frequency {
            case .once: at([.date, .hourAndMinute], from: .now)
            case .day, .weekdays: at(.hourAndMinute)
            case .week:
                FieldBox(title: "On") { ChoiceBox(title: "On", shown: RoutineDraft.weekdays[draft.weekday], selection: $draft.weekday) { ForEach(Array(RoutineDraft.weekdays.enumerated()), id: \.offset) { Text($0.element).tag($0.offset) } } }
                at(.hourAndMinute)
            case .hour:
                FieldBox(title: "At minute") { ChoiceBox(title: "At minute", shown: Self.minute(draft.minute), selection: $draft.minute) { ForEach(minutes, id: \.self) { Text(verbatim: Self.minute($0)).tag($0) } } }
            case .custom: FieldBox(title: "Cron") { FocusBox { TextField("Cron", text: $draft.cron, prompt: .hint("0 9 * * 1-5")).font(.code).autocorrectionDisabled() } }
            }
        }
        .bareOnMac()
    }

    private func at(_ parts: DatePickerComponents, from start: Date = .distantPast) -> some View {
        FieldBox(title: "At") {
            HStack(spacing: 8) {
                PlainDateField(moment: $draft.moment, zone: draft.zone, start: start, hasDay: parts.contains(.date))
                Spacer(minLength: 0)
                GlyphView(.clock, size: 16).foregroundStyle(Color.inkFaint)
            }
            .padding(.leading, 10).padding(.trailing, 12).frame(height: 40).boxed()
        }
    }
    #else
    @ViewBuilder private var schedule: some View {
        Picker("Runs", selection: $draft.frequency) { ForEach(RoutineDraft.Frequency.allCases) { Text($0.label).tag($0) } }
        switch draft.frequency {
        case .once: DatePicker("At", selection: $draft.moment, in: Date.now..., displayedComponents: [.date, .hourAndMinute]).environment(\.timeZone, draft.zone)
        case .day, .weekdays: time
        case .week:
            Picker("On", selection: $draft.weekday) { ForEach(Array(RoutineDraft.weekdays.enumerated()), id: \.offset) { Text($0.element).tag($0.offset) } }
            time
        case .hour:
            Picker("At minute", selection: $draft.minute) { ForEach(minutes, id: \.self) { Text(verbatim: Self.minute($0)).tag($0) } }
        case .custom:
            LabeledContent("Cron") {
                TextField("Cron", text: $draft.cron, prompt: .hint("0 9 * * 1-5")).labelsHidden().font(.code).multilineTextAlignment(.trailing).autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never).keyboardType(.numbersAndPunctuation)
                    #endif
            }
        }
    }

    private var time: some View { DatePicker("At", selection: $draft.moment, displayedComponents: .hourAndMinute).environment(\.timeZone, draft.zone) }
    #endif

    private var minutes: [Int] { Set(stride(from: 0, to: 60, by: 5)).union([draft.minute]).sorted() }
    private static func minute(_ minute: Int) -> String { ":\(minute.formatted(.number.precision(.integerLength(2))))" }

    private func save() {
        problem = draft.problem()
        guard problem == nil else { return }
        let taken = Set(settings.info?.automations.map(\.id) ?? [])
        Task {
            problem = await settings.apply(.put(draft.item(besides: taken)))
            if problem == nil { Haptics.done(); dismiss() }
        }
    }
}

/// What a run is told to do, and the program that looks before it.
private struct HowItWorks: View {
    let automation: Automation
    let run: AutomationRun?

    var body: some View {
        Section {
            if !automation.prompt.isEmpty { Text(verbatim: automation.prompt).font(.detail).textSelection(.enabled) }
            if !automation.check.isEmpty { Text(verbatim: automation.check).font(.code).textSelection(.enabled) }
        } header: { Text("How it works").textCase(nil) } footer: { if !automation.check.isEmpty { AboutCheck(prompt: automation.prompt, run: run) } }
    }
}

private struct AboutCheck: View {
    let prompt: String
    let run: AutomationRun?

    var body: some View {
        let last = run?.check
        VStack(alignment: .leading, spacing: 4) {
            FormNote("\(Automation.aboutCheck(prompt: prompt))\(last.map { $0.error == nil ? " It last ran \(Moments.agoWithin($0.at))." : "" } ?? "")")
            if let last, let error = last.error { FormNote(problem: "It failed \(Moments.agoWithin(last.at)). \(error)") }
        }
    }
}

/// When its runs notify the owner beyond needing them.
private struct AlertFields: View {
    enum Kind { case once, run, event }

    @Binding var alert: Automation.Alert?
    let kind: Kind
    let hasCheck: Bool

    var body: some View {
        Section {
            TextField("Notify me when", text: Binding { alert?.when ?? "" } set: { write($0) }, prompt: .hint(kind == .event ? "A customer asks to cancel" : "The item is back in stock"), axis: .vertical).lineLimit(1...4)
            if alert != nil, kind != .once {
                Picker("How often", selection: Binding { alert?.repeats ?? .each } set: { alert?.repeats = $0 }) {
                    if !hasCheck { Text("When it becomes true").tag(Automation.Alert.Repeat.change) }
                    Text(hasCheck ? "Every time its check finds it" : kind == .event ? "Every matching event" : "Every matching run").tag(Automation.Alert.Repeat.each)
                    Text("Only once").tag(Automation.Alert.Repeat.once)
                }
            }
        } header: { Text("Notify me when").textCase(nil) } footer: { FormNote("\(hint)") }
    }

    private var hint: String {
        guard let alert else { return "Optional. Leave blank to get a push only when a run needs you or fails." }
        return "A match goes to Inbox and sends a push to subscribed devices. So does a run that needs you or fails."
            + (kind != .once && alert.repeats == .change ? " The condition must clear before another alert." : "")
            + (hasCheck ? " Its check does the looking. To have it look for something else, ask your bot." : "")
    }

    private func write(_ text: String) {
        alert = text.allSatisfy(\.isWhitespace) ? nil : Automation.Alert(when: String(text.prefix(500)), repeats: alert?.repeats ?? (kind == .event || hasCheck ? .each : .change))
    }
}

private struct RemoveAutomation: View {
    let key: String
    let settings: BotSettings
    let title: String
    var answer = "Remove"
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var problem: String?

    var body: some View {
        DangerButton(title: title, question: "\(title)?", answer: answer, isLocked: settings.isBusy || !app.isOnline) {
            Task {
                problem = await settings.apply(.remove(.automation, key: key))
                if problem == nil { dismiss() }
            }
        }
        if let problem { FormNote(problem: problem) }
    }
}

#if os(macOS)
/// A date field without the system's own box, since a dialog's boxes are the same all over.
private struct PlainDateField: NSViewRepresentable {
    @Binding var moment: Date
    let zone: TimeZone
    let start: Date
    let hasDay: Bool

    func makeNSView(context: Context) -> NSDatePicker {
        let picker = NSDatePicker()
        picker.datePickerStyle = .textField
        (picker.isBordered, picker.isBezeled, picker.drawsBackground) = (false, false, false)
        picker.font = .systemFont(ofSize: 14)
        picker.locale = Locale(identifier: "en_GB")
        (picker.target, picker.action) = (context.coordinator, #selector(Coordinator.change))
        picker.setContentHuggingPriority(.required, for: .horizontal)
        picker.setAccessibilityLabel("At")
        return picker
    }

    func updateNSView(_ picker: NSDatePicker, context: Context) {
        context.coordinator.view = self
        picker.datePickerElements = hasDay ? [.yearMonthDay, .hourMinute] : .hourMinute
        picker.timeZone = zone
        picker.minDate = start == .distantPast ? nil : start
        picker.isEnabled = context.environment.isEnabled
        if picker.dateValue != moment { picker.dateValue = moment }
    }

    func makeCoordinator() -> Coordinator { Coordinator(view: self) }

    final class Coordinator: NSObject {
        var view: PlainDateField
        init(view: PlainDateField) { self.view = view }
        @objc func change(_ picker: NSDatePicker) { view.moment = picker.dateValue }
    }
}
#endif
