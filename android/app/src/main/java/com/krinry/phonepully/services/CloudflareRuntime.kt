package com.krinry.phonepully.services

import android.app.ActivityManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.net.VpnService
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.provider.MediaStore
import android.provider.Telephony
import android.telephony.SmsManager
import android.util.Log
import com.krinry.phonepully.data.CloudflareCredentials
import com.krinry.phonepully.data.CloudflareSyncStore
import com.krinry.phonepully.data.remote.CloudflareApi
import com.krinry.phonepully.data.remote.DeviceSocketClient
import com.krinry.phonepully.managers.CallLogTracker
import com.krinry.phonepully.managers.ContactsTracker
import com.krinry.phonepully.managers.LocationTracker
import com.krinry.phonepully.managers.MediaTracker
import com.krinry.phonepully.managers.PolicyManager
import com.krinry.phonepully.managers.SimCardTracker
import com.krinry.phonepully.managers.SmsTracker
import com.krinry.phonepully.managers.UsageStatsTracker
import com.krinry.phonepully.ui.LockOverlayActivity
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/** Pure Cloudflare Workers runtime: WebSocket commands/presence/remote_input,
 * delta telemetry sync, intercepted notifications, per-app usage limits,
 * SafeSearch DNS VPN policy sync, dual-SIM SMS, R2 media & screen snapshots. */
