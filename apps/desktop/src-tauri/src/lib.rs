mod daemon;

use daemon::{read_healthy_daemon, resolve_plexus_home, DaemonConnectionInfo, ManagedDaemon};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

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

struct WindowFrameState {
    last_maximized: AtomicBool,
}

impl WindowFrameState {
    fn new() -> Self {
        Self {
            last_maximized: AtomicBool::new(false),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RectBounds {
    left: i32,
    top: i32,
    width: i32,
    height: i32,
}

fn compute_rect_bounds(left: i32, top: i32, right: i32, bottom: i32) -> Option<RectBounds> {
    let width = right - left;
    let height = bottom - top;
    if width <= 0 || height <= 0 {
        return None;
    }
    Some(RectBounds {
        left,
        top,
        width,
        height,
    })
}

#[cfg(target_os = "windows")]
fn sync_windows_frameless_bounds(window: &tauri::WebviewWindow, expect_maximized: bool) {
    #[repr(C)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct MonitorInfo {
        cb_size: u32,
        rc_monitor: Rect,
        rc_work: Rect,
        dw_flags: u32,
    }

    const MONITOR_DEFAULTTONEAREST: u32 = 2;
    const SW_MAXIMIZE: i32 = 3;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;
    const SWP_NOOWNERZORDER: u32 = 0x0200;
    const RDW_INVALIDATE: u32 = 0x0001;
    const RDW_ALLCHILDREN: u32 = 0x0080;
    const RDW_UPDATENOW: u32 = 0x0100;
    const RDW_FRAME: u32 = 0x0400;

    #[link(name = "user32")]
    extern "system" {
        fn IsZoomed(hwnd: *mut std::ffi::c_void) -> i32;
        fn ShowWindow(hwnd: *mut std::ffi::c_void, cmd_show: i32) -> i32;
        fn MonitorFromWindow(hwnd: *mut std::ffi::c_void, flags: u32) -> *mut std::ffi::c_void;
        fn GetMonitorInfoW(hmonitor: *mut std::ffi::c_void, lpmi: *mut MonitorInfo) -> i32;
        fn SetWindowPos(
            hwnd: *mut std::ffi::c_void,
            hwnd_insert_after: *mut std::ffi::c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
        fn RedrawWindow(
            hwnd: *mut std::ffi::c_void,
            lprc_update: *const Rect,
            hrgn_update: *mut std::ffi::c_void,
            flags: u32,
        ) -> i32;
    }

    let Ok(raw_hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = raw_hwnd.0 as *mut std::ffi::c_void;
    if hwnd.is_null() {
        return;
    }

    unsafe {
        if expect_maximized {
            if IsZoomed(hwnd) == 0 {
                ShowWindow(hwnd, SW_MAXIMIZE);
            }
            let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            let mut mi = MonitorInfo {
                cb_size: std::mem::size_of::<MonitorInfo>() as u32,
                rc_monitor: Rect {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                },
                rc_work: Rect {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                },
                dw_flags: 0,
            };
            if !hmon.is_null() && GetMonitorInfoW(hmon, &mut mi) != 0 {
                if let Some(bounds) = compute_rect_bounds(
                    mi.rc_work.left,
                    mi.rc_work.top,
                    mi.rc_work.right,
                    mi.rc_work.bottom,
                ) {
                    // Explicitly snap the outer frameless HWND frame to the monitor's work area
                    // with SWP_FRAMECHANGED so DWM and WebView2 bounds stay strictly synchronized
                    // (eliminates Windows 11 frameless maximize clipping).
                    SetWindowPos(
                        hwnd,
                        std::ptr::null_mut(),
                        bounds.left,
                        bounds.top,
                        bounds.width,
                        bounds.height,
                        SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                    );
                }
            } else {
                SetWindowPos(
                    hwnd,
                    std::ptr::null_mut(),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
        } else {
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }

        RedrawWindow(
            hwnd,
            std::ptr::null(),
            std::ptr::null_mut(),
            RDW_INVALIDATE | RDW_UPDATENOW | RDW_FRAME | RDW_ALLCHILDREN,
        );
    }
}

#[cfg(not(target_os = "windows"))]
fn sync_windows_frameless_bounds(_window: &tauri::WebviewWindow, _expect_maximized: bool) {}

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
    let next_maximized = if window.is_maximized().map_err(|e| e.to_string())? {
        window.unmaximize().map_err(|e| e.to_string())?;
        false
    } else {
        window.maximize().map_err(|e| e.to_string())?;
        true
    };
    window
        .state::<WindowFrameState>()
        .last_maximized
        .store(next_maximized, Ordering::SeqCst);
    let _ = window.emit("plexus:window-maximized", next_maximized);
    let win_for_sync = window.clone();
    let _ = window.run_on_main_thread(move || {
        sync_windows_frameless_bounds(&win_for_sync, next_maximized);
    });
    Ok(next_maximized)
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
        .manage(WindowFrameState::new())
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
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                let quitting = window
                    .state::<ShutdownState>()
                    .quitting
                    .load(Ordering::SeqCst);
                if !quitting {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            tauri::WindowEvent::Resized(_) => {
                if let Ok(maximized) = window.is_maximized() {
                    let prev = window
                        .state::<WindowFrameState>()
                        .last_maximized
                        .swap(maximized, Ordering::SeqCst);
                    if prev != maximized {
                        let _ = window.emit("plexus:window-maximized", maximized);
                        if let Some(webview_win) = window.app_handle().get_webview_window(window.label()) {
                            let win_for_sync = webview_win.clone();
                            let _ = webview_win.run_on_main_thread(move || {
                                sync_windows_frameless_bounds(&win_for_sync, maximized);
                            });
                        }
                    }
                }
            }
            _ => {}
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
    use super::{compute_rect_bounds, validate_external_uri, RectBounds};

    #[test]
    fn computes_valid_monitor_work_area_bounds() {
        assert_eq!(
            compute_rect_bounds(0, 0, 2560, 1392),
            Some(RectBounds {
                left: 0,
                top: 0,
                width: 2560,
                height: 1392
            })
        );
        assert_eq!(
            compute_rect_bounds(-1920, 0, 0, 1040),
            Some(RectBounds {
                left: -1920,
                top: 0,
                width: 1920,
                height: 1040
            })
        );
        assert_eq!(compute_rect_bounds(100, 100, 100, 200), None);
        assert_eq!(compute_rect_bounds(0, 500, 100, 400), None);
    }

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
