import BuckyKit
import SwiftUI

struct ShareView: View {
    @Bindable var share: ShareModel
    let onClose: () -> Void
    @Environment(\.endWriting) private var endWriting

    var body: some View {
        #if os(macOS)
        VStack(spacing: 16) {
            Text("Send to a bot").font(.headline)
            page
            HStack(spacing: 10) {
                Spacer()
                Button("Cancel", role: .cancel, action: onClose).keyboardShortcut(.cancelAction)
                Button {
                    endWriting()
                    send()
                } label: { if share.step == .sending { ProgressView().controlSize(.small) } else { Text("Send") } }
                    .keyboardShortcut(.defaultAction).disabled(!share.canSend)
            }
            .controlSize(.large)
        }
        .padding(20).frame(width: 440).fixedSize(horizontal: false, vertical: true)
        .foregroundStyle(Color.ink).tint(.ink)
        #else
        NavigationStack {
            ScrollView { page.padding(.horizontal, 16).padding(.top, 8) }
                .scrollBounceBehavior(.basedOnSize)
                .background { Color.grouped.ignoresSafeArea() }
                .navigationTitle("Send to a bot").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button(role: .close, action: onClose) }
                    if !share.bots.isEmpty, share.step != .sent { ConfirmItem(title: "Send", isReady: share.canSend, isBusy: share.step == .sending, act: send) }
                }
        }
        .foregroundStyle(Color.ink).tint(.ink)
        #endif
    }

    @ViewBuilder private var page: some View {
        if share.step == .sent, let bot = share.bot {
            VStack(spacing: 12) {
                ShareFace(bot: bot, shelf: share.shelf).frame(width: 72, height: 72)
                Label("Sent to \(bot.name)", systemImage: "checkmark").font(.headline)
            }
            .frame(maxWidth: .infinity, minHeight: 260)
            .transition(.opacity)
        } else if !share.isSignedIn {
            ContentUnavailableView("Sign in first", systemImage: "person.crop.circle", description: Text("Open Bucky and sign in, then share this again."))
        } else if share.bots.isEmpty {
            ContentUnavailableView("No bots yet", systemImage: "plus.bubble", description: Text("Open Bucky and create one, then share this again."))
        } else {
            VStack(alignment: .leading, spacing: 16) {
                bots
                message
                session
                if let problem = share.problem { Text(problem).font(.footnote).foregroundStyle(Color.bad).padding(.horizontal, 4) }
            }
            .disabled(share.step == .sending)
        }
    }

    private var bots: some View {
        ScrollViewReader { scroll in
            ScrollView(.horizontal) {
                HStack(spacing: 4) {
                    ForEach(share.bots) { bot in
                        let isChosen = bot.id == share.bot?.id
                        Button { withAnimation(.snappy(duration: 0.2)) { share.choose(bot) } } label: {
                            VStack(spacing: 6) {
                                ShareFace(bot: bot, shelf: share.shelf).frame(width: 52, height: 52)
                                Text(bot.name).font(.caption.weight(isChosen ? .semibold : .regular)).lineLimit(1)
                            }
                            .frame(width: 76).padding(.vertical, 10)
                            .background(isChosen ? Color.raised : .clear, in: .rect(cornerRadius: Radius.card, style: .continuous))
                            .overlay { if isChosen { RoundedRectangle(cornerRadius: Radius.card, style: .continuous).strokeBorder(Color.ink, lineWidth: 1.5) } }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(isChosen ? .isSelected : [])
                        .id(bot.id)
                    }
                }
                .padding(.vertical, 2)
            }
            .scrollIndicators(.hidden).scrollClipDisabled()
            .onAppear { scroll.scrollTo(share.bot?.id, anchor: .center) }
        }
    }

    private var message: some View {
        VStack(alignment: .leading, spacing: 12) {
            TextField("Message", text: $share.text, prompt: Text("Add a message").foregroundStyle(Color.inkFaint), axis: .vertical)
                .textFieldStyle(.plain).lineLimit(3...8).labelsHidden()
            ForEach(share.links, id: \.self) { link in
                HStack(spacing: 10) {
                    Image(systemName: "link").foregroundStyle(Color.inkSoft)
                    VStack(alignment: .leading, spacing: 1) {
                        if let title = link.title { Text(title).font(.footnote.weight(.medium)).lineLimit(1) }
                        Text(link.url.absoluteString).font(.caption).foregroundStyle(Color.inkSoft).lineLimit(1).truncationMode(.middle)
                    }
                }
                .padding(.horizontal, 12).frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                .background(Color.subtle, in: .rect(cornerRadius: Radius.file, style: .continuous))
            }
            if !share.files.isEmpty { DraftFiles(files: share.files, onRemove: share.remove, onRetry: { share.upload([$0]) }) }
            if share.step == .reading { ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 48) }
        }
        .card()
    }

    private var session: some View {
        Menu {
            Picker("Session", selection: $share.session) {
                ForEach(share.sessions) { Text($0.title.isEmpty ? "New session" : $0.title).tag(Session?.some($0)) }
            }
            .pickerStyle(.inline).labelsHidden()
            Button("New session", systemImage: "plus.bubble") { share.session = nil }
        } label: {
            HStack(spacing: 8) {
                Text("Session")
                Spacer()
                Text(share.session?.title.nonEmpty ?? "New session").foregroundStyle(Color.inkSoft).lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(Color.inkFaint)
            }
            .contentShape(.rect)
        }
        .menuStyle(.button).buttonStyle(.plain)
        .card(padding: 14)
    }

    private func send() {
        Task {
            await share.send()
            guard share.step == .sent else { return }
            #if os(iOS)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            #endif
            try? await Task.sleep(for: .seconds(0.9))
            onClose()
        }
    }
}

private struct ShareFace: View {
    let bot: Bot
    let shelf: Shelf

    var body: some View {
        if bot.avatar != nil, let image = shelf.face(of: bot.id).flatMap(PlatformImage.init(data:)) {
            picture(image).resizable().scaledToFill().clipShape(.rect(cornerRadius: 14, style: .continuous))
        } else {
            StoneView(seed: bot.avatarSeed)
        }
    }

    private func picture(_ image: PlatformImage) -> Image {
        #if os(macOS)
        Image(nsImage: image)
        #else
        Image(uiImage: image)
        #endif
    }
}
