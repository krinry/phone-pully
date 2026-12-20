package com.krinry.phonepully.services

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Log
import androidx.core.app.NotificationCompat
import com.krinry.phonepully.R
import com.krinry.phonepully.data.CloudflareSyncStore
import com.krinry.phonepully.ui.MainActivity
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/** Real local DNS VPN proxy forwarding UDP/53 queries to Cloudflare Family (1.1.1.3)
 * and returning immediate NXDOMAIN for parent-blocked domains. */
class DnsVpnService : VpnService(), Runnable {

    private var vpnInterface: ParcelFileDescriptor? = null
    private var vpnThread: Thread? = null
    private val running = AtomicBoolean(false)
    private val workers = Executors.newFixedThreadPool(4)
    private val writeLock = Any()

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopVpn()
            stopSelf()
            return START_NOT_STICKY
        }
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        if (running.compareAndSet(false, true)) {
            vpnThread = Thread(this, "PhonePullyDnsVpnThread").apply { start() }
        }
        return START_STICKY
    }

    override fun run() {
        try {
            val builder = Builder()
                .setSession("Phone Pully Safe DNS")
                .setMtu(1500)
                .addAddress("10.0.0.2", 32)
                .addDnsServer("1.1.1.3")
                .addDnsServer("1.0.0.3")
                .addRoute("1.1.1.3", 32)
                .addRoute("1.0.0.3", 32)
                .addDisallowedApplication(packageName)

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                builder.setMetered(false)
            }

            vpnInterface = builder.establish() ?: run {
                Log.w(TAG, "VPN establish returned null (consent missing?).")
                running.set(false)
                return
            }
            Log.i(TAG, "Safe DNS VPN active -> forwarding UDP/53 to 1.1.1.3 with domain blocking.")

            val fd = vpnInterface!!.fileDescriptor
            val input = FileInputStream(fd)
            val output = FileOutputStream(fd)
            val store = CloudflareSyncStore.getInstance(this)
            val packet = ByteArray(4096)

            while (running.get()) {
                val len = input.read(packet)
                if (len < 28) continue
                val version = (packet[0].toInt() ushr 4) and 0x0F
                if (version != 4) continue
                val ihl = (packet[0].toInt() and 0x0F) * 4
                if (len < ihl + 8) continue
                val proto = packet[9].toInt() and 0xFF
                if (proto != 17) continue // UDP only

                val dstPort = ((packet[ihl + 2].toInt() and 0xFF) shl 8) or (packet[ihl + 3].toInt() and 0xFF)
                if (dstPort != 53) continue

                val copy = packet.copyOf(len)
                val dnsOffset = ihl + 8
                val udpLen = ((copy[ihl + 4].toInt() and 0xFF) shl 8) or (copy[ihl + 5].toInt() and 0xFF)
                val dnsLen = (udpLen - 8).coerceAtMost(len - dnsOffset)
                if (dnsLen < 12) continue

                val domain = parseDnsQname(copy, dnsOffset, dnsOffset + dnsLen)
                if (domain != null && store.isDomainBlocked(domain)) {
                    val nxPayload = buildNxDomainPayload(copy, dnsOffset, dnsLen)
                    val reply = buildIpv4UdpReply(copy, ihl, nxPayload)
                    synchronized(writeLock) {
                        output.write(reply)
                        output.flush()
                    }
                    Log.i(TAG, "Blocked DNS query: $domain")
                    continue
                }

                workers.execute {
                    forwardDnsQuery(copy, ihl, dnsOffset, dnsLen, output)
                }
            }
        } catch (e: Exception) {
            if (running.get()) Log.e(TAG, "VPN loop error", e)
        } finally {
            running.set(false)
        }
    }

    private fun forwardDnsQuery(orig: ByteArray, ihl: Int, dnsOffset: Int, dnsLen: Int, output: FileOutputStream) {
        val dnsPayload = orig.copyOfRange(dnsOffset, dnsOffset + dnsLen)
        val upstreams = arrayOf("1.1.1.3", "1.0.0.3")
        for (upstream in upstreams) {
            var socket: DatagramSocket? = null
            try {
                socket = DatagramSocket()
                if (!protect(socket)) {
                    socket.close()
                    continue
                }
                socket.soTimeout = 2500
                val addr = InetAddress.getByName(upstream)
                socket.send(DatagramPacket(dnsPayload, dnsPayload.size, addr, 53))
                val respBuf = ByteArray(1500)
                val respPkt = DatagramPacket(respBuf, respBuf.size)
                socket.receive(respPkt)
                val respDns = respBuf.copyOf(respPkt.length)
                val replyPacket = buildIpv4UdpReply(orig, ihl, respDns)
                synchronized(writeLock) {
                    output.write(replyPacket)
                    output.flush()
                }
                return
            } catch (_: Exception) {
                // try secondary upstream
            } finally {
                try { socket?.close() } catch (_: Exception) {}
            }
        }
    }

    private fun parseDnsQname(pkt: ByteArray, offset: Int, end: Int): String? {
        var pos = offset + 12
        if (pos >= end) return null
        val labels = ArrayList<String>()
        while (pos < end) {
            val length = pkt[pos].toInt() and 0xFF
            if (length == 0) break
            if ((length and 0xC0) != 0) return null
            pos += 1
            if (pos + length > end) return null
            labels.add(String(pkt, pos, length, Charsets.US_ASCII))
            pos += length
        }
        return if (labels.isEmpty()) null else labels.joinToString(".").lowercase()
    }

    private fun buildNxDomainPayload(pkt: ByteArray, offset: Int, dnsLen: Int): ByteArray {
        val resp = pkt.copyOfRange(offset, offset + dnsLen)
        if (resp.size >= 12) {
            resp[2] = (0x81).toByte() // QR=1, RD=1
            resp[3] = (0x83).toByte() // RA=1, RCODE=3 (NXDOMAIN)
            resp[6] = 0; resp[7] = 0   // ANCOUNT = 0
            resp[8] = 0; resp[9] = 0   // NSCOUNT = 0
            resp[10] = 0; resp[11] = 0 // ARCOUNT = 0
        }
        return resp
    }

    private fun buildIpv4UdpReply(orig: ByteArray, ihl: Int, dnsPayload: ByteArray): ByteArray {
        val ipHeaderLen = 20
        val udpLen = 8 + dnsPayload.size
        val totalLen = ipHeaderLen + udpLen
        val out = ByteArray(totalLen)

        // IPv4 Header
        out[0] = 0x45.toByte()
        out[1] = 0
        out[2] = ((totalLen ushr 8) and 0xFF).toByte()
        out[3] = (totalLen and 0xFF).toByte()
        out[4] = orig[4]; out[5] = orig[5]
        out[6] = 0x40.toByte(); out[7] = 0
        out[8] = 64.toByte() // TTL
        out[9] = 17.toByte() // UDP
        // Swap src and dst IPs
        System.arraycopy(orig, 16, out, 12, 4)
        System.arraycopy(orig, 12, out, 16, 4)
        // IPv4 header checksum
        var sum = 0
        for (i in 0 until 20 step 2) {
            if (i == 10) continue
            sum += ((out[i].toInt() and 0xFF) shl 8) or (out[i + 1].toInt() and 0xFF)
        }
        while ((sum ushr 16) != 0) sum = (sum and 0xFFFF) + (sum ushr 16)
        val csum = sum.inv() and 0xFFFF
        out[10] = ((csum ushr 8) and 0xFF).toByte()
        out[11] = (csum and 0xFF).toByte()

        // UDP Header (swap ports, checksum 0 optional for IPv4 UDP)
        out[20] = orig[ihl + 2]; out[21] = orig[ihl + 3]
        out[22] = orig[ihl]; out[23] = orig[ihl + 1]
        out[24] = ((udpLen ushr 8) and 0xFF).toByte()
        out[25] = (udpLen and 0xFF).toByte()
        out[26] = 0; out[27] = 0

        System.arraycopy(dnsPayload, 0, out, 28, dnsPayload.size)
        return out
    }

    private fun stopVpn() {
        running.set(false)
        vpnThread?.interrupt()
        try { vpnInterface?.close() } catch (_: Exception) {}
        vpnInterface = null
    }

    override fun onDestroy() {
        stopVpn()
        workers.shutdownNow()
        super.onDestroy()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "DNS SafeSearch Guardian",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Enforces adult domain filters and blocked websites"
            }
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
    }

    private fun buildNotification(): Notification {
        val pendingIntent = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("SafeSearch & DNS Guardian Active")
            .setContentText("Cloudflare Family Filter (1.1.1.3) active.")
            .setSmallIcon(R.drawable.ic_shield)
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .build()
    }

    companion object {
        private const val TAG = "DnsVpnService"
        private const val NOTIFICATION_ID = 2001
        private const val CHANNEL_ID = "phone_pully_dns_vpn"
        const val ACTION_STOP = "com.krinry.phonepully.action.STOP_DNS_VPN"
    }
}
