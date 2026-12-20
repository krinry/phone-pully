package com.krinry.phonepully.services

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjection
import android.os.Build
import android.os.IBinder
import android.util.DisplayMetrics
import android.util.Log
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import com.krinry.phonepully.R
import com.krinry.phonepully.data.CloudflareCredentials
import com.krinry.phonepully.data.remote.CloudflareApi
import com.krinry.phonepully.ui.MainActivity
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpParameters
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.ScreenCapturerAndroid
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoCapturer
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import java.util.concurrent.atomic.AtomicBoolean

/** Foreground service (mediaProjection) publishing a 30 fps WebRTC screen track
 * to Cloudflare Realtime SFU. Touches and swipes arrive separately over the
 * DeviceHubDO WebSocket for ultra-low-latency remote control. */
class ScreenCaptureService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val stopping = AtomicBoolean(false)
    private val starting = AtomicBoolean(false)

    private var eglBase: EglBase? = null
    private var peerConnectionFactory: PeerConnectionFactory? = null
    private var surfaceTextureHelper: SurfaceTextureHelper? = null
    private var videoCapturer: VideoCapturer? = null
    private var videoSource: VideoSource? = null
    private var videoTrack: VideoTrack? = null
    private var peerConnection: PeerConnection? = null
    private var api: CloudflareApi? = null
    private var sessionId: String? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        api = CloudflareApi(CloudflareCredentials(this))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopStreamAndSelf()
                return START_NOT_STICKY
            }
            ACTION_START -> {
                val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
                val resultData: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(EXTRA_RESULT_DATA)
                }
                val fps = intent.getIntExtra(EXTRA_FPS, 30).coerceIn(10, 30)
                val maxWidth = intent.getIntExtra(EXTRA_MAX_WIDTH, 720).coerceIn(360, 1080)

                if (resultCode != Activity.RESULT_OK || resultData == null) {
                    notifyState("ERROR", null, null, "Screen capture permission was not granted")
                    stopSelf()
                    return START_NOT_STICKY
                }

                // Android 14+ requires starting foreground with mediaProjection type before capturing.
                startMediaProjectionForeground()
                scope.launch { startWebRtcStream(resultCode, resultData, fps, maxWidth) }
            }
        }
        return START_NOT_STICKY
    }

    private fun startMediaProjectionForeground() {
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private suspend fun startWebRtcStream(resultCode: Int, resultData: Intent, fps: Int, maxWidth: Int) {
        if (isStreaming) {
            val existing = activeSessionId
            if (existing != null) notifyState("READY", existing, TRACK_NAME, null)
            return
        }
        if (!starting.compareAndSet(false, true)) {
            Log.i(TAG, "WebRTC start already in progress; ignoring duplicate intent")
            return
        }
        isStarting = true
        stopping.set(false)
        val cloudflareApi = api ?: run {
            starting.set(false)
            isStarting = false
            return
        }

        try {
            if (resultCode != Activity.RESULT_OK) throw IllegalStateException("MediaProjection result not OK")

            // 1. Run network RTC bootstrap (TURN + SFU session in 1 request) in parallel with WebRTC EGL/factory init.
            val bootstrapDeferred = scope.async { cloudflareApi.bootstrapRtc() }
            val factoryDeferred = scope.async {
                val egl = EglBase.create()
                PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(applicationContext)
                        .setEnableInternalTracer(false)
                        .createInitializationOptions()
                )
                val factory = PeerConnectionFactory.builder()
                    .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
                    .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
                    .createPeerConnectionFactory()
                egl to factory
            }

            val bootstrapJson = bootstrapDeferred.await()
            val iceServers = parseIceServers(bootstrapJson.optJSONArray("iceServers"))
            val newSessionId = bootstrapJson.getString("session_id")
            sessionId = newSessionId
            activeSessionId = newSessionId

            val (egl, factory) = factoryDeferred.await()
            eglBase = egl
            peerConnectionFactory = factory

            // 3. Create ScreenCapturerAndroid with full display aspect ratio targeting 30 fps.
            val (encWidth, encHeight) = computeCaptureSize(maxWidth)
            val capturer = ScreenCapturerAndroid(
                resultData,
                object : MediaProjection.Callback() {
                    override fun onStop() {
                        Log.i(TAG, "MediaProjection stopped by system/user")
                        stopStreamAndSelf()
                    }
                }
            )
            videoCapturer = capturer
            val helper = SurfaceTextureHelper.create("PhonePullyScreenCapture", egl.eglBaseContext)
            surfaceTextureHelper = helper
            val source = factory.createVideoSource(capturer.isScreencast)
            videoSource = source
            capturer.initialize(helper, applicationContext, source.capturerObserver)
            capturer.startCapture(encWidth, encHeight, fps)
            Log.i(TAG, "Screen capture started: ${encWidth}x${encHeight} @ ${fps}fps")

            val track = factory.createVideoTrack("screen-video", source)
            track.setEnabled(true)
            videoTrack = track

            // 4. Create PeerConnection & send-only video transceiver tuned for smooth 30 fps.
            val rtcConfig = PeerConnection.RTCConfiguration(iceServers).apply {
                sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
                bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
                continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
            }
            val firstCandidate = CompletableDeferred<Unit>()
            val pc = factory.createPeerConnection(rtcConfig, object : PeerConnection.Observer {
                override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {
                    if (state == PeerConnection.IceGatheringState.COMPLETE) firstCandidate.complete(Unit)
                }
                override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
                    Log.i(TAG, "ICE state: $state")
                    if (state == PeerConnection.IceConnectionState.FAILED || state == PeerConnection.IceConnectionState.CLOSED) {
                        if (!stopping.get()) stopStreamAndSelf()
                    }
                }
                override fun onSignalingChange(state: PeerConnection.SignalingState?) {}
                override fun onIceConnectionReceivingChange(receiving: Boolean) {}
                override fun onIceCandidate(candidate: IceCandidate?) {
                    // Cloudflare SFU is ICE-lite; stop waiting as soon as we have our first candidate.
                    if (candidate != null) firstCandidate.complete(Unit)
                }
                override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
                override fun onAddStream(stream: MediaStream?) {}
                override fun onRemoveStream(stream: MediaStream?) {}
                override fun onDataChannel(channel: DataChannel?) {}
                override fun onRenegotiationNeeded() {}
                override fun onAddTrack(receiver: RtpReceiver?, streams: Array<out MediaStream>?) {}
            }) ?: throw IllegalStateException("Failed to create PeerConnection")
            peerConnection = pc

            val transceiver = pc.addTransceiver(
                track,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, listOf("screen-stream"))
            )
            // Tune bitrate & prioritize smooth framerate for responsive remote viewing.
            try {
                val params = transceiver.sender.parameters
                params.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE
                for (encoding in params.encodings) {
                    encoding.maxBitrateBps = 2_000_000
                    encoding.minBitrateBps = 500_000
                    encoding.maxFramerate = fps
                }
                transceiver.sender.parameters = params
            } catch (e: Exception) {
                Log.w(TAG, "Could not apply sender RTP params: ${e.message}")
            }

            // 5. Create local SDP offer and publish track immediately (ICE-lite SFU needs minimal gathering wait).
            val offerConstraints = MediaConstraints().apply {
                mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveVideo", "false"))
                mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveAudio", "false"))
            }
            val offer = createOffer(pc, offerConstraints)
            setLocalDescription(pc, offer)
            withTimeoutOrNull(180L) { firstCandidate.await() }

            val localSdp = pc.localDescription?.description ?: offer.description
            val mid = transceiver.mid?.takeIf { it.isNotBlank() } ?: "0"
            val publishRes = cloudflareApi.publishRtcTrack(newSessionId, TRACK_NAME, mid, localSdp)
            val answerSdp = publishRes.getJSONObject("sessionDescription").getString("sdp")
            setRemoteDescription(pc, SessionDescription(SessionDescription.Type.ANSWER, answerSdp))

            isStreaming = true
            isStarting = false
            starting.set(false)
            notifyState("READY", newSessionId, TRACK_NAME, null)
            Log.i(TAG, "WebRTC screen stream published (session=$newSessionId, track=$TRACK_NAME, mid=$mid)")
        } catch (e: Exception) {
            Log.e(TAG, "Failed starting WebRTC screen stream", e)
            isStarting = false
            starting.set(false)
            val failedId = sessionId
            notifyState("ERROR", failedId, null, e.message?.take(180) ?: "WebRTC stream failed")
            stopStreamAndSelf()
        }
    }

    private fun computeCaptureSize(maxWidth: Int): Pair<Int, Int> {
        val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        val rawW: Int
        val rawH: Int
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val bounds = wm.currentWindowMetrics.bounds
            rawW = bounds.width()
            rawH = bounds.height()
        } else {
            val dm = DisplayMetrics()
            @Suppress("DEPRECATION")
            wm.defaultDisplay.getRealMetrics(dm)
            rawW = dm.widthPixels
            rawH = dm.heightPixels
        }
        if (rawW <= 0 || rawH <= 0) return 720 to 1280
        val scale = if (rawW > maxWidth) maxWidth.toFloat() / rawW.toFloat() else 1f
        // Align to multiples of 16 for hardware H.264/VP8 encoder compatibility.
        val w = ((rawW * scale).toInt() / 16 * 16).coerceAtLeast(320)
        val h = ((rawH * scale).toInt() / 16 * 16).coerceAtLeast(320)
        return w to h
    }

    private fun parseIceServers(array: JSONArray?): List<PeerConnection.IceServer> {
        if (array == null || array.length() == 0) {
            return listOf(PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer())
        }
        val list = mutableListOf<PeerConnection.IceServer>()
        for (i in 0 until array.length()) {
            val item = array.optJSONObject(i) ?: continue
            val urls = when (val raw = item.opt("urls")) {
                is String -> listOf(raw)
                is JSONArray -> (0 until raw.length()).mapNotNull { raw.optString(it).takeIf(String::isNotBlank) }
                else -> emptyList()
            }
            if (urls.isEmpty()) continue
            val builder = PeerConnection.IceServer.builder(urls)
            item.optString("username").takeIf { it.isNotBlank() }?.let { builder.setUsername(it) }
            item.optString("credential").takeIf { it.isNotBlank() }?.let { builder.setPassword(it) }
            list.add(builder.createIceServer())
        }
        return list.ifEmpty {
            listOf(PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer())
        }
    }

    private suspend fun createOffer(pc: PeerConnection, constraints: MediaConstraints): SessionDescription {
        val deferred = CompletableDeferred<SessionDescription>()
        pc.createOffer(object : SdpObserver {
            override fun onCreateSuccess(desc: SessionDescription) { deferred.complete(desc) }
            override fun onCreateFailure(err: String?) { deferred.completeExceptionally(IllegalStateException(err ?: "createOffer failed")) }
            override fun onSetSuccess() {}
            override fun onSetFailure(err: String?) {}
        }, constraints)
        return deferred.await()
    }

    private suspend fun setLocalDescription(pc: PeerConnection, desc: SessionDescription) {
        val deferred = CompletableDeferred<Unit>()
        pc.setLocalDescription(object : SdpObserver {
            override fun onSetSuccess() { deferred.complete(Unit) }
            override fun onSetFailure(err: String?) { deferred.completeExceptionally(IllegalStateException(err ?: "setLocalDescription failed")) }
            override fun onCreateSuccess(p0: SessionDescription?) {}
            override fun onCreateFailure(p0: String?) {}
        }, desc)
        deferred.await()
    }

    private suspend fun setRemoteDescription(pc: PeerConnection, desc: SessionDescription) {
        val deferred = CompletableDeferred<Unit>()
        pc.setRemoteDescription(object : SdpObserver {
            override fun onSetSuccess() { deferred.complete(Unit) }
            override fun onSetFailure(err: String?) { deferred.completeExceptionally(IllegalStateException(err ?: "setRemoteDescription failed")) }
            override fun onCreateSuccess(p0: SessionDescription?) {}
            override fun onCreateFailure(p0: String?) {}
        }, desc)
        deferred.await()
    }

    private fun stopStreamAndSelf() {
        if (!stopping.compareAndSet(false, true)) return
        val closingSessionId = sessionId
        sessionId = null
        activeSessionId = null
        isStreaming = false
        isStarting = false
        starting.set(false)

        if (closingSessionId != null) {
            notifyState("STOPPED", closingSessionId, TRACK_NAME, null)
        }

        try { videoCapturer?.stopCapture() } catch (_: Exception) {}
        try { videoCapturer?.dispose() } catch (_: Exception) {}
        videoCapturer = null

        try { peerConnection?.close() } catch (_: Exception) {}
        try { peerConnection?.dispose() } catch (_: Exception) {}
        peerConnection = null

        try { videoTrack?.dispose() } catch (_: Exception) {}
        videoTrack = null

        try { videoSource?.dispose() } catch (_: Exception) {}
        videoSource = null

        try { surfaceTextureHelper?.dispose() } catch (_: Exception) {}
        surfaceTextureHelper = null

        try { peerConnectionFactory?.dispose() } catch (_: Exception) {}
        peerConnectionFactory = null

        try { eglBase?.release() } catch (_: Exception) {}
        eglBase = null

        val apiRef = api
        if (closingSessionId != null && apiRef != null) {
            CoroutineScope(Dispatchers.IO).launch {
                try { apiRef.closeRtcSession(closingSessionId) } catch (_: Exception) {}
            }
        }

        try { stopForeground(STOP_FOREGROUND_REMOVE) } catch (_: Exception) {}
        stopSelf()
    }

    override fun onDestroy() {
        stopStreamAndSelf()
        scope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Phone Pully Live Screen Share",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Active while sharing screen live with parent dashboard"
            }
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
    }

    private fun buildNotification(): Notification {
        val openIntent = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE
        )
        val stopIntent = PendingIntent.getService(
            this, 1,
            Intent(this, ScreenCaptureService::class.java).apply { action = ACTION_STOP },
            PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Phone Pully Live Screen Active")
            .setContentText("Streaming screen to parent dashboard (30 fps WebRTC).")
            .setSmallIcon(R.drawable.ic_shield)
            .setContentIntent(openIntent)
            .addAction(0, "Stop", stopIntent)
            .setOngoing(true)
            .build()
    }

    companion object {
        private const val TAG = "ScreenCaptureService"
        private const val NOTIFICATION_ID = 2005
        private const val CHANNEL_ID = "phone_pully_screen_share"
        const val TRACK_NAME = "screen"
        const val ACTION_START = "com.krinry.phonepully.action.START_SCREEN_SHARE"
        const val ACTION_STOP = "com.krinry.phonepully.action.STOP_SCREEN_SHARE"
        const val EXTRA_RESULT_CODE = "result_code"
        const val EXTRA_RESULT_DATA = "result_data"
        const val EXTRA_FPS = "fps"
        const val EXTRA_MAX_WIDTH = "max_width"

        @Volatile
        var isStreaming: Boolean = false
            private set

        @Volatile
        var isStarting: Boolean = false
            private set

        @Volatile
        var activeSessionId: String? = null
            private set

        @Volatile
        var onStateListener: ((state: String, sessionId: String?, trackName: String?, error: String?) -> Unit)? = null

        fun notifyState(state: String, sessionId: String?, trackName: String?, error: String?) {
            onStateListener?.invoke(state, sessionId, trackName, error)
        }

        fun start(context: Context, resultCode: Int, data: Intent, fps: Int = 30, maxWidth: Int = 720) {
            val intent = Intent(context, ScreenCaptureService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_RESULT_CODE, resultCode)
                putExtra(EXTRA_RESULT_DATA, data)
                putExtra(EXTRA_FPS, fps)
                putExtra(EXTRA_MAX_WIDTH, maxWidth)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, ScreenCaptureService::class.java).apply { action = ACTION_STOP }
            try {
                context.startService(intent)
            } catch (_: Exception) {
                context.stopService(Intent(context, ScreenCaptureService::class.java))
            }
        }
    }
}
