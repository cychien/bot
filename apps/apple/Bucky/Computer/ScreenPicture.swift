import AVFoundation
import BuckyKit

/// Draws the pictures of a bot's screen as they come.
extension AVSampleBufferDisplayLayer {
    func show(_ picture: CVPixelBuffer) {
        var format: CMVideoFormatDescription?
        CMVideoFormatDescriptionCreateForImageBuffer(allocator: nil, imageBuffer: picture, formatDescriptionOut: &format)
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMClockGetTime(CMClockGetHostTimeClock()), decodeTimeStamp: .invalid)
        var sample: CMSampleBuffer?
        guard let format else { return }
        CMSampleBufferCreateReadyWithImageBuffer(allocator: nil, imageBuffer: picture, formatDescription: format, sampleTiming: &timing, sampleBufferOut: &sample)
        guard let sample else { return }
        if let all = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true), let first = (all as NSArray).firstObject as? NSMutableDictionary {
            first[kCMSampleAttachmentKey_DisplayImmediately] = true
        }
        if sampleBufferRenderer.status == .failed || sampleBufferRenderer.requiresFlushToResumeDecoding { sampleBufferRenderer.flush() }
        sampleBufferRenderer.enqueue(sample)
    }
}

/// Where the screen lies in the space it is shown in, and which of its pixels lies under a point.
struct ScreenPlace {
    var box = CGSize.zero
    var pixels = CGSize.zero
    var zoom = ScreenZoom.whole
    /// How far it is moved up, out from under a keyboard.
    var lift = 0.0

    /// The whole screen in the box, before any zoom.
    var fitted: CGRect {
        guard pixels.width > 0, pixels.height > 0, box.width > 0 else { return .zero }
        return AVMakeRect(aspectRatio: pixels, insideRect: CGRect(origin: .zero, size: box))
    }

    /// How many points one of its pixels takes.
    private var scale: Double { pixels.width > 0 ? fitted.width * zoom.zoom / pixels.width : 1 }

    func pixel(under point: CGPoint) -> CGPoint {
        CGPoint(x: (point.x - zoom.corner.x - fitted.minX * zoom.zoom) / scale, y: (point.y + lift - zoom.corner.y - fitted.minY * zoom.zoom) / scale)
    }

    func inPixels(_ moves: [ScreenMove]) -> [ScreenMove] {
        moves.map { move in
            switch move {
            case .move(let at): .move(pixel(under: at))
            case .down(let at): .down(pixel(under: at))
            case .up(let at): .up(pixel(under: at))
            case .wheel(let at, let by): .wheel(at: pixel(under: at), by: by / scale)
            }
        }
    }
}
