use serde::Serialize;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DaemonConnectionInfo {
    pub url: String,
    pub token: String,
    pub spawned: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DaemonHealthInfo {
    pub pid: Option<u32>,
    pub build_hash: Option<String>,
    pub active_runs: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DaemonLockFileInfo {
    host: String,
    port: u16,
    pid: Option<u32>,
    token: String,
}

pub struct ManagedDaemon {
    child: Mutex<Option<Child>>,
}

impl Default for ManagedDaemon {
    fn default() -> Self {
        Self::new()
    }
}

impl ManagedDaemon {
    pub fn new() -> Self {
        Self {
            child: Mutex::new(None),
        }
    }

    /// Returns an already-healthy daemon (hot-restarting an idle stale daemon cleanly)
    /// or launches a windowless local Node daemon on demand.
    pub fn ensure_running(
        &self,
        home: &Path,
        cli_script: Option<&Path>,
    ) -> Result<DaemonConnectionInfo, String> {
        let resolved_script = cli_script.map(PathBuf::from).or_else(resolve_cli_entrypoint);

        if let Some((existing, health)) = read_healthy_daemon_with_health(home) {
            let local_hash = resolved_script.as_deref().and_then(compute_cli_build_hash);
            let stale = matches!(
                (local_hash.as_deref(), health.build_hash.as_deref()),
                (Some(expected), Some(actual)) if expected != actual
            );
            if !stale {
                return Ok(existing);
            }
            if let Some(lock_info) = read_lock_and_token(home) {
                let shutdown_res =
                    http_post_shutdown(&lock_info.host, lock_info.port, &lock_info.token, true);
                let status = shutdown_res.as_ref().map(|(s, _)| *s).unwrap_or(0);
                let is_deferred = shutdown_res.as_ref().is_some_and(|(s, body)| {
                    *s == 409
                        || serde_json::from_str::<serde_json::Value>(body)
                            .ok()
                            .is_some_and(|val| {
                                val["deferred"].as_bool() == Some(true)
                                    || val["activeRuns"].as_u64().unwrap_or(0) > 0
                            })
                });
                if is_deferred {
                    return Ok(existing);
                }
                if (200..300).contains(&status) {
                    let exit_deadline = Instant::now() + Duration::from_secs(4);
                    while Instant::now() < exit_deadline {
                        let pid_alive = lock_info.pid.is_some_and(is_process_alive);
                        let healthy =
                            probe_daemon_health(&lock_info.host, lock_info.port, &lock_info.token);
                        if !pid_alive && !healthy {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(80));
                    }
                    let mut guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(mut child) = guard.take() {
                        let _ = child.try_wait();
                    }
                } else {
                    return Ok(existing);
                }
            } else {
                return Ok(existing);
            }
        }

        let script_path = resolved_script.ok_or_else(|| {
            "Could not locate Plexus CLI entrypoint (packages/cli/dist/index.js). Set PLEXUS_DAEMON_SCRIPT or run pnpm build.".to_string()
        })?;

        if !script_path.exists() {
            return Err(format!(
                "Plexus CLI entrypoint does not exist at {}",
                script_path.display()
            ));
        }

        std::fs::create_dir_all(home)
            .map_err(|e| format!("Failed creating PLEXUS_HOME {}: {e}", home.display()))?;

        let stderr_stdio = open_bounded_daemon_stderr(home);

        let mut cmd = Command::new("node");
        cmd.arg(&script_path)
            .arg("daemon")
            .arg("start")
            .arg("--home")
            .arg(home);
        if let Ok(port_env) = std::env::var("PLEXUS_PORT") {
            let trimmed = port_env.trim();
            if !trimmed.is_empty() {
                cmd.arg("--port").arg(trimmed);
            }
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(stderr_stdio);

        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed spawning node daemon ({}): {e}", script_path.display()))?;

        let deadline = Instant::now() + Duration::from_secs(12);
        while Instant::now() < deadline {
            if let Some(mut info) = read_healthy_daemon(home) {
                info.spawned = true;
                let mut guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
                *guard = Some(child);
                return Ok(info);
            }
            if let Ok(Some(status)) = child.try_wait() {
                return Err(format!(
                    "Plexus daemon exited before becoming healthy (status: {status})"
                ));
            }
            std::thread::sleep(Duration::from_millis(80));
        }

        let _ = child.kill();
        let _ = child.wait();
        Err(format!(
            "Timed out waiting for Plexus daemon readiness under {}",
            home.display()
        ))
    }

    /// Terminates only a daemon process spawned by this desktop instance (used in unit test cleanup).
    #[cfg(test)]
    pub fn shutdown(&self) {
        let mut guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    /// Gracefully asks PlexusDaemon to shut down ONLY when idle (`POST /api/shutdown?ifIdle=1`).
    /// If workflows, bridge subagents, or standalone session turns are active (`deferred: true`),
    /// detaches cleanly without killing the daemon so background work continues uninterrupted (P1-22).
    pub fn shutdown_all(&self, home: &Path) {
        let lock_info = read_lock_and_token(home);
        let managed_pid = {
            let guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
            guard.as_ref().map(|c| c.id())
        };
        let target_pid = lock_info.as_ref().and_then(|l| l.pid).or(managed_pid);

        if lock_info.is_none() && managed_pid.is_none() {
            return;
        }

        let shutdown_resp = lock_info
            .as_ref()
            .and_then(|info| http_post_shutdown(&info.host, info.port, &info.token, true));

        let is_deferred_active = shutdown_resp.as_ref().is_some_and(|(status, body)| {
            if *status == 409 {
                return true;
            }
            if !(200..300).contains(status) {
                return false;
            }
            serde_json::from_str::<serde_json::Value>(body)
                .ok()
                .is_some_and(|val| {
                    val["deferred"].as_bool() == Some(true)
                        || val["activeRuns"].as_u64().unwrap_or(0) > 0
                })
        });

        if is_deferred_active {
            // Active orchestration work is running — detach child handle cleanly without killing!
            let mut guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
            let _ = guard.take();
            return;
        }

        let shutdown_accepted = shutdown_resp
            .as_ref()
            .is_some_and(|(status, _)| (200..300).contains(status));

        if let Some(pid) = target_pid {
            if shutdown_accepted {
                let deadline = Instant::now() + Duration::from_millis(4000);
                while Instant::now() < deadline {
                    let child_done = {
                        let mut guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
                        match guard.as_mut() {
                            Some(child) => matches!(child.try_wait(), Ok(Some(_))),
                            None => true,
                        }
                    };
                    if child_done && !is_process_alive(pid) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(40));
                }
            }
        }

        // Detach child handle without force-killing so neither active runs nor slow SQLite flushes are ever truncated.
        {
            let mut guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(mut child) = guard.take() {
                let _ = child.try_wait();
            }
        }

        if let Some(ref info) = lock_info {
            if let Some(pid) = info.pid {
                if !is_process_alive(pid) {
                    cleanup_stale_lock_for_pid(home, pid);
                }
            }
        }
    }
}

impl Drop for ManagedDaemon {
    fn drop(&mut self) {
        // Detach without force-killing on drop so active daemons survive desktop shell teardown cleanly.
        if let Ok(mut guard) = self.child.lock() {
            let _ = guard.take();
        }
    }
}

fn open_bounded_daemon_stderr(home: &Path) -> Stdio {
    let logs_dir = home.join("logs");
    if std::fs::create_dir_all(&logs_dir).is_err() {
        return Stdio::null();
    }
    let stderr_path = logs_dir.join("daemon-stderr.log");
    let too_large = std::fs::metadata(&stderr_path)
        .map(|m| m.len() > 1_048_576)
        .unwrap_or(false);
    let open_res = if too_large {
        std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&stderr_path)
    } else {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&stderr_path)
    };
    match open_res {
        Ok(file) => Stdio::from(file),
        Err(_) => Stdio::null(),
    }
}

pub fn resolve_plexus_home() -> PathBuf {
    if let Ok(val) = std::env::var("PLEXUS_HOME") {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(windows)]
    {
        let base = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".to_string());
        PathBuf::from(base).join("Plexus")
    }
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
        PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("Plexus")
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let base = std::env::var("XDG_DATA_HOME").unwrap_or_else(|_| {
            let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
            format!("{home}/.local/share")
        });
        PathBuf::from(base).join("plexus")
    }
}

