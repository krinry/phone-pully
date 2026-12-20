package com.krinry.phonepully.managers

import android.annotation.SuppressLint
import android.content.Context
import android.provider.CallLog
import android.util.Log
import com.krinry.phonepully.data.models.CallLogItem

class CallLogTracker(private val context: Context) {

    @SuppressLint("Range")
    fun fetchRecentCalls(limit: Int = 500): List<CallLogItem> {
        val callList = mutableListOf<CallLogItem>()

        try {
            val cursor = context.contentResolver.query(
                CallLog.Calls.CONTENT_URI,
                arrayOf(
                    CallLog.Calls._ID,
                    CallLog.Calls.NUMBER,
                    CallLog.Calls.CACHED_NAME,
                    CallLog.Calls.TYPE,
                    CallLog.Calls.DURATION,
                    CallLog.Calls.DATE
                ),
                null,
                null,
                "${CallLog.Calls.DATE} DESC"
            )

            cursor?.use {
                while (it.moveToNext() && callList.size < limit) {
                    val id = it.getString(it.getColumnIndex(CallLog.Calls._ID)) ?: ""
                    val number = it.getString(it.getColumnIndex(CallLog.Calls.NUMBER)) ?: "Unknown"
                    val name = it.getString(it.getColumnIndex(CallLog.Calls.CACHED_NAME)) ?: number
                    val typeInt = it.getInt(it.getColumnIndex(CallLog.Calls.TYPE))
                    val duration = it.getLong(it.getColumnIndex(CallLog.Calls.DURATION))
                    val timestamp = it.getLong(it.getColumnIndex(CallLog.Calls.DATE))

                    val typeStr = when (typeInt) {
                        CallLog.Calls.INCOMING_TYPE -> "INCOMING"
                        CallLog.Calls.OUTGOING_TYPE -> "OUTGOING"
                        CallLog.Calls.MISSED_TYPE -> "MISSED"
                        CallLog.Calls.REJECTED_TYPE -> "REJECTED"
                        else -> "CALL"
                    }

                    callList.add(
                        CallLogItem(
                            id = id,
                            number = number,
                            name = name,
                            type = typeStr,
                            durationSeconds = duration,
                            timestamp = timestamp
                        )
                    )
                }
            }
        } catch (e: SecurityException) {
            Log.w("CallLogTracker", "READ_CALL_LOG permission not granted yet: ${e.message}")
        } catch (e: Exception) {
            Log.e("CallLogTracker", "Error reading call logs", e)
        }

        return callList
    }
}
