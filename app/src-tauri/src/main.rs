// Release builds on Windows are GUI programs: no console window behind the app.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

fn main() { crossterm2_lib::run() }
