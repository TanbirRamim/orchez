//! The engine: the `orchez-host` sidecar (a Node single executable) that runs the daemon.
//! Its stdin is a pipe we hold; closing it is the stop signal, and the OS closes it for us if
//! this process crashes, so the engine never outlives the app.

use serde::Serialize;
use serde_json::Value;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub enum Phase {
    Starting,
    #[serde(rename_all = "camelCase")]
    Ready { port: u16, owned: bool, version: String, note: Option<String>, ms: u64 },
    #[serde(rename_all = "camelCase")]
    Failed { message: String },
}

/// The one line the host prints when it is up (or isn't).
#[derive(Debug, Clone, PartialEq)]
pub enum HostLine {
    Ready { port: u16, ms: u64, note: Option<String> },
    Reuse { port: u16, version: String },
    Error { message: String },
}

pub fn parse_line(line: &str) -> HostLine {
    let v: Value = match serde_json::from_str(line.trim()) {
        Ok(v) => v,
        Err(_) if line.trim().is_empty() => return HostLine::Error { message: "The engine exited before it started.".into() },
        Err(_) => return HostLine::Error { message: format!("The engine said something unexpected: {}", line.trim().chars().take(200).collect::<String>()) },
    };
    let port = v["port"].as_u64().filter(|p| *p > 0 && *p <= 65535).map(|p| p as u16);
    match (v["type"].as_str(), port) {
        (Some("ready"), Some(port)) => HostLine::Ready { port, ms: v["ms"].as_u64().unwrap_or(0), note: v["note"].as_str().map(Into::into) },
        (Some("reuse"), Some(port)) => HostLine::Reuse { port, version: v["version"].as_str().unwrap_or("").into() },
        (Some("error"), _) => HostLine::Error { message: v["message"].as_str().unwrap_or("The engine did not start.").into() },
        _ => HostLine::Error { message: "The engine did not say which port it is on.".into() },
    }
}

/// The sidecar sits next to the app's executable in every bundle (and in target/ in dev).
pub fn host_binary() -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_default();
    let dir = exe.parent().map(Path::to_path_buf).unwrap_or_default();
    dir.join(if cfg!(windows) { "orchez-host.exe" } else { "orchez-host" })
}

pub struct Engine {
    child: Mutex<Option<Child>>,
    pub phase: Mutex<Phase>,
    pub restarts: Mutex<u32>,
}

impl Default for Engine {
    fn default() -> Self {
        Engine { child: Mutex::new(None), phase: Mutex::new(Phase::Starting), restarts: Mutex::new(0) }
    }
}

pub struct StartOptions {
    pub web_dir: PathBuf,
    pub version: String,
    pub env: Vec<(String, String)>,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
}

fn command(args: &[&str]) -> Command {
    let mut cmd = Command::new(host_binary());
    cmd.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: node.exe is a console program
    }
    cmd
}

impl Engine {
    pub fn phase(&self) -> Phase {
        self.phase.lock().unwrap().clone()
    }

    /// Starts the host and waits for its first line (up to 60 s). Blocking: call off the main thread.
    pub fn start(&self, opts: StartOptions) -> Phase {
        *self.phase.lock().unwrap() = Phase::Starting;
        let started = Instant::now();
        let web = opts.web_dir.to_string_lossy().to_string();
        let mut cmd = command(&["serve", "--web", &web, "--app-version", &opts.version]);
        cmd.envs(opts.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let phase = Phase::Failed { message: format!("Could not start the Orchez engine ({}): {e}", host_binary().display()) };
                *self.phase.lock().unwrap() = phase.clone();
                return phase;
            }
        };
        let log = std::sync::Arc::new(opts.log);
        if let Some(err) = child.stderr.take() {
            let log = log.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(err).lines().map_while(Result::ok) {
                    log(&format!("engine: {line}"));
                }
            });
        }
        let stdout = child.stdout.take().expect("stdout is piped");
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        std::thread::spawn(move || {
            let mut lines = BufReader::new(stdout).lines();
            let first = lines.next().and_then(Result::ok).unwrap_or_default();
            let _ = tx.send(first);
            // Keep reading so the host never blocks on a full pipe.
            for _ in lines {}
        });
        let first = rx.recv_timeout(Duration::from_secs(60)).unwrap_or_default();
        log(&format!("engine first line: {first}"));
        let phase = match parse_line(&first) {
            HostLine::Ready { port, ms, note } => {
                *self.child.lock().unwrap() = Some(child);
                Phase::Ready { port, owned: true, version: opts.version.clone(), note, ms: ms.max(started.elapsed().as_millis() as u64) }
            }
            HostLine::Reuse { port, version } => {
                // Someone's `orchez serve`: the host already exited, there is nothing of ours to stop.
                let _ = child.wait();
                Phase::Ready { port, owned: false, version, note: None, ms: started.elapsed().as_millis() as u64 }
            }
            HostLine::Error { message } => {
                let _ = child.kill();
                let _ = child.wait();
                Phase::Failed { message }
            }
        };
        *self.phase.lock().unwrap() = phase.clone();
        phase
    }

    /// Close the host's stdin, then wait for its clean shutdown (agents stopped, worktrees and
    /// temp folders released). Kill it only if it hangs.
    pub fn stop(&self, log: &dyn Fn(&str)) {
        let child = self.child.lock().unwrap().take();
        if let Some(mut c) = child {
            drop(c.stdin.take());
            let start = Instant::now();
            loop {
                match c.try_wait() {
                    Ok(Some(status)) => {
                        log(&format!("engine stopped ({status}) in {} ms", start.elapsed().as_millis()));
                        break;
                    }
                    Ok(None) if start.elapsed() < Duration::from_secs(20) => std::thread::sleep(Duration::from_millis(25)),
                    _ => {
                        let _ = c.kill();
                        let _ = c.wait();
                        log("engine did not stop within 20 s and was killed");
                        break;
                    }
                }
            }
        }
    }

    /// Our host exited on its own (a crash): returns its status once and forgets it.
    pub fn exited(&self) -> Option<String> {
        let mut guard = self.child.lock().unwrap();
        let status = guard.as_mut().and_then(|c| c.try_wait().ok().flatten());
        if let Some(s) = status {
            *guard = None;
            return Some(s.to_string());
        }
        None
    }

    pub fn owns_child(&self) -> bool {
        self.child.lock().unwrap().is_some()
    }
}

