package com.krinry.phonepully.data

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.UUID

/** Cloudflare credentials are deliberately separate from legacy Firebase state.
 * There is no plaintext fallback: if Android Keystore fails, pairing fails. */
class CloudflareCredentials(context: Context) {
    private val prefs = EncryptedSharedPreferences.create(
        context.applicationContext,
        "phone_pully_cloudflare_credentials",
        MasterKey.Builder(context.applicationContext).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )

    data class DeviceIdentity(val origin: String, val deviceId: String, val deviceToken: String)

    fun get(): DeviceIdentity? {
        val origin = prefs.getString("origin", null) ?: return null
        val deviceId = prefs.getString("device_id", null) ?: return null
        val token = prefs.getString("device_token", null) ?: return null
        return try { validate(origin, deviceId, token) } catch (_: IllegalArgumentException) { null }
    }

    /** commit() stores all three fields atomically before a caller starts sync. */
    fun save(origin: String, deviceId: String, deviceToken: String) {
        val identity = validate(origin, deviceId, deviceToken)
        check(prefs.edit().putString("origin", identity.origin).putString("device_id", identity.deviceId)
            .putString("device_token", identity.deviceToken).commit()) { "Unable to save device credentials" }
    }

    fun clear() { check(prefs.edit().clear().commit()) { "Unable to clear device credentials" } }

    companion object {
        fun validateOrigin(value: String): String {
            val url = value.toHttpUrlOrNull() ?: throw IllegalArgumentException("Invalid server URL")
            require(url.isHttps && url.username.isEmpty() && url.password.isEmpty() &&
                url.encodedPath == "/" && url.query == null && url.fragment == null) { "Server must be an HTTPS origin" }
            return url.newBuilder().encodedPath("/").build().toString().removeSuffix("/")
        }

        private fun validate(origin: String, deviceId: String, token: String): DeviceIdentity {
            val normalized = validateOrigin(origin)
            try { require(UUID.fromString(deviceId).toString() == deviceId.lowercase()) }
            catch (_: IllegalArgumentException) { throw IllegalArgumentException("Invalid device ID") }
            require(Regex("^[A-Za-z0-9_-]{43}$").matches(token)) { "Invalid device token" }
            return DeviceIdentity(normalized, deviceId, token)
        }
    }
}
