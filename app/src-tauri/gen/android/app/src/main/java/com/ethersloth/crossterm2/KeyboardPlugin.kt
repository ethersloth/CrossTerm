package com.ethersloth.crossterm2

import android.app.Activity
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class KeyboardArgs {
  var hardware: Boolean = false
}

/**
 * "Hardware keyboard" mode: the window stops talking to the on-screen
 * keyboard (FLAG_ALT_FOCUSABLE_IM), so Android never opens it, while key
 * presses from a Bluetooth keyboard or scrcpy still reach the WebView.
 */
@TauriPlugin
class KeyboardPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun set(invoke: Invoke) {
    val args = invoke.parseArgs(KeyboardArgs::class.java)
    activity.runOnUiThread {
      val w = activity.window
      val imm = activity.getSystemService(InputMethodManager::class.java)
      if (args.hardware) {
        imm?.hideSoftInputFromWindow(w.decorView.windowToken, 0)
        w.addFlags(WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM)
      } else {
        w.clearFlags(WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM)
      }
      invoke.resolve()
    }
  }
}
