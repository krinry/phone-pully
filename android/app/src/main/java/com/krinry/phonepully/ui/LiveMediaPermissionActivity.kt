package com.krinry.phonepully.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import com.krinry.phonepully.services.LiveMediaService
import com.krinry.phonepully.services.ScreenCaptureService

/** Transparent helper activity requesting RECORD_AUDIO/CAMERA permission if needed before
 * starting LiveMediaService. */
class LiveMediaPermissionActivity : ComponentActivity() {

    private var requestedKind: String = LiveMediaService.KIND_MIC

    private val launcher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        if (results.values.all { it }) {
            LiveMediaService.start(this, requestedKind)
        } else {
            ScreenCaptureService.notifyState("ERROR", null, null, "Camera or microphone permission denied on phone")
        }
        finish()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestedKind = intent.getStringExtra(LiveMediaService.EXTRA_KIND) ?: LiveMediaService.KIND_MIC
        val needed = mutableListOf(Manifest.permission.RECORD_AUDIO)
        if (requestedKind != LiveMediaService.KIND_MIC) needed.add(Manifest.permission.CAMERA)
        val missing = needed.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            LiveMediaService.start(this, requestedKind)
            finish()
        } else {
            launcher.launch(missing.toTypedArray())
        }
    }

    companion object {
        fun createIntent(context: Context, kind: String): Intent =
            Intent(context, LiveMediaPermissionActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                putExtra(LiveMediaService.EXTRA_KIND, kind)
            }
    }
}
