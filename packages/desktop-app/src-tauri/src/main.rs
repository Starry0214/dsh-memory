#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, WindowEvent,
};

struct BackendState(Mutex<Option<Child>>);

fn clean_win_path(p: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = p.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    p
}

fn find_local_console_entry(app: &tauri::AppHandle) -> Option<PathBuf> {
    // 1) Packaged Tauri resource path
    if let Ok(res_dir) = app.path().resource_dir() {
        let bundled = res_dir
            .join("runtime")
            .join("packages")
            .join("local-console")
            .join("bin")
            .join("local-console.mjs");
        if bundled.exists() {
            return Some(clean_win_path(bundled));
        }
    }
    // 2) Dev monorepo relative fallback
    if let Ok(cwd) = std::env::current_dir() {
        for cand in [
            cwd.join("packages/local-console/bin/local-console.mjs"),
            cwd.join("../local-console/bin/local-console.mjs"),
            cwd.join("../../local-console/bin/local-console.mjs"),
        ] {
            if cand.exists() {
                return Some(cand);
            }
        }
    }
    None
}

fn spawn_local_console(app: &tauri::AppHandle) -> Option<Child> {
    // Reuse if local-console is already listening on 127.0.0.1:3848
    if TcpStream::connect("127.0.0.1:3848").is_ok() {
        return None;
    }
    let entry = find_local_console_entry(app)?;
    let mut cmd = Command::new("node");
    cmd.arg(&entry).arg("--port").arg("3848");
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.spawn().ok()
}

fn kill_backend(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<BackendState>() {
        if let Ok(mut guard) = state.0.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn main() {
    tauri::Builder::default()
        .manage(BackendState(Mutex::new(None)))
        .setup(|app| {
            let handle = app.handle();
            if let Some(child) = spawn_local_console(handle) {
                if let Some(state) = handle.try_state::<BackendState>() {
                    if let Ok(mut guard) = state.0.lock() {
                        *guard = Some(child);
                    }
                }
            }

            let show_i = MenuItem::with_id(app, "show", "打开控制面板", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "退出 DSH Memory", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("DSH Memory · 本地记忆控制面板")
                .menu(&menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => {
                        kill_backend(app);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                })
                .build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Hide to system tray so background cloud-sync continues running
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running DSH Memory desktop application");
}
