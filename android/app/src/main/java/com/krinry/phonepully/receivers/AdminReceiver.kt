package com.krinry.phonepully.receivers

import android.app.admin.DeviceAdminReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import android.widget.Toast
import com.krinry.phonepully.managers.PolicyManager

class AdminReceiver : DeviceAdminReceiver() {

    override fun onEnabled(context: Context, intent: Intent) {
        super.onEnabled(context, intent)
        Log.i("AdminReceiver", "Device Admin Enabled.")
        Toast.makeText(context, "Phone Pully Device Admin Enabled", Toast.LENGTH_SHORT).show()
        val policyManager = PolicyManager(context)
        policyManager.enforceBaselineRestrictions()
    }

    override fun onProfileProvisioningComplete(context: Context, intent: Intent) {
        super.onProfileProvisioningComplete(context, intent)
        Log.i("AdminReceiver", "Device Owner Provisioning Complete.")
        val policyManager = PolicyManager(context)
        policyManager.enforceBaselineRestrictions()
    }

    override fun onDisableRequested(context: Context, intent: Intent): CharSequence {
        return "Disabling Phone Pully admin will remove parental supervision protections."
    }

    override fun onDisabled(context: Context, intent: Intent) {
        super.onDisabled(context, intent)
        Log.w("AdminReceiver", "Device Admin Disabled.")
    }
}