pub fn resolve_cli_entrypoint() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("PLEXUS_DAEMON_SCRIPT") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.exists() {
                return Some(p);
            }
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            let candidates = [
                ancestor.join("packages").join("cli").join("dist").join("index.js"),
                ancestor.join("cli").join("dist").join("index.js"),
                ancestor.join("resources").join("cli").join("index.js"),
            ];
            for candidate in candidates {
                if candidate.exists() {
                    return Some(candidate);
                }
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors() {
            let candidate = ancestor.join("packages").join("cli").join("dist").join("index.js");
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }

    #[cfg(debug_assertions)]
    {
        let dev_candidate = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("..")
            .join("packages")
            .join("cli")
            .join("dist")
            .join("index.js");
        if dev_candidate.exists() {
            return Some(dev_candidate);
        }
    }

    None
}

fn http_request_simple(
    host: &str,
    port: u16,
    method: &str,
    path: &str,
    token: &str,
) -> Option<(u16, String)> {
    let mut addrs = (host, port).to_socket_addrs().ok()?;
    let addr = addrs.next()?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(400)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));

    let content_len_hdr = if method == "POST" {
        "Content-Length: 0\r\n"
    } else {
        ""
    };
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host}:{port}\r\nAuthorization: Bearer {token}\r\n{content_len_hdr}Connection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return None;
    }

    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    let (head, body) = response.split_once("\r\n\r\n").unwrap_or((response.as_str(), ""));
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())?;
    Some((status, body.to_string()))
}

