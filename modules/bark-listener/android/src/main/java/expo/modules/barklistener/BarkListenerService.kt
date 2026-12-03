package expo.modules.barklistener

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat

private const val TAG = "BarkListenerService"

/**
 * Microphone foreground service.
 *
 * Android only lets an app keep using the microphone after it leaves the
 * foreground (screen off, another app opened) if it runs a foreground service
 * of type "microphone" that was started while the app was visible. Capture
 * itself stays in BarkListenerEngine; this service exists to hold that
 * permission and to show the user an ongoing notification.
 */
class BarkListenerService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val title = intent?.getStringExtra(EXTRA_TITLE) ?: "Listening"
    val text = intent?.getStringExtra(EXTRA_TEXT) ?: ""
    createChannelIfNeeded()
    val notification = buildNotification(title, text)
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
    } catch (error: Exception) {
      // E.g. ForegroundServiceStartNotAllowedException. Capture still works
      // while the app is visible; it just won't survive the screen going off.
      Log.w(TAG, "Could not enter the foreground", error)
      stopSelf()
    }
    return START_NOT_STICKY
  }

  private fun createChannelIfNeeded() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (manager.getNotificationChannel(CHANNEL_ID) == null) {
      val channel = NotificationChannel(
        CHANNEL_ID,
        "Bark listening",
        NotificationManager.IMPORTANCE_LOW,
      ).apply {
        description = "Shown while BarkOff is listening for barks"
      }
      manager.createNotificationChannel(channel)
    }
  }

  private fun buildNotification(title: String, text: String): Notification {
    val contentIntent = packageManager.getLaunchIntentForPackage(packageName)?.let { launch ->
      PendingIntent.getActivity(
        this,
        0,
        launch,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle(title)
      .setContentText(text)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setOngoing(true)
      .setContentIntent(contentIntent)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .build()
  }

  companion object {
    private const val CHANNEL_ID = "barkoff_listening"
    private const val NOTIFICATION_ID = 4242
    private const val EXTRA_TITLE = "title"
    private const val EXTRA_TEXT = "text"

    /** Must be called while the app is in the foreground. */
    fun start(context: Context, title: String, text: String) {
      val intent = Intent(context, BarkListenerService::class.java)
        .putExtra(EXTRA_TITLE, title)
        .putExtra(EXTRA_TEXT, text)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.startForegroundService(intent)
      } else {
        context.startService(intent)
      }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, BarkListenerService::class.java))
    }
  }
}
