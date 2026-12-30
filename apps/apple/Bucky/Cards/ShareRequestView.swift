import BuckyKit
import CoreLocation
import MapKit
import SwiftUI

/// What a question asks of this device, handed over with the system's own controls.
struct ShareRequestView: View {
    let request: ShareRequest
    let card: Card
    let bot: Bot
    @Environment(\.chat) private var chat

    var body: some View {
        switch request {
        case .location: LocationShare(card: card, onSkip: skip)
        case .photo: FileShare(kinds: FilePicker.available.filter { $0 != .files }, bot: bot, onSkip: skip)
        case .files: FileShare(kinds: [.files], bot: bot, onSkip: skip)
        }
    }

    private func skip() { chat?.answer(request.refusal) }
}

private struct FileShare: View {
    let kinds: [FilePicker]
    let bot: Bot
    let onSkip: () -> Void
    @Environment(\.chat) private var chat
    @State private var picker: FilePicker?
    @State private var problem: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(problem ?? "What you pick goes into your message below, so you can look at it before you send it.")
                .font(.footnote).foregroundStyle(problem == nil ? Color.inkSoft : .bad)
            FlowRow {
                ForEach(kinds) { kind in Button(title(of: kind), systemImage: kind.symbol) { picker = kind }.buttonStyle(.card(isPrimary: kind == kinds.first)) }
                Button("Skip", action: onSkip).buttonStyle(.cardSecondary)
            }
        }
        .filePicker($picker, onPick: take)
    }

    private func title(of kind: FilePicker) -> String {
        switch kind {
        case .photos: "Choose photo"
        case .camera: "Take photo"
        case .files: "Choose files"
        }
    }

    private func take(_ files: [URL], _ lostSome: Bool) {
        guard let chat else { return }
        problem = chat.app.attach(files, lostSome: lostSome, to: chat.app.draft(for: chat.session.id), of: bot.id)
    }
}

private struct LocationShare: View {
    let card: Card
    let onSkip: () -> Void
    @Environment(\.chat) private var chat
    @Environment(\.openURL) private var openURL
    @State private var state = Finding.not

    private enum Finding: Equatable {
        case not, now, isOff, isUnknown
        case found(SharedPosition)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if case .found(let place) = state { PlacePreview(place: place).transition(.opacity) }
            Text(words).font(.footnote).foregroundStyle(state == .isOff || state == .isUnknown ? Color.bad : .inkSoft)
            FlowRow {
                primary
                Button("Skip", action: onSkip).buttonStyle(.cardSecondary)
            }
        }
        .animation(.snappy, value: state)
        .task(id: state) { await forgetOnceStale() }
    }

    @ViewBuilder private var primary: some View {
        switch state {
        case .not, .isUnknown: Button(state == .not ? "Get location" : "Try again", systemImage: "location") { find() }.buttonStyle(.cardPrimary)
        case .now: Button {} label: { HStack(spacing: 8) { Spinner(color: .ownInk).frame(width: 14, height: 14); Text("Locating…") } }.buttonStyle(.cardPrimary).disabled(true)
        case .isOff: Button("Open Settings", systemImage: "gear") { openURL(Self.settings); state = .not }.buttonStyle(.cardPrimary)
        case .found(let place): Button("Share once", systemImage: "location.fill") { share(place) }.buttonStyle(.cardPrimary)
        }
    }

    private var words: String {
        switch state {
        case .not, .now: "You see roughly where you are before anything is sent. Your bot and its model get it for this request only, and the chat keeps no coordinates."
        case .isOff: "Bucky may not use your location. Allow it in Settings, or write a neighborhood or landmark."
        case .isUnknown: "Can’t get your location. Try again, or write a nearby landmark."
        case .found(let place): "Within \(place.radius) m of \(String(format: "%.3f, %.3f", place.latitude, place.longitude)). The chat keeps no coordinates."
        }
    }

    private func find() {
        Keyboard.hide()
        state = .now
        Task {
            do {
                let here = try await LocationRequest.find()
                let place = SharedPosition(latitude: here.coordinate.latitude, longitude: here.coordinate.longitude, accuracy: here.horizontalAccuracy, at: here.timestamp, for: card.id)
                state = place.map(Finding.found) ?? .isUnknown
            } catch LocationRequest.Failure.isOff { state = .isOff } catch { state = .isUnknown }
        }
    }

    private func share(_ place: SharedPosition) {
        Haptics.tap()
        chat?.answer(SharedPosition.label, position: place)
    }

    private func forgetOnceStale() async {
        guard case .found(let place) = state else { return }
        let left = Date(milliseconds: Double(place.timestamp)).addingTimeInterval(SharedPosition.staysFresh - 20).timeIntervalSinceNow
        try? await Task.sleep(for: .seconds(max(0, left)))
        if !Task.isCancelled { state = .not }
    }

    #if os(macOS)
    private static let settings = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices")!
    #else
    private static let settings = URL(string: UIApplication.openSettingsURLString)!
    #endif
}

/// The circle the bot learns of.
private struct PlacePreview: View {
    let place: SharedPosition

    var body: some View {
        let center = CLLocationCoordinate2D(latitude: place.latitude, longitude: place.longitude)
        let radius = Double(place.radius)
        Map(initialPosition: .region(MKCoordinateRegion(center: center, latitudinalMeters: radius * 4, longitudinalMeters: radius * 4)), interactionModes: []) {
            MapCircle(center: center, radius: radius).foregroundStyle(Color.accentColor.opacity(0.18)).stroke(Color.accentColor, lineWidth: 1.5)
        }
        .mapStyle(.standard(pointsOfInterest: .excludingAll))
        .frame(height: 160)
        .clipShape(.rect(cornerRadius: Radius.file, style: .continuous))
        .accessibilityLabel("A map of roughly where you are")
    }
}
