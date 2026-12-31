#if os(iOS)
import AVKit
import BuckyKit
import UIKit

/// A film or a sound, in the system's own player.
final class FilmPage: PaperPage {
    private let player = AVPlayer()
    private var size: CGSize?
    private var isFront = false

    override var form: CGSize? { size ?? CGSize(width: 16, height: 9) }
    override var ground: UIColor { .black }
    override var isAlwaysDark: Bool { true }

    override func draw(_ url: URL) async throws -> UIView {
        let film = AVURLAsset(url: url)
        guard try await film.load(.isPlayable) else { throw APIError("This file can’t be played here. Share it to open it in another app.") }
        if let track = try await film.loadTracks(withMediaType: .video).first {
            let (natural, turn) = try await track.load(.naturalSize, .preferredTransform)
            let turned = natural.applying(turn)
            size = CGSize(width: abs(turned.width), height: abs(turned.height))
        }
        player.replaceCurrentItem(with: AVPlayerItem(asset: film))
        let viewer = AVPlayerViewController()
        viewer.player = player
        addChild(viewer)
        viewer.didMove(toParent: self)
        if size == nil, let room = viewer.contentOverlayView { room.addSubview(waveform(in: room.bounds)) }
        defer { if isFront { play() } }
        return viewer.view
    }

    /// A sound has nothing to see, and the player would show the logo of QuickTime.
    private func waveform(in frame: CGRect) -> UIView {
        let view = UIImageView(image: UIImage(systemName: "waveform", withConfiguration: UIImage.SymbolConfiguration(pointSize: 56, weight: .medium)))
        view.frame = frame
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.contentMode = .center
        view.backgroundColor = .black
        view.tintColor = .systemGray
        return view
    }

    override func turned(_ isFront: Bool) {
        super.turned(isFront)
        self.isFront = isFront
        if isFront { play() } else { player.pause() }
    }

    private func play() {
        guard player.currentItem != nil else { return }
        // A film is heard even on a phone that is set to silent.
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        player.play()
    }
}
#endif
