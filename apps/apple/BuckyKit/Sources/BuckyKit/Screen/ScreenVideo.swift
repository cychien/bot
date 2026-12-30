import CoreMedia
import CoreVideo
import Foundation
import VideoToolbox

/// Decodes the H.264 of a bot's screen (services/box/src/desktop/video.c), whose pictures come as one or more slices.
final class ScreenVideo {
    struct Failure: Error { let status: OSStatus }

    /// Nobody else holds what the decoder just made.
    private struct Drawn: @unchecked Sendable { let picture: CVPixelBuffer? }

    private var session: VTDecompressionSession?
    private var format: CMVideoFormatDescription?
    private var count: Int64 = 0

    deinit { end() }

    /// The picture as it looks once these bytes are drawn. A fresh one starts the stream anew.
    func picture(from bytes: Data, isFresh: Bool) async throws -> CVPixelBuffer? {
        let units = AnnexB.units(of: bytes)
        if isFresh { try begin(units) }
        guard let session, let sample = try sample(units.filter { AnnexB.isSlice($0) }) else { return nil }
        let drawn: Drawn = try await withCheckedThrowingContinuation { answer in
            let status = VTDecompressionSessionDecodeFrame(session, sampleBuffer: sample, flags: [._EnableAsynchronousDecompression, ._1xRealTimePlayback], infoFlagsOut: nil) { status, _, made, _, _ in
                answer.resume(with: status == noErr ? .success(Drawn(picture: made)) : .failure(Failure(status: status)))
            }
            // It then never calls back.
            if status != noErr { answer.resume(throwing: Failure(status: status)) }
        }
        return drawn.picture
    }

    func end() {
        if let session { VTDecompressionSessionInvalidate(session) }
        session = nil
    }

    private func begin(_ units: [Data]) throws {
        end()
        let sets = units.filter(AnnexB.isParameterSet).map { Array($0) }
        var format: CMFormatDescription?
        try check(withPointers(to: sets) { pointers, sizes in
            CMVideoFormatDescriptionCreateFromH264ParameterSets(allocator: nil, parameterSetCount: sets.count, parameterSetPointers: pointers, parameterSetSizes: sizes, nalUnitHeaderLength: 4, formatDescriptionOut: &format)
        })
        guard let format else { throw Failure(status: kVTVideoDecoderBadDataErr) }
        self.format = format
        let wanted = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as CFDictionary
        var session: VTDecompressionSession?
        try check(VTDecompressionSessionCreate(allocator: nil, formatDescription: format, decoderSpecification: nil, imageBufferAttributes: wanted, outputCallback: nil, decompressionSessionOut: &session))
        if let session { VTSessionSetProperty(session, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue) }
        self.session = session
    }

    private func sample(_ slices: [Data]) throws -> CMSampleBuffer? {
        guard !slices.isEmpty else { return nil }
        var bytes = Data(capacity: slices.reduce(0) { $0 + $1.count + 4 })
        for slice in slices {
            withUnsafeBytes(of: UInt32(slice.count).bigEndian) { bytes.append(contentsOf: $0) }
            bytes.append(slice)
        }
        var block: CMBlockBuffer?
        try check(CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: bytes.count, blockAllocator: nil, customBlockSource: nil, offsetToData: 0, dataLength: bytes.count, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block))
        guard let block else { return nil }
        try check(bytes.withUnsafeBytes { CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: bytes.count) })
        count += 1
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMTime(value: count, timescale: 60), decodeTimeStamp: .invalid)
        var size = bytes.count
        var sample: CMSampleBuffer?
        try check(CMSampleBufferCreateReady(allocator: nil, dataBuffer: block, formatDescription: format, sampleCount: 1, sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &sample))
        return sample
    }

    private func check(_ status: OSStatus) throws { if status != noErr { throw Failure(status: status) } }

    private func withPointers<Result>(to sets: [[UInt8]], _ body: ([UnsafePointer<UInt8>], [Int]) -> Result) -> Result {
        func next(_ at: Int, _ pointers: [UnsafePointer<UInt8>]) -> Result {
            at == sets.count ? body(pointers, sets.map(\.count)) : sets[at].withUnsafeBufferPointer { next(at + 1, pointers + [$0.baseAddress!]) }
        }
        return next(0, [])
    }
}

/// H.264 as a stream of units, each after 00 00 01.
enum AnnexB {
    static func units(of stream: Data) -> [Data] {
        stream.withUnsafeBytes { bytes in
            var marks: [Int] = []
            var at = 0
            while at + 2 < bytes.count {
                if bytes[at + 2] > 1 { at += 3 } else if bytes[at] == 0, bytes[at + 1] == 0, bytes[at + 2] == 1 {
                    marks.append(at + 3)
                    at += 3
                } else { at += 1 }
            }
            return marks.enumerated().compactMap { index, start in
                var end = index + 1 < marks.count ? marks[index + 1] - 3 : bytes.count
                // A mark of four bytes, and what fills up a unit.
                while end > start, bytes[end - 1] == 0 { end -= 1 }
                return end > start ? Data(bytes[start..<end]) : nil
            }
        }
    }

    private static func kind(_ unit: Data) -> UInt8 { unit[unit.startIndex] & 0x1F }

    static func isSlice(_ unit: Data) -> Bool { (1...5).contains(kind(unit)) }

    static func isParameterSet(_ unit: Data) -> Bool { [7, 8].contains(kind(unit)) }
}
