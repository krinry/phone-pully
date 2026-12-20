package com.krinry.phonepully.services

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Intent
import android.util.Log
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.krinry.phonepully.data.CloudflareCredentials
import com.krinry.phonepully.data.CloudflareSyncStore
import com.krinry.phonepully.managers.UsageStatsTracker
import com.krinry.phonepully.ui.LockOverlayActivity
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

class NexusAccessibilityService : AccessibilityService() {

    private var lastForegroundPackage: String = ""
    private var lastEventTime: Long = 0L
    private val recentUrls = ConcurrentHashMap<String, Long>()
    private var lastUrlCheckAt: Long = 0L

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        val currentInfo = serviceInfo ?: AccessibilityServiceInfo()
        currentInfo.eventTypes = currentInfo.eventTypes or
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED or
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED
        currentInfo.feedbackType = AccessibilityServiceInfo.FEEDBACK_GENERIC
        currentInfo.flags = currentInfo.flags or
            AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS or
            AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS or
            AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
        currentInfo.notificationTimeout = 50
        serviceInfo = currentInfo
        Log.i(TAG, "Accessibility Service Connected with screenshot & gesture capabilities.")
    }

    override fun onDestroy() {
        super.onDestroy()
        instance = null
    }

    override fun onUnbind(intent: Intent?): Boolean {
        instance = null
        return super.onUnbind(intent)
    }

    fun captureScreenshot(onComplete: (android.graphics.Bitmap?, Int) -> Unit) {
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
            try {
                takeScreenshot(
                    android.view.Display.DEFAULT_DISPLAY,
                    mainExecutor,
                    object : TakeScreenshotCallback {
                        override fun onSuccess(screenshotResult: ScreenshotResult) {
                            try {
                                val hardwareBuffer = screenshotResult.hardwareBuffer
                                val colorSpace = screenshotResult.colorSpace
                                val bitmap = android.graphics.Bitmap.wrapHardwareBuffer(hardwareBuffer, colorSpace)
                                val softwareBitmap = bitmap?.copy(android.graphics.Bitmap.Config.ARGB_8888, false)
                                hardwareBuffer.close()
                                onComplete(softwareBitmap, 0)
                            } catch (e: Exception) {
                                Log.e(TAG, "Error processing screenshot hardwareBuffer", e)
                                onComplete(null, -2)
                            }
                        }

                        override fun onFailure(errorCode: Int) {
                            Log.w(TAG, "takeScreenshot returned code: $errorCode")
                            onComplete(null, errorCode)
                        }
                    }
                )
            } catch (e: Exception) {
                Log.e(TAG, "Error calling takeScreenshot", e)
                onComplete(null, -1)
            }
        } else {
            onComplete(null, -1)
        }
    }

    private fun realDisplaySize(): Pair<Int, Int> {
        val wm = getSystemService(android.content.Context.WINDOW_SERVICE) as android.view.WindowManager
        return if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
            val bounds = wm.currentWindowMetrics.bounds
            bounds.width() to bounds.height()
        } else {
            val dm = android.util.DisplayMetrics()
            @Suppress("DEPRECATION")
            wm.defaultDisplay.getRealMetrics(dm)
            dm.widthPixels to dm.heightPixels
        }
    }

    fun dispatchNormalizedTap(xNorm: Float, yNorm: Float): Boolean {
        val (w, h) = realDisplaySize()
        return dispatchTap(xNorm * w, yNorm * h)
    }

    fun dispatchNormalizedSwipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long = 300): Boolean {
        val (w, h) = realDisplaySize()
        return dispatchSwipe(x1 * w, y1 * h, x2 * w, y2 * h, durationMs)
    }

    fun dispatchTap(x: Float, y: Float): Boolean {
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.N) {
            val path = android.graphics.Path().apply { moveTo(x, y) }
            val stroke = android.accessibilityservice.GestureDescription.StrokeDescription(path, 0, 50)
            val gesture = android.accessibilityservice.GestureDescription.Builder().addStroke(stroke).build()
            return dispatchGesture(gesture, null, null)
        }
        return false
    }

    fun dispatchSwipe(startX: Float, startY: Float, endX: Float, endY: Float, durationMs: Long = 300): Boolean {
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.N) {
            val path = android.graphics.Path().apply {
                moveTo(startX, startY)
                lineTo(endX, endY)
            }
            val stroke = android.accessibilityservice.GestureDescription.StrokeDescription(
                path, 0, durationMs.coerceIn(50, 2000)
            )
            val gesture = android.accessibilityservice.GestureDescription.Builder().addStroke(stroke).build()
            return dispatchGesture(gesture, null, null)
        }
        return false
    }

    fun performNavAction(action: String): Boolean {
        return when (action.uppercase()) {
            "BACK" -> performGlobalAction(GLOBAL_ACTION_BACK)
            "HOME" -> performGlobalAction(GLOBAL_ACTION_HOME)
            "RECENTS" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
            "NOTIFICATIONS" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
            "QUICK_SETTINGS" -> performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS)
            "LOCK" -> if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN) else false
            else -> false
        }
    }

    fun typeText(text: String): Boolean {
        return try {
            val root = rootInActiveWindow ?: return false
            val focusedNode = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: return false
            val args = android.os.Bundle().apply {
                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
            }
            focusedNode.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        } catch (e: Exception) {
            Log.e(TAG, "Error typing text via Accessibility", e)
            false
        }
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        val packageName = event.packageName?.toString() ?: return
        val currentTime = System.currentTimeMillis()

        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            if (packageName != lastForegroundPackage || currentTime - lastEventTime > 2000) {
                lastForegroundPackage = packageName
                lastEventTime = currentTime
                handleForegroundAppChanged(packageName)
            }
        }

        if (packageName in BROWSER_URL_IDS.keys && currentTime - lastUrlCheckAt > 1200) {
            lastUrlCheckAt = currentTime
            inspectBrowserUrl(packageName, rootInActiveWindow, currentTime)
        }

        if (packageName == "com.android.settings" || packageName.contains("settings")) {
            val policy = CloudflareSyncStore.getInstance(this).getCachedPolicy()
            val isDeviceOwner = com.krinry.phonepully.managers.PolicyManager(this).isDeviceOwner()
            // Only guard Settings when locked or actively managed as Device Owner so initial setup isn't blocked.
            if (isDeviceOwner || policy?.deviceLocked == true) {
                interceptSettingsTamper(rootInActiveWindow)
            }
        }
    }

    private fun handleForegroundAppChanged(packageName: String) {
        currentForegroundPackage = packageName
        if (CloudflareCredentials(this).get() == null) return
        val store = CloudflareSyncStore.getInstance(this)
        val rule = store.getAppRule(packageName) ?: return
        if (rule.blocked) {
            Log.w(TAG, "Blocked app launched: $packageName -> Lock Overlay")
            launchLockOverlay("This app is blocked by parent supervision.")
            return
        }
        if (rule.dailyLimitMin > 0) {
            // Compute exact local-midnight-to-now usage from UsageEvents (never stale cache).
            val liveMinutes = UsageStatsTracker(this).getTodayPackageUsageMinutes(packageName)
            if (liveMinutes >= rule.dailyLimitMin) {
                Log.w(TAG, "App limit reached: $packageName ($liveMinutes/${rule.dailyLimitMin}m) -> Lock Overlay")
                launchLockOverlay("Daily limit (${rule.dailyLimitMin} min) reached for this app.")
            }
        }
    }

    private fun inspectBrowserUrl(browserPkg: String, root: AccessibilityNodeInfo?, now: Long) {
        if (root == null || CloudflareCredentials(this).get() == null) return
        val viewId = BROWSER_URL_IDS[browserPkg] ?: return
        try {
            val nodes = root.findAccessibilityNodeInfosByViewId(viewId)
            val rawUrl = nodes?.firstOrNull()?.text?.toString()?.trim().orEmpty()
            if (rawUrl.isBlank() || rawUrl.contains(' ')) return
            val domain = extractDomain(rawUrl) ?: return
            val store = CloudflareSyncStore.getInstance(this)
            if (store.isDomainBlocked(domain)) {
                Log.w(TAG, "Blocked website detected: $domain in $browserPkg")
                performGlobalAction(GLOBAL_ACTION_BACK)
                launchLockOverlay("Website ($domain) is blocked by parent.")
                return
            }
            val normalizedUrl = if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) rawUrl else "https://$rawUrl"
            val prev = recentUrls[normalizedUrl]
            if (prev != null && now - prev < 5 * 60_000L) return
            recentUrls[normalizedUrl] = now
            if (recentUrls.size > 150) {
                val cutoff = now - 5 * 60_000L
                recentUrls.entries.removeIf { it.value < cutoff }
            }
            val bucket = now / (5 * 60_000L)
            val digest = MessageDigest.getInstance("SHA-256").digest("$browserPkg|$normalizedUrl|$bucket".toByteArray())
            val sid = "web_" + digest.take(10).joinToString("") { "%02x".format(it) }
            store.enqueueBrowserHistory(sid, browserPkg, domain, normalizedUrl.take(1024), null, now)
        } catch (_: Exception) {}
    }

    private fun extractDomain(raw: String): String? {
        if (raw.startsWith("about:") || raw.startsWith("chrome:") || raw.startsWith("file:")) return null
        val cleaned = raw.lowercase().removePrefix("https://").removePrefix("http://").substringBefore('/').substringBefore('?').substringBefore(':')
        val host = cleaned.removePrefix("www.")
        return if (host.contains('.') && host.length in 3..253 && host.matches(Regex("^[a-z0-9.-]+\\.[a-z]{2,}$"))) host else null
    }

    private fun interceptSettingsTamper(node: AccessibilityNodeInfo?) {
        if (node == null) return
        try {
            val textList = mutableListOf<String>()
            collectNodeTexts(node, textList)
            val lowerTexts = textList.map { it.lowercase() }
            val dangerousKeywords = listOf("phone pully", "phonepully", "device admin", "force stop", "uninstall", "accessibility", "disable", "clear data")
            val containsAppName = lowerTexts.any { it.contains("phone pully") || it.contains("phonepully") }
            val containsDangerousAction = lowerTexts.any { text -> dangerousKeywords.any { text.contains(it) } }
            if (containsAppName && containsDangerousAction) {
                Log.w(TAG, "Tamper attempt detected in Settings! Auto-pressing BACK & HOME.")
                performGlobalAction(GLOBAL_ACTION_HOME)
                performGlobalAction(GLOBAL_ACTION_BACK)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error in anti-tamper interceptor", e)
        }
    }

    private fun collectNodeTexts(node: AccessibilityNodeInfo, list: MutableList<String>) {
        node.text?.let { list.add(it.toString()) }
        node.contentDescription?.let { list.add(it.toString()) }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            collectNodeTexts(child, list)
            @Suppress("DEPRECATION")
            child.recycle()
        }
    }

    private fun launchLockOverlay(reason: String) {
        val intent = Intent(this, LockOverlayActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            putExtra(LockOverlayActivity.EXTRA_LOCK_REASON, reason)
        }
        startActivity(intent)
    }

    override fun onInterrupt() {
        Log.w(TAG, "Accessibility Service Interrupted.")
    }

    companion object {
        private const val TAG = "NexusAccessibility"
        private val BROWSER_URL_IDS = mapOf(
            "com.android.chrome" to "com.android.chrome:id/url_bar",
            "com.chrome.beta" to "com.chrome.beta:id/url_bar",
            "com.brave.browser" to "com.brave.browser:id/url_bar",
            "com.microsoft.emmx" to "com.microsoft.emmx:id/url_bar",
            "org.mozilla.firefox" to "org.mozilla.firefox:id/mozac_browser_toolbar_url_view",
            "com.sec.android.app.sbrowser" to "com.sec.android.app.sbrowser:id/location_bar_edit_text",
            "com.opera.browser" to "com.opera.browser:id/url_field",
            "com.heytap.browser" to "com.heytap.browser:id/url_bar",
        )
        @Volatile
        var instance: NexusAccessibilityService? = null
        @Volatile
        var currentForegroundPackage: String = ""
    }
}
