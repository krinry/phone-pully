package com.krinry.phonepully.ui

import android.Manifest
import android.app.AppOpsManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.provider.Settings
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.krinry.phonepully.data.CloudflareCredentials
import com.krinry.phonepully.data.EncryptedPrefs
import com.krinry.phonepully.managers.PolicyManager
import com.krinry.phonepully.services.CommandSyncService
import com.krinry.phonepully.services.DnsVpnService
import com.krinry.phonepully.services.ScreenCaptureService

class MainActivity : ComponentActivity() {

    private lateinit var prefs: EncryptedPrefs
    private lateinit var policyManager: PolicyManager
    private lateinit var cfCredentials: CloudflareCredentials
    private var cfIdentityState by mutableStateOf<CloudflareCredentials.DeviceIdentity?>(null)
    private var isScreenStreamingState by mutableStateOf(false)

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            startActivity(Intent(this, QrScannerActivity::class.java))
        } else {
            Toast.makeText(this, "Camera permission is required to scan the pairing QR code.", Toast.LENGTH_SHORT).show()
        }
    }

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { permissions ->
        val anyGranted = permissions.entries.any { it.value }
        if (anyGranted) {
            Toast.makeText(this, "Telemetry Permissions Updated! Syncing...", Toast.LENGTH_SHORT).show()
            CommandSyncService.triggerImmediateSync(this)
        }
    }

    override fun onResume() {
        super.onResume()
        cfIdentityState = cfCredentials.get()
        isScreenStreamingState = ScreenCaptureService.isStreaming
        policyManager.autoGrantAllPermissions()
        if (cfIdentityState != null) {
            CommandSyncService.triggerImmediateSync(this)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = EncryptedPrefs(this)
        policyManager = PolicyManager(this)
        cfCredentials = CloudflareCredentials(this)
        cfIdentityState = cfCredentials.get()

        policyManager.autoGrantAllPermissions()
        requestTelemetryPermissions()

        setContent {
            val identity = cfIdentityState
            AgentHomeScreen(
                deviceId = identity?.deviceId ?: prefs.deviceId,
                childName = prefs.childName,
                serverOrigin = identity?.origin,
                isPaired = identity != null,
                isDeviceOwner = policyManager.isDeviceOwner(),
                hasTelemetryPermissions = hasCoreTelemetryPermissions(),
                hasUsageStats = hasUsageStatsPermission(),
                hasNotificationListener = isNotificationServiceEnabled(),
                hasAccessibility = com.krinry.phonepully.services.NexusAccessibilityService.instance != null,
                hasVpnConsent = VpnService.prepare(this) == null,
                isBatteryUnrestricted = isIgnoringBatteryOptimizations(),
                isScreenStreaming = isScreenStreamingState,
                onScanQr = { openQrScanner() },
                onSyncNow = { CommandSyncService.triggerImmediateSync(this) },
                onRequestTelemetryPermissions = { requestTelemetryPermissions() },
                onOpenAccessibility = {
                    startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                },
                onOpenNotificationAccess = {
                    startActivity(Intent("android.settings.ACTION_NOTIFICATION_LISTENER_SETTINGS"))
                },
                onOpenUsageAccess = {
                    startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
                },
                onStartVpn = {
                    startVpnService()
                },
                onRequestBatteryUnrestricted = {
                    requestBatteryUnrestricted()
                },
                onToggleScreenShare = {
                    if (ScreenCaptureService.isStreaming) {
                        ScreenCaptureService.stop(this)
                        isScreenStreamingState = false
                    } else if (cfIdentityState != null) {
                        startActivity(ScreenSharePermissionActivity.createIntent(this, fps = 30, maxWidth = 720))
                    } else {
                        Toast.makeText(this, "Pair the device first before starting live screen share.", Toast.LENGTH_SHORT).show()
                    }
                }
            )
        }
    }

    private fun openQrScanner() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            startActivity(Intent(this, QrScannerActivity::class.java))
        } else {
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    private fun requestTelemetryPermissions() {
        val permissions = mutableListOf(
            Manifest.permission.READ_CALL_LOG,
            Manifest.permission.READ_SMS,
            Manifest.permission.RECEIVE_SMS,
            Manifest.permission.SEND_SMS,
            Manifest.permission.READ_CONTACTS,
            Manifest.permission.READ_PHONE_STATE,
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION
        )

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            permissions.add(Manifest.permission.READ_MEDIA_IMAGES)
            permissions.add(Manifest.permission.READ_MEDIA_VIDEO)
            permissions.add(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            permissions.add(Manifest.permission.READ_EXTERNAL_STORAGE)
        }

        val ungranted = permissions.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }

        if (ungranted.isNotEmpty()) {
            permissionLauncher.launch(ungranted.toTypedArray())
        }
    }

    private fun hasCoreTelemetryPermissions(): Boolean {
        val required = mutableListOf(
            Manifest.permission.READ_CALL_LOG,
            Manifest.permission.READ_SMS,
            Manifest.permission.READ_CONTACTS,
            Manifest.permission.ACCESS_FINE_LOCATION,
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            required.add(Manifest.permission.READ_MEDIA_IMAGES)
            required.add(Manifest.permission.READ_MEDIA_VIDEO)
        }
        return required.all { ContextCompat.checkSelfPermission(this, it) == PackageManager.PERMISSION_GRANTED }
    }

    private fun isIgnoringBatteryOptimizations(): Boolean {
        val pm = getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
        return pm.isIgnoringBatteryOptimizations(packageName)
    }

    private fun requestBatteryUnrestricted() {
        try {
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = android.net.Uri.parse("package:$packageName")
            }
            startActivity(intent)
        } catch (_: Exception) {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
    }

    private fun isNotificationServiceEnabled(): Boolean {
        val pkgName = packageName
        val flat = Settings.Secure.getString(contentResolver, "enabled_notification_listeners")
        return flat != null && flat.contains(pkgName)
    }

    private fun hasUsageStatsPermission(): Boolean {
        val appOps = getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            appOps.unsafeCheckOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                packageName
            )
        } else {
            appOps.checkOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                packageName
            )
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }

    private fun startVpnService() {
        val vpnIntent = VpnService.prepare(this)
        if (vpnIntent != null) {
            startActivityForResult(vpnIntent, 100)
        } else {
            val intent = Intent(this, DnsVpnService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent)
            } else {
                startService(intent)
            }
            Toast.makeText(this, "SafeSearch & DNS Filter Started", Toast.LENGTH_SHORT).show()
        }
    }
}

