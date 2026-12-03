package expo.modules.barklistener

import android.content.Context
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

class StartOptions : Record {
  @Field
  val classify: Boolean = true

  @Field
  val foregroundService: Boolean = true

  @Field
  val notificationTitle: String = "BarkOff is listening"

  @Field
  val notificationText: String = "Listening for barks. Tap to return to the app."
}

class BarkListenerModule : Module() {
  private var engine: BarkListenerEngine? = null

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private fun ensureEngine(): BarkListenerEngine =
    engine ?: BarkListenerEngine(context.applicationContext) { name, body ->
      sendEvent(name, body)
    }.also { engine = it }

  override fun definition() = ModuleDefinition {
    Name("BarkListener")

    Events("onFrame", "onClassification", "onVolumeChange", "onStatus")

    AsyncFunction("start") { options: StartOptions ->
      ensureEngine().start(options)
    }

    AsyncFunction("stop") {
      engine?.stop()
    }

    AsyncFunction("loadClip") { key: String, uri: String ->
      ensureEngine().loadClip(key, uri)
    }

    AsyncFunction("playClip") { key: String ->
      engine?.playClip(key) ?: false
    }

    AsyncFunction("stopClip") {
      engine?.stopClip()
    }

    AsyncFunction("unloadClips") {
      engine?.unloadClips()
    }

    Function("isRunning") {
      engine?.isRunning ?: false
    }

    OnDestroy {
      engine?.release()
      engine = null
    }
  }
}
