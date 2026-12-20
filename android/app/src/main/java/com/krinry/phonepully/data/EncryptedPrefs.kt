package com.krinry.phonepully.data

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.util.UUID

class EncryptedPrefs(context: Context) {

    private val prefs: SharedPreferences = try {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()

        EncryptedSharedPreferences.create(
            context,
            "phone_pully_secure_prefs",
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
    } catch (e: Exception) {
        context.getSharedPreferences("phone_pully_fallback_prefs", Context.MODE_PRIVATE)
    }

    var parentUid: String?
        get() = prefs.getString(KEY_PARENT_UID, null)
        set(value) = prefs.edit().putString(KEY_PARENT_UID, value).apply()

    var deviceId: String
        get() {
            var id = prefs.getString(KEY_DEVICE_ID, null)
            if (id == null) {
                id = "DEV_${Build.MANUFACTURER.uppercase()}_${UUID.randomUUID().toString().take(6).uppercase()}"
                prefs.edit().putString(KEY_DEVICE_ID, id).apply()
            }
            return id
        }
        set(value) = prefs.edit().putString(KEY_DEVICE_ID, value).apply()

    var childName: String
        get() = prefs.getString(KEY_CHILD_NAME, "Child Device") ?: "Child Device"
        set(value) = prefs.edit().putString(KEY_CHILD_NAME, value).apply()

    var fcmToken: String?
        get() = prefs.getString(KEY_FCM_TOKEN, null)
        set(value) = prefs.edit().putString(KEY_FCM_TOKEN, value).apply()

    var isEnrolled: Boolean
        get() = prefs.getBoolean(KEY_IS_ENROLLED, false)
        set(value) = prefs.edit().putBoolean(KEY_IS_ENROLLED, value).apply()

    companion object {
        private const val KEY_PARENT_UID = "parent_uid"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_CHILD_NAME = "child_name"
        private const val KEY_FCM_TOKEN = "fcm_token"
        private const val KEY_IS_ENROLLED = "is_enrolled"
    }
}
