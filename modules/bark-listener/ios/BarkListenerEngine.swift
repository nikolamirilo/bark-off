import AVFoundation
import SoundAnalysis

enum BarkListenerError: LocalizedError {
  case noInput
  case invalidUri(String)

  var errorDescription: String? {
    switch self {
    case .noInput:
      return "No microphone input is available"
    case .invalidUri(let uri):
      return "Invalid clip URI: \(uri)"
    }
  }
}

/// Receives one analyzer's results. It carries the session-clock offset of the
/// capture segment the analyzer was created for, so results stay on the same
/// clock as the frames even after capture restarts (interruption, route change).
private final class ClassificationObserver: NSObject, SNResultsObserving {
  /// Apple's built-in classifier labels that mean "a dog made this sound".
  static let dogIdentifiers = ["dog", "dog_bark", "dog_bow_wow", "dog_growl", "dog_howl", "dog_whimper"]

  private let baseMs: Double
  private let onResult: (_ startMs: Double, _ endMs: Double, _ dogScore: Double, _ topLabel: String, _ topScore: Double) -> Void
  private let onError: (String) -> Void

  init(
    baseMs: Double,
    onResult: @escaping (Double, Double, Double, String, Double) -> Void,
    onError: @escaping (String) -> Void
  ) {
    self.baseMs = baseMs
    self.onResult = onResult
    self.onError = onError
  }

  func request(_ request: SNRequest, didProduce result: SNResult) {
    guard let result = result as? SNClassificationResult else {
      return
    }
    var dogScore = 0.0
    for identifier in Self.dogIdentifiers {
      if let classification = result.classification(forIdentifier: identifier) {
        dogScore = max(dogScore, classification.confidence)
      }
    }
    var topLabel = ""
    var topScore = 0.0
    for classification in result.classifications where classification.confidence > topScore {
      topScore = classification.confidence
      topLabel = classification.identifier
    }
    let startMs = baseMs + result.timeRange.start.seconds * 1000
    let endMs = startMs + result.timeRange.duration.seconds * 1000
    onResult(startMs, endMs, dogScore, topLabel, topScore)
  }

  func request(_ request: SNRequest, didFailWithError error: Error) {
    onError(error.localizedDescription)
  }

  func requestDidComplete(_ request: SNRequest) {}
}

/// Owns the microphone, the classifier and clip playback for one session.
///
/// Every reported time is on the audio clock — ms of audio captured since
/// `start()` — so frame spacing is exact however late events reach JS.
final class BarkListenerEngine: NSObject, AVAudioPlayerDelegate {
  typealias Emit = (String, [String: Any?]) -> Void

  private let emit: Emit
  private var audioEngine = AVAudioEngine()
  /// Serialises start / stop / restart.
  private let controlQueue = DispatchQueue(label: "expo.modules.barklistener.control")
  /// SNAudioStreamAnalyzer must be fed from a single serial queue.
  private let analysisQueue = DispatchQueue(label: "expo.modules.barklistener.analysis")
  private let lock = NSLock()

  // Guarded by `lock`: touched from the tap thread, the control queue and JS.
  private var running = false
  private var sampleRate: Double = 48_000
  private var frameSamples = 2_400
  private var segmentBaseMs: Double = 0
  private var segmentSamples: Int64 = 0
  private var frameSumSquares: Double = 0
  private var frameCount = 0
  private var analyzer: SNAudioStreamAnalyzer?
  private var observer: ClassificationObserver?
  private var playbackActive = false
  private var players: [String: AVAudioPlayer] = [:]
  private var currentPlayer: AVAudioPlayer?

  // Only touched on `controlQueue`.
  private var tapInstalled = false
  private var classify = false
  private var classifierAvailable = false
  private var volumeObservation: NSKeyValueObservation?
  private var notificationTokens: [NSObjectProtocol] = []

  init(emit: @escaping Emit) {
    self.emit = emit
    super.init()
  }

  var isRunning: Bool {
    lock.lock()
    defer { lock.unlock() }
    return running
  }

  // MARK: - Lifecycle

  func start(classify: Bool) throws -> [String: Any] {
    return try controlQueue.sync {
      if isRunning || tapInstalled {
        stopOnControlQueue()
      }

      // playAndRecord so clips can play while we listen; defaultToSpeaker so
      // they come out of the loudspeaker rather than the earpiece; mixable so
      // another app's audio can't interrupt listening.
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(
        .playAndRecord,
        mode: .default,
        options: [.defaultToSpeaker, .allowBluetoothA2DP, .mixWithOthers]
      )
      try session.setActive(true)

      self.classify = classify
      lock.lock()
      segmentBaseMs = 0
      lock.unlock()

      try startCapture()
      installObservers()

      lock.lock()
      running = true
      let rate = sampleRate
      lock.unlock()
      emitStatus("running")

      return [
        "sampleRate": rate,
        "classifierAvailable": classifierAvailable,
        "classifierName": classifierAvailable ? "apple-soundanalysis-v1" : "",
        "audioSource": "avaudioengine",
      ]
    }
  }