pub fn probe_daemon_health_info(host: &str, port: u16, token: &str) -> Option<DaemonHealthInfo> {
    let (status, body) = http_request_simple(host, port, "GET", "/api/health", token)?;
    if status != 200 {
        return None;
    }
    let val: serde_json::Value = serde_json::from_str(&body).ok()?;
    if val["ok"].as_bool() != Some(true) {
        return None;
    }
    Some(DaemonHealthInfo {
        pid: val["pid"].as_u64().and_then(|n| u32::try_from(n).ok()),
        build_hash: val["buildHash"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        active_runs: val["activeRuns"].as_u64().unwrap_or(0),
    })
}

pub fn probe_daemon_health(host: &str, port: u16, token: &str) -> bool {
    probe_daemon_health_info(host, port, token).is_some()
}

fn http_post_shutdown(
    host: &str,
    port: u16,
    token: &str,
    if_idle: bool,
) -> Option<(u16, String)> {
    let path = if if_idle {
        "/api/shutdown?ifIdle=1"
    } else {
        "/api/shutdown"
    };
    http_request_simple(host, port, "POST", path, token)
}

fn compute_cli_build_hash(cli_script: &Path) -> Option<String> {
    if !cli_script.exists() {
        return None;
    }
    let mut cmd = Command::new("node");
    cmd.arg(cli_script)
        .arg("daemon")
        .arg("fingerprint")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8(out.stdout).ok()?;
    let val: serde_json::Value = serde_json::from_str(stdout.trim()).ok()?;
    val["buildHash"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn read_lock_and_token(home: &Path) -> Option<DaemonLockFileInfo> {
    let lock_raw = std::fs::read_to_string(home.join("daemon.lock.json")).ok()?;
    let lock_val: serde_json::Value = serde_json::from_str(&lock_raw).ok()?;
    let host = lock_val["host"].as_str().unwrap_or("127.0.0.1").to_string();
    let port_u64 = lock_val["port"].as_u64()?;
    let port = u16::try_from(port_u64).ok()?;
    let pid = lock_val["pid"].as_u64().and_then(|n| u32::try_from(n).ok());
    let token = std::fs::read_to_string(home.join("daemon.token")).ok()?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return None;
    }
    Some(DaemonLockFileInfo {
        host,
        port,
        pid,
        token,
    })
}

fn read_healthy_daemon_with_health(
    home: &Path,
) -> Option<(DaemonConnectionInfo, DaemonHealthInfo)> {
    let lock_info = read_lock_and_token(home)?;
    let health = probe_daemon_health_info(&lock_info.host, lock_info.port, &lock_info.token)?;
    Some((
        DaemonConnectionInfo {
            url: format!("http://{}:{}", lock_info.host, lock_info.port),
            token: lock_info.token,
            spawned: false,
        },
        health,
    ))
}

pub fn read_healthy_daemon(home: &Path) -> Option<DaemonConnectionInfo> {
    read_healthy_daemon_with_health(home).map(|(conn, _)| conn)
}

fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        const STILL_ACTIVE: u32 = 259;

        #[link(name = "kernel32")]
        extern "system" {
            fn OpenProcess(
                desired_access: u32,
                inherit_handle: i32,
                process_id: u32,
            ) -> *mut std::ffi::c_void;
            fn GetExitCodeProcess(
                process: *mut std::ffi::c_void,
                exit_code: *mut u32,
            ) -> i32;
            fn CloseHandle(object: *mut std::ffi::c_void) -> i32;
        }

        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let mut exit_code: u32 = 0;
            let ok = GetExitCodeProcess(handle, &mut exit_code);
            let _ = CloseHandle(handle);
            ok != 0 && exit_code == STILL_ACTIVE
        }
    }
    #[cfg(not(windows))]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
}

