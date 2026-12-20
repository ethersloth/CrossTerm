//! Android "hardware keyboard" mode (KeyboardPlugin.kt): keeps the on-screen
//! keyboard away while a Bluetooth keyboard or scrcpy does the typing.

#[tauri::command]
pub async fn ct_hardware_keyboard(app: tauri::AppHandle, on: bool) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        let h = app.try_state::<Handle>().ok_or("keyboard control is not available")?;
        #[derive(serde::Serialize)]
        struct Args {
            hardware: bool,
        }
        return h.0.run_mobile_plugin_async::<()>("set", Args { hardware: on }).await.map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, on);
        Ok(())
    }
}

#[cfg(target_os = "android")]
pub struct Handle(pub tauri::plugin::PluginHandle<tauri::Wry>);

pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("keyboard")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Manager;
                let h = _api.register_android_plugin("com.ethersloth.crossterm2", "KeyboardPlugin")?;
                _app.manage(Handle(h));
            }
            Ok(())
        })
        .build()
}