@Composable
fun AgentHomeScreen(
    deviceId: String,
    childName: String,
    serverOrigin: String?,
    isPaired: Boolean,
    isDeviceOwner: Boolean,
    hasTelemetryPermissions: Boolean,
    hasUsageStats: Boolean,
    hasNotificationListener: Boolean,
    hasAccessibility: Boolean,
    hasVpnConsent: Boolean,
    isBatteryUnrestricted: Boolean,
    isScreenStreaming: Boolean,
    onScanQr: () -> Unit,
    onSyncNow: () -> Unit,
    onRequestTelemetryPermissions: () -> Unit,
    onOpenAccessibility: () -> Unit,
    onOpenNotificationAccess: () -> Unit,
    onOpenUsageAccess: () -> Unit,
    onStartVpn: () -> Unit,
    onRequestBatteryUnrestricted: () -> Unit,
    onToggleScreenShare: () -> Unit
) {
    Surface(
        modifier = Modifier.fillMaxSize(),
        color = Color(0xFF090D16)
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(20.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            // Header Bar
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column {
                    Text(
                        text = "Phone Pully Agent",
                        color = Color.White,
                        fontSize = 20.sp,
                        fontWeight = FontWeight.Bold
                    )
                    Text(
                        text = if (isPaired) "Paired to Parent Dashboard" else "Waiting for QR Pairing",
                        color = if (isPaired) Color(0xFF34D399) else Color(0xFFFBBF24),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }

                Box(
                    modifier = Modifier
                        .size(12.dp)
                        .background(if (isPaired) Color(0xFF10B981) else Color(0xFFF59E0B), CircleShape)
                )
            }

            // Pairing Status Card
            Card(
                colors = CardDefaults.cardColors(containerColor = Color(0xFF1E293B)),
                shape = RoundedCornerShape(20.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(modifier = Modifier.padding(18.dp)) {
                    Text(
                        text = if (isPaired) "CLOUDFLARE WORKER CONNECTED" else "PAIRING REQUIRED",
                        color = if (isPaired) Color(0xFF34D399) else Color(0xFFFBBF24),
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold
                    )
                    Spacer(modifier = Modifier.height(6.dp))
                    Text(
                        text = "Device ID: $deviceId",
                        color = Color.White,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                    Text(
                        text = "Model: ${Build.MANUFACTURER} ${Build.MODEL} (Android ${Build.VERSION.RELEASE})",
                        color = Color(0xFFCBD5E1),
                        fontSize = 12.sp
                    )
                    if (!serverOrigin.isNullOrBlank()) {
                        Text(
                            text = "Server: $serverOrigin",
                            color = Color(0xFF94A3B8),
                            fontSize = 11.sp
                        )
                    }
                    Spacer(modifier = Modifier.height(12.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Button(
                            onClick = onScanQr,
                            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF0F6E56)),
                            shape = RoundedCornerShape(10.dp)
                        ) {
                            Text(if (isPaired) "Re-pair QR" else "Scan Pairing QR", color = Color.White, fontSize = 12.sp)
                        }
                        if (isPaired) {
                            OutlinedButton(
                                onClick = onSyncNow,
                                shape = RoundedCornerShape(10.dp)
                            ) {
                                Text("Sync Now", color = Color.White, fontSize = 12.sp)
                            }
                        }
                    }
                }
            }

            // Privilege Checklist Card
            Card(
                colors = CardDefaults.cardColors(containerColor = Color(0xFF0F172A)),
                shape = RoundedCornerShape(20.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(modifier = Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(
                        text = "TELEMETRY & PRIVILEGE STATUS",
                        color = Color(0xFF94A3B8),
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold
                    )

                    StatusRow(
                        title = "1. Calls, SMS & Media Access",
                        subtitle = "Syncs calls, SMS and photo/video gallery",
                        isActive = hasTelemetryPermissions,
                        actionLabel = if (!hasTelemetryPermissions) "Grant" else null,
                        onAction = onRequestTelemetryPermissions
                    )

                    StatusRow(
                        title = "2. Notification Guardian",
                        subtitle = "Intercepts WhatsApp & social chats",
                        isActive = hasNotificationListener,
                        actionLabel = if (!hasNotificationListener) "Enable" else null,
                        onAction = onOpenNotificationAccess
                    )

                    StatusRow(
                        title = "3. Accessibility Guardian",
                        subtitle = "Live screen view, tap/scroll & remote control",
                        isActive = hasAccessibility,
                        actionLabel = if (!hasAccessibility) "Enable" else null,
                        onAction = onOpenAccessibility
                    )

                    StatusRow(
                        title = "4. UsageStats Access",
                        subtitle = "Screen time & daily app limits",
                        isActive = hasUsageStats,
                        actionLabel = if (!hasUsageStats) "Enable" else null,
                        onAction = onOpenUsageAccess
                    )

                    StatusRow(
                        title = "5. DNS SafeSearch VPN",
                        subtitle = "Cloudflare Family adult domain filter",
                        isActive = hasVpnConsent,
                        actionLabel = if (!hasVpnConsent) "Enable" else null,
                        onAction = onStartVpn
                    )

                    StatusRow(
                        title = "6. Unrestricted Battery",
                        subtitle = "Keeps live WebSocket online in background",
                        isActive = isBatteryUnrestricted,
                        actionLabel = if (!isBatteryUnrestricted) "Allow" else null,
                        onAction = onRequestBatteryUnrestricted
                    )

                    StatusRow(
                        title = "7. Live WebRTC Screen (30 fps)",
                        subtitle = if (isScreenStreaming) "Streaming to parent dashboard" else "Share live video with remote touch",
                        isActive = isScreenStreaming,
                        actionLabel = if (isScreenStreaming) "Stop" else "Start",
                        onAction = onToggleScreenShare
                    )
                }
            }
        }
    }
}

@Composable
fun StatusRow(
    title: String,
    subtitle: String,
    isActive: Boolean,
    actionLabel: String?,
    onAction: () -> Unit
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(title, color = Color.White, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            Text(subtitle, color = Color(0xFF64748B), fontSize = 11.sp)
        }

        if (actionLabel != null && !isActive) {
            OutlinedButton(
                onClick = onAction,
                shape = RoundedCornerShape(8.dp),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                modifier = Modifier.height(32.dp)
            ) {
                Text(actionLabel, fontSize = 11.sp)
            }
        } else {
            Text(
                text = if (isActive) "✓ Active" else "✗ Inactive",
                color = if (isActive) Color(0xFF10B981) else Color(0xFFEF4444),
                fontSize = 12.sp,
                fontWeight = FontWeight.Bold
            )
        }
    }
}
