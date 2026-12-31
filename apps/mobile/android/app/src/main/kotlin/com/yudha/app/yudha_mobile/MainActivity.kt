package com.yudha.app.yudha_mobile

import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import android.os.Bundle
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import com.google.android.gms.common.GoogleApiAvailabilityLight

class MainActivity : FlutterActivity() {
    private var playBilling: PlayBillingChannel? = null

    override fun cleanUpFlutterEngine(flutterEngine: FlutterEngine) {
        playBilling?.close()
        playBilling = null
        super.cleanUpFlutterEngine(flutterEngine)
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        playBilling = PlayBillingChannel(this, flutterEngine.dartExecutor.binaryMessenger)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "com.yudha.app/notifications")
            .setMethodCallHandler { call, result ->
                if (call.method == "playServicesStatus") {
                    result.success(GoogleApiAvailabilityLight.getInstance().isGooglePlayServicesAvailable(this))
                } else {
                    result.notImplemented()
                }
            }
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                "daily_reminders",
                getString(R.string.daily_reminders_channel_name),
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = getString(R.string.daily_reminders_channel_description)
            }
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
    }
}
