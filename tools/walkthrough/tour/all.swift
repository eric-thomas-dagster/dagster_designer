// all out.mp4 a.mp4 b.mp4 … : the chapters one after the other, as they are
import AVFoundation
let a = CommandLine.arguments, out = URL(fileURLWithPath: a[1]); try? FileManager.default.removeItem(at: out)
let all = AVMutableComposition(), v = all.addMutableTrack(withMediaType: .video, preferredTrackID: 0)!, s = all.addMutableTrack(withMediaType: .audio, preferredTrackID: 0)!; var at = CMTime.zero
for f in a.dropFirst(2) { let x = AVURLAsset(url: URL(fileURLWithPath: f)), vt = try! await x.loadTracks(withMediaType: .video)[0], at0 = try! await x.loadTracks(withMediaType: .audio)[0]
  let long = try! await vt.load(.timeRange).duration, heard = CMTimeMinimum(long, try! await at0.load(.timeRange).duration)
  try! v.insertTimeRange(CMTimeRange(start: .zero, duration: long), of: vt, at: at); try! s.insertTimeRange(CMTimeRange(start: .zero, duration: heard), of: at0, at: at); at = CMTimeAdd(at, long) }
let e = AVAssetExportSession(asset: all, presetName: AVAssetExportPresetPassthrough)!; e.shouldOptimizeForNetworkUse = true; try! await e.export(to: out, as: .mp4); print(at.seconds, "s")
