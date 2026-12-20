package com.ethersloth.crossterm2

import android.content.Intent
import android.net.IpPrefix
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import java.io.BufferedReader
import java.io.File
import java.io.FileDescriptor
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.util.ArrayDeque

/**
 * Runs the bundled OpenVPN (libopenvpn.so, built with TARGET_ANDROID) and
 * answers its management requests: OpenVPN asks for the tun device's
 * addresses, routes and DNS servers (NEED-OK IFCONFIG, ROUTE, DNSSERVER...),
 * then for the device itself (OPENTUN), which this service creates with
 * VpnService.Builder and passes back over the Unix socket. PROTECTFD hands
 * over OpenVPN's own server socket, which protect() keeps off the VPN.
 * See OpenVPN's doc/android.txt.
 */
class CtVpnService : VpnService() {
  companion object {
    const val ACTION_START = "com.ethersloth.crossterm2.VPN_START"
    const val ACTION_STOP = "com.ethersloth.crossterm2.VPN_STOP"

    @Volatile var state = "idle"
    @Volatile var detail = ""
    @Volatile var profile = ""
    @Volatile var localIp = ""
    private val logLines = ArrayDeque<String>()

    fun log(line: String) {
      synchronized(logLines) {
        logLines.addLast(line)
        while (logLines.size > 300) logLines.removeFirst()
      }
    }

    fun logSnapshot(): List<String> = synchronized(logLines) { logLines.toList() }

    fun clearLog() = synchronized(logLines) { logLines.clear() }
  }

  private var process: Process? = null
  private var socket: LocalSocket? = null
  private var worker: Thread? = null
  private var user: String? = null
  private var pass: String? = null
  private var keyPass: String? = null

