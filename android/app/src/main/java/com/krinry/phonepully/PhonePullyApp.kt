package com.krinry.phonepully

import android.app.Application
import android.content.Intent
import android.os.Build
import android.util.Log
import com.krinry.phonepully.data.CloudflareCredentials
import com.krinry.phonepully.services.CommandSyncService

class PhonePullyApp : Application() {

    override fun onCreate() {
        super.onCreate()
        // Only auto-start the foreground sync service once paired with a Cloudflare Worker.
        if (CloudflareCredentials(this).get() != null) {
            try {
                val syncIntent = Intent(this, CommandSyncService::class.java)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    startForegroundService(syncIntent)
                } else {
                    startService(syncIntent)
                }
                Log.i(TAG, "CommandSyncService auto-started on app launch.")
            } catch (e: Exception) {
                Log.e(TAG, "Failed to auto-start CommandSyncService", e)
            }
        } else {
            Log.i(TAG, "Device not yet paired with Cloudflare Worker.")
        }
    }

    companion object {
        private const val TAG = "PhonePullyApp"
    }
}
