package com.krinry.phonepully.data.remote

import android.os.Build
import com.krinry.phonepully.data.CloudflareCredentials
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/** Bounded HTTPS REST transport for Cloudflare Workers backend. */
class CloudflareApi(private val credentials: CloudflareCredentials) {
    private val client = OkHttpClient.Builder()
        .followRedirects(false).followSslRedirects(false)
        .connectTimeout(10, TimeUnit.SECONDS).readTimeout(45, TimeUnit.SECONDS).build()
    private val jsonType = "application/json; charset=utf-8".toMediaType()
    private val jpegType = "image/jpeg".toMediaType()

    /** Call only after the device user has confirmed the scanned server origin. */
    suspend fun claimPairing(origin: String, code: String, appVersion: String): CloudflareCredentials.DeviceIdentity = withContext(Dispatchers.IO) {
        val safeOrigin = CloudflareCredentials.validateOrigin(origin)
        require(Regex("^[A-Za-z0-9_-]{43}$").matches(code)) { "Invalid pairing code" }
        val payload = JSONObject()
            .put("code", code)
            .put("model", Build.MODEL.take(120).ifBlank { "Android" })
            .put("android_version", Build.VERSION.SDK_INT)
            .put("app_version", appVersion.take(80))
        val response = postJson("$safeOrigin/api/pairing/claim", payload, null)
        val deviceId = response.getString("device_id")
        val token = response.getString("device_token")
        credentials.save(safeOrigin, deviceId, token)
        credentials.get() ?: throw IOException("Unable to load saved identity")
    }

    suspend fun syncBatch(batch: JSONObject): JSONObject = withContext(Dispatchers.IO) {
        val identity = credentials.get() ?: throw IOException("Device is not paired")
        postJson("${identity.origin}/api/sync/batch", batch, identity.deviceToken)
    }

    suspend fun fetchPolicies(): JSONObject = withContext(Dispatchers.IO) {
        val identity = credentials.get() ?: throw IOException("Device is not paired")
        getJson("${identity.origin}/api/device/policies", identity.deviceToken)
    }

    suspend fun fetchMediaGrants(): JSONObject = withContext(Dispatchers.IO) {
        val identity = credentials.get() ?: throw IOException("Device is not paired")
        getJson("${identity.origin}/api/media/media-grants", identity.deviceToken)
    }

    suspend fun uploadSnapshot(jpegBytes: ByteArray): JSONObject = withContext(Dispatchers.IO) {
        require(jpegBytes.isNotEmpty() && jpegBytes.size <= 512 * 1024) { "Snapshot exceeds 512 KiB limit" }
        val identity = credentials.get() ?: throw IOException("Device is not paired")
        val req = Request.Builder()
            .url("${identity.origin}/api/device/snapshot")
            .put(jpegBytes.toRequestBody(jpegType))
            .header("Content-Type", "image/jpeg")
            .header("Authorization", "Bearer ${identity.deviceToken}")
            .build()
        executeJson(req)
    }

    suspend fun requestUploadUrl(sourceId: String, variant: String, mimeType: String, sizeBytes: Long): JSONObject = withContext(Dispatchers.IO) {
        val identity = credentials.get() ?: throw IOException("Device is not paired")
        val payload = JSONObject()
            .put("source_id", sourceId)
            .put("variant", variant)
            .put("mime_type", mimeType)
            .put("size_bytes", sizeBytes)
        postJson("${identity.origin}/api/media/upload-url", payload, identity.deviceToken)
    }

