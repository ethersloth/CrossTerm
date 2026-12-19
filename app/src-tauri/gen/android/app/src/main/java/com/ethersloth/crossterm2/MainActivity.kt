package com.ethersloth.crossterm2

import android.os.Bundle
import android.view.View
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // Back with nothing left to close (no dialog, already on Hosts) would
    // finish the activity, and the app process with it, dropping every SSH
    // session. Send the app to the background instead, like Home. Added
    // first, so Tauri's own back handlers (the page's listener) run before it.
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        moveTaskToBack(true)
      }
    })
    // Edge-to-edge windows are not resized for the on-screen keyboard: keep
    // the page clear of the system bars and the keyboard, so the terminal's
    // key row and the tab bar stay visible while typing.
    val root = findViewById<View>(android.R.id.content)
    // The strips behind the status and navigation bars: dark, with light icons,
    // like every CrossTerm theme's frame.
    root.setBackgroundColor(0xFF0A0A12.toInt())
    WindowCompat.getInsetsController(window, window.decorView).apply {
      isAppearanceLightStatusBars = false
      isAppearanceLightNavigationBars = false
    }
    ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      v.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
      WindowInsetsCompat.CONSUMED
    }
  }
}