fn cleanup_stale_lock_for_pid(home: &Path, pid: u32) {
    let lock_path = home.join("daemon.lock.json");
    if let Ok(raw) = std::fs::read_to_string(&lock_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if val["pid"].as_u64() == Some(u64::from(pid)) {
                let _ = std::fs::remove_file(&lock_path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn http_get(url: &str, path: &str, token: Option<&str>) -> (u16, String) {
        let host_port = url.trim_start_matches("http://");
        let mut stream = TcpStream::connect(host_port).expect("connect to daemon");
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let auth_header = token
            .map(|t| format!("Authorization: Bearer {t}\r\n"))
            .unwrap_or_default();
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: {host_port}\r\n{auth_header}Connection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).unwrap();
        let mut buf = String::new();
        stream.read_to_string(&mut buf).unwrap();
        let status = buf
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|c| c.parse::<u16>().ok())
            .unwrap_or(0);
        let body = buf.split_once("\r\n\r\n").map(|x| x.1).unwrap_or("").to_string();
        (status, body)
    }

    #[test]
    fn probe_health_checks_auth_and_status() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let expected_auth = "Authorization: Bearer secret-tok";

        let handle = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().unwrap();
                let mut buf = [0u8; 1024];
                let n = sock.read(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                if req.contains(expected_auth) {
                    let body = r#"{"ok":true}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).unwrap();
                } else {
                    sock.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .unwrap();
                }
            }
        });

        assert!(probe_daemon_health("127.0.0.1", port, "secret-tok"));
        assert!(!probe_daemon_health("127.0.0.1", port, "wrong-tok"));
        handle.join().unwrap();
        assert!(!probe_daemon_health("127.0.0.1", 1, "secret-tok"));
    }

    #[test]
    fn ensure_running_spawns_real_node_daemon_reuses_and_cleans_up() {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let unique = format!(
            "plexus-rust-test-{}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        );
        let temp_home = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&temp_home).unwrap();

        let cli_script = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("..")
            .join("packages")
            .join("cli")
            .join("dist")
            .join("index.js");
        assert!(
            cli_script.exists(),
            "Expected built CLI script at {}",
            cli_script.display()
        );

        let manager = ManagedDaemon::new();
        let first = manager
            .ensure_running(&temp_home, Some(&cli_script))
            .expect("spawn real node daemon");
        assert!(first.spawned, "first ensure_running should spawn daemon");

        // Verify /api/adapters (no built-in plexus-runtime) and hosted static Web SPA.
        let (status_adapters, body_adapters) =
            http_get(&first.url, "/api/adapters", Some(&first.token));
        assert_eq!(status_adapters, 200);
        assert!(body_adapters.contains("\"adapters\""));
        assert!(!body_adapters.contains("plexus-runtime"));

        let (status_html, body_html) = http_get(&first.url, "/", None);
        assert_eq!(status_html, 200);
        assert!(body_html.contains("<title>Plexus</title>"));

        // Calling ensure_running again reuses the healthy daemon.
        let second = manager
            .ensure_running(&temp_home, Some(&cli_script))
            .expect("reuse healthy daemon");
        assert!(!second.spawned, "second call should reuse running daemon");
        assert_eq!(second.url, first.url);
        assert_eq!(second.token, first.token);

        manager.shutdown();
        let port = first
            .url
            .rsplit(':')
            .next()
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap();
        assert!(!probe_daemon_health("127.0.0.1", port, &first.token));

        let _ = std::fs::remove_dir_all(&temp_home);
    }

    #[test]
    fn shutdown_all_stops_independently_spawned_attached_daemon_and_cleans_lock() {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let unique = format!(
            "plexus-rust-attached-test-{}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        );
        let temp_home = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&temp_home).unwrap();

        let cli_script = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("..")
            .join("packages")
            .join("cli")
            .join("dist")
            .join("index.js");
        assert!(
            cli_script.exists(),
            "Expected built CLI script at {}",
            cli_script.display()
        );

        let mut cmd = Command::new("node");
        cmd.arg(&cli_script)
            .arg("daemon")
            .arg("start")
            .arg("--home")
            .arg(&temp_home)
            .arg("--port")
            .arg("0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut external_child = cmd.spawn().expect("spawn independent node daemon");
        let ext_pid = external_child.id();

        let deadline = Instant::now() + Duration::from_secs(12);
        let attached = loop {
            if let Some(info) = read_healthy_daemon(&temp_home) {
                break Some(info);
            }
            if Instant::now() >= deadline {
                break None;
            }
            std::thread::sleep(Duration::from_millis(80));
        };

        let info = match attached {
            Some(i) => i,
            None => {
                let _ = external_child.kill();
                let _ = external_child.wait();
                let _ = std::fs::remove_dir_all(&temp_home);
                panic!("Timed out waiting for independent node daemon");
            }
        };

        // Separate ManagedDaemon with child == None attaches to the external daemon.
        let manager = ManagedDaemon::new();
        let attached_res = manager
            .ensure_running(&temp_home, Some(&cli_script))
            .expect("attach to running daemon");
        assert!(!attached_res.spawned);
        assert_eq!(attached_res.url, info.url);

        manager.shutdown_all(&temp_home);

        // Wait briefly for OS process table / wait handle cleanup
        let wait_deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < wait_deadline {
            if matches!(external_child.try_wait(), Ok(Some(_))) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        if matches!(external_child.try_wait(), Ok(None)) {
            let _ = external_child.kill();
            let _ = external_child.wait();
            let _ = std::fs::remove_dir_all(&temp_home);
            panic!("Independent daemon process {ext_pid} was not terminated by shutdown_all");
        }

        let port = info
            .url
            .rsplit(':')
            .next()
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap();
        assert!(!probe_daemon_health("127.0.0.1", port, &info.token));
        assert!(!is_process_alive(ext_pid));
        assert!(!temp_home.join("daemon.lock.json").exists());

        let _ = std::fs::remove_dir_all(&temp_home);
    }

    #[test]
    fn native_pid_probe_and_empty_shutdown_are_instant() {
        assert!(is_process_alive(std::process::id()));
        assert!(!is_process_alive(0));
        assert!(!is_process_alive(u32::MAX));

        let empty_home = std::env::temp_dir().join(format!(
            "plexus-empty-shutdown-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&empty_home);
        let manager = ManagedDaemon::new();
        let started = Instant::now();
        manager.shutdown_all(&empty_home);
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "empty shutdown_all should return immediately"
        );
        let _ = std::fs::remove_dir_all(&empty_home);
    }

    #[test]
    fn shutdown_all_detaches_without_killing_when_daemon_reports_active_work_409() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen_if_idle = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen_clone = seen_if_idle.clone();

        let server_thread = std::thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                if let Ok(n) = sock.read(&mut buf) {
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.contains("POST /api/shutdown?ifIdle=1") {
                        seen_clone.store(true, Ordering::SeqCst);
                    }
                    let body = r#"{"ok":false,"reason":"active_runs","activeRuns":2}"#;
                    let resp = format!(
                        "HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes());
                }
            }
        });

        let mut sleeper = Command::new("node");
        sleeper
            .args(["-e", "setInterval(() => {}, 60000);"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        sleeper.creation_flags(CREATE_NO_WINDOW);
        let mut child = sleeper.spawn().expect("spawn mock active daemon");
        let child_pid = child.id();

        let temp_home = std::env::temp_dir().join(format!(
            "plexus-busy-detach-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&temp_home);
        std::fs::write(
            temp_home.join("daemon.lock.json"),
            format!(r#"{{"host":"127.0.0.1","port":{port},"pid":{child_pid}}}"#),
        )
        .unwrap();
        std::fs::write(temp_home.join("daemon.token"), "busy-tok").unwrap();

        let manager = ManagedDaemon::new();
        manager.shutdown_all(&temp_home);
        server_thread.join().unwrap();

        assert!(
            seen_if_idle.load(Ordering::SeqCst),
            "shutdown_all must send POST /api/shutdown?ifIdle=1"
        );
        assert!(
            is_process_alive(child_pid),
            "active daemon must survive desktop shutdown_all cleanly"
        );
        assert!(
            temp_home.join("daemon.lock.json").exists(),
            "lock file must not be removed while daemon is alive"
        );

        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&temp_home);
    }
}
