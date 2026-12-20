package com.krinry.phonepully.managers

import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.os.Build
import android.os.PowerManager
import android.util.Log
import java.util.Calendar

class UsageStatsTracker(private val context: Context) {

    private val usageStatsManager: UsageStatsManager? =
        context.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager
    private val powerManager: PowerManager? =
        context.getSystemService(Context.POWER_SERVICE) as? PowerManager

    private fun startOfDayMillis(): Long = Calendar.getInstance().apply {
        set(Calendar.HOUR_OF_DAY, 0)
        set(Calendar.MINUTE, 0)
        set(Calendar.SECOND, 0)
        set(Calendar.MILLISECOND, 0)
    }.timeInMillis

    fun getTodayTotalScreenTimeMinutes(): Int {
        return getTodayPerAppUsage().values.sum().coerceIn(0, 1440)
    }

    fun getTodayPackageUsageMinutes(packageName: String): Int {
        if (packageName.isBlank()) return 0
        return getTodayPerAppUsage()[packageName] ?: 0
    }

    /** Exact local-midnight-to-now foreground usage computed from UsageEvents.
     * Avoids Android INTERVAL_DAILY/queryAndAggregateUsageStats bucket overlap that
     * mixes yesterday's usage into today's timer. */
    fun getTodayPerAppUsage(): Map<String, Int> {
        val manager = usageStatsManager ?: return emptyMap()
        val start = startOfDayMillis()
        val now = System.currentTimeMillis()
        if (now <= start) return emptyMap()

        return try {
            val events = manager.queryEvents(start, now) ?: return emptyMap()
            val event = UsageEvents.Event()
            val activeStart = HashMap<String, Long>()
            val totalsMs = HashMap<String, Long>()
            var lastPkg: String? = null
            var screenInteractive = true

            val closePackage = { pkg: String, ts: Long ->
                val openedAt = activeStart.remove(pkg)
                if (openedAt != null && ts > openedAt) {
                    val delta = ts - openedAt
                    // Ignore obviously bogus single uninterrupted sessions (> 6h without any event).
                    if (delta <= MAX_SESSION_MS) {
                        totalsMs[pkg] = (totalsMs[pkg] ?: 0L) + delta
                    }
                }
            }

            val closeAll = { ts: Long ->
                val openKeys = activeStart.keys.toList()
                for (k in openKeys) closePackage(k, ts)
                lastPkg = null
            }

            val resumedType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                UsageEvents.Event.ACTIVITY_RESUMED
            } else {
                @Suppress("DEPRECATION")
                UsageEvents.Event.MOVE_TO_FOREGROUND
            }
            val pausedType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                UsageEvents.Event.ACTIVITY_PAUSED
            } else {
                @Suppress("DEPRECATION")
                UsageEvents.Event.MOVE_TO_BACKGROUND
            }
            val stoppedType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                UsageEvents.Event.ACTIVITY_STOPPED
            } else {
                -1
            }

            while (events.hasNextEvent()) {
                events.getNextEvent(event)
                val ts = event.timeStamp.coerceIn(start, now)
                val pkg = event.packageName
                when (event.eventType) {
                    resumedType -> {
                        if (!pkg.isNullOrBlank()) {
                            if (lastPkg != null && lastPkg != pkg) {
                                closePackage(lastPkg!!, ts)
                            }
                            if (!activeStart.containsKey(pkg)) {
                                activeStart[pkg] = ts
                            }
                            lastPkg = pkg
                            screenInteractive = true
                        }
                    }
                    pausedType, stoppedType -> {
                        if (!pkg.isNullOrBlank()) {
                            closePackage(pkg, ts)
                            if (lastPkg == pkg) lastPkg = null
                        }
                    }
                    UsageEvents.Event.SCREEN_NON_INTERACTIVE,
                    UsageEvents.Event.KEYGUARD_SHOWN,
                    UsageEvents.Event.DEVICE_SHUTDOWN -> {
                        closeAll(ts)
                        screenInteractive = false
                    }
                    UsageEvents.Event.SCREEN_INTERACTIVE -> {
                        screenInteractive = true
                    }
                }
            }

            // Close any currently open foreground app up to now if screen is on.
            val isOnNow = try { powerManager?.isInteractive ?: screenInteractive } catch (_: Exception) { screenInteractive }
            if (isOnNow) {
                val openKeys = activeStart.keys.toList()
                for (k in openKeys) {
                    val openedAt = activeStart[k] ?: continue
                    if (now - openedAt <= 60 * 60_000L) {
                        closePackage(k, now)
                    }
                }
            }

            totalsMs
                .mapValues { (it.value / 60_000L).toInt().coerceIn(0, 1440) }
                .filterValues { it > 0 }
        } catch (e: Exception) {
            Log.e("UsageStatsTracker", "Error computing UsageEvents", e)
            emptyMap()
        }
    }

    companion object {
        private const val MAX_SESSION_MS = 6L * 60L * 60L * 1000L
    }
}
