package com.krinry.phonepully.ui

import android.app.AlertDialog
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.annotation.OptIn
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.common.InputImage
import com.krinry.phonepully.data.CloudflareCredentials
import com.krinry.phonepully.data.remote.CloudflareApi
import com.krinry.phonepully.services.CommandSyncService
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.concurrent.Executors

class QrScannerActivity : ComponentActivity() {

    private var isScanComplete = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            QrScannerScreen(
                onImageAnalyzed = { imageProxy -> processQrImage(imageProxy) },
                onCancel = { finish() }
            )
        }
    }

    @OptIn(ExperimentalGetImage::class)
    private fun processQrImage(imageProxy: ImageProxy) {
        if (isScanComplete) {
            imageProxy.close()
            return
        }
        val mediaImage = imageProxy.image
        if (mediaImage != null) {
            val image = InputImage.fromMediaImage(mediaImage, imageProxy.imageInfo.rotationDegrees)
            val scanner = BarcodeScanning.getClient()
            scanner.process(image)
                .addOnSuccessListener { barcodes ->
                    for (barcode in barcodes) {
                        val rawValue = barcode.rawValue ?: continue
                        try {
                            val json = JSONObject(rawValue)
                            val cfUrl = json.optString("url")
                            val cfCode = json.optString("code")
                            if (cfUrl.isNotBlank() && Regex("^[A-Za-z0-9_-]{43}$").matches(cfCode)) {
                                val normalizedOrigin = try { CloudflareCredentials.validateOrigin(cfUrl) } catch (_: Exception) { null }
                                if (normalizedOrigin != null) {
                                    isScanComplete = true
                                    confirmCloudflarePairing(normalizedOrigin, cfCode)
                                    break
                                }
                            }
                        } catch (e: Exception) {
                            Log.e("QrScanner", "Invalid QR JSON payload", e)
                        }
                    }
                }
                .addOnCompleteListener { imageProxy.close() }
        } else {
            imageProxy.close()
        }
    }

    private fun confirmCloudflarePairing(origin: String, code: String) {
        runOnUiThread {
            AlertDialog.Builder(this)
                .setTitle("Pair with dashboard?")
                .setMessage("Connect this device to:\n\n$origin\n\nOnly continue if you trust this parent dashboard.")
                .setCancelable(false)
                .setNegativeButton("Cancel") { _, _ -> isScanComplete = false }
                .setPositiveButton("Pair device") { _, _ -> claimCloudflarePairing(origin, code) }
                .show()
        }
    }

    private fun claimCloudflarePairing(origin: String, code: String) {
        val api = CloudflareApi(CloudflareCredentials(this))
        lifecycleScope.launch {
            try {
                val appVersion = try { packageManager.getPackageInfo(packageName, 0).versionName ?: "1.0.0" } catch (_: Exception) { "1.0.0" }
                api.claimPairing(origin, code, appVersion)
                val syncIntent = Intent(this@QrScannerActivity, CommandSyncService::class.java)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(syncIntent) else startService(syncIntent)
                Toast.makeText(this@QrScannerActivity, "Device paired successfully!", Toast.LENGTH_LONG).show()
                finish()
            } catch (e: Exception) {
                Log.e("QrScanner", "Cloudflare pairing failed", e)
                Toast.makeText(this@QrScannerActivity, "Pairing failed: ${e.message}", Toast.LENGTH_LONG).show()
                isScanComplete = false
            }
        }
    }
}

@Composable
fun QrScannerScreen(onImageAnalyzed: (ImageProxy) -> Unit, onCancel: () -> Unit) {
    Surface(modifier = Modifier.fillMaxSize(), color = Color(0xFF090D16)) {
        Box(modifier = Modifier.fillMaxSize()) {
            AndroidView(
                factory = { ctx ->
                    val previewView = PreviewView(ctx)
                    val cameraProviderFuture = ProcessCameraProvider.getInstance(ctx)
                    val cameraExecutor = Executors.newSingleThreadExecutor()
                    cameraProviderFuture.addListener({
                        val cameraProvider = cameraProviderFuture.get()
                        val preview = Preview.Builder().build().also { it.setSurfaceProvider(previewView.surfaceProvider) }
                        val imageAnalysis = ImageAnalysis.Builder()
                            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                            .build()
                            .also { it.setAnalyzer(cameraExecutor) { img -> onImageAnalyzed(img) } }
                        try {
                            cameraProvider.unbindAll()
                            cameraProvider.bindToLifecycle(ctx as ComponentActivity, CameraSelector.DEFAULT_BACK_CAMERA, preview, imageAnalysis)
                        } catch (e: Exception) {
                            Log.e("QrScannerScreen", "Camera binding failed", e)
                        }
                    }, ContextCompat.getMainExecutor(ctx))
                    previewView
                },
                modifier = Modifier.fillMaxSize()
            )
            Column(
                modifier = Modifier.fillMaxSize().padding(32.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.SpaceBetween
            ) {
                Card(colors = CardDefaults.cardColors(containerColor = Color(0xAA0F172A)), shape = RoundedCornerShape(16.dp)) {
                    Text(
                        text = "Point camera at Parent Web Dashboard QR code",
                        color = Color.White,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp)
                    )
                }
                Button(onClick = onCancel, colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF334155)), shape = RoundedCornerShape(14.dp)) {
                    Text("Cancel Scan", color = Color.White)
                }
            }
        }
    }
}
