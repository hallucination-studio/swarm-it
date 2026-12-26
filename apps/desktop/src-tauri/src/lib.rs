use std::{
    env,
    io::{self, BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex},
    thread,
    time::Duration,
};

use tauri::{webview::PageLoadEvent, Manager, RunEvent};

#[derive(Default)]
pub struct DaemonState {
    url: Mutex<Option<String>>,
    child: Mutex<Option<Child>>,
}

impl DaemonState {
    fn set_url(&self, url: String) {
        *self.url.lock().unwrap() = Some(url);
    }

    fn get_url(&self) -> Option<String> {
        self.url.lock().unwrap().clone()
    }

    fn set_child(&self, child: Child) {
        *self.child.lock().unwrap() = Some(child);
    }

    fn terminate_child(&self) {
        let child = self.child.lock().unwrap().take();
        if let Some(mut child) = child {
            self.url.lock().unwrap().take();
            if let Err(err) = child.kill() {
                eprintln!("Failed to stop daemon: {err}");
            }
            if let Err(err) = child.wait() {
                eprintln!("Failed to reap daemon: {err}");
            }
        }
    }
}

#[tauri::command]
fn get_daemon_url(state: tauri::State<'_, DaemonState>) -> Result<String, String> {
    state
        .get_url()
        .ok_or_else(|| "Daemon URL is not initialized".to_string())
}

pub fn parse_daemon_ready_line(line: &str) -> Option<u16> {
    let (_, suffix) = line.split_once("SWARM_DAEMON_READY")?;
    let port = suffix
        .strip_prefix(char::is_whitespace)?
        .split_whitespace()
        .next()?
        .strip_prefix("port=")?;
    if !port.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    port.parse::<u16>().ok().filter(|&port| port != 0)
}

pub fn format_daemon_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

pub fn build_injection_script(daemon_url: &str) -> String {
    let json_url = serde_json::to_string(daemon_url).expect("a string is valid JSON");
    format!("window.__SWARM_DAEMON_URL__ = {json_url};")
}

fn resolve_path(
    env_override: Option<&str>,
    workspace_path: PathBuf,
    current_exe: Option<&Path>,
    ancestor_suffix: &str,
    resource_dir: Option<&Path>,
    resource_suffixes: &[&str],
    matches: fn(&Path) -> bool,
) -> Option<PathBuf> {
    let cwd = env::current_dir().ok();
    let start = current_exe.and_then(Path::parent).or(cwd.as_deref());
    let ancestors = start.into_iter().flat_map(Path::ancestors);
    let resources = resource_dir
        .into_iter()
        .flat_map(|dir| resource_suffixes.iter().map(move |suffix| dir.join(suffix)));

    env_override
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .into_iter()
        .chain([workspace_path])
        .chain(ancestors.map(|dir| dir.join(ancestor_suffix)))
        .chain(resources)
        .find(|path| matches(path))
}

pub fn resolve_daemon_entry(
    env_override: Option<&str>,
    manifest_dir: &Path,
    resource_dir: Option<&Path>,
    current_exe: Option<&Path>,
) -> Option<PathBuf> {
    resolve_path(
        env_override,
        manifest_dir.join("../../../packages/daemon/dist/cli.js"),
        current_exe,
        "packages/daemon/dist/cli.js",
        resource_dir,
        &["daemon/cli.js", "packages/daemon/dist/cli.js"],
        Path::is_file,
    )
}

pub fn resolve_web_dist(
    env_override: Option<&str>,
    manifest_dir: &Path,
    resource_dir: Option<&Path>,
    current_exe: Option<&Path>,
) -> Option<PathBuf> {
    resolve_path(
        env_override,
        manifest_dir.join("../../web/dist"),
        current_exe,
        "apps/web/dist",
        resource_dir,
        &["web/dist"],
        Path::is_dir,
    )
}

