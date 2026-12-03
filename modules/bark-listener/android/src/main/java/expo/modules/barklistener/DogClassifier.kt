package expo.modules.barklistener

import android.content.Context
import com.google.mediapipe.tasks.audio.audioclassifier.AudioClassifier
import com.google.mediapipe.tasks.audio.core.RunningMode
import com.google.mediapipe.tasks.components.containers.AudioData
import com.google.mediapipe.tasks.core.BaseOptions
import java.io.Closeable
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * YAMNet (AudioSet, 521 classes) via MediaPipe Tasks, reduced to one number:
 * how confident the model is that a window contains a dog sound.
 *
 * YAMNet's scores are independent per class (multi-label), so the dog score
 * is the max over the dog-related classes rather than a sum.
 */
class DogClassifier(context: Context) : Closeable {
  data class Result(val dogScore: Float, val topLabel: String, val topScore: Float)

  private val classifier: AudioClassifier

  init {
    // Loaded into a direct buffer rather than by asset path, so it works
    // whether or not the build compressed the asset.
    val bytes = context.assets.open(MODEL_ASSET).use { it.readBytes() }
    val model = ByteBuffer.allocateDirect(bytes.size).order(ByteOrder.nativeOrder())
    model.put(bytes)
    model.rewind()

    val options = AudioClassifier.AudioClassifierOptions.builder()
      .setBaseOptions(BaseOptions.builder().setModelAssetBuffer(model).build())
      .setRunningMode(RunningMode.AUDIO_CLIPS)
      .build()
    classifier = AudioClassifier.createFromOptions(context, options)
  }

  /** Classify one window of mono float samples in [-1, 1]. Not thread-safe. */
  fun classify(samples: FloatArray, sampleRate: Int): Result {
    val format = AudioData.AudioDataFormat.builder()
      .setNumOfChannels(1)
      .setSampleRate(sampleRate.toFloat())
      .build()
    val audio = AudioData.create(format, samples.size)
    audio.load(samples)

    var dogScore = 0f
    var topLabel = ""
    var topScore = 0f
    val result = classifier.classify(audio)
    for (window in result.classificationResults()) {
      for (head in window.classifications()) {
        for (category in head.categories()) {
          val score = category.score()
          if (category.categoryName() in DOG_LABELS && score > dogScore) dogScore = score
          if (score > topScore) {
            topScore = score
            topLabel = category.categoryName()
          }
        }
      }
    }
    return Result(dogScore, topLabel, topScore)
  }

  override fun close() {
    classifier.close()
  }

  companion object {
    const val MODEL_ASSET = "yamnet.tflite"
    const val NAME = "yamnet"

    /** YAMNet window length: 15600 samples at 16 kHz. */
    const val WINDOW_SECONDS = 0.975

    /** AudioSet classes that mean "a dog made this sound". */
    val DOG_LABELS = setOf(
      "Dog",
      "Bark",
      "Yip",
      "Howl",
      "Bow-wow",
      "Growling",
      "Whimper (dog)",
      "Canidae, dogs, wolves",
    )
  }
}
