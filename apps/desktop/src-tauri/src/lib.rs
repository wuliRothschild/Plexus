mod daemon;

use daemon::{read_healthy_daemon, resolve_plexus_home, DaemonConnectionInfo, ManagedDaemon};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::Manager;

struct ShutdownState {
    quitting: AtomicBool,
    teardown_started: AtomicBool,
}

impl ShutdownState {
    fn new() -> Self {
        Self {
            quitting: AtomicBool::new(false),
            teardown_started: AtomicBool::new(false),
        }
    }
}

fn restore_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn ensure_daemon(state: tauri::State<'_, ManagedDaemon>) -> Result<DaemonConnectionInfo, String> {
    let home = resolve_plexus_home();
    state.ensure_running(&home, None)
}

#[tauri::command]
fn discover_daemon() -> Result<DaemonConnectionInfo, String> {
    let home = resolve_plexus_home();
    read_healthy_daemon(&home)
        .ok_or_else(|| format!("No healthy Plexus daemon found under {}", home.display()))
}

#[tauri::command]
fn window_minimize(window: tauri::WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_maximize(window: tauri::WebviewWindow) -> Result<bool, String> {
    if window.is_maximized().map_err(|e| e.to_string())? {
        window.unmaximize().map_err(|e| e.to_string())?;
        Ok(false)
    } else {
        window.maximize().map_err(|e| e.to_string())?;
        Ok(true)
    }
}

#[tauri::command]
fn window_is_maximized(window: tauri::WebviewWindow) -> Result<bool, String> {
    window.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_close(window: tauri::WebviewWindow) -> Result<(), String> {
    window.hide().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_start_dragging(window: tauri::WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

const ALLOWED_EXTERNAL_SCHEMES: &[&str] = &[
    "antigravity",
    "dsh",
    "zcode",
    "kimi-code",
    "vscode",
    "cursor",
    "windsurf",
];

fn validate_external_uri(raw: &str) -> Result<String, String> {
    let uri = raw.trim();
    if uri.is_empty() {
        return Err("URI must not be empty".to_string());
    }
    if uri.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("URI contains forbidden whitespace or control characters".to_string());
    }
    let sep = uri
        .find("://")
        .ok_or_else(|| "URI must contain a scheme separator (://)".to_string())?;
    let scheme = uri[..sep].to_ascii_lowercase();
    if !ALLOWED_EXTERNAL_SCHEMES.contains(&scheme.as_str()) {
        return Err(format!("Unsupported external URI scheme: {scheme}"));
    }
    Ok(uri.to_string())
}

#[cfg(target_os = "windows")]
fn shell_open_uri(uri: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show_cmd: i32,
        ) -> isize;
    }

    let op: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
    let target: Vec<u16> = OsStr::new(uri).encode_wide().chain(Some(0)).collect();
    // SW_SHOWNORMAL = 1; Win32 ShellExecuteW returns > 32 on success.
    let code = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if code > 32 {
        Ok(())
    } else {
        Err(format!(
            "Failed to open registered desktop protocol (ShellExecuteW code {code})"
        ))
    }
}

#[cfg(target_os = "macos")]
fn shell_open_uri(uri: &str) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(uri)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to invoke open: {e}"))
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn shell_open_uri(uri: &str) -> Result<(), String> {
    std::process::Command::new("xdg-open")
        .arg(uri)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to invoke xdg-open: {e}"))
}

#[tauri::command]
fn open_external_uri(uri: String) -> Result<(), String> {
    let safe = validate_external_uri(&uri)?;
    shell_open_uri(&safe)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        restore_main_window(app);
    }));

    let app = builder
        .manage(ManagedDaemon::new())
        .manage(ShutdownState::new())
        .setup(|app| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_zoom(1.0);
            }

            let show_item = MenuItem::with_id(app, "show", "显示 Plexus", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 Plexus", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("plexus-tray")
                .tooltip("Plexus")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app_handle, event| match event.id.as_ref() {
                    "show" => restore_main_window(app_handle),
                    "quit" => {
                        let shutdown = app_handle.state::<ShutdownState>();
                        shutdown.quitting.store(true, Ordering::SeqCst);
                        if shutdown.teardown_started.swap(true, Ordering::SeqCst) {
                            return;
                        }
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.hide();
                        }
                        let _ = app_handle.remove_tray_by_id("plexus-tray");

                        let handle = app_handle.clone();
                        std::thread::spawn(move || {
                            let home = resolve_plexus_home();
                            handle.state::<ManagedDaemon>().shutdown_all(&home);
                            handle.exit(0);
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| match event {
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                    | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } => {
                        restore_main_window(tray.app_handle());
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _tray = tray_builder.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let quitting = window
                    .state::<ShutdownState>()
                    .quitting
                    .load(Ordering::SeqCst);
                if !quitting {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            ensure_daemon,
            discover_daemon,
            window_minimize,
            window_toggle_maximize,
            window_is_maximized,
            window_close,
            window_start_dragging,
            open_external_uri
        ])
        .build(tauri::generate_context!())
        .expect("failed to build Plexus desktop shell");

    app.run(|app_handle, event| match event {
        tauri::RunEvent::ExitRequested { api, .. } => {
            if !app_handle
                .state::<ShutdownState>()
                .quitting
                .load(Ordering::SeqCst)
            {
                api.prevent_exit();
            }
        }
        tauri::RunEvent::Exit => {
            let shutdown = app_handle.state::<ShutdownState>();
            if shutdown.quitting.load(Ordering::SeqCst)
                && !shutdown.teardown_started.swap(true, Ordering::SeqCst)
            {
                let home = resolve_plexus_home();
                app_handle.state::<ManagedDaemon>().shutdown_all(&home);
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::validate_external_uri;

    #[test]
    fn allows_verified_desktop_uri_schemes() {
        assert_eq!(validate_external_uri("antigravity://").unwrap(), "antigravity://");
        assert_eq!(validate_external_uri("dsh://open").unwrap(), "dsh://open");
        assert_eq!(
            validate_external_uri("zcode://workspace/open?path=C%3A%2Frepo").unwrap(),
            "zcode://workspace/open?path=C%3A%2Frepo"
        );
        assert_eq!(
            validate_external_uri("kimi-code://open?root=C%3A%2Frepo").unwrap(),
            "kimi-code://open?root=C%3A%2Frepo"
        );
    }

    #[test]
    fn rejects_unsafe_or_malformed_uris() {
        assert!(validate_external_uri("").is_err());
        assert!(validate_external_uri("javascript:alert(1)").is_err());
        assert!(validate_external_uri("file:///C:/Windows/System32/cmd.exe").is_err());
        assert!(validate_external_uri("http://example.com").is_err());
        assert!(validate_external_uri("dsh://open\r\nwhoami").is_err());
        assert!(validate_external_uri("zcode://workspace/open?path=C:/with space").is_err());
    }
}