  // What OpenVPN asked for, applied on OPENTUN.
  private val addresses = mutableListOf<Pair<String, Int>>()
  private val routes = mutableListOf<Pair<String, Int>>()
  private val excluded = mutableListOf<Pair<String, Int>>()
  private val dns = mutableListOf<String>()
  private var domain: String? = null
  private var mtu = 1500

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_START -> {
        stopVpn("Restarting")
        val config = intent.getStringExtra("config") ?: return START_NOT_STICKY
        profile = intent.getStringExtra("name") ?: "VPN"
        user = intent.getStringExtra("user")
        pass = intent.getStringExtra("pass")
        keyPass = intent.getStringExtra("keyPass")
        startVpn(config)
      }
      ACTION_STOP -> {
        stopVpn("Disconnected")
        stopSelf()
      }
    }
    return START_NOT_STICKY
  }

  override fun onRevoke() {
    // Another VPN took over, or the user turned this one off in Settings.
    stopVpn("Turned off by Android")
    stopSelf()
  }

  override fun onDestroy() {
    stopVpn(if (state == "error") detail else "Disconnected")
    super.onDestroy()
  }

  private fun setState(s: String, d: String) {
    state = s
    detail = d
  }

  private fun startVpn(config: String) {
    clearLog()
    localIp = ""
    setState("connecting", "Starting OpenVPN")
    val sock = File(cacheDir, "ovpn-mgmt")
    sock.delete()
    val exe = File(applicationInfo.nativeLibraryDir, "libopenvpn.so").absolutePath
    val cmd = listOf(
      exe, "--config", config,
      "--management", sock.absolutePath, "unix",
      "--management-query-passwords", "--management-hold",
      "--script-security", "0", "--verb", "3",
    )
    val t = Thread {
      try {
        val p = ProcessBuilder(cmd).directory(filesDir).redirectErrorStream(true).start()
        process = p
        Thread {
          try {
            BufferedReader(InputStreamReader(p.inputStream)).forEachLine { log(it) }
          } catch (_: Exception) {}
        }.start()
        // The socket appears once OpenVPN has read its configuration.
        var s: LocalSocket? = null
        for (i in 0 until 50) {
          if (!p.isAlive) break
          try {
            val c = LocalSocket()
            c.connect(LocalSocketAddress(sock.absolutePath, LocalSocketAddress.Namespace.FILESYSTEM))
            s = c
            break
          } catch (_: Exception) {
            Thread.sleep(100)
          }
        }
        if (s == null) {
          val code = if (p.isAlive) null else p.exitValue()
          setState("error", if (code != null) "OpenVPN stopped (exit $code): see the log" else "Could not reach OpenVPN")
          p.destroy()
          return@Thread
        }
        socket = s
        manage(s)
        if (state != "error") setState("idle", "Disconnected")
      } catch (e: Exception) {
        // Keep an earlier, clearer error (OpenVPN exiting resets the socket).
        if (state != "idle" && state != "error") setState("error", e.message ?: e.toString())
      } finally {
        process?.destroy()
        process = null
        try { socket?.close() } catch (_: Exception) {}
        socket = null
      }
    }
    worker = t
    t.start()
  }

  private fun stopVpn(why: String) {
    val s = socket
    if (s != null) {
      try {
        s.outputStream.write("signal SIGTERM\n".toByteArray())
        s.outputStream.flush()
      } catch (_: Exception) {}
    }
    val p = process
    if (p != null) {
      try {
        if (!p.waitFor(3, java.util.concurrent.TimeUnit.SECONDS)) p.destroy()
      } catch (_: Exception) { p.destroy() }
    }
    try { socket?.close() } catch (_: Exception) {}
    worker?.join(2000)
    worker = null
    if (state != "error" || why == "Restarting") setState("idle", why)
    localIp = ""
  }

  private fun quote(s: String) = "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

  private fun send(out: OutputStream, line: String, fd: FileDescriptor? = null) {
    val s = socket ?: return
    if (fd != null) s.setFileDescriptorsForSend(arrayOf(fd))
    out.write((line + "\n").toByteArray())
    out.flush()
    if (fd != null) s.setFileDescriptorsForSend(null)
  }

  /** OpenVPN's stand-in for the normal network's gateway on Android (route.c). */
  private val ANDROID_GW = "127.100.103.119"

  /** The address with its host bits cleared: VpnService.Builder rejects anything else. */
  private fun networkOf(ip: String, len: Int): String {
    val b = InetAddress.getByName(ip).address
    for (i in b.indices) {
      val keep = (len - i * 8).coerceIn(0, 8)
      b[i] = (b[i].toInt() and (0xff shl (8 - keep)) and 0xff).toByte()
    }
    return InetAddress.getByAddress(b).hostAddress ?: ip
  }

  private fun prefixOf(mask: String): Int =
    InetAddress.getByName(mask).address.fold(0) { n, b -> n + Integer.bitCount(b.toInt() and 0xff) }

  private fun manage(s: LocalSocket) {
    val input = BufferedReader(InputStreamReader(s.inputStream))
    val out = s.outputStream
    send(out, "state on")
    while (true) {
      val line = input.readLine() ?: break
      when {
        line.startsWith(">HOLD:") -> send(out, "hold release")
        line.startsWith(">STATE:") -> onState(line.removePrefix(">STATE:"))
        line.startsWith(">PASSWORD:Verification Failed") -> {
          setState("error", "The VPN server refused the user name or password")
          send(out, "signal SIGTERM")
        }
        line.startsWith(">PASSWORD:Need 'Auth'") -> {
          if (user == null || pass == null) {
            setState("error", "This VPN needs a user name and password")
            send(out, "signal SIGTERM")
          } else {
            send(out, "username \"Auth\" " + quote(user!!))
            send(out, "password \"Auth\" " + quote(pass!!))
          }
        }
        line.startsWith(">PASSWORD:Need 'Private Key'") -> {
          if (keyPass == null) {
            setState("error", "The private key needs its passphrase")
            send(out, "signal SIGTERM")
          } else {
            send(out, "password \"Private Key\" " + quote(keyPass!!))
          }
        }
        line.startsWith(">NEED-OK:") -> needOk(out, s, line)
        line.startsWith(">FATAL:") -> setState("error", line.removePrefix(">FATAL:"))
        line.startsWith(">INFO:") || line.startsWith("SUCCESS:") || line.startsWith(">LOG:") -> {}
        line.startsWith("ERROR:") -> log("management: $line")
      }
    }
  }

  private fun onState(rest: String) {
    // time,STATE,detail,local ip,remote ip,...
    val f = rest.split(",")
    val name = f.getOrNull(1) ?: return
    when (name) {
      "CONNECTED" -> {
        localIp = f.getOrNull(3) ?: ""
        setState("connected", "Connected" + (f.getOrNull(4)?.let { if (it.isNotEmpty()) " to $it" else "" } ?: ""))
      }
      "RECONNECTING" -> setState("connecting", "Reconnecting (${f.getOrNull(2) ?: ""})")
      "EXITING" -> if (state != "error") setState("idle", "Disconnected")
      else -> if (state != "error") setState("connecting", name.lowercase().replace('_', ' ').replaceFirstChar { it.uppercase() })
    }
  }

  private fun needOk(out: OutputStream, s: LocalSocket, line: String) {
    // >NEED-OK:Need 'NAME' confirmation MSG:args
    val name = line.substringAfter("Need '").substringBefore("'")
    val msg = line.substringAfter("MSG:", "")
    val a = msg.split(" ").filter { it.isNotEmpty() }
    try {
      when (name) {
        "PROTECTFD" -> {
          for (fd in s.ancillaryFileDescriptors ?: emptyArray()) {
            val pfd = ParcelFileDescriptor.dup(fd)
            protect(pfd.fd)
            pfd.close()
          }
        }
        "IFCONFIG" -> {
          // local, netmask (subnet) or remote end (net30/p2p), MTU, topology
          mtu = a.getOrNull(2)?.toIntOrNull() ?: 1500
          val prefix = if (a.getOrNull(3) == "subnet") prefixOf(a[1]) else 32
          addresses.add(a[0] to prefix)
        }
        "IFCONFIG6" -> {
          val (ip, len) = a[0].split("/")
          addresses.add(ip to len.toInt())
        }
        "ROUTE" -> {
          // network netmask gateway [dev iface]. OpenVPN adds "dev android-gw" to
          // every route; only the pseudo gateway 127.100.103.119 (127.'d'.'g'.'w')
          // marks a route that bypasses the VPN (net_gateway).
          val len = prefixOf(a[1])
          val r = networkOf(a[0], len) to len
          if (a.getOrNull(2) == ANDROID_GW) excluded.add(r) else routes.add(r)
        }
        "ROUTE6" -> {
          val (ip, len) = a[0].split("/")
          routes.add(networkOf(ip, len.toInt()) to len.toInt())
        }
        "DNSSERVER", "DNS6SERVER" -> dns.add(a[0])
        "DNSDOMAIN" -> domain = a.getOrNull(0)
        "PERSIST_TUN_ACTION" -> {
          send(out, "needok '$name' OPEN_BEFORE_CLOSE")
          return
        }
        "OPENTUN" -> {
          val pfd = establish()
          if (pfd == null) {
            setState("error", "Android did not allow the VPN (permission withdrawn?)")
            send(out, "needok '$name' cancel")
            return
          }
          send(out, "needok '$name' ok", pfd.fileDescriptor)
          pfd.close()
          resetTunConfig()
          return
        }
      }
      send(out, "needok '$name' ok")
    } catch (e: Exception) {
      log("CrossTerm: could not apply $name ($msg): ${e.message}")
      send(out, "needok '$name' cancel")
    }
  }

  private fun resetTunConfig() {
    addresses.clear(); routes.clear(); excluded.clear(); dns.clear(); domain = null
  }

  private fun establish(): ParcelFileDescriptor? {
    log("CrossTerm: routes via VPN: " + routes.joinToString { "${it.first}/${it.second}" }.ifEmpty { "none" })
    if (excluded.isNotEmpty()) log("CrossTerm: routes around VPN: " + excluded.joinToString { "${it.first}/${it.second}" })
    val b = Builder().setSession("CrossTerm: $profile").setMtu(mtu)
    for ((ip, len) in addresses) b.addAddress(ip, len)
    for ((ip, len) in routes) {
      try { b.addRoute(ip, len) } catch (e: Exception) { log("CrossTerm: route $ip/$len skipped: ${e.message}") }
    }
    if (Build.VERSION.SDK_INT >= 33) {
      for ((ip, len) in excluded) {
        try { b.excludeRoute(IpPrefix(InetAddress.getByName(ip), len)) } catch (e: Exception) { log("CrossTerm: exclusion $ip/$len skipped: ${e.message}") }
      }
    }
    for (d in dns) {
      try { b.addDnsServer(d) } catch (e: Exception) { log("CrossTerm: DNS $d skipped: ${e.message}") }
    }
    domain?.let { b.addSearchDomain(it) }
    return b.establish()
  }
}
