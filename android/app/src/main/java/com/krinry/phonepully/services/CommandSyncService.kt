package com.krinry.phonepully.services

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.Ringtone
import android.media.RingtoneManager
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import com.krinry.phonepully.R
import com.krinry.phonepully.managers.PolicyManager
import com.krinry.phonepully.ui.MainActivity

/** Foreground service hosting the pure Cloudflare Workers runtime. */
class CommandSyncService : Service() {

    private lateinit var policyManager: PolicyManager
    private var cloudflareRuntime: CloudflareRuntime? = null
    private var activeAlarm: Ringtone? = null

    override fun onCreate() {
        super.onCreate()
        policyManager = PolicyManager(this)
        policyManager.autoGrantAllPermissions()
        createNotificationChannel()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, buildNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, buildNotification())
        }
        ensureRuntimeStarted()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureRuntimeStarted()
        if (intent?.action == ACTION_SYNC_NOW) {
            cloudflareRuntime?.triggerSyncNow()
        }
        return START_STICKY
    }

    private fun ensureRuntimeStarted() {
        if (cloudflareRuntime != null) return
        val candidate = CloudflareRuntime(
            context = this,
            policyManager = policyManager,
            onAlarm = { playEmergencyAlarm() },
            onStopAlarm = { stopEmergencyAlarm() },
        )
        if (candidate.isPaired()) {
            cloudflareRuntime = candidate
            candidate.start()
            Log.i(TAG, "Started CloudflareRuntime.")
        } else {
            Log.i(TAG, "Device not paired with Cloudflare yet; waiting for QR pairing.")
        }
    }

    private fun playEmergencyAlarm() {
        try {
            stopEmergencyAlarm()
            val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
                ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            val ringtone = RingtoneManager.getRingtone(applicationContext, uri)
            activeAlarm = ringtone
            ringtone?.play()
        } catch (e: Exception) {
            Log.e(TAG, "Failed playing alarm", e)
        }
    }

    private fun stopEmergencyAlarm() {
        try {
            activeAlarm?.stop()
        } catch (_: Exception) {}
        activeAlarm = null
    }

    override fun onDestroy() {
        super.onDestroy()
        stopEmergencyAlarm()
        cloudflareRuntime?.stop()
        cloudflareRuntime = null
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Phone Pully Live Sync",
                NotificationManager.IMPORTANCE_MIN
            ).apply {
                description = "Synchronizes parental policies in real-time"
            }
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(): Notification {
        val pendingIntent = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Phone Pully Protection Active")
            .setContentText("Connected to Parent Control Center.")
            .setSmallIcon(R.drawable.ic_shield)
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .build()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        private const val TAG = "CommandSyncService"
        private const val NOTIFICATION_ID = 2002
        private const val CHANNEL_ID = "phone_pully_cmd_sync"
        const val ACTION_SYNC_NOW = "com.krinry.phonepully.action.SYNC_NOW"

        fun triggerImmediateSync(context: Context) {
            try {
                val intent = Intent(context, CommandSyncService::class.java).apply { action = ACTION_SYNC_NOW }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Failed to trigger immediate sync", e)
            }
        }
    }
}
