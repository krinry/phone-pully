package com.krinry.phonepully.services

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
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
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.Camera1Enumerator
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraVideoCapturer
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
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import org.webrtc.audio.JavaAudioDeviceModule
import java.util.concurrent.atomic.AtomicBoolean

/** Foreground service publishing live WebRTC Microphone (Opus) or Camera (front/back)
 * tracks to Cloudflare Realtime SFU, sharing the exact same low-latency bootstrap path. */
class LiveMediaService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val starting = AtomicBoolean(false)
    private val stopping = AtomicBoolean(false)

    private var eglBase: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var audioDeviceModule: JavaAudioDeviceModule? = null
    private var surfaceTextureHelper: SurfaceTextureHelper? = null
    private var cameraCapturer: CameraVideoCapturer? = null
    private var videoSource: VideoSource? = null
    private var videoTrack: VideoTrack? = null
    private var audioSource: AudioSource? = null
    private var audioTrack: AudioTrack? = null
    private var peerConnection: PeerConnection? = null
    private var api: CloudflareApi? = null
    private var sessionId: String? = null
    private var currentKind: String = KIND_MIC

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
                val kind = intent.getStringExtra(EXTRA_KIND)?.uppercase() ?: KIND_MIC
                currentKind = if (kind in setOf(KIND_MIC, KIND_CAM_FRONT, KIND_CAM_BACK)) kind else KIND_MIC
                startMediaForeground(currentKind)
                scope.launch { startWebRtc(currentKind) }
            }
        }
        return START_NOT_STICKY
    }

    private fun startMediaForeground(kind: String) {
        val notification = buildNotification(kind)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val fgsType = if (kind == KIND_MIC) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
            startForeground(NOTIFICATION_ID, notification, fgsType)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private suspend fun startWebRtc(kind: String) {
        if (isStreaming && activeKind == kind && activeSessionId != null) {
            val track = if (kind == KIND_MIC) TRACK_MIC else TRACK_CAMERA
            ScreenCaptureService.notifyState("READY", activeSessionId, track, null)
            return
        }
        if (!starting.compareAndSet(false, true)) return
        isStarting = true
        stopping.set(false)

        val cloudflareApi = api ?: run {
            starting.set(false)
            isStarting = false
            return
        }
        val trackName = if (kind == KIND_MIC) TRACK_MIC else TRACK_CAMERA

        try {
            val bootstrapDeferred = scope.async { cloudflareApi.bootstrapRtc() }
            val initDeferred = scope.async {
                val egl = EglBase.create()
                PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(applicationContext)
                        .setEnableInternalTracer(false)
                        .createInitializationOptions()
                )
                val adm = JavaAudioDeviceModule.builder(applicationContext)
                    .setUseHardwareAcousticEchoCanceler(true)
                    .setUseHardwareNoiseSuppressor(true)
                    .createAudioDeviceModule()
                val pcf = PeerConnectionFactory.builder()
                    .setAudioDeviceModule(adm)
                    .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
                    .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
                    .createPeerConnectionFactory()
                Triple(egl, adm, pcf)
            }

            val bootstrapJson = bootstrapDeferred.await()
            val iceServers = parseIceServers(bootstrapJson.optJSONArray("iceServers"))
            val newSessionId = bootstrapJson.getString("session_id")
            sessionId = newSessionId
            activeSessionId = newSessionId
            activeKind = kind

            val (egl, adm, pcf) = initDeferred.await()
            eglBase = egl
            audioDeviceModule = adm
            factory = pcf

            val rtcConfig = PeerConnection.RTCConfiguration(iceServers).apply {
                sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
                bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
                continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
            }
            val firstCandidate = CompletableDeferred<Unit>()
            val pc = pcf.createPeerConnection(rtcConfig, object : PeerConnection.Observer {
                override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {
                    if (state == PeerConnection.IceGatheringState.COMPLETE) firstCandidate.complete(Unit)
                }
                override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
                    if (state == PeerConnection.IceConnectionState.FAILED || state == PeerConnection.IceConnectionState.CLOSED) {
                        if (!stopping.get()) stopStreamAndSelf()
                    }
                }
                override fun onIceCandidate(candidate: IceCandidate?) {
                    if (candidate != null) firstCandidate.complete(Unit)
                }
                override fun onSignalingChange(p0: PeerConnection.SignalingState?) {}
                override fun onIceConnectionReceivingChange(p0: Boolean) {}
                override fun onIceCandidatesRemoved(p0: Array<out IceCandidate>?) {}
                override fun onAddStream(p0: MediaStream?) {}
                override fun onRemoveStream(p0: MediaStream?) {}
                override fun onDataChannel(p0: DataChannel?) {}
                override fun onRenegotiationNeeded() {}
                override fun onAddTrack(p0: RtpReceiver?, p1: Array<out MediaStream>?) {}
            }) ?: throw IllegalStateException("Failed to create PeerConnection")
            peerConnection = pc

            // Always publish audio for MIC (and camera mode keeps mic live too).
            val audioConstraints = MediaConstraints()
            val aSrc = pcf.createAudioSource(audioConstraints)
            audioSource = aSrc
            val aTrack = pcf.createAudioTrack("live-mic", aSrc).apply { setEnabled(true) }
            audioTrack = aTrack

            val primaryTransceiver: RtpTransceiver = if (kind == KIND_MIC) {
                pc.addTransceiver(
                    aTrack,
                    RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, listOf("live-media"))
                )
            } else {
                val capturer = createCameraCapturer(kind == KIND_CAM_FRONT)
                    ?: throw IllegalStateException("Requested camera unavailable")
                cameraCapturer = capturer
                val helper = SurfaceTextureHelper.create("PhonePullyCamCapture", egl.eglBaseContext)
                surfaceTextureHelper = helper
                val vSrc = pcf.createVideoSource(capturer.isScreencast)
                videoSource = vSrc
                capturer.initialize(helper, applicationContext, vSrc.capturerObserver)
                capturer.startCapture(640, 480, 24)
                val vTrack = pcf.createVideoTrack("live-cam", vSrc).apply { setEnabled(true) }
                videoTrack = vTrack
                val vTx = pc.addTransceiver(
                    vTrack,
                    RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, listOf("live-media"))
                )
                try {
                    val params = vTx.sender.parameters
                    params.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE
                    for (enc in params.encodings) {
                        enc.maxBitrateBps = 1_500_000
                        enc.minBitrateBps = 300_000
                        enc.maxFramerate = 24
                    }
                    vTx.sender.parameters = params
                } catch (_: Exception) {}
                vTx
            }

            val offerConstraints = MediaConstraints().apply {
                mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveVideo", "false"))
                mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveAudio", "false"))
            }
            val offer = createOffer(pc, offerConstraints)
            setLocalDescription(pc, offer)
            withTimeoutOrNull(180L) { firstCandidate.await() }

            val localSdp = pc.localDescription?.description ?: offer.description
            val mid = primaryTransceiver.mid?.takeIf { it.isNotBlank() } ?: "0"
            val publishRes = cloudflareApi.publishRtcTrack(newSessionId, trackName, mid, localSdp)
            val answerSdp = publishRes.getJSONObject("sessionDescription").getString("sdp")
            setRemoteDescription(pc, SessionDescription(SessionDescription.Type.ANSWER, answerSdp))

            isStreaming = true
            isStarting = false
            starting.set(false)
            ScreenCaptureService.notifyState("READY", newSessionId, trackName, null)
            Log.i(TAG, "Live media stream published (kind=$kind, session=$newSessionId, track=$trackName)")
        } catch (e: Exception) {
            Log.e(TAG, "Failed starting live media stream ($kind)", e)
            isStarting = false
            starting.set(false)
            ScreenCaptureService.notifyState("ERROR", sessionId, null, e.message?.take(180) ?: "Live media failed")
            stopStreamAndSelf()
        }
    }

    private fun createCameraCapturer(wantFront: Boolean): CameraVideoCapturer? {
        val enumerator = if (Camera2Enumerator.isSupported(applicationContext)) {
            Camera2Enumerator(applicationContext)
        } else {
            Camera1Enumerator(true)
        }
        val names = enumerator.deviceNames
        val preferred = names.firstOrNull { if (wantFront) enumerator.isFrontFacing(it) else enumerator.isBackFacing(it) }
            ?: names.firstOrNull()
            ?: return null
        return enumerator.createCapturer(preferred, null)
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
            val b = PeerConnection.IceServer.builder(urls)
            item.optString("username").takeIf { it.isNotBlank() }?.let { b.setUsername(it) }
            item.optString("credential").takeIf { it.isNotBlank() }?.let { b.setPassword(it) }
            list.add(b.createIceServer())
        }
        return list.ifEmpty {
            listOf(PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer())
        }
    }

    private suspend fun createOffer(pc: PeerConnection, constraints: MediaConstraints): SessionDescription {
        val d = CompletableDeferred<SessionDescription>()
        pc.createOffer(object : SdpObserver {
            override fun onCreateSuccess(desc: SessionDescription) { d.complete(desc) }
            override fun onCreateFailure(err: String?) { d.completeExceptionally(IllegalStateException(err ?: "createOffer failed")) }
            override fun onSetSuccess() {}
            override fun onSetFailure(err: String?) {}
        }, constraints)
        return d.await()
    }

    private suspend fun setLocalDescription(pc: PeerConnection, desc: SessionDescription) {
        val d = CompletableDeferred<Unit>()
        pc.setLocalDescription(object : SdpObserver {
            override fun onSetSuccess() { d.complete(Unit) }
            override fun onSetFailure(err: String?) { d.completeExceptionally(IllegalStateException(err ?: "setLocalDescription failed")) }
            override fun onCreateSuccess(p0: SessionDescription?) {}
            override fun onCreateFailure(p0: String?) {}
        }, desc)
        d.await()
    }

    private suspend fun setRemoteDescription(pc: PeerConnection, desc: SessionDescription) {
        val d = CompletableDeferred<Unit>()
        pc.setRemoteDescription(object : SdpObserver {
            override fun onSetSuccess() { d.complete(Unit) }
            override fun onSetFailure(err: String?) { d.completeExceptionally(IllegalStateException(err ?: "setRemoteDescription failed")) }
            override fun onCreateSuccess(p0: SessionDescription?) {}
            override fun onCreateFailure(p0: String?) {}
        }, desc)
        d.await()
    }

    private fun stopStreamAndSelf() {
        if (!stopping.compareAndSet(false, true)) return
        val closing = sessionId
        val track = if (activeKind == KIND_MIC) TRACK_MIC else TRACK_CAMERA
        sessionId = null
        activeSessionId = null
        activeKind = null
        isStreaming = false
        isStarting = false
        starting.set(false)

        if (closing != null) ScreenCaptureService.notifyState("STOPPED", closing, track, null)

        try { cameraCapturer?.stopCapture() } catch (_: Exception) {}
        try { cameraCapturer?.dispose() } catch (_: Exception) {}
        cameraCapturer = null
        try { peerConnection?.close() } catch (_: Exception) {}
        try { peerConnection?.dispose() } catch (_: Exception) {}
        peerConnection = null
        try { videoTrack?.dispose() } catch (_: Exception) {}
        videoTrack = null
        try { videoSource?.dispose() } catch (_: Exception) {}
        videoSource = null
        try { audioTrack?.dispose() } catch (_: Exception) {}
        audioTrack = null
        try { audioSource?.dispose() } catch (_: Exception) {}
        audioSource = null
        try { surfaceTextureHelper?.dispose() } catch (_: Exception) {}
        surfaceTextureHelper = null
        try { factory?.dispose() } catch (_: Exception) {}
        factory = null
        try { audioDeviceModule?.release() } catch (_: Exception) {}
        audioDeviceModule = null
        try { eglBase?.release() } catch (_: Exception) {}
        eglBase = null

        val apiRef = api
        if (closing != null && apiRef != null) {
            CoroutineScope(Dispatchers.IO).launch {
                try { apiRef.closeRtcSession(closing) } catch (_: Exception) {}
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
                CHANNEL_ID, "Phone Pully Live Media", NotificationManager.IMPORTANCE_LOW
            )
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
    }

    private fun buildNotification(kind: String): Notification {
        val openIntent = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val stopIntent = PendingIntent.getService(
            this, 1, Intent(this, LiveMediaService::class.java).apply { action = ACTION_STOP }, PendingIntent.FLAG_IMMUTABLE
        )
        val title = when (kind) {
            KIND_MIC -> "Microphone stream active"
            KIND_CAM_FRONT -> "Front camera stream active"
            else -> "Back camera stream active"
        }
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText("Streaming to parent dashboard.")
            .setSmallIcon(R.drawable.ic_shield)
            .setContentIntent(openIntent)
            .addAction(0, "Stop", stopIntent)
            .setOngoing(true)
            .build()
    }

    companion object {
        private const val TAG = "LiveMediaService"
        private const val NOTIFICATION_ID = 2006
        private const val CHANNEL_ID = "phone_pully_live_media"
        const val KIND_MIC = "MIC"
        const val KIND_CAM_FRONT = "CAM_FRONT"
        const val KIND_CAM_BACK = "CAM_BACK"
        const val TRACK_MIC = "mic"
        const val TRACK_CAMERA = "camera"
        const val ACTION_START = "com.krinry.phonepully.action.START_LIVE_MEDIA"
        const val ACTION_STOP = "com.krinry.phonepully.action.STOP_LIVE_MEDIA"
        const val EXTRA_KIND = "kind"

        @Volatile var isStreaming: Boolean = false; private set
        @Volatile var isStarting: Boolean = false; private set
        @Volatile var activeSessionId: String? = null; private set
        @Volatile var activeKind: String? = null; private set

        fun start(context: Context, kind: String) {
            val intent = Intent(context, LiveMediaService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_KIND, kind)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent)
            else context.startService(intent)
        }

        fun stop(context: Context) {
            try {
                context.startService(Intent(context, LiveMediaService::class.java).apply { action = ACTION_STOP })
            } catch (_: Exception) {
                context.stopService(Intent(context, LiveMediaService::class.java))
            }
        }
    }
}
