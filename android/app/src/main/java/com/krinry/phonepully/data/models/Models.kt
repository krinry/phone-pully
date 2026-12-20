package com.krinry.phonepully.data.models

import androidx.annotation.Keep

@Keep
data class DeviceMetadata(
    val childName: String = "",
    val model: String = "",
    val androidVersion: Int = 0,
    val fcmToken: String = "",
    val enrolledAt: Long = 0L,
    val autoEnrolled: Boolean = true
)

@Keep
data class DeviceStatus(
    val isOnline: Boolean = false,
    val lastSeen: Long = 0L,
    val batteryLevel: Int = 0,
    val isCharging: Boolean = false,
    val network: String = "WIFI",
    val currentApp: String = "",
    val screenTimeTodayMinutes: Int = 0
)

@Keep
data class DeviceLocation(
    val latitude: Double = 0.0,
    val longitude: Double = 0.0,
    val accuracy: Float = 0.0f,
    val timestamp: Long = 0L,
    val speed: Float = 0.0f
)

@Keep
data class AppRule(
    val name: String = "",
    val packageName: String = "",
    val category: String = "Other",
    val blocked: Boolean = false,
    val dailyLimitMinutes: Int = 0,
    val usedTodayMinutes: Int = 0
)

@Keep
data class DevicePolicies(
    val deviceLocked: Boolean = false,
    val lockMessage: String = "Padhai ka time ho gaya hai! Phone lock hai.",
    val cameraDisabled: Boolean = false,
    val safeSearchEnforced: Boolean = true,
    val appRules: Map<String, AppRule> = emptyMap()
)

@Keep
data class CommandItem(
    val action: String = "",
    val payload: Map<String, Any> = emptyMap(),
    val timestamp: Long = 0L,
    val status: String = "PENDING"
)

@Keep
data class CallLogItem(
    val id: String = "",
    val number: String = "",
    val name: String = "Unknown",
    val type: String = "INCOMING", // INCOMING, OUTGOING, MISSED
    val durationSeconds: Long = 0L,
    val timestamp: Long = 0L
)

@Keep
data class MessageItem(
    val id: String = "",
    val sender: String = "",
    val app: String = "SMS", // WhatsApp, SMS, Instagram, Telegram
    val text: String = "",
    val timestamp: Long = 0L
)

@Keep
data class MediaItem(
    val id: String = "",
    val title: String = "",
    val type: String = "IMAGE", // IMAGE, VIDEO
    val size: String = "",
    val timestamp: Long = 0L,
    val path: String = "",
    val mimeType: String = "",
    val contentUri: String = "",
    val thumbnail: String = "" // Base64 data URL for instant web gallery rendering
)

@Keep
data class MediaDownloadItem(
    val id: String = "",
    val name: String = "",
    val type: String = "IMAGE",
    val data: String = "", // Base64 data URL
    val mimeType: String = "image/jpeg",
    val sizeBytes: Long = 0L,
    val timestamp: Long = 0L
)

@Keep
data class ContactItem(
    val id: String = "",
    val name: String = "",
    val number: String = "",
    val photoUri: String = "",
    val isStarred: Boolean = false
)

@Keep
data class SimCardItem(
    val subId: Int = -1,
    val slotIndex: Int = 0,
    val displayName: String = "SIM",
    val carrierName: String = "Unknown Carrier",
    val number: String = "",
    val countryIso: String = ""
)

@Keep
data class ScreenStreamFrame(
    val frame: String = "",
    val timestamp: Long = 0L,
    val width: Int = 0,
    val height: Int = 0,
    val isStreaming: Boolean = false,
    val errorMessage: String = ""
)
