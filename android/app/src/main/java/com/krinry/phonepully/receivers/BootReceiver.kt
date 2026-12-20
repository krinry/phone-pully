package com.krinry.phonepully.receivers

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import com.krinry.phonepully.data.EncryptedPrefs
import com.krinry.phonepully.managers.PolicyManager
import com.krinry.phonepully.services.CommandSyncService

class BootReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        Log.i("BootReceiver", "Received boot broadcast: $action")

        val policyManager = PolicyManager(context)
        policyManager.enforceBaselineRestrictions()

        val prefs = EncryptedPrefs(context)
        if (prefs.isEnrolled && prefs.parentUid != null) {
            val syncIntent = Intent(context, CommandSyncService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(syncIntent)
            } else {
                context.startService(syncIntent)
            }
        }
    }
}
