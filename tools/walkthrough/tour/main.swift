// film frames voice.m4a out.mp4 : the pictures at 30 a second, H.264, with the voice
import AVFoundation
import CoreImage
let a = CommandLine.arguments, frames = URL(fileURLWithPath: a[1]), voice = AVURLAsset(url: URL(fileURLWithPath: a[2])), out = URL(fileURLWithPath: a[3])
let files = try! FileManager.default.contentsOfDirectory(at: frames, includingPropertiesForKeys: nil).filter { $0.pathExtension == "jpg" }.sorted { $0.path < $1.path }
let silent = out.deletingLastPathComponent().appendingPathComponent("silent.mp4")
for f in [silent, out] { try? FileManager.default.removeItem(at: f) }
let writer = try! AVAssetWriter(outputURL: silent, fileType: .mp4)
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 1920, AVVideoHeightKey: 1080,
  AVVideoColorPropertiesKey: [AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2, AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2, AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2],
  AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: 1_700_000, AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel, AVVideoMaxKeyFrameIntervalKey: 90]])
input.expectsMediaDataInRealTime = false
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: 1920, kCVPixelBufferHeightKey as String: 1080])
writer.add(input); writer.startWriting(); writer.startSession(atSourceTime: .zero)
let ci = CIContext(), space = CGColorSpace(name: CGColorSpace.itur_709)!
for (i, f) in files.enumerated() { autoreleasepool {
  while !input.isReadyForMoreMediaData { usleep(1000) }
  var b: CVPixelBuffer?; CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &b)
  ci.render(CIImage(contentsOf: f, options: [.colorSpace: space])!, to: b!, bounds: CGRect(x: 0, y: 0, width: 1920, height: 1080), colorSpace: space)
  adaptor.append(b!, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: 30)) } }
input.markAsFinished(); writer.endSession(atSourceTime: CMTime(value: CMTimeValue(files.count), timescale: 30)); await writer.finishWriting()
let both = AVMutableComposition(), picture = AVURLAsset(url: silent)
let v = both.addMutableTrack(withMediaType: .video, preferredTrackID: 0)!, s = both.addMutableTrack(withMediaType: .audio, preferredTrackID: 0)!
let long = try! await picture.load(.duration), heard = try! await voice.load(.duration)
try! v.insertTimeRange(CMTimeRange(start: .zero, duration: long), of: try! await picture.loadTracks(withMediaType: .video)[0], at: .zero)
try! s.insertTimeRange(CMTimeRange(start: .zero, duration: CMTimeMinimum(long, heard)), of: try! await voice.loadTracks(withMediaType: .audio)[0], at: .zero)
let e = AVAssetExportSession(asset: both, presetName: AVAssetExportPresetPassthrough)!; e.shouldOptimizeForNetworkUse = true
try! await e.export(to: out, as: .mp4); print(files.count, "pictures", long.seconds, "s")
