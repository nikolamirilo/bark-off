package expo.modules.barklistener

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.Process
import android.util.Log
import androidx.core.content.ContextCompat
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

private const val TAG = "BarkListener"

/**
 * Owns the microphone, the classifier and clip playback for one session.
 *
 * Timing: every value reported to JS is stamped with the audio clock — samples
 * captured since start() — so frame spacing is exact regardless of how late
 * the events reach the JS thread.
 */
class BarkListenerEngine(
  private val context: Context,
  private val emit: (String, Map<String, Any?>) -> Unit,
) {
  @Volatile
  var isRunning = false
    private set

  private var record: AudioRecord? = null
  private var captureThread: Thread? = null
  private var classifier: DogClassifier? = null
  private var classifierExecutor: ExecutorService? = null
  private val classifierBusy = AtomicBoolean(false)
  private var usingForegroundService = false
  private var volumeReceiverRegistered = false

  @Volatile
  private var sampleRate = 16_000

  @Volatile
  private var totalSamples = 0L

  private val clips = ConcurrentHashMap<String, MediaPlayer>()

  @Volatile
  private var currentClip: MediaPlayer? = null
  private val playbackActive = AtomicBoolean(false)

  private val volumeReceiver = object : BroadcastReceiver() {
    override fun onReceive(receiverContext: Context?, intent: Intent?) {
      if (isRunning) emit("onVolumeChange", mapOf("tMs" to nowMs()))
    }
  }

  private fun nowMs(): Double = totalSamples * 1000.0 / sampleRate

  private fun emitStatus(state: String, message: String? = null) {
    emit("onStatus", mapOf("state" to state, "message" to message, "tMs" to nowMs()))
  }

  @Synchronized
  fun start(options: StartOptions): Map<String, Any?> {
    if (isRunning) stop()

    val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED
    if (!granted) throw IllegalStateException("Microphone permission not granted")

    // Start the foreground service first: Android only grants background
    // microphone access to a service started while the app is visible.
    if (options.foregroundService) {
      try {
        BarkListenerService.start(context, options.notificationTitle, options.notificationText)
        usingForegroundService = true
      } catch (error: Exception) {
        Log.w(TAG, "Foreground service unavailable", error)
        // Not fatal: capture still works while the app is visible.
        emitStatus("warning", "Background listening unavailable: ${error.message}")
      }
    }

    val opened = openRecorder()
    if (opened == null) {
      stopForegroundService()
      throw IllegalStateException("Could not open the microphone")
    }
    val (recorder, rate, sourceName) = opened
    record = recorder
    sampleRate = rate
    totalSamples = 0

    var classifierAvailable = false
    if (options.classify) {
      try {
        classifier = DogClassifier(context)
        classifierExecutor = Executors.newSingleThreadExecutor()
        classifierAvailable = true
      } catch (error: Throwable) {
        // Includes UnsatisfiedLinkError on an unsupported ABI. Detection
        // carries on, loudness-only; JS is told via classifierAvailable.
        Log.w(TAG, "Classifier unavailable", error)
        classifier = null
        emitStatus("classifier_error", error.message)
      }
    }

    registerVolumeReceiver()

    try {
      recorder.startRecording()
    } catch (error: Exception) {
      releaseResources()
      throw IllegalStateException("Could not start the microphone: ${error.message}")
    }
    if (recorder.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
      releaseResources()
      throw IllegalStateException("The microphone is in use by another app")
    }

    isRunning = true
    captureThread = Thread({ captureLoop(recorder, rate) }, "BarkListenerCapture").also { it.start() }
    emitStatus("running")

    return mapOf(
      "sampleRate" to rate,
      "classifierAvailable" to classifierAvailable,
      "classifierName" to if (classifierAvailable) DogClassifier.NAME else "",
      "audioSource" to sourceName,
    )
  }

  @Synchronized
  fun stop() {
    val wasRunning = isRunning
    isRunning = false
    // stop() unblocks a pending read() so the capture thread can exit.
    try {
      record?.stop()
    } catch (_: Exception) {
    }
    try {
      captureThread?.join(1000)
    } catch (_: InterruptedException) {
    }
    captureThread = null
    releaseResources()
    if (wasRunning) emitStatus("stopped")
  }

  private fun releaseResources() {
    try {
      record?.release()
    } catch (_: Exception) {
    }
    record = null

    val executor = classifierExecutor
    val activeClassifier = classifier
    classifierExecutor = null
    classifier = null
    if (executor != null) {
      // Close after any in-flight classification, on the same thread.
      try {
        executor.execute { activeClassifier?.close() }
      } catch (_: RejectedExecutionException) {
        activeClassifier?.close()
      }
      executor.shutdown()
    } else {
      activeClassifier?.close()
    }
    classifierBusy.set(false)

    unregisterVolumeReceiver()
    stopForegroundService()
  }

  private fun stopForegroundService() {
    if (!usingForegroundService) return
    try {
      BarkListenerService.stop(context)
    } catch (error: Exception) {
      Log.w(TAG, "Could not stop foreground service", error)
    }
    usingForegroundService = false
  }

  /**
   * VOICE_RECOGNITION first: the Android CDD requires it to have automatic
   * gain control and noise suppression disabled, so levels are stable and
   * honest. MIC (what expo-av used, via DEFAULT) is the fallback. 16 kHz is
   * YAMNet's native rate; other rates are resampled by MediaPipe.
   */
  @SuppressLint("MissingPermission")
  private fun openRecorder(): Triple<AudioRecord, Int, String>? {
    val sources = listOf(
      MediaRecorder.AudioSource.VOICE_RECOGNITION to "voice_recognition",
      MediaRecorder.AudioSource.MIC to "mic",
    )
    for ((source, sourceName) in sources) {
      for (rate in listOf(16_000, 48_000, 44_100)) {
        val minBuffer = AudioRecord.getMinBufferSize(
          rate,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuffer <= 0) continue
        val recorder = try {
          AudioRecord(
            source,
            rate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            max(minBuffer, rate * 2), // at least 1 s of headroom
          )
        } catch (error: Exception) {
          null
        } ?: continue
        if (recorder.state == AudioRecord.STATE_INITIALIZED) {
          return Triple(recorder, rate, sourceName)
        }
        recorder.release()
      }
    }
    return null
  }

  private fun captureLoop(recorder: AudioRecord, rate: Int) {
    Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)

    val frameSamples = rate / 20 // 50 ms
    val windowSamples = (rate * DogClassifier.WINDOW_SECONDS).roundToInt()
    val hopSamples = rate / 2 // classify every 0.5 s
    val frame = ShortArray(frameSamples)
    val ring = FloatArray(windowSamples)
    var ringPos = 0
    var ringFilled = 0
    var sinceClassify = 0

    while (isRunning) {
      var offset = 0
      while (offset < frameSamples && isRunning) {
        val read = recorder.read(frame, offset, frameSamples - offset)
        if (read < 0) {
          if (isRunning) {
            emitStatus("error", "Microphone read failed ($read)")
            isRunning = false
          }
          return
        }
        if (read == 0) {
          try {
            Thread.sleep(5)
          } catch (_: InterruptedException) {
            return
          }
        }
        offset += read
      }
      if (!isRunning) return

      var sumSquares = 0.0
      for (i in 0 until frameSamples) {
        val sample = frame[i] / 32768f
        sumSquares += (sample * sample).toDouble()
        ring[ringPos] = sample
        ringPos = if (ringPos + 1 == windowSamples) 0 else ringPos + 1
      }
      ringFilled = min(windowSamples, ringFilled + frameSamples)
      totalSamples += frameSamples
      sinceClassify += frameSamples

      val rms = sqrt(sumSquares / frameSamples)
      val db = if (rms < 1e-8) -160.0 else 20.0 * log10(rms)
      val tMs = totalSamples * 1000.0 / rate
      emit(
        "onFrame",
        mapOf("tMs" to tMs, "db" to db, "playbackActive" to playbackActive.get()),
      )

      val activeClassifier = classifier
      val executor = classifierExecutor
      if (
        activeClassifier != null &&
        executor != null &&
        ringFilled >= windowSamples &&
        sinceClassify >= hopSamples &&
        classifierBusy.compareAndSet(false, true)
      ) {
        sinceClassify = 0
        // ringPos is the oldest sample, so this copies in time order.
        val window = FloatArray(windowSamples) { i -> ring[(ringPos + i) % windowSamples] }
        val startMs = tMs - windowSamples * 1000.0 / rate
        try {
          executor.execute {
            try {
              val result = activeClassifier.classify(window, rate)
              emit(
                "onClassification",
                mapOf(
                  "startMs" to startMs,
                  "endMs" to tMs,
                  "dogScore" to result.dogScore.toDouble(),
                  "topLabel" to result.topLabel,
                  "topScore" to result.topScore.toDouble(),
                ),
              )
            } catch (error: Throwable) {
              emitStatus("classifier_error", error.message)
            } finally {
              classifierBusy.set(false)
            }
          }
        } catch (_: RejectedExecutionException) {
          classifierBusy.set(false)
        }
      }
    }
  }

  private fun registerVolumeReceiver() {
    if (volumeReceiverRegistered) return
    // Undocumented but long-standing system broadcast, sent on every volume
    // index change. Worst case if a device never sends it: no volume pause,
    // and the classifier still rejects handling noise.
    val filter = IntentFilter("android.media.VOLUME_CHANGED_ACTION")
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        context.registerReceiver(volumeReceiver, filter, Context.RECEIVER_EXPORTED)
      } else {
        context.registerReceiver(volumeReceiver, filter)
      }
      volumeReceiverRegistered = true
    } catch (error: Exception) {
      Log.w(TAG, "Could not watch volume changes", error)
    }
  }

  private fun unregisterVolumeReceiver() {
    if (!volumeReceiverRegistered) return
    try {
      context.unregisterReceiver(volumeReceiver)
    } catch (_: Exception) {
    }
    volumeReceiverRegistered = false
  }

  // --- Clip playback ---------------------------------------------------------

  fun loadClip(key: String, uri: String) {
    clips.remove(key)?.let { old ->
      if (currentClip === old) stopClip()
      old.release()
    }
    val player = MediaPlayer()
    try {
      player.setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_MEDIA)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build(),
      )
      if (uri.startsWith("/")) {
        player.setDataSource(uri)
      } else {
        player.setDataSource(context, Uri.parse(uri))
      }
      player.prepare()
    } catch (error: Exception) {
      player.release()
      throw IllegalStateException("Could not load clip $key: ${error.message}")
    }
    player.setOnCompletionListener { finished ->
      if (currentClip === finished) {
        currentClip = null
        playbackActive.set(false)
      }
    }
    player.setOnErrorListener { failed, _, _ ->
      if (currentClip === failed) {
        currentClip = null
        playbackActive.set(false)
      }
      true
    }
    clips[key] = player
  }

  fun playClip(key: String): Boolean {
    val player = clips[key] ?: return false
    currentClip?.let { playing ->
      if (playing !== player) {
        try {
          if (playing.isPlaying) playing.pause()
        } catch (_: Exception) {
        }
      }
    }
    // Flag first, so every frame that could contain the clip is marked.
    playbackActive.set(true)
    return try {
      player.seekTo(0)
      player.start()
      currentClip = player
      true
    } catch (error: Exception) {
      Log.w(TAG, "Could not play clip $key", error)
      playbackActive.set(false)
      false
    }
  }

  fun stopClip() {
    currentClip?.let { player ->
      try {
        if (player.isPlaying) player.pause()
        player.seekTo(0)
      } catch (_: Exception) {
      }
    }
    currentClip = null
    playbackActive.set(false)
  }

  fun unloadClips() {
    stopClip()
    clips.values.forEach { player ->
      try {
        player.release()
      } catch (_: Exception) {
      }
    }
    clips.clear()
  }

  fun release() {
    stop()
    unloadClips()
  }
}