fn start_daemon(state: &DaemonState, command: &mut Command) -> Result<String, String> {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|err| format!("Failed to spawn Node daemon: {err}"))?;
    let stdout = child.stdout.take().expect("daemon stdout is piped");
    state.set_child(child);

    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        while let Ok(1..) = reader.read_line(&mut line) {
            if let Some(port) = parse_daemon_ready_line(&line) {
                let _ = tx.send(port);
                // Drain even unterminated output without buffering entire lines.
                let _ = io::copy(&mut reader, &mut io::sink());
                break;
            }
            line.clear();
        }
    });

    match rx.recv_timeout(Duration::from_secs(10)) {
        Ok(port) => {
            let url = format_daemon_url(port);
            state.set_url(url.clone());
            Ok(url)
        }
        Err(err) => {
            state.terminate_child();
            Err(format!("Daemon did not report readiness: {err}"))
        }
    }
}

pub fn run() {
    tauri::Builder::default()
        .manage(DaemonState::default())
        .invoke_handler(tauri::generate_handler![get_daemon_url])
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                if let Some(url) = webview.state::<DaemonState>().get_url() {
                    let _ = webview.eval(&build_injection_script(&url));
                }
            }
        })
        .setup(|app| {
            if env::var("SWARM_SKIP_DAEMON").as_deref() == Ok("1") {
                eprintln!("Skipping daemon startup (SWARM_SKIP_DAEMON=1)");
                return Ok(());
            }

            let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
            let resource_dir = app.path().resource_dir().ok();
            let current_exe = env::current_exe().ok();
            let Some(entry) = resolve_daemon_entry(
                env::var("SWARM_DAEMON_ENTRY").ok().as_deref(),
                manifest_dir,
                resource_dir.as_deref(),
                current_exe.as_deref(),
            ) else {
                eprintln!("Warning: daemon entry missing. Build @swarm-it/daemon or set SWARM_DAEMON_ENTRY.");
                return Ok(());
            };
            let web_dist = resolve_web_dist(
                env::var("SWARM_WEB_DIST").ok().as_deref(),
                manifest_dir,
                resource_dir.as_deref(),
                current_exe.as_deref(),
            );

            let mut command = Command::new("node");
            command.arg(entry).args(["--port", "0"]);
            if let Some(dist) = web_dist {
                command.arg("--static-dir").arg(dist);
            }

            match start_daemon(&app.state::<DaemonState>(), &mut command) {
                Ok(url) => {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.eval(&build_injection_script(&url));
                    }
                }
                Err(err) => eprintln!("Warning: {err}"),
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build swarm-it desktop")
        .run(|app_handle, event| {
            if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
                app_handle.state::<DaemonState>().terminate_child();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        sync::atomic::{AtomicU64, Ordering},
        time::SystemTime,
    };

    #[test]
    fn parses_ready_lines() {
        assert_eq!(
            parse_daemon_ready_line("SWARM_DAEMON_READY port=54321"),
            Some(54321)
        );
        assert_eq!(
            parse_daemon_ready_line("  SWARM_DAEMON_READY \tport=1 \r\n"),
            Some(1)
        );
        assert_eq!(
            parse_daemon_ready_line("[daemon] SWARM_DAEMON_READY port=65535"),
            Some(65535)
        );
    }

    #[test]
    fn rejects_invalid_ready_lines() {
        for line in [
            "SWARM_DAEMON_READY port=0",
            "SWARM_DAEMON_READY port=65536",
            "SWARM_DAEMON_READY port=abc",
            "SWARM_DAEMON_READY port=42x",
            "SWARM_DAEMON_READY port= 42",
            "SWARM_DAEMON_READY port=",
            "SWARM_DAEMON_READY",
            "Listening on port=54321",
        ] {
            assert_eq!(parse_daemon_ready_line(line), None, "{line:?}");
        }
    }

    #[test]
    fn formats_url_and_escapes_injected_values() {
        let url = format_daemon_url(54321);
        assert_eq!(url, "http://127.0.0.1:54321");
        assert_eq!(
            build_injection_script(&url),
            r#"window.__SWARM_DAEMON_URL__ = "http://127.0.0.1:54321";"#
        );
        assert_eq!(
            build_injection_script("a\"b\\c\n"),
            r#"window.__SWARM_DAEMON_URL__ = "a\"b\\c\n";"#
        );
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let stamp = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = env::temp_dir().join(format!("swarm-it-{}-{stamp}-{seq}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn create_entry(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "").unwrap();
    }

    #[test]
    fn resolves_daemon_in_priority_order() {
        let temp = TempDir::new();
        let manifest = temp.0.join("workspace/apps/desktop/src-tauri");
        fs::create_dir_all(&manifest).unwrap();
        let exe = temp.0.join("install/bin/desktop");
        let resources = temp.0.join("resources");
        let resolve = |value: Option<&str>| {
            resolve_daemon_entry(value, &manifest, Some(&resources), Some(&exe))
        };
        assert_eq!(resolve(None), None);
        let nested = resources.join("packages/daemon/dist/cli.js");
        create_entry(&nested);
        assert_eq!(resolve(None), Some(nested));
        let bundled = resources.join("daemon/cli.js");
        create_entry(&bundled);
        assert_eq!(resolve(None), Some(bundled));
        let installed = temp.0.join("install/packages/daemon/dist/cli.js");
        create_entry(&installed);
        assert_eq!(resolve(None), Some(installed));
        let workspace = manifest.join("../../../packages/daemon/dist/cli.js");
        create_entry(&workspace);
        assert_eq!(resolve(Some("")), Some(workspace.clone()));
        assert_eq!(resolve(resources.to_str()), Some(workspace));
        let custom = temp.0.join("custom.js");
        create_entry(&custom);
        assert_eq!(resolve(custom.to_str()), Some(custom));
    }

    #[test]
    fn resolves_web_dist_in_priority_order() {
        let temp = TempDir::new();
        let manifest = temp.0.join("workspace/apps/desktop/src-tauri");
        fs::create_dir_all(&manifest).unwrap();
        let exe = temp.0.join("install/bin/desktop");
        let resources = temp.0.join("resources");
        let resolve =
            |value: Option<&str>| resolve_web_dist(value, &manifest, Some(&resources), Some(&exe));
        assert_eq!(resolve(None), None);
        let bundled = resources.join("web/dist");
        fs::create_dir_all(&bundled).unwrap();
        assert_eq!(resolve(None), Some(bundled));
        let installed = temp.0.join("install/apps/web/dist");
        fs::create_dir_all(&installed).unwrap();
        assert_eq!(resolve(None), Some(installed));
        let workspace = manifest.join("../../web/dist");
        fs::create_dir_all(&workspace).unwrap();
        assert_eq!(resolve(Some("")), Some(workspace.clone()));
        create_entry(&exe);
        assert_eq!(resolve(exe.to_str()), Some(workspace));
        let custom = temp.0.join("custom");
        fs::create_dir(&custom).unwrap();
        assert_eq!(resolve(custom.to_str()), Some(custom));
    }

    #[test]
    fn records_first_port_and_stops_child_idempotently() {
        let state = DaemonState::default();
        let mut command = Command::new("node");
        command.arg("-e").arg(
            r#"
            console.log("starting");
            console.log("SWARM_DAEMON_READY port=12345");
            console.log("SWARM_DAEMON_READY port=54321");
            setTimeout(() => process.exit(1), 15000);
        "#,
        );
        let result = start_daemon(&state, &mut command);
        let url = state.get_url();
        state.terminate_child();
        state.terminate_child();
        assert_eq!(result.unwrap(), "http://127.0.0.1:12345");
        assert_eq!(url.as_deref(), Some("http://127.0.0.1:12345"));
        assert!(state.get_url().is_none());
        assert!(state.child.lock().unwrap().is_none());
    }

    #[test]
    fn cleans_up_if_stdout_closes_before_readiness() {
        let state = DaemonState::default();
        let mut command = Command::new("node");
        command.args(["-e", "console.log('no port')"]);
        assert!(start_daemon(&state, &mut command).is_err());
        assert!(state.child.lock().unwrap().is_none());
        assert!(state.get_url().is_none());
    }
}
