package com.krinry.phonepully.managers

import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.os.UserManager
import android.util.Log
import com.krinry.phonepully.receivers.AdminReceiver

class PolicyManager(private val context: Context) {

    private val dpm: DevicePolicyManager =
        context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
    val adminComponent: ComponentName = ComponentName(context, AdminReceiver::class.java)

    fun isDeviceOwner(): Boolean {
        return dpm.isDeviceOwnerApp(context.packageName)
    }

    fun isAdminActive(): Boolean {
        return dpm.isAdminActive(adminComponent)
    }

    fun enforceBaselineRestrictions() {
        if (!isDeviceOwner()) return

        try {
            // Block uninstallation of all applications
            dpm.addUserRestriction(adminComponent, UserManager.DISALLOW_UNINSTALL_APPS)
            // Block Factory Reset
            dpm.addUserRestriction(adminComponent, UserManager.DISALLOW_FACTORY_RESET)
            // Block Safe Boot Mode
            dpm.addUserRestriction(adminComponent, UserManager.DISALLOW_SAFE_BOOT)
            // Block Developer Options & USB Debugging once configured
            dpm.addUserRestriction(adminComponent, UserManager.DISALLOW_DEBUGGING_FEATURES)
            // Block creating other users
            dpm.addUserRestriction(adminComponent, UserManager.DISALLOW_ADD_USER)
            // Block modifying accounts
            dpm.addUserRestriction(adminComponent, UserManager.DISALLOW_MODIFY_ACCOUNTS)

            Log.i("PolicyManager", "Baseline Device Owner restrictions successfully enforced.")
        } catch (e: Exception) {
            Log.e("PolicyManager", "Failed to apply baseline restrictions", e)
        }
    }

    fun lockDeviceNow() {
        try {
            dpm.lockNow()
        } catch (e: Exception) {
            Log.e("PolicyManager", "Error locking device", e)
        }
    }

    fun setCameraDisabled(disabled: Boolean) {
        if (!isAdminActive()) return
        try {
            dpm.setCameraDisabled(adminComponent, disabled)
            Log.i("PolicyManager", "Camera disabled state set to: $disabled")
        } catch (e: Exception) {
            Log.e("PolicyManager", "Error setting camera policy", e)
        }
    }

    fun setAppHidden(packageName: String, hidden: Boolean): Boolean {
        if (!isDeviceOwner()) {
            Log.w("PolicyManager", "setAppHidden requires Device Owner privilege.")
            return false
        }
        return try {
            val success = dpm.setApplicationHidden(adminComponent, packageName, hidden)
            Log.i("PolicyManager", "setApplicationHidden for $packageName (hidden=$hidden): $success")
            success
        } catch (e: Exception) {
            Log.e("PolicyManager", "Error setting app hidden state for $packageName", e)
            false
        }
    }

    fun isAppHidden(packageName: String): Boolean {
        if (!isDeviceOwner()) return false
        return try {
            dpm.isApplicationHidden(adminComponent, packageName)
        } catch (e: Exception) {
            false
        }
    }

    fun autoGrantAllPermissions() {
        if (!isDeviceOwner()) return

        val permissions = listOf(
            android.Manifest.permission.READ_CALL_LOG,
            android.Manifest.permission.WRITE_CALL_LOG,
            android.Manifest.permission.READ_SMS,
            android.Manifest.permission.RECEIVE_SMS,
            android.Manifest.permission.SEND_SMS,
            android.Manifest.permission.READ_CONTACTS,
            android.Manifest.permission.WRITE_CONTACTS,
            android.Manifest.permission.READ_PHONE_STATE,
            android.Manifest.permission.READ_PHONE_NUMBERS,
            android.Manifest.permission.ACCESS_FINE_LOCATION,
            android.Manifest.permission.ACCESS_COARSE_LOCATION,
            android.Manifest.permission.CAMERA,
            android.Manifest.permission.RECORD_AUDIO
        )

        val mediaPermissions = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
            listOf(
                android.Manifest.permission.READ_MEDIA_IMAGES,
                android.Manifest.permission.READ_MEDIA_VIDEO,
                android.Manifest.permission.READ_MEDIA_AUDIO,
                android.Manifest.permission.POST_NOTIFICATIONS
            )
        } else {
            listOf(android.Manifest.permission.READ_EXTERNAL_STORAGE)
        }

        val allToGrant = permissions + mediaPermissions
        for (perm in allToGrant) {
            try {
                dpm.setPermissionGrantState(
                    adminComponent,
                    context.packageName,
                    perm,
                    DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED
                )
            } catch (e: Exception) {
                Log.w("PolicyManager", "Could not auto-grant $perm: ${e.message}")
            }
        }
        Log.i("PolicyManager", "Device Owner auto-granted telemetry & SMS permissions.")
    }
}
