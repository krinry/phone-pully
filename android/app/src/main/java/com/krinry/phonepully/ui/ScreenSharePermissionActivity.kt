package com.krinry.phonepully.ui

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjectionManager
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import com.krinry.phonepully.services.ScreenCaptureService

/** Single-purpose consent prompt required by Android for MediaProjection capture. */
class ScreenSharePermissionActivity : ComponentActivity() {

    private var requestedFps = 30
    private var requestedMaxWidth = 720

    private val captureLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val data = result.data
        if (result.resultCode == Activity.RESULT_OK && data != null) {
            ScreenCaptureService.start(this, result.resultCode, data, requestedFps, requestedMaxWidth)
        } else {
            Toast.makeText(this, "Screen share cancelled.", Toast.LENGTH_SHORT).show()
            ScreenCaptureService.notifyState("ERROR", null, null, "Screen capture permission denied on phone")
        }
        finish()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestedFps = intent.getIntExtra(ScreenCaptureService.EXTRA_FPS, 30).coerceIn(10, 30)
        requestedMaxWidth = intent.getIntExtra(ScreenCaptureService.EXTRA_MAX_WIDTH, 720).coerceIn(360, 1080)

        val projectionManager = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        captureLauncher.launch(projectionManager.createScreenCaptureIntent())
    }

    companion object {
        fun createIntent(context: Context, fps: Int = 30, maxWidth: Int = 720): Intent {
            return Intent(context, ScreenSharePermissionActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                putExtra(ScreenCaptureService.EXTRA_FPS, fps)
                putExtra(ScreenCaptureService.EXTRA_MAX_WIDTH, maxWidth)
            }
        }
    }
}