    suspend fun putSignedObject(url: String, mimeType: String, bytes: ByteArray): Boolean = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(url)
            .put(bytes.toRequestBody(mimeType.toMediaType()))
            .header("Content-Type", mimeType)
            .header("Content-Length", bytes.size.toString())
            .build()
        client.newCall(req).execute().use { response -> response.isSuccessful }
    }

    /** Stream large originals (up to 50 MiB videos) directly to R2 without loading into RAM. */
    suspend fun putSignedStream(
        url: String,
        mimeType: String,
        contentLength: Long,
        openStream: () -> java.io.InputStream?,
    ): Boolean = withContext(Dispatchers.IO) {
        val mediaType = mimeType.toMediaType()
        val body = object : okhttp3.RequestBody() {
            override fun contentType() = mediaType
            override fun contentLength() = contentLength
            override fun writeTo(sink: okio.BufferedSink) {
                val input = openStream() ?: throw IOException("Unable to open media stream")
                input.use { stream ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = stream.read(buffer)
                        if (read == -1) break
                        sink.write(buffer, 0, read)
                    }
                }
            }
        }
        val streamClient = client.newBuilder().writeTimeout(180, TimeUnit.SECONDS).readTimeout(180, TimeUnit.SECONDS).build()
        val req = Request.Builder()
            .url(url)
            .put(body)
            .header("Content-Type", mimeType)
            .header("Content-Length", contentLength.toString())
            .build()
        streamClient.newCall(req).execute().use { response -> response.isSuccessful }
    }

    suspend fun completeUpload(uploadId: String): JSONObject = withContext(Dispatchers.IO) {
        val identity = credentials.get() ?: throw IOException("Device is not paired")
        postJson("${identity.origin}/api/media/uploads/$uploadId/complete", JSONObject(), identity.deviceToken)
    }

    suspend fun fetchRtcStatus(): JSONObject = withContext(Dispatchers.IO) {
        val identity = credentials.get() ?: throw IOException("Device is not paired")
        getJson("${identity.origin}/api/rtc/status", identity.deviceToken)
    }

    suspend fun fetchTurnCredentials(): JSONObject = withContext(Dispatchers.IO) {
        val identity = credentials.get() ?: throw IOException("Device is not paired")
        postJson("${identity.origin}/api/rtc/turn-credentials", JSONObject().put("device_id", identity.deviceId), identity.deviceToken)
    }

    suspend fun createRtcSession(): JSONObject = withContext(Dispatchers.IO) {
        val identity = credentials.get() ?: throw IOException("Device is not paired")
        postJson("${identity.origin}/api/rtc/session", JSONObject().put("device_id", identity.deviceId), identity.deviceToken)
    }

    /** Single-round-trip RTC bootstrap: creates publisher session and returns TURN ICE servers together. */
    suspend fun bootstrapRtc(): JSONObject = withContext(Dispatchers.IO) {
        val identity = credentials.get() ?: throw IOException("Device is not paired")
        postJson("${identity.origin}/api/rtc/bootstrap", JSONObject().put("device_id", identity.deviceId), identity.deviceToken)
    }

    suspend fun publishRtcTrack(sessionId: String, trackName: String, mid: String, offerSdp: String): JSONObject = withContext(Dispatchers.IO) {
        val identity = credentials.get() ?: throw IOException("Device is not paired")
        val payload = JSONObject()
            .put("device_id", identity.deviceId)
            .put("track_name", trackName)
            .put("mid", mid)
            .put(
                "session_description",
                JSONObject()
                    .put("type", "offer")
                    .put("sdp", offerSdp)
            )
        postJson("${identity.origin}/api/rtc/sessions/$sessionId/tracks", payload, identity.deviceToken)
    }

    suspend fun closeRtcSession(sessionId: String): Boolean = withContext(Dispatchers.IO) {
        val identity = credentials.get() ?: return@withContext false
        val payload = JSONObject().put("device_id", identity.deviceId).toString().toByteArray(Charsets.UTF_8)
        val req = Request.Builder()
            .url("${identity.origin}/api/rtc/sessions/$sessionId")
            .delete(payload.toRequestBody(jsonType))
            .header("Accept", "application/json")
            .header("Authorization", "Bearer ${identity.deviceToken}")
            .build()
        try {
            client.newCall(req).execute().use { it.isSuccessful }
        } catch (_: Exception) {
            false
        }
    }

    private fun getJson(url: String, token: String): JSONObject {
        val req = Request.Builder().url(url).get()
            .header("Accept", "application/json")
            .header("Authorization", "Bearer $token")
            .build()
        return executeJson(req)
    }

    private fun postJson(url: String, json: JSONObject, token: String?): JSONObject {
        val bytes = json.toString().toByteArray(Charsets.UTF_8)
        require(bytes.size <= 1024 * 1024) { "Request exceeds batch size limit" }
        val builder = Request.Builder().url(url).post(bytes.toRequestBody(jsonType)).header("Accept", "application/json")
        if (token != null) builder.header("Authorization", "Bearer $token")
        return executeJson(builder.build())
    }

    private fun executeJson(request: Request): JSONObject {
        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw IOException("Server request failed (${response.code})")
            val body = response.body ?: throw IOException("Missing server response")
            if (body.contentLength() > 512 * 1024) throw IOException("Server response too large")
            val source = body.source()
            val buffer = okio.Buffer()
            var total = 0L
            while (true) {
                val count = source.read(buffer, minOf(8192L, 512 * 1024L + 1 - total))
                if (count == -1L) break
                total += count
                if (total > 512 * 1024L) throw IOException("Server response too large")
            }
            return JSONObject(buffer.readUtf8())
        }
    }
}
