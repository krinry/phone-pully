package com.krinry.phonepully.managers

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.provider.Telephony
import android.util.Log
import com.krinry.phonepully.data.models.MessageItem

class SmsTracker(private val context: Context) {

    @SuppressLint("Range")
    fun fetchRecentSms(limit: Int = 1000): List<MessageItem> {
        val messages = mutableListOf<MessageItem>()

        try {
            val uri = Uri.parse("content://sms")
            val cursor = context.contentResolver.query(
                uri,
                arrayOf(
                    Telephony.Sms._ID,
                    Telephony.Sms.ADDRESS,
                    Telephony.Sms.BODY,
                    Telephony.Sms.DATE,
                    Telephony.Sms.TYPE
                ),
                null,
                null,
                "${Telephony.Sms.DATE} DESC"
            )

            cursor?.use {
                while (it.moveToNext() && messages.size < limit) {
                    val id = it.getString(it.getColumnIndex(Telephony.Sms._ID)) ?: ""
                    val address = it.getString(it.getColumnIndex(Telephony.Sms.ADDRESS)) ?: "Unknown"
                    val body = it.getString(it.getColumnIndex(Telephony.Sms.BODY)) ?: ""
                    val timestamp = it.getLong(it.getColumnIndex(Telephony.Sms.DATE))
                    val type = it.getInt(it.getColumnIndex(Telephony.Sms.TYPE))

                    val displaySender = if (type == 2) "Me ➔ $address" else address
                    val appLabel = if (type == 2) "SMS (Sent)" else "SMS"

                    messages.add(
                        MessageItem(
                            id = "SMS_$id",
                            sender = displaySender,
                            app = appLabel,
                            text = body,
                            timestamp = timestamp
                        )
                    )
                }
            }
        } catch (e: SecurityException) {
            Log.w("SmsTracker", "READ_SMS permission not granted yet: ${e.message}")
        } catch (e: Exception) {
            Log.e("SmsTracker", "Error reading SMS", e)
        }

        return messages
    }
}
