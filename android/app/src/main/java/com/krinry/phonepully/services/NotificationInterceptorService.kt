package com.krinry.phonepully.services

import android.app.Notification
import android.app.RemoteInput
import android.content.Intent
import android.os.Bundle
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log
import com.krinry.phonepully.data.CloudflareCredentials
import com.krinry.phonepully.data.CloudflareSyncStore
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap

class NotificationInterceptorService : NotificationListenerService() {

    data class ReplyTarget(val action: Notification.Action, val remoteInput: RemoteInput)

    private val recentFingerprints = ConcurrentHashMap<String, Long>()

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return
        if (CloudflareCredentials(this).get() == null) return

        val pkg = sbn.packageName ?: return
        if (pkg == packageName || pkg == "android" || pkg == "com.android.systemui") return

        val notif = sbn.notification ?: return
        if (sbn.isOngoing || (notif.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return

        val extras = notif.extras ?: return
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
        val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim().orEmpty()
        val plainText = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim().orEmpty()
        val text = bigText.ifEmpty { plainText }
        if (title.isEmpty() && text.isEmpty()) return

        // SMS/MMS are read directly from content://sms by SmsTracker.
        if (pkg.contains("mms") || pkg.contains("messaging") || pkg == "com.android.phone") return

        val channel = when {
            pkg.contains("whatsapp") -> "WHATSAPP"
            pkg.contains("instagram") -> "INSTAGRAM"
            else -> "NOTIFICATION"
        }

        val sender = when (channel) {
            "WHATSAPP", "INSTAGRAM" -> title.ifBlank { resolveAppLabel(pkg) }
            else -> {
                val appLabel = resolveAppLabel(pkg)
                if (title.isBlank()) appLabel
                else if (title.equals(appLabel, ignoreCase = true)) appLabel
                else "$appLabel · $title"
            }
        }

        val replyTarget = findReplyTarget(notif)
        val now = System.currentTimeMillis()
        val fingerprint = "$channel|$pkg|$sender|$text"
        val minuteBucket = sbn.postTime / 60_000L
        val sourceId = "notif_${sha256Prefix("$fingerprint|$minuteBucket")}"

        if (replyTarget != null) {
            replyTargets[sourceId] = replyTarget
            if (replyTargets.size > 60) {
                replyTargets.keys.firstOrNull()?.let { replyTargets.remove(it) }
            }
        }

        val lastAt = recentFingerprints[fingerprint]
        if (lastAt != null && now - lastAt < DEDUPE_WINDOW_MS) {
            return
        }
        recentFingerprints[fingerprint] = now
        if (recentFingerprints.size > 200) {
            val cutoff = now - DEDUPE_WINDOW_MS
            recentFingerprints.entries.removeIf { it.value < cutoff }
        }

        CloudflareSyncStore.getInstance(this).enqueueMessage(
            sourceId = sourceId,
            channel = channel,
            sender = sender,
            body = text,
            occurredAt = sbn.postTime,
            canReply = replyTarget != null,
        )
        Log.d(TAG, "Queued $channel notification from $pkg (canReply=${replyTarget != null})")
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification?) {}

    private fun findReplyTarget(notif: Notification): ReplyTarget? {
        val actions = notif.actions ?: return null
        for (action in actions) {
            val inputs = action.remoteInputs ?: continue
            val input = inputs.firstOrNull { it.allowFreeFormInput } ?: continue
            if (action.actionIntent != null) {
                return ReplyTarget(action, input)
            }
        }
        return null
    }

    private fun resolveAppLabel(pkg: String): String {
        return try {
            val pm = packageManager
            pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString().trim().ifEmpty { pkg }
        } catch (_: Exception) {
            pkg.substringAfterLast('.').replaceFirstChar { it.uppercase() }
        }
    }

    private fun sha256Prefix(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        return buildString(20) {
            for (i in 0 until 10) append(String.format("%02x", digest[i]))
        }
    }

    companion object {
        private const val TAG = "NotifInterceptor"
        private const val DEDUPE_WINDOW_MS = 90_000L
        private val replyTargets = ConcurrentHashMap<String, ReplyTarget>()

        fun replyToNotification(context: android.content.Context, sourceId: String, replyText: String): Boolean {
            val target = replyTargets[sourceId]
                ?: throw IllegalStateException("Notification reply action expired or unavailable")
            val intent = Intent()
            val bundle = Bundle().apply {
                putCharSequence(target.remoteInput.resultKey, replyText)
            }
            RemoteInput.addResultsToIntent(arrayOf(target.remoteInput), intent, bundle)
            target.action.actionIntent.send(context, 0, intent)
            return true
        }
    }
}
