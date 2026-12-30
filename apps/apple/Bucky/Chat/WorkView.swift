import BuckyKit
import SwiftUI

/// How a turn got to its reply: what the bot said on the way, and each run of tools between.
struct WorkView: View {
    let turn: TurnRow
    let bot: Bot
    let isLive: Bool
    var startedAt: Milliseconds?

    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var transcript: [TranscriptStep]?
    @State private var showsAll = false
    @State private var problem: String?
    private static let most = 12

    var body: some View {
        let title = isLive ? "What \(bot.name) is doing" : "What \(bot.name) did"
        Group {
            #if os(macOS)
            MacSheet(title: title) { page } act: {}.frame(width: 640, height: 560)
            #else
            NavigationStack {
                page.navigationTitle(title).navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done", role: .close) { dismiss() } } }
            }
            #endif
        }
        .presentationDetents([.medium, .large])
        .task(id: isLive ? turn.work?.steps.count ?? 0 : -1) { await load() }
    }

    private var page: some View {
        let work = turn.work ?? Work(steps: [])
        let own = Tools.parts(of: work.steps, reply: turn.reply)
        let all = showsAll ? Tools.parts(of: work, reply: turn.reply, transcript: transcript ?? []) : own
        let details = Dictionary((transcript ?? []).compactMap { step in step.id.map { ($0, step) } }) { _, last in last }
        return ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 5) {
                    Text(Tools.summary(work, reply: turn.reply))
                    if isLive, let startedAt { Elapsed(since: startedAt, after: 0) } else if let took = work.durationMs, took >= 1000 { Text("· \(Moments.active(Int(took / 1000)))") }
                }
                .font(.note).foregroundStyle(Color.inkFaint)
                if !showsAll, work.omitted > 0 || all.count > Self.most {
                    Button("Show earlier steps") { showsAll = true }.buttonStyle(.textAction).font(.note)
                } else if showsAll, work.omitted > 0, transcript == nil, problem == nil {
                    ProgressView().controlSize(.small)
                }
                ForEach(Array(all.enumerated().map { (at: $0.offset - all.count + own.count, part: $0.element) }.suffix(showsAll ? all.count : Self.most)), id: \.at) { at, part in
                    switch part {
                    case .text(let text): RichTextView(text: text).foregroundStyle(Color.inkSoft)
                    case .calls(let calls): CallsView(calls: calls, active: isLive && at == own.count - 1 ? calls.last { $0.failed == nil } : nil, details: details)
                    }
                }
                if let problem {
                    HStack { Text(problem).foregroundStyle(Color.bad); Button("Retry") { Task { await load() } }.buttonStyle(.textAction) }.font(.note)
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Color.page)
    }

    private func load() async {
        guard let id = turn.turn else { return }
        do {
            transcript = try await app.client.transcript(turn: id)
            problem = nil
        } catch is CancellationError {
        } catch { if transcript == nil { problem = error.localizedDescription } }
    }
}

private struct CallsView: View {
    let calls: [Tools.Call]
    let active: Tools.Call?
    let details: [String: TranscriptStep]
    @State private var isOpen = false

    #if os(macOS)
    private static let height = 20.0
    #else
    private static let height = 32.0
    #endif

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button { withAnimation(.snappy(duration: 0.25)) { isOpen.toggle() } } label: {
                HStack(spacing: 7) {
                    Text(active.map(Tools.active) ?? Tools.phrase(calls)).multilineTextAlignment(.leading)
                    Image(systemName: "chevron.forward").imageScale(.small).rotationEffect(.degrees(isOpen ? 90 : 0))
                }
                .font(.subheadline.weight(.medium))
                .frame(minHeight: Self.height).contentShape(.rect)
            }
            .buttonStyle(.plain)
            if isOpen { ForEach(calls) { CallView(call: $0, detail: details[$0.id]) } }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(padding: 12)
    }
}

private struct CallView: View {
    let call: Tools.Call
    let detail: TranscriptStep?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(call.name).fontWeight(.semibold)
                if !call.summary.isEmpty, call.summary != detail?.detail { Text(call.summary).foregroundStyle(Color.inkSoft).lineLimit(2) }
                if call.failed == true { Text("failed").foregroundStyle(Color.bad) }
            }
            .font(.footnote)
            if let input = detail?.detail, !input.isEmpty { output(input, Color.ink) }
            if let said = detail?.output, !said.isEmpty { output(said, detail?.failed == true ? .bad : .inkSoft) }
        }
    }

    private func output(_ text: String, _ color: Color) -> some View {
        ScrollView([.horizontal, .vertical]) {
            Text(text.prefix(20_000)).font(.system(.caption, design: .monospaced)).foregroundStyle(color).textSelection(.enabled).fixedSize(horizontal: true, vertical: true).padding(10)
        }
        .defaultScrollAnchor(.topLeading)
        .frame(maxWidth: .infinity, maxHeight: 220, alignment: .topLeading).fixedSize(horizontal: false, vertical: true)
        .background(Color.subtle, in: .rect(cornerRadius: 10, style: .continuous))
    }
}