class CloudflareRuntime(
    private val context: Context,
    private val policyManager: PolicyManager,
    private val onAlarm: () -> Unit,
    private val onStopAlarm: () -> Unit = {},
) {
    private val credentials = CloudflareCredentials(context)
    private val api = CloudflareApi(credentials)
    private val store = CloudflareSyncStore.getInstance(context)

    private val callLogTracker = CallLogTracker(context)
    private val contactsTracker = ContactsTracker(context)
    private val locationTracker = LocationTracker(context)
    private val mediaTracker = MediaTracker(context)
    private val simCardTracker = SimCardTracker(context)
    private val smsTracker = SmsTracker(context)
    private val usageStatsTracker = UsageStatsTracker(context)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val syncing = AtomicBoolean(false)
    private var socketClient: DeviceSocketClient? = null
    private var heartbeatJob: Job? = null
    private var periodicSyncJob: Job? = null
    private var liveGpsJob: Job? = null

    fun isPaired(): Boolean = credentials.get() != null

    fun start() {
        if (!isPaired() || socketClient != null) return

        val client = DeviceSocketClient(
            credentials = credentials,
            onCommand = { cmd -> handleCommand(cmd) },
            onPolicyUpdated = { scope.launch { refreshPolicies() } },
            onMediaGrant = { sourceId, _ -> scope.launch { uploadGrantedOriginal(sourceId) } },
            onRemoteInput = { payload -> handleRemoteInput(payload) },
            onConnectionChanged = { connected ->
                Log.i(TAG, "Cloudflare WS connected=$connected")
                if (connected) {
                    scope.launch {
                        pushStatusHeartbeat()
                        refreshPolicies()
                        processPendingMediaGrants()
                    }
                }
            },
        )
        socketClient = client
        ScreenCaptureService.onStateListener = { state, sessionId, trackName, error ->
            socketClient?.sendRtcState(state, sessionId, trackName, error)
        }
        client.start()

        heartbeatJob = scope.launch {
            while (isActive) {
                pushStatusHeartbeat()
                delay(60_000L)
            }
        }

        periodicSyncJob = scope.launch {
            delay(3_000L)
            runDeltaSync()
            while (isActive) {
                delay(10 * 60_000L)
                runDeltaSync()
            }
        }
    }

    fun triggerSyncNow() {
        if (!isPaired()) return
        scope.launch {
            socketClient?.requestCommandSync()
            pushStatusHeartbeat()
            refreshPolicies()
            processPendingMediaGrants()
            runDeltaSync()
        }
    }

    fun stop() {
        heartbeatJob?.cancel()
        periodicSyncJob?.cancel()
        liveGpsJob?.cancel()
        heartbeatJob = null
        periodicSyncJob = null
        liveGpsJob = null
        socketClient?.close()
        socketClient = null
        ScreenCaptureService.onStateListener = null
        if (ScreenCaptureService.isStreaming) {
            ScreenCaptureService.stop(context)
        }
        if (LiveMediaService.isStreaming) {
            LiveMediaService.stop(context)
        }
        scope.cancel()
    }

    private fun handleCommand(cmd: DeviceSocketClient.Command) {
        scope.launch {
            if (store.hasExecutedCommand(cmd.id)) {
                socketClient?.acknowledge(cmd.id, true)
                return@launch
            }
            if (cmd.expiresAt <= System.currentTimeMillis()) {
                socketClient?.acknowledge(cmd.id, false, "Command expired")
                return@launch
            }
            try {
                when (cmd.action) {
                    "LOCK_DEVICE" -> {
                        val message = store.getCachedPolicy()?.lockMessage
                            ?.ifBlank { "Device locked by parent." } ?: "Device locked by parent."
                        policyManager.lockDeviceNow()
                        val lockIntent = Intent(context, LockOverlayActivity::class.java).apply {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                            putExtra(LockOverlayActivity.EXTRA_LOCK_REASON, message)
                        }
                        context.startActivity(lockIntent)
                    }
                    "UNLOCK_DEVICE" -> LockOverlayActivity.dismissCurrent()
                    "TRIGGER_ALARM" -> onAlarm()
                    "STOP_ALARM" -> onStopAlarm()
                    "SET_RINGER_MODE" -> {
                        val mode = cmd.payload.optString("mode").uppercase()
                        setRingerMode(mode)
                    }
                    "REPLY_NOTIFICATION" -> {
                        val sourceId = cmd.payload.optString("source_id")
                        val text = cmd.payload.optString("text")
                        NotificationInterceptorService.replyToNotification(context, sourceId, text)
                    }
                    "SET_LIVE_GPS" -> {
                        setLiveGpsEnabled(cmd.payload.optBoolean("enabled", false))
                    }
                    "SYNC_ALL" -> {
                        runDeltaSync()
                        refreshPolicies()
                        processPendingMediaGrants()
                    }
                    "CAPTURE_SNAPSHOT" -> {
                        captureAndUploadSnapshot()
                    }
                    "SEND_SMS" -> {
                        val recipient = cmd.payload.optString("recipient")
                        val message = cmd.payload.optString("message")
                        val subId = cmd.payload.optInt("subId", -1)
                        sendSmsMessage(recipient, message, subId)
                    }
                    "START_LIVE_MEDIA" -> {
                        val kind = cmd.payload.optString("kind", LiveMediaService.KIND_MIC).uppercase()
                        if (LiveMediaService.isStreaming && LiveMediaService.activeKind == kind && LiveMediaService.activeSessionId != null) {
                            val track = if (kind == LiveMediaService.KIND_MIC) LiveMediaService.TRACK_MIC else LiveMediaService.TRACK_CAMERA
                            socketClient?.sendRtcState("READY", LiveMediaService.activeSessionId, track, null)
                        } else if (!LiveMediaService.isStarting) {
                            val status = api.fetchRtcStatus()
                            if (!status.optBoolean("enabled", false)) {
                                throw IllegalStateException("WebRTC is disabled on server")
                            }
                            if (LiveMediaService.isStreaming) LiveMediaService.stop(context)
                            context.startActivity(
                                com.krinry.phonepully.ui.LiveMediaPermissionActivity.createIntent(context, kind)
                            )
                        }
                    }
                    "STOP_LIVE_MEDIA" -> {
                        LiveMediaService.stop(context)
                    }
                    "START_SCREEN_SHARE" -> {
                        val fps = cmd.payload.optInt("fps", 30).coerceIn(10, 30)
                        val maxWidth = cmd.payload.optInt("max_width", 720).coerceIn(360, 1080)
                        if (ScreenCaptureService.isStreaming && ScreenCaptureService.activeSessionId != null) {
                            socketClient?.sendRtcState(
                                "READY",
                                ScreenCaptureService.activeSessionId,
                                ScreenCaptureService.TRACK_NAME,
                                null
                            )
                        } else if (ScreenCaptureService.isStarting) {
                            Log.i(TAG, "Screen share already starting; skipping duplicate prompt")
                        } else {
                            val status = api.fetchRtcStatus()
                            if (!status.optBoolean("enabled", false)) {
                                throw IllegalStateException("WebRTC is disabled on server (set RTC_EXPERIMENTAL=true)")
                            }
                            context.startActivity(
                                com.krinry.phonepully.ui.ScreenSharePermissionActivity.createIntent(context, fps, maxWidth)
                            )
                        }
                    }
                    "STOP_SCREEN_SHARE" -> {
                        ScreenCaptureService.stop(context)
                    }
                    else -> {
                        socketClient?.acknowledge(cmd.id, false, "Unsupported action")
                        return@launch
                    }
                }
                store.markCommandExecuted(cmd.id)
                socketClient?.acknowledge(cmd.id, true)
            } catch (e: Exception) {
                Log.e(TAG, "Command failed: ${cmd.action}", e)
                socketClient?.acknowledge(cmd.id, false, e.message?.take(200) ?: "Execution error")
            }
        }
    }

    private suspend fun captureAndUploadSnapshot() {
        val accessibility = NexusAccessibilityService.instance
            ?: throw IllegalStateException("Accessibility Service is not enabled on phone")
        val done = CompletableDeferred<String?>()
        accessibility.captureScreenshot { bitmap, errorCode ->
            if (bitmap == null) {
                done.complete("Screenshot failed (code $errorCode)")
                return@captureScreenshot
            }
            scope.launch {
                try {
                    val maxWidth = 720
                    val scaled = if (bitmap.width > maxWidth) {
                        val ratio = maxWidth.toFloat() / bitmap.width
                        Bitmap.createScaledBitmap(bitmap, maxWidth, (bitmap.height * ratio).toInt(), true)
                    } else bitmap
                    val out = ByteArrayOutputStream()
                    scaled.compress(Bitmap.CompressFormat.JPEG, 68, out)
                    if (scaled !== bitmap) scaled.recycle()
                    bitmap.recycle()
                    val bytes = out.toByteArray()
                    if (bytes.isEmpty() || bytes.size > 512 * 1024) {
                        done.complete("Snapshot exceeded 512 KiB limit")
                        return@launch
                    }
                    api.uploadSnapshot(bytes)
                    done.complete(null)
                } catch (e: Exception) {
                    Log.w(TAG, "Snapshot upload failed: ${e.message}")
                    done.complete(e.message ?: "Snapshot upload failed")
                }
            }
        }
        val err = withTimeoutOrNull(12_000L) { done.await() } ?: "Snapshot timed out"
        if (err != null) throw IllegalStateException(err)
    }

    private fun sendSmsMessage(recipient: String, message: String, subId: Int) {
        require(recipient.isNotBlank() && message.isNotBlank()) { "Recipient and message are required" }
        val smsManager = if (subId > 0 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            context.getSystemService(SmsManager::class.java).createForSubscriptionId(subId)
        } else if (subId > 0) {
            @Suppress("DEPRECATION")
            SmsManager.getSmsManagerForSubscriptionId(subId)
        } else {
            @Suppress("DEPRECATION")
            SmsManager.getDefault()
        }
        val parts = smsManager.divideMessage(message)
        if (parts.size > 1) {
            smsManager.sendMultipartTextMessage(recipient, null, parts, null, null)
        } else {
            smsManager.sendTextMessage(recipient, null, message, null, null)
        }
        try {
            val values = ContentValues().apply {
                put(Telephony.Sms.ADDRESS, recipient)
                put(Telephony.Sms.BODY, message)
                put(Telephony.Sms.DATE, System.currentTimeMillis())
                put(Telephony.Sms.TYPE, Telephony.Sms.MESSAGE_TYPE_SENT)
                put(Telephony.Sms.READ, 1)
                if (subId > 0) put(Telephony.Sms.SUBSCRIPTION_ID, subId)
            }
            context.contentResolver.insert(Uri.parse("content://sms/sent"), values)
        } catch (_: Exception) {}
    }

    private fun handleRemoteInput(payload: JSONObject) {
        val accessibility = NexusAccessibilityService.instance ?: return
        when (payload.optString("kind")) {
            "TOUCH" -> {
                val x = payload.optDouble("x", -1.0).toFloat()
                val y = payload.optDouble("y", -1.0).toFloat()
                if (x in 0f..1f && y in 0f..1f) accessibility.dispatchNormalizedTap(x, y)
            }
            "SWIPE" -> {
                val x1 = payload.optDouble("x1", -1.0).toFloat()
                val y1 = payload.optDouble("y1", -1.0).toFloat()
                val x2 = payload.optDouble("x2", -1.0).toFloat()
                val y2 = payload.optDouble("y2", -1.0).toFloat()
                val dur = payload.optLong("durationMs", 300L)
                if (x1 in 0f..1f && y1 in 0f..1f && x2 in 0f..1f && y2 in 0f..1f) {
                    accessibility.dispatchNormalizedSwipe(x1, y1, x2, y2, dur)
                }
            }
            "NAV" -> accessibility.performNavAction(payload.optString("action"))
            "TYPE" -> {
                val text = payload.optString("text")
                if (text.isNotEmpty()) accessibility.typeText(text)
            }
        }
    }

    private suspend fun refreshPolicies() {
        try {
            val response = api.fetchPolicies()
            val policy = store.savePolicies(response) ?: return
            policyManager.setCameraDisabled(policy.cameraDisabled)
            if (policy.deviceLocked) {
                val msg = policy.lockMessage.ifBlank { "Device locked by parent." }
                val lockIntent = Intent(context, LockOverlayActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                    putExtra(LockOverlayActivity.EXTRA_LOCK_REASON, msg)
                }
                context.startActivity(lockIntent)
            } else {
                LockOverlayActivity.dismissCurrent()
            }
            if (policy.safeSearchEnforced && VpnService.prepare(context) == null) {
                val vpnIntent = Intent(context, DnsVpnService::class.java)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(vpnIntent)
                } else {
                    context.startService(vpnIntent)
                }
            } else if (!policy.safeSearchEnforced) {
                try {
                    context.startService(Intent(context, DnsVpnService::class.java).apply { action = DnsVpnService.ACTION_STOP })
                } catch (_: Exception) {}
            }
        } catch (e: Exception) {
            Log.w(TAG, "Policy refresh failed: ${e.message}")
        }
    }

    private fun setRingerMode(mode: String) {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val target = when (mode) {
            "NORMAL" -> AudioManager.RINGER_MODE_NORMAL
            "VIBRATE" -> AudioManager.RINGER_MODE_VIBRATE
            "SILENT" -> AudioManager.RINGER_MODE_SILENT
            else -> throw IllegalArgumentException("Invalid ringer mode: $mode")
        }
        try {
            am.ringerMode = target
            pushStatusHeartbeat()
        } catch (e: SecurityException) {
            throw IllegalStateException("Do Not Disturb access required on phone for Silent mode")
        }
    }

    private fun setLiveGpsEnabled(enabled: Boolean) {
        liveGpsJob?.cancel()
        liveGpsJob = null
        if (!enabled) return
        liveGpsJob = scope.launch {
            val endsAt = System.currentTimeMillis() + 10 * 60_000L
            while (isActive && System.currentTimeMillis() < endsAt) {
                locationTracker.fetchCurrentLocation { loc ->
                    if (loc != null) {
                        scope.launch {
                            try {
                                val locBatch = JSONObject().put(
                                    "locations",
                                    JSONArray().put(
                                        JSONObject()
                                            .put("source_id", UUID.randomUUID().toString())
                                            .put("latitude", loc.latitude)
                                            .put("longitude", loc.longitude)
                                            .put("accuracy", loc.accuracy.toDouble().coerceAtLeast(0.0))
                                            .put("speed", loc.speed.toDouble().coerceAtLeast(0.0))
                                            .put("recorded_at", loc.timestamp.coerceAtLeast(0))
                                    )
                                )
                                api.syncBatch(locBatch)
                            } catch (_: Exception) {}
                        }
                    }
                }
                delay(15_000L)
            }
        }
    }

    private fun pushStatusHeartbeat() {
        val (battery, charging) = readBattery()
        val network = readNetworkType()
        val screenTime = try { usageStatsTracker.getTodayTotalScreenTimeMinutes() } catch (_: Exception) { 0 }
        val pkg = NexusAccessibilityService.currentForegroundPackage.ifBlank { "home" }
        val appLabel = if (pkg == "home") "Home screen" else try {
            val pm = context.packageManager
            pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString().take(80)
        } catch (_: Exception) { pkg }
        val (storageFreeMb, storageTotalMb) = readStorageMb()
        val (ramFreeMb, ramTotalMb) = readRamMb()
        val wifiSsid = readWifiSsid(network)
        val ringerMode = readRingerMode()
        socketClient?.sendStatus(
            battery, charging, network, appLabel, screenTime,
            storageFreeMb, storageTotalMb, ramFreeMb, ramTotalMb, wifiSsid, ringerMode,
        )
    }

    private suspend fun runDeltaSync() {
        if (!syncing.compareAndSet(false, true)) return
        try {
            val callWatermark = store.getWatermark("calls")
            val calls = try { callLogTracker.fetchRecentCalls(100) } catch (_: Exception) { emptyList() }
                .filter { it.timestamp > callWatermark }
                .take(100)
            val callsJson = JSONArray()
            for (c in calls) {
                callsJson.put(
                    JSONObject()
                        .put("source_id", c.id.ifBlank { "${c.number}_${c.timestamp}" }.take(256))
                        .put("number", c.number.take(256))
                        .put("contact_name", c.name.take(256))
                        .put("call_type", c.type.uppercase().takeIf { it in setOf("INCOMING", "OUTGOING", "MISSED") } ?: "INCOMING")
                        .put("duration_sec", c.durationSeconds.coerceIn(0, 604800))
                        .put("occurred_at", c.timestamp.coerceAtLeast(0))
                )
            }

            // Combine delta SMS + queued intercepted notifications (capped at 100 total).
            val smsWatermark = store.getWatermark("sms")
            val smsList = try { smsTracker.fetchRecentSms(50) } catch (_: Exception) { emptyList() }
                .filter { it.timestamp > smsWatermark }
                .take(50)
            val queuedNotifs = store.getPendingMessages(50)
            val messagesJson = JSONArray()
            for (m in smsList) {
                messagesJson.put(
                    JSONObject()
                        .put("source_id", m.id.ifBlank { "${m.sender}_${m.timestamp}" }.take(256))
                        .put("channel", "SMS")
                        .put("sender", m.sender.take(256))
                        .put("body", m.text.take(16384))
                        .put("occurred_at", m.timestamp.coerceAtLeast(0))
                )
            }
            for (n in queuedNotifs) {
                messagesJson.put(
                    JSONObject()
                        .put("source_id", n.sourceId)
                        .put("channel", n.channel)
                        .put("sender", n.sender)
                        .put("body", n.body)
                        .put("occurred_at", n.occurredAt)
                        .put("can_reply", n.canReply)
                )
            }

            val queuedHistory = store.getPendingBrowserHistory(50)
            val historyJson = JSONArray()
            for (h in queuedHistory) {
                val obj = JSONObject()
                    .put("source_id", h.sourceId)
                    .put("browser_pkg", h.browserPkg)
                    .put("domain", h.domain)
                    .put("url", h.url)
                    .put("visited_at", h.visitedAt)
                if (!h.title.isNullOrBlank()) obj.put("title", h.title)
                historyJson.put(obj)
            }

            val contactsJson = JSONArray()
            val allContacts = try { contactsTracker.fetchContacts(100) } catch (_: Exception) { emptyList() }
            val now = System.currentTimeMillis()
            for (ct in allContacts.take(100)) {
                contactsJson.put(
                    JSONObject()
                        .put("source_id", ct.id.ifBlank { "${ct.name}_${ct.number}" }.take(256))
                        .put("name", ct.name.take(256))
                        .put("phone", ct.number.take(256))
                        .put("is_starred", ct.isStarred)
                        .put("updated_at", now)
                )
            }

            // Per-app daily usage breakdown + save locally for daily_limit_min enforcement.
            val dayKey = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
            val perAppUsage = try { usageStatsTracker.getTodayPerAppUsage() } catch (_: Exception) { emptyMap() }
            store.saveTodayUsage(dayKey, perAppUsage)
            val pm = context.packageManager
            val usageJson = JSONArray()
            for ((pkg, mins) in perAppUsage.entries.sortedByDescending { it.value }.take(100)) {
                val label = try {
                    pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString().take(256)
                } catch (_: Exception) { pkg.take(256) }
                usageJson.put(
                    JSONObject()
                        .put("day_key", dayKey)
                        .put("package_name", pkg.take(256))
                        .put("app_name", label)
                        .put("minutes_used", mins.coerceIn(0, 1440))
                )
            }

            val appsJson = fetchInstalledAppsJson(now, perAppUsage)

            val simsJson = JSONArray()
            val sims = try { simCardTracker.fetchActiveSims() } catch (_: Exception) { emptyList() }
            for (sim in sims.take(10)) {
                simsJson.put(
                    JSONObject()
                        .put("sub_id", sim.subId.coerceIn(0, 1000))
                        .put("slot_index", sim.slotIndex.coerceIn(0, 10))
                        .put("display_name", sim.displayName.take(256))
                        .put("carrier_name", sim.carrierName.take(256))
                        .put("phone_number", sim.number.take(256))
                )
            }

            val mediaWatermark = store.getWatermark("media")
            val mediaItems = try { mediaTracker.fetchRecentMedia(100) } catch (_: Exception) { emptyList() }
            val mediaJson = JSONArray()
            for (item in mediaItems) {
                if (item.contentUri.isNotBlank()) {
                    store.enqueuePendingThumb(item.id, item.contentUri)
                }
                if (item.timestamp <= mediaWatermark) continue
                val mime = item.mimeType.lowercase().takeIf {
                    it in setOf("image/jpeg", "image/png", "image/webp", "video/mp4", "video/webm")
                } ?: if (item.type.equals("VIDEO", true)) "video/mp4" else "image/jpeg"
                val sizeBytes = resolveContentSize(item.contentUri).coerceAtLeast(1L)
                mediaJson.put(
                    JSONObject()
                        .put("source_id", item.id.take(256))
                        .put("title", item.title.take(256))
                        .put("media_type", if (mime.startsWith("image/")) "IMAGE" else "VIDEO")
                        .put("mime_type", mime)
                        .put("size_bytes", sizeBytes.coerceAtMost(2147483647L))
                        .put("captured_at", item.timestamp.coerceAtLeast(0))
                )
            }

            val batch = JSONObject()
                .put("calls", callsJson)
                .put("messages", messagesJson)
                .put("contacts", contactsJson)
                .put("usage", usageJson)
                .put("apps", appsJson)
                .put("sims", simsJson)
                .put("media", mediaJson)
                .put("browser_history", historyJson)
            api.syncBatch(batch)

            calls.maxOfOrNull { it.timestamp }?.let { store.setWatermark("calls", it) }
            smsList.maxOfOrNull { it.timestamp }?.let { store.setWatermark("sms", it) }
            mediaItems.maxOfOrNull { it.timestamp }?.let { store.setWatermark("media", it) }
            if (queuedNotifs.isNotEmpty()) store.removePendingMessages(queuedNotifs.map { it.sourceId })
            if (queuedHistory.isNotEmpty()) store.removePendingBrowserHistory(queuedHistory.map { it.sourceId })

            // Drain up to 25 pending thumbnails per sync until ALL 100% are uploaded.
            for ((sourceId, uriStr) in store.getPendingThumbs(25)) {
                uploadThumbnail(sourceId, uriStr)
            }

            locationTracker.fetchCurrentLocation { loc ->
                if (loc != null) {
                    scope.launch {
                        try {
                            val locBatch = JSONObject().put(
                                "locations",
                                JSONArray().put(
                                    JSONObject()
                                        .put("source_id", UUID.randomUUID().toString())
                                        .put("latitude", loc.latitude)
                                        .put("longitude", loc.longitude)
                                        .put("accuracy", loc.accuracy.toDouble().coerceAtLeast(0.0))
                                        .put("speed", loc.speed.toDouble().coerceAtLeast(0.0))
                                        .put("recorded_at", loc.timestamp.coerceAtLeast(0))
                                )
                            )
                            api.syncBatch(locBatch)
                        } catch (_: Exception) {}
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Delta sync failed: ${e.message}")
        } finally {
            syncing.set(false)
        }
    }

    private suspend fun processPendingMediaGrants() {
        try {
            val res = api.fetchMediaGrants()
            val items = res.optJSONArray("items") ?: return
            for (i in 0 until items.length()) {
                val item = items.optJSONObject(i) ?: continue
                val sourceId = item.optString("source_id")
                val expectedMime = item.optString("mime_type").takeIf { it.isNotBlank() }
                val expectedSize = item.optLong("size_bytes", -1L).takeIf { it > 0L }
                if (sourceId.isNotBlank()) uploadGrantedOriginal(sourceId, expectedMime, expectedSize)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed fetching media grants: ${e.message}")
        }
    }

    private suspend fun uploadThumbnail(sourceId: String, uriStr: String) {
        try {
            val jpegBytes = renderThumbnailJpeg(Uri.parse(uriStr)) ?: return
            if (jpegBytes.isEmpty() || jpegBytes.size > 512 * 1024) return
            val signed = api.requestUploadUrl(sourceId, "thumb", "image/jpeg", jpegBytes.size.toLong())
            if (api.putSignedObject(signed.getString("url"), "image/jpeg", jpegBytes)) {
                api.completeUpload(signed.getString("upload_id"))
                store.markThumbUploaded(sourceId)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Thumbnail upload failed for $sourceId: ${e.message}")
        }
    }

    private suspend fun uploadGrantedOriginal(
        sourceId: String,
        expectedMime: String? = null,
        expectedSize: Long? = null,
    ) {
        try {
            val isVideo = sourceId.startsWith("VID_")
            val numericStr = sourceId.removePrefix("VID_").removePrefix("IMG_")
            val numericId = numericStr.toLongOrNull() ?: return
            val targetUri = if (isVideo) {
                Uri.withAppendedPath(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, numericId.toString())
            } else {
                val img = Uri.withAppendedPath(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, numericId.toString())
                if (resolveContentSize(img.toString()) > 0L) img
                else Uri.withAppendedPath(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, numericId.toString())
            }
            val actualSize = resolveContentSize(targetUri.toString())
            if (actualSize <= 0L || actualSize > 50L * 1024L * 1024L) {
                Log.w(TAG, "Original $sourceId missing or exceeds 50 MiB ($actualSize bytes)")
                return
            }
            val mime = expectedMime
                ?: context.contentResolver.getType(targetUri)?.lowercase()
                ?: if (isVideo) "video/mp4" else "image/jpeg"
            val sizeToSign = if (expectedSize != null && expectedSize == actualSize) expectedSize else actualSize
            val signed = api.requestUploadUrl(sourceId, "full", mime, sizeToSign)
            val uploaded = api.putSignedStream(signed.getString("url"), mime, sizeToSign) {
                context.contentResolver.openInputStream(targetUri)
            }
            if (uploaded) {
                api.completeUpload(signed.getString("upload_id"))
                Log.i(TAG, "Original uploaded to R2 for $sourceId ($sizeToSign bytes)")
            } else {
                Log.w(TAG, "R2 PUT failed for original $sourceId")
            }
        } catch (e: Exception) {
            Log.w(TAG, "Full upload failed for $sourceId: ${e.message}")
        }
    }

    private fun renderThumbnailJpeg(uri: Uri): ByteArray? {
        return try {
            val bitmap = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                context.contentResolver.loadThumbnail(uri, android.util.Size(320, 320), null)
            } else {
                context.contentResolver.openInputStream(uri)?.use { stream ->
                    val opts = BitmapFactory.Options().apply { inSampleSize = 4 }
                    BitmapFactory.decodeStream(stream, null, opts)
                }
            } ?: return null
            val out = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.JPEG, 72, out)
            bitmap.recycle()
            out.toByteArray()
        } catch (_: Exception) {
            null
        }
    }

    private fun resolveContentSize(uriStr: String): Long {
        if (uriStr.isBlank()) return 0L
        return try {
            context.contentResolver.openAssetFileDescriptor(Uri.parse(uriStr), "r")?.use { it.length } ?: 0L
        } catch (_: Exception) {
            0L
        }
    }

    private fun fetchInstalledAppsJson(now: Long, perAppUsage: Map<String, Int>): JSONArray {
        val arr = JSONArray()
        try {
            val pm = context.packageManager
            val apps = pm.getInstalledApplications(PackageManager.GET_META_DATA)
                .filter { pm.getLaunchIntentForPackage(it.packageName) != null }
                .take(100)
            for (info in apps) {
                val label = pm.getApplicationLabel(info)?.toString()?.take(256) ?: info.packageName
                arr.put(
                    JSONObject()
                        .put("package_name", info.packageName.take(256))
                        .put("app_name", label)
                        .put("category", "App")
                        .put("used_today_min", (perAppUsage[info.packageName] ?: 0).coerceIn(0, 1440))
                        .put("updated_at", now)
                )
            }
        } catch (_: Exception) {}
        return arr
    }

    private fun readBattery(): Pair<Int, Boolean> {
        val bm = context.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val level = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY).coerceIn(0, 100)
        return level to bm.isCharging
    }

    private fun readNetworkType(): String {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return "OFFLINE"
        return when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "WIFI"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "CELLULAR"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ETHERNET"
            else -> "OTHER"
        }
    }

    private fun readStorageMb(): Pair<Int?, Int?> {
        return try {
            val stat = StatFs(Environment.getDataDirectory().path)
            val freeMb = (stat.availableBytes / (1024L * 1024L)).toInt().coerceAtLeast(0)
            val totalMb = (stat.totalBytes / (1024L * 1024L)).toInt().coerceAtLeast(0)
            freeMb to totalMb
        } catch (_: Exception) {
            null to null
        }
    }

    private fun readRamMb(): Pair<Int?, Int?> {
        return try {
            val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            val info = ActivityManager.MemoryInfo()
            am.getMemoryInfo(info)
            val freeMb = (info.availMem / (1024L * 1024L)).toInt().coerceAtLeast(0)
            val totalMb = (info.totalMem / (1024L * 1024L)).toInt().coerceAtLeast(0)
            freeMb to totalMb
        } catch (_: Exception) {
            null to null
        }
    }

    private fun readWifiSsid(network: String): String? {
        if (network != "WIFI") return null
        return try {
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            @Suppress("DEPRECATION")
            val raw = wm.connectionInfo?.ssid?.trim('"')
            if (raw.isNullOrBlank() || raw == "<unknown ssid>") null else raw.take(128)
        } catch (_: Exception) {
            null
        }
    }

    private fun readRingerMode(): String? {
        return try {
            val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            when (am.ringerMode) {
                AudioManager.RINGER_MODE_NORMAL -> "NORMAL"
                AudioManager.RINGER_MODE_VIBRATE -> "VIBRATE"
                AudioManager.RINGER_MODE_SILENT -> "SILENT"
                else -> null
            }
        } catch (_: Exception) {
            null
        }
    }

    companion object {
        private const val TAG = "CloudflareRuntime"
    }
}