/// The first-run check, run by the host in its `check` mode. Blocking.
pub fn run_checks(fresh: bool, env: &[(String, String)]) -> Result<Value, String> {
    let mut args = vec!["check"];
    if fresh {
        args.push("--fresh-path");
    }
    let mut cmd = command(&args);
    cmd.envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str()))).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    let out = cmd.output().map_err(|e| format!("Could not run the setup check: {e}"))?;
    let line = String::from_utf8_lossy(&out.stdout);
    let v: Value = serde_json::from_str(line.lines().next().unwrap_or("")).map_err(|_| "The setup check gave no answer.".to_string())?;
    if v["type"] == "checks" {
        Ok(v)
    } else {
        Err(v["message"].as_str().unwrap_or("The setup check failed.").into())
    }
}

/// Append-only log with one rotation at 5 MB.
pub struct Log {
    path: PathBuf,
    lock: Mutex<()>,
}

impl Log {
    pub fn new(dir: PathBuf) -> Log {
        let _ = std::fs::create_dir_all(&dir);
        Log { path: dir.join("orchez.log"), lock: Mutex::new(()) }
    }
    pub fn dir(&self) -> PathBuf {
        self.path.parent().map(Path::to_path_buf).unwrap_or_default()
    }
    pub fn write(&self, line: &str) {
        let _g = self.lock.lock().unwrap();
        if std::fs::metadata(&self.path).map(|m| m.len() > 5 * 1024 * 1024).unwrap_or(false) {
            let _ = std::fs::rename(&self.path, self.path.with_extension("log.1"));
        }
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&self.path) {
            let _ = writeln!(f, "{t} {line}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_host_lines() {
        assert_eq!(parse_line(r#"{"type":"ready","port":4317,"pid":9,"ms":31,"path":{"source":"cache","ms":0}}"#), HostLine::Ready { port: 4317, ms: 31, note: None });
        assert_eq!(
            parse_line(r#"{"type":"ready","port":4318,"ms":40,"note":"Port 4317 is used by another program."}"#),
            HostLine::Ready { port: 4318, ms: 40, note: Some("Port 4317 is used by another program.".into()) }
        );
        assert_eq!(parse_line(r#"{"type":"reuse","port":4317,"version":"0.1.0","ms":12}"#), HostLine::Reuse { port: 4317, version: "0.1.0".into() });
        assert_eq!(parse_line(r#"{"type":"error","code":"EACCES","message":"permission denied, mkdir '/x'"}"#), HostLine::Error { message: "permission denied, mkdir '/x'".into() });
    }

    #[test]
    fn a_host_that_dies_or_babbles_is_an_error_not_a_hang() {
        assert!(matches!(parse_line(""), HostLine::Error { message } if message.contains("exited before it started")));
        assert!(matches!(parse_line("Segmentation fault"), HostLine::Error { message } if message.contains("unexpected")));
        assert!(matches!(parse_line(r#"{"type":"ready","port":0}"#), HostLine::Error { .. }));
        assert!(matches!(parse_line(r#"{"type":"ready","port":70000}"#), HostLine::Error { .. }));
    }

    #[test]
    fn a_missing_host_binary_fails_cleanly() {
        let e = Engine::default();
        // In `cargo test` there is no orchez-host next to the test binary.
        let phase = e.start(StartOptions { web_dir: PathBuf::from("/nonexistent"), version: "0".into(), env: vec![], log: Box::new(|_| {}) });
        assert!(matches!(phase, Phase::Failed { ref message } if message.contains("Could not start the Orchez engine")), "{phase:?}");
        assert!(!e.owns_child());
        e.stop(&|_| {});
    }

    #[test]
    fn the_log_rotates() {
        let dir = std::env::temp_dir().join(format!("orchez-log-{}", std::process::id()));
        let log = Log::new(dir.clone());
        std::fs::write(dir.join("orchez.log"), vec![b'x'; 5 * 1024 * 1024 + 1]).unwrap();
        log.write("after rotation");
        assert!(dir.join("orchez.log.1").exists());
        assert!(std::fs::read_to_string(dir.join("orchez.log")).unwrap().ends_with("after rotation\n"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
