package com.krinry.phonepully.data.remote

import com.krinry.phonepully.data.CloudflareCredentials
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import kotlin.math.min
import kotlin.random.Random

/** Authenticated hibernating WebSocket client for Cloudflare DeviceHubDO. */
class DeviceSocketClient(
    private val credentials: CloudflareCredentials,
    private val onCommand: (Command) -> Unit,
    private val onPolicyUpdated: (Long) -> Unit,
    private val onMediaGrant: (String, Long) -> Unit = { _, _ -> },
    private val onRemoteInput: (JSONObject) -> Unit = {},
    private val onConnectionChanged: (Boolean) -> Unit,
) : AutoCloseable {
    data class Command(val id: String, val action: String, val payload: JSONObject, val expiresAt: Long)

    private val lock = Any()
    private val executor = Executors.newSingleThreadScheduledExecutor()
    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .pingInterval(30, TimeUnit.SECONDS).build()
    private var socket: WebSocket? = null
    private var retry: ScheduledFuture<*>? = null
    private var active = false
    private var attempt = 0

    fun start() = synchronized(lock) {
        if (active) return@synchronized
        active = true
        connectLocked()
    }

    private fun connectLocked() {
        if (!active) return
        val identity = credentials.get() ?: run { active = false; onConnectionChanged(false); return }
        val wsOrigin = identity.origin.replaceFirst("https://", "wss://")
        val request = Request.Builder().url("$wsOrigin/ws/device/${identity.deviceId}")
            .header("Authorization", "Bearer ${identity.deviceToken}").build()
        socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                synchronized(lock) {
                    if (!active || socket !== webSocket) { webSocket.close(1000, "Stopped"); return }
                    attempt = 0
                    onConnectionChanged(true)
                    webSocket.send(JSONObject().put("type", "command_sync").toString())
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (text.length > 4096 || synchronized(lock) { !active || socket !== webSocket }) return
                val message = try { JSONObject(text) } catch (_: Exception) { return }
                when (message.optString("type")) {
                    "policy_updated" -> {
                        val version = message.optLong("version", -1)
                        if (version > 0) onPolicyUpdated(version)
                    }
                    "media_upload_grant" -> {
                        val sourceId = message.optString("source_id")
                        val expiresAt = message.optLong("expires_at", -1)
                        if (sourceId.isNotBlank() && expiresAt > System.currentTimeMillis()) {
                            onMediaGrant(sourceId, expiresAt)
                        }
                    }
                    "remote_input" -> {
                        message.optJSONObject("payload")?.let { onRemoteInput(it) }
                    }
                    "command" -> {
                        val id = message.optString("id")
                        val validId = try { UUID.fromString(id).toString() == id.lowercase() } catch (_: IllegalArgumentException) { false }
                        val action = message.optString("action")
                        val expiration = message.optLong("expires_at", -1)
                        val payload = message.optJSONObject("payload") ?: JSONObject()
                        if (validId && action in ALLOWED_ACTIONS && expiration > System.currentTimeMillis()) {
                            onCommand(Command(id, action, payload, expiration))
                        }
                    }
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(code, reason) }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { disconnected(webSocket, code == 1008) }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                disconnected(webSocket, response?.code == 401 || response?.code == 403)
            }
        })
    }

    private fun disconnected(closed: WebSocket, terminal: Boolean) = synchronized(lock) {
        if (socket !== closed) return@synchronized
        socket = null
        onConnectionChanged(false)
        if (terminal) active = false
        if (active) {
            val delay = min(30_000L, 1000L shl min(attempt++, 5)) + Random.nextLong(0, 500)
            retry = executor.schedule({ synchronized(lock) { connectLocked() } }, delay, TimeUnit.MILLISECONDS)
        }
    }

    fun requestCommandSync(): Boolean = synchronized(lock) {
        socket?.send(JSONObject().put("type", "command_sync").toString()) ?: false
    }

    fun sendStatus(
        battery: Int,
        charging: Boolean,
        network: String,
        currentApp: String,
        screenTimeMin: Int,
        storageFreeMb: Int? = null,
        storageTotalMb: Int? = null,
        ramFreeMb: Int? = null,
        ramTotalMb: Int? = null,
        wifiSsid: String? = null,
        ringerMode: String? = null,
    ): Boolean {
        val payload = JSONObject()
            .put("battery", battery.coerceIn(0, 100))
            .put("charging", charging)
            .put("network", network.take(80))
            .put("currentApp", currentApp.take(256))
            .put("screenTimeMin", screenTimeMin.coerceIn(0, 1440))
            .put("ts", System.currentTimeMillis())
        if (storageFreeMb != null) payload.put("storageFreeMb", storageFreeMb.coerceAtLeast(0))
        if (storageTotalMb != null) payload.put("storageTotalMb", storageTotalMb.coerceAtLeast(0))
        if (ramFreeMb != null) payload.put("ramFreeMb", ramFreeMb.coerceAtLeast(0))
        if (ramTotalMb != null) payload.put("ramTotalMb", ramTotalMb.coerceAtLeast(0))
        if (!wifiSsid.isNullOrBlank()) payload.put("wifiSsid", wifiSsid.take(128))
        if (ringerMode in setOf("NORMAL", "VIBRATE", "SILENT")) payload.put("ringerMode", ringerMode)
        val msg = JSONObject().put("type", "status").put("payload", payload).toString()
        return synchronized(lock) { socket?.send(msg) ?: false }
    }

    fun sendRtcState(state: String, sessionId: String? = null, trackName: String? = null, error: String? = null): Boolean {
        val payload = JSONObject().put("state", state)
        if (!sessionId.isNullOrBlank()) payload.put("sessionId", sessionId)
        if (!trackName.isNullOrBlank()) payload.put("trackName", trackName)
        if (!error.isNullOrBlank()) payload.put("error", error.take(200))
        val msg = JSONObject().put("type", "rtc_state").put("payload", payload).toString()
        return synchronized(lock) { socket?.send(msg) ?: false }
    }

    fun acknowledge(id: String, executed: Boolean, error: String? = null): Boolean {
        val valid = try { UUID.fromString(id).toString() == id.lowercase() } catch (_: IllegalArgumentException) { false }
        if (!valid) return false
        val ack = JSONObject().put("type", "command_ack").put("id", id).put("status", if (executed) "EXECUTED" else "FAILED")
        if (!executed && !error.isNullOrBlank()) ack.put("error", error.take(500))
        return synchronized(lock) { socket?.send(ack.toString()) ?: false }
    }

    override fun close() = synchronized(lock) {
        active = false
        retry?.cancel(false)
        retry = null
        socket?.close(1000, "Stopped")
        socket = null
        client.dispatcher.executorService.shutdown()
        client.connectionPool.evictAll()
        executor.shutdown()
        onConnectionChanged(false)
    }

    companion object {
        private val ALLOWED_ACTIONS = setOf(
            "LOCK_DEVICE",
            "UNLOCK_DEVICE",
            "TRIGGER_ALARM",
            "STOP_ALARM",
            "SET_RINGER_MODE",
            "SYNC_ALL",
            "CAPTURE_SNAPSHOT",
            "SEND_SMS",
            "REPLY_NOTIFICATION",
            "SET_LIVE_GPS",
            "START_SCREEN_SHARE",
            "STOP_SCREEN_SHARE",
            "START_LIVE_MEDIA",
            "STOP_LIVE_MEDIA",
        )
    }
}
