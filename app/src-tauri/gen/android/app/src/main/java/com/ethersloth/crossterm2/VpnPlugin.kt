package com.ethersloth.crossterm2

import android.app.Activity
import android.content.Intent
import android.net.VpnService
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class VpnStartArgs {
  lateinit var config: String
  lateinit var name: String
  var user: String? = null
  var pass: String? = null
  var keyPass: String? = null
}

/** CrossTerm's built-in VPN, driven from Rust (vpn.rs) through Tauri's mobile plugin bridge. */
@TauriPlugin
class VpnPlugin(private val activity: Activity) : Plugin(activity) {
  /** Asks for Android's VPN consent once; resolves { ok }. */
  @Command
  fun prepare(invoke: Invoke) {
    val intent = VpnService.prepare(activity)
    if (intent == null) {
      invoke.resolve(JSObject().put("ok", true))
    } else {
      startActivityForResult(invoke, intent, "prepared")
    }
  }

  @ActivityCallback
  fun prepared(invoke: Invoke, result: ActivityResult) {
    invoke.resolve(JSObject().put("ok", result.resultCode == Activity.RESULT_OK))
  }

  @Command
  fun start(invoke: Invoke) {
    val a = invoke.parseArgs(VpnStartArgs::class.java)
    if (VpnService.prepare(activity) != null) {
      invoke.reject("Android has not allowed CrossTerm to create a VPN yet")
      return
    }
    CtVpnService.state = "connecting"
    CtVpnService.detail = "Starting"
    val i = Intent(activity, CtVpnService::class.java).setAction(CtVpnService.ACTION_START)
      .putExtra("config", a.config).putExtra("name", a.name)
      .putExtra("user", a.user).putExtra("pass", a.pass).putExtra("keyPass", a.keyPass)
    activity.startService(i)
    invoke.resolve()
  }

  @Command
  fun stop(invoke: Invoke) {
    activity.startService(Intent(activity, CtVpnService::class.java).setAction(CtVpnService.ACTION_STOP))
    invoke.resolve()
  }

  @Command
  fun status(invoke: Invoke) {
    val log = JSArray()
    for (l in CtVpnService.logSnapshot().takeLast(200)) log.put(l)
    invoke.resolve(
      JSObject()
        .put("state", CtVpnService.state)
        .put("detail", CtVpnService.detail)
        .put("profile", CtVpnService.profile)
        .put("ip", CtVpnService.localIp)
        .put("log", log)
    )
  }
}