  func stop() {
    controlQueue.sync {
      stopOnControlQueue()
    }
  }

  func release() {
    stop()
    unloadClips()
  }

  private func stopOnControlQueue() {
    let wasRunning = isRunning
    removeObservers()
    stopCapture()
    lock.lock()
    running = false
    lock.unlock()
    if wasRunning {
      // Let other apps' audio resume. Errors here (e.g. a clip still playing)
      // are harmless: the session simply stays active.
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
      emitStatus("stopped")
    }
  }

  private func startCapture() throws {
    let input = audioEngine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw BarkListenerError.noInput
    }

    lock.lock()
    let baseMs = segmentBaseMs
    lock.unlock()

    var newAnalyzer: SNAudioStreamAnalyzer?
    var newObserver: ClassificationObserver?
    classifierAvailable = false
    if classify {
      do {
        let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
        request.overlapFactor = 0.5
        let streamAnalyzer = SNAudioStreamAnalyzer(format: format)
        let resultsObserver = ClassificationObserver(
          baseMs: baseMs,
          onResult: { [weak self] startMs, endMs, dogScore, topLabel, topScore in
            self?.emit("onClassification", [
              "startMs": startMs,
              "endMs": endMs,
              "dogScore": dogScore,
              "topLabel": topLabel,
              "topScore": topScore,
            ])
          },
          onError: { [weak self] message in
            self?.emitStatus("classifier_error", message)
          }
        )
        try streamAnalyzer.add(request, withObserver: resultsObserver)
        newAnalyzer = streamAnalyzer
        newObserver = resultsObserver
        classifierAvailable = true
      } catch {
        // Detection carries on loudness-only; JS learns via classifierAvailable.
        emitStatus("classifier_error", error.localizedDescription)
      }
    }

    lock.lock()
    sampleRate = format.sampleRate
    frameSamples = max(1, Int((format.sampleRate * 0.05).rounded()))
    segmentSamples = 0
    frameSumSquares = 0
    frameCount = 0
    analyzer = newAnalyzer
    observer = newObserver
    lock.unlock()

