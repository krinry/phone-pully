package com.krinry.phonepully.data

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject

/** Durable local SQLite store for Cloudflare sync watermarks, command deduplication,
 * intercepted notification queue, cached policies, and per-app blocking/usage rules. */
class CloudflareSyncStore private constructor(context: Context) :
    SQLiteOpenHelper(context.applicationContext, "phone_pully_cf_sync.db", null, 4) {

    data class CachedPolicy(
        val deviceLocked: Boolean,
        val lockMessage: String,
        val cameraDisabled: Boolean,
        val safeSearchEnforced: Boolean,
        val version: Long,
        val updatedAt: Long,
    )

    data class CachedAppRule(val packageName: String, val blocked: Boolean, val dailyLimitMin: Int)

    data class PendingMessage(
        val sourceId: String,
        val channel: String,
        val sender: String,
        val body: String,
        val occurredAt: Long,
        val canReply: Boolean = false,
    )

    data class PendingHistory(
        val sourceId: String,
        val browserPkg: String,
        val domain: String,
        val url: String,
        val title: String?,
        val visitedAt: Long,
    )

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE IF NOT EXISTS executed_commands (id TEXT PRIMARY KEY, executed_at INTEGER NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS sync_watermarks (stream TEXT PRIMARY KEY, value INTEGER NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS app_rules (package_name TEXT PRIMARY KEY, blocked INTEGER NOT NULL, daily_limit_min INTEGER NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS app_usage_today (package_name TEXT PRIMARY KEY, minutes_used INTEGER NOT NULL, day_key TEXT NOT NULL)")
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS device_policy (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                device_locked INTEGER NOT NULL,
                lock_message TEXT NOT NULL,
                camera_disabled INTEGER NOT NULL,
                safe_search_enforced INTEGER NOT NULL,
                version INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )"""
        )
        db.execSQL("CREATE TABLE IF NOT EXISTS uploaded_thumbs (source_id TEXT PRIMARY KEY, uploaded_at INTEGER NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS pending_thumbs (source_id TEXT PRIMARY KEY, content_uri TEXT NOT NULL)")
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS pending_messages (
                source_id TEXT PRIMARY KEY,
                channel TEXT NOT NULL,
                sender TEXT NOT NULL,
                body TEXT NOT NULL,
                occurred_at INTEGER NOT NULL,
                can_reply INTEGER NOT NULL DEFAULT 0
            )"""
        )
        db.execSQL("CREATE TABLE IF NOT EXISTS blocked_domains (domain TEXT PRIMARY KEY)")
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS pending_browser_history (
                source_id TEXT PRIMARY KEY,
                browser_pkg TEXT NOT NULL,
                domain TEXT NOT NULL,
                url TEXT NOT NULL,
                title TEXT,
                visited_at INTEGER NOT NULL
            )"""
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        onCreate(db)
        if (oldVersion < 4) {
            try {
                db.execSQL("ALTER TABLE pending_messages ADD COLUMN can_reply INTEGER NOT NULL DEFAULT 0")
            } catch (_: Exception) {}
        }
    }

    fun hasExecutedCommand(id: String): Boolean {
        readableDatabase.rawQuery("SELECT 1 FROM executed_commands WHERE id = ? LIMIT 1", arrayOf(id))
            .use { return it.moveToFirst() }
    }

    fun markCommandExecuted(id: String) {
        val db = writableDatabase
        val values = ContentValues().apply {
            put("id", id)
            put("executed_at", System.currentTimeMillis())
        }
        db.insertWithOnConflict("executed_commands", null, values, SQLiteDatabase.CONFLICT_REPLACE)
        db.delete("executed_commands", "executed_at < ?", arrayOf((System.currentTimeMillis() - 30L * 86_400_000L).toString()))
    }

    fun getWatermark(stream: String): Long {
        readableDatabase.rawQuery("SELECT value FROM sync_watermarks WHERE stream = ? LIMIT 1", arrayOf(stream))
            .use { return if (it.moveToFirst()) it.getLong(0) else 0L }
    }

    fun setWatermark(stream: String, value: Long) {
        val values = ContentValues().apply {
            put("stream", stream)
            put("value", value)
        }
        writableDatabase.insertWithOnConflict("sync_watermarks", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun hasUploadedThumb(sourceId: String): Boolean {
        readableDatabase.rawQuery("SELECT 1 FROM uploaded_thumbs WHERE source_id = ? LIMIT 1", arrayOf(sourceId))
            .use { return it.moveToFirst() }
    }

    fun markThumbUploaded(sourceId: String) {
        val values = ContentValues().apply {
            put("source_id", sourceId)
            put("uploaded_at", System.currentTimeMillis())
        }
        writableDatabase.insertWithOnConflict("uploaded_thumbs", null, values, SQLiteDatabase.CONFLICT_REPLACE)
        writableDatabase.delete("pending_thumbs", "source_id = ?", arrayOf(sourceId))
    }

    fun enqueuePendingThumb(sourceId: String, contentUri: String) {
        if (sourceId.isBlank() || contentUri.isBlank() || hasUploadedThumb(sourceId)) return
        val values = ContentValues().apply {
            put("source_id", sourceId)
            put("content_uri", contentUri)
        }
        writableDatabase.insertWithOnConflict("pending_thumbs", null, values, SQLiteDatabase.CONFLICT_IGNORE)
    }

    fun getPendingThumbs(limit: Int = 25): List<Pair<String, String>> {
        val list = ArrayList<Pair<String, String>>()
        readableDatabase.rawQuery(
            "SELECT source_id, content_uri FROM pending_thumbs LIMIT ?",
            arrayOf(limit.toString())
        ).use { c ->
            while (c.moveToNext()) list.add(c.getString(0) to c.getString(1))
        }
        return list
    }

    fun enqueueMessage(
        sourceId: String,
        channel: String,
        sender: String,
        body: String,
        occurredAt: Long,
        canReply: Boolean = false,
    ) {
        val db = writableDatabase
        val values = ContentValues().apply {
            put("source_id", sourceId.take(256))
            put("channel", channel)
            put("sender", sender.take(256))
            put("body", body.take(16384))
            put("occurred_at", occurredAt.coerceAtLeast(0))
            put("can_reply", if (canReply) 1 else 0)
        }
        db.insertWithOnConflict("pending_messages", null, values, SQLiteDatabase.CONFLICT_REPLACE)
        // Bound offline queue to newest 500 rows.
        db.execSQL(
            "DELETE FROM pending_messages WHERE source_id NOT IN (SELECT source_id FROM pending_messages ORDER BY occurred_at DESC LIMIT 500)"
        )
    }

    fun getPendingMessages(limit: Int = 50): List<PendingMessage> {
        val list = ArrayList<PendingMessage>()
        readableDatabase.rawQuery(
            "SELECT source_id, channel, sender, body, occurred_at, can_reply FROM pending_messages ORDER BY occurred_at ASC LIMIT ?",
            arrayOf(limit.toString())
        ).use { c ->
            while (c.moveToNext()) {
                list.add(PendingMessage(c.getString(0), c.getString(1), c.getString(2), c.getString(3), c.getLong(4), c.getInt(5) != 0))
            }
        }
        return list
    }

    fun isDomainBlocked(domain: String): Boolean {
        val clean = domain.trim().lowercase().removePrefix("www.")
        if (clean.isBlank()) return false
        readableDatabase.rawQuery("SELECT domain FROM blocked_domains", null).use { c ->
            while (c.moveToNext()) {
                val blocked = c.getString(0).lowercase().removePrefix("www.")
                if (clean == blocked || clean.endsWith(".$blocked")) return true
            }
        }
        return false
    }

    fun enqueueBrowserHistory(sourceId: String, browserPkg: String, domain: String, url: String, title: String?, visitedAt: Long) {
        val db = writableDatabase
        val values = ContentValues().apply {
            put("source_id", sourceId.take(256))
            put("browser_pkg", browserPkg.take(256))
            put("domain", domain.take(256))
            put("url", url.take(1024))
            if (!title.isNullOrBlank()) put("title", title.take(256))
            put("visited_at", visitedAt.coerceAtLeast(0))
        }
        db.insertWithOnConflict("pending_browser_history", null, values, SQLiteDatabase.CONFLICT_REPLACE)
        db.execSQL(
            "DELETE FROM pending_browser_history WHERE source_id NOT IN (SELECT source_id FROM pending_browser_history ORDER BY visited_at DESC LIMIT 300)"
        )
    }

    fun getPendingBrowserHistory(limit: Int = 50): List<PendingHistory> {
        val list = ArrayList<PendingHistory>()
        readableDatabase.rawQuery(
            "SELECT source_id, browser_pkg, domain, url, title, visited_at FROM pending_browser_history ORDER BY visited_at ASC LIMIT ?",
            arrayOf(limit.toString())
        ).use { c ->
            while (c.moveToNext()) {
                list.add(PendingHistory(c.getString(0), c.getString(1), c.getString(2), c.getString(3), c.getString(4), c.getLong(5)))
            }
        }
        return list
    }

    fun removePendingBrowserHistory(ids: List<String>) {
        if (ids.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (id in ids) db.delete("pending_browser_history", "source_id = ?", arrayOf(id))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun removePendingMessages(ids: List<String>) {
        if (ids.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (id in ids) db.delete("pending_messages", "source_id = ?", arrayOf(id))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun saveTodayUsage(dayKey: String, usage: Map<String, Int>) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            db.delete("app_usage_today", "day_key != ?", arrayOf(dayKey))
            for ((pkg, mins) in usage) {
                val values = ContentValues().apply {
                    put("package_name", pkg)
                    put("minutes_used", mins)
                    put("day_key", dayKey)
                }
                db.insertWithOnConflict("app_usage_today", null, values, SQLiteDatabase.CONFLICT_REPLACE)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun getTodayUsage(packageName: String, dayKey: String): Int {
        readableDatabase.rawQuery(
            "SELECT minutes_used FROM app_usage_today WHERE package_name = ? AND day_key = ? LIMIT 1",
            arrayOf(packageName, dayKey)
        ).use { return if (it.moveToFirst()) it.getInt(0) else 0 }
    }

    fun savePolicies(response: JSONObject): CachedPolicy? {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val policyJson = response.optJSONObject("policy")
            val cached = policyJson?.let {
                val values = ContentValues().apply {
                    put("id", 1)
                    put("device_locked", it.optInt("device_locked", 0))
                    put("lock_message", it.optString("lock_message", ""))
                    put("camera_disabled", it.optInt("camera_disabled", 0))
                    put("safe_search_enforced", it.optInt("safe_search_enforced", 1))
                    put("version", it.optLong("version", 1))
                    put("updated_at", it.optLong("updated_at", System.currentTimeMillis()))
                }
                db.insertWithOnConflict("device_policy", null, values, SQLiteDatabase.CONFLICT_REPLACE)
                CachedPolicy(
                    deviceLocked = it.optInt("device_locked", 0) != 0,
                    lockMessage = it.optString("lock_message", ""),
                    cameraDisabled = it.optInt("camera_disabled", 0) != 0,
                    safeSearchEnforced = it.optInt("safe_search_enforced", 1) != 0,
                    version = it.optLong("version", 1),
                    updatedAt = it.optLong("updated_at", 0L),
                )
            }
            val rules: JSONArray? = response.optJSONArray("app_rules")
            if (rules != null) {
                db.delete("app_rules", null, null)
                for (i in 0 until rules.length()) {
                    val rule = rules.optJSONObject(i) ?: continue
                    val pkg = rule.optString("package_name")
                    if (pkg.isBlank()) continue
                    val values = ContentValues().apply {
                        put("package_name", pkg)
                        put("blocked", rule.optInt("blocked", 0))
                        put("daily_limit_min", rule.optInt("daily_limit_min", 0))
                    }
                    db.insertWithOnConflict("app_rules", null, values, SQLiteDatabase.CONFLICT_REPLACE)
                }
            }
            val domains: JSONArray? = response.optJSONArray("blocked_domains")
            if (domains != null) {
                db.delete("blocked_domains", null, null)
                for (i in 0 until domains.length()) {
                    val d = domains.optString(i).trim().lowercase()
                    if (d.isBlank()) continue
                    val values = ContentValues().apply { put("domain", d) }
                    db.insertWithOnConflict("blocked_domains", null, values, SQLiteDatabase.CONFLICT_IGNORE)
                }
            }
            db.setTransactionSuccessful()
            return cached
        } finally {
            db.endTransaction()
        }
    }

    fun getCachedPolicy(): CachedPolicy? {
        readableDatabase.rawQuery(
            "SELECT device_locked, lock_message, camera_disabled, safe_search_enforced, version, updated_at FROM device_policy WHERE id = 1",
            null
        ).use {
            if (!it.moveToFirst()) return null
            return CachedPolicy(
                deviceLocked = it.getInt(0) != 0,
                lockMessage = it.getString(1),
                cameraDisabled = it.getInt(2) != 0,
                safeSearchEnforced = it.getInt(3) != 0,
                version = it.getLong(4),
                updatedAt = it.getLong(5),
            )
        }
    }

    fun getAppRule(packageName: String): CachedAppRule? {
        readableDatabase.rawQuery(
            "SELECT package_name, blocked, daily_limit_min FROM app_rules WHERE package_name = ? LIMIT 1",
            arrayOf(packageName)
        ).use {
            if (!it.moveToFirst()) return null
            return CachedAppRule(it.getString(0), it.getInt(1) != 0, it.getInt(2))
        }
    }

    fun checkRestrictionReason(packageName: String, dayKey: String): String? {
        val rule = getAppRule(packageName) ?: return null
        if (rule.blocked) return "This app is blocked by parent supervision."
        if (rule.dailyLimitMin > 0) {
            val used = getTodayUsage(packageName, dayKey)
            if (used >= rule.dailyLimitMin) {
                return "Daily limit (${rule.dailyLimitMin} min) reached for this app."
            }
        }
        return null
    }

    companion object {
        @Volatile
        private var instance: CloudflareSyncStore? = null

        fun getInstance(context: Context): CloudflareSyncStore {
            return instance ?: synchronized(this) {
                instance ?: CloudflareSyncStore(context.applicationContext).also { instance = it }
            }
        }
    }
}