    input.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buffer, _ in
      self?.process(buffer)
    }
    tapInstalled = true
    audioEngine.prepare()
    do {
      try audioEngine.start()
    } catch {
      stopCapture()
      throw error
    }
  }

  private func stopCapture() {
    if tapInstalled {
      audioEngine.inputNode.removeTap(onBus: 0)
      tapInstalled = false
    }
    audioEngine.stop()

    lock.lock()
    let oldAnalyzer = analyzer
    let oldObserver = observer
    analyzer = nil
    observer = nil
    lock.unlock()

    if let oldAnalyzer = oldAnalyzer {
      analysisQueue.async {
        oldAnalyzer.completeAnalysis()
        oldAnalyzer.removeAllRequests()
        _ = oldObserver // keep the observer alive until the analyzer is done
      }
    }
  }

  /// Rebuild capture after an interruption or route change, continuing the clock.
  private func restartCapture(reason: String) {
    guard isRunning else {
      return
    }
    lock.lock()
    let resumeAtMs = currentMsLocked()
    lock.unlock()

    stopCapture()

    lock.lock()
    segmentBaseMs = resumeAtMs
    lock.unlock()

    do {
      try AVAudioSession.sharedInstance().setActive(true)
      try startCapture()
      emitStatus("running", reason)
    } catch {
      emitStatus("error", "Could not resume listening: \(error.localizedDescription)")
    }
  }

  private func rebuildAfterMediaReset() {
    guard isRunning else {
      return
    }
    removeObservers()
    stopCapture()
    audioEngine = AVAudioEngine()
    do {
      try AVAudioSession.sharedInstance().setCategory(
        .playAndRecord,
        mode: .default,
        options: [.defaultToSpeaker, .allowBluetoothA2DP, .mixWithOthers]
      )
    } catch {
      emitStatus("error", "Could not restore the audio session: \(error.localizedDescription)")
    }
    installObservers()
    restartCapture(reason: "media services reset")
  }

  // MARK: - Capture

  private func process(_ buffer: AVAudioPCMBuffer) {
    guard let channels = buffer.floatChannelData else {
      return
    }
    let count = Int(buffer.frameLength)
    if count == 0 {
      return
    }
    let samples = channels[0]
    var frames: [(tMs: Double, db: Double)] = []

    lock.lock()
    let position = segmentSamples
    for i in 0..<count {
      let sample = Double(samples[i])
      frameSumSquares += sample * sample
      frameCount += 1
      if frameCount >= frameSamples {
        let rms = (frameSumSquares / Double(frameCount)).squareRoot()
        let db = rms < 1e-8 ? -160.0 : 20.0 * log10(rms)
        let tMs = segmentBaseMs + Double(position + Int64(i + 1)) / sampleRate * 1000
        frames.append((tMs: tMs, db: db))
        frameSumSquares = 0
        frameCount = 0
      }
    }
    segmentSamples += Int64(count)
    let playing = playbackActive
    let activeAnalyzer = analyzer
    lock.unlock()

    for frame in frames {
      emit("onFrame", ["tMs": frame.tMs, "db": frame.db, "playbackActive": playing])
    }

    if let activeAnalyzer = activeAnalyzer {
      analysisQueue.async {
        activeAnalyzer.analyze(buffer, atAudioFramePosition: AVAudioFramePosition(position))
      }
    }
  }

  /// Caller holds `lock`.
  private func currentMsLocked() -> Double {
    return segmentBaseMs + Double(segmentSamples) / sampleRate * 1000
  }

  private func emitStatus(_ state: String, _ message: String? = nil) {
    lock.lock()
    let tMs = currentMsLocked()
    lock.unlock()
    emit("onStatus", ["state": state, "message": message, "tMs": tMs])
  }

  // MARK: - System events

  private func installObservers() {
    let center = NotificationCenter.default
    let session = AVAudioSession.sharedInstance()

    notificationTokens.append(center.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: session,
      queue: nil
    ) { [weak self] note in
      self?.handleInterruption(note)
    })

    notificationTokens.append(center.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: audioEngine,
      queue: nil
    ) { [weak self] _ in
      guard let self = self else {
        return
      }
      self.controlQueue.async {
        self.restartCapture(reason: "audio route changed")
      }
    })

    notificationTokens.append(center.addObserver(
      forName: AVAudioSession.mediaServicesWereResetNotification,
      object: session,
      queue: nil
    ) { [weak self] _ in
      guard let self = self else {
        return
      }
      self.controlQueue.async {
        self.rebuildAfterMediaReset()
      }
    })

    // Hardware volume buttons. Fires on every change of the output volume.
    volumeObservation = session.observe(\.outputVolume, options: [.new]) { [weak self] _, _ in
      guard let self = self, self.isRunning else {
        return
      }
      self.lock.lock()
      let tMs = self.currentMsLocked()
      self.lock.unlock()
      self.emit("onVolumeChange", ["tMs": tMs])
    }
  }

  private func removeObservers() {
    let center = NotificationCenter.default
    for token in notificationTokens {
      center.removeObserver(token)
    }
    notificationTokens.removeAll()
    volumeObservation?.invalidate()
    volumeObservation = nil
  }

  private func handleInterruption(_ note: Notification) {
    guard
      let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
      let type = AVAudioSession.InterruptionType(rawValue: raw)
    else {
      return
    }
    controlQueue.async {
      guard self.isRunning else {
        return
      }
      switch type {
      case .began:
        // A clip cut off by a phone call never reports finishing; clear it so
        // detection isn't left paused for playback forever.
        self.stopClip()
        self.emitStatus("interrupted")
      case .ended:
        self.restartCapture(reason: "interruption ended")
      @unknown default:
        break
      }
    }
  }

  // MARK: - Clip playback

  func loadClip(key: String, uri: String) throws {
    let url: URL
    if uri.hasPrefix("/") {
      url = URL(fileURLWithPath: uri)
    } else if let parsed = URL(string: uri) {
      url = parsed
    } else {
      throw BarkListenerError.invalidUri(uri)
    }
    let player = try AVAudioPlayer(contentsOf: url)
    player.delegate = self
    player.prepareToPlay()

    lock.lock()
    let old = players[key]
    players[key] = player
    if let old = old, currentPlayer === old {
      currentPlayer = nil
      playbackActive = false
    }
    lock.unlock()
    old?.stop()
  }

  func playClip(key: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard let player = players[key] else {
      return false
    }
    if let current = currentPlayer, current !== player, current.isPlaying {
      current.stop()
    }
    // Flag first, so every frame that could contain the clip is marked.
    playbackActive = true
    player.currentTime = 0
    if player.play() {
      currentPlayer = player
      return true
    }
    playbackActive = false
    return false
  }

  func stopClip() {
    lock.lock()
    let player = currentPlayer
    currentPlayer = nil
    playbackActive = false
    lock.unlock()
    player?.stop()
  }

  func unloadClips() {
    stopClip()
    lock.lock()
    let all = Array(players.values)
    players.removeAll()
    lock.unlock()
    for player in all {
      player.stop()
    }
  }

  func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
    clearIfCurrent(player)
  }

  func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
    clearIfCurrent(player)
  }

  private func clearIfCurrent(_ player: AVAudioPlayer) {
    lock.lock()
    if currentPlayer === player {
      currentPlayer = nil
      playbackActive = false
    }
    lock.unlock()
  }
}
