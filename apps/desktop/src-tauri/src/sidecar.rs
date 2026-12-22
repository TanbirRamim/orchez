//! The engine: the `orchez-host` sidecar (a Node single executable) that runs the daemon.
//! Its stdin is a pipe we hold; closing it is the stop signal, and the OS closes it for us if
//! this process crashes, so the engine never outlives the app.

use serde::Serialize;
use serde_json::Value;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// A lock that a panic elsewhere doesn't break: the data behind these is always whole (a child
/// handle, a phase), and quitting must still be able to stop the engine.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub enum Phase {
    Starting,
    #[serde(rename_all = "camelCase")]
    Ready { port: u16, owned: bool, version: String, note: Option<String>, ms: u64 },
    #[serde(rename_all = "camelCase")]
    Failed { message: String },
}

/// What a key change did to the engine (see Engine::restart_for_keys).
#[derive(Debug, Clone, PartialEq)]
pub enum KeyRestart {
    /// Restarted with the keys: the new phase.
    Restarted(Phase),
    /// A start that read the keys after this change already ran: the phase it left.
    Covered(Phase),
    /// Our engine has this many jobs running: left alone.
    Busy(usize),
    /// No engine of ours runs (someone's `orchez serve`, or a failed start): the phase.
    NotRunning(Phase),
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

/// Our own engine. Every start and stop holds `lifecycle`, so a retry, a restart after a key
/// change, a crash restart and quitting never overlap: at most one host of ours runs, and
/// starting stops the one before.
pub struct Engine {
    child: Mutex<Option<Child>>,
    lifecycle: Mutex<()>,
    /// Set when the app quits: no start after this, and a start in progress gives up.
    closed: AtomicBool,
    pub phase: Mutex<Phase>,
    pub restarts: Mutex<u32>,
    /// Counts key changes (saved or deleted): a start knows whether the keys it read are current.
    keys_gen: AtomicU64,
    /// The key change the last start read the keys at.
    keys_read: AtomicU64,
    bin: PathBuf,
    start_timeout: Duration,
}

impl Default for Engine {
    fn default() -> Self {
        Engine::with_binary(host_binary(), Duration::from_secs(60))
    }
}

pub struct StartOptions {
    /// The app's bundled pages; an absolute path, or the start fails (see start_locked).
    pub web_dir: Option<PathBuf>,
    pub version: String,
    pub env: Vec<(String, String)>,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
}

fn command(args: &[&str]) -> Command {
    command_for(&host_binary(), args)
}

fn command_for(bin: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new(bin);
    cmd.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: node.exe is a console program
    }
    cmd
}

/// How long a host gets to stop cleanly (agents stopped, worktrees released) once its stdin closes.
const STOP_GRACE: Duration = Duration::from_secs(20);

/// Close the host's stdin, then wait for its clean shutdown. Kill it only if it hangs.
fn stop_child(mut c: Child, log: &dyn Fn(&str)) {
    drop(c.stdin.take());
    let start = Instant::now();
    loop {
        match c.try_wait() {
            Ok(Some(status)) => {
                log(&format!("engine stopped ({status}) in {} ms", start.elapsed().as_millis()));
                return;
            }
            Ok(None) if start.elapsed() < STOP_GRACE => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = c.kill();
                let _ = c.wait();
                log(&format!("engine did not stop within {} s and was killed", STOP_GRACE.as_secs()));
                return;
            }
        }
    }
}

impl Engine {
    /// An engine that runs `bin` as its host (tests use a stand-in) and gives it `start_timeout` to say it is up.
    pub fn with_binary(bin: PathBuf, start_timeout: Duration) -> Engine {
        Engine {
            child: Mutex::new(None),
            lifecycle: Mutex::new(()),
            closed: AtomicBool::new(false),
            phase: Mutex::new(Phase::Starting),
            restarts: Mutex::new(0),
            keys_gen: AtomicU64::new(0),
            keys_read: AtomicU64::new(0),
            bin,
            start_timeout,
        }
    }

    /// A key was saved or deleted (call it once the keychain has the change). Returns the change's number.
    pub fn keys_changed(&self) -> u64 {
        self.keys_gen.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn phase(&self) -> Phase {
        lock(&self.phase).clone()
    }

    pub fn set_phase(&self, phase: Phase) -> Phase {
        *lock(&self.phase) = phase.clone();
        phase
    }

    /// The options (the keys among them), with the key change they are current to. That
    /// number is taken first: a change is in the keychain before it is counted.
    fn read_opts(&self, opts: &impl Fn() -> StartOptions) -> (u64, StartOptions) {
        let gen = self.keys_gen.load(Ordering::SeqCst);
        (gen, opts())
    }

    /// Takes the lifecycle lock with options current to the latest key change. When a key
    /// changed while it waited, it lets go, reads again and retakes the lock: reading the keys
    /// can wait on a keychain prompt, and quitting waits for this lock, so no read runs under it.
    fn lock_current(&self, opts: &impl Fn() -> StartOptions) -> (MutexGuard<'_, ()>, u64, StartOptions) {
        let (mut gen, mut current) = self.read_opts(opts);
        loop {
            let g = lock(&self.lifecycle);
            if self.keys_gen.load(Ordering::SeqCst) == gen {
                return (g, gen, current);
            }
            drop(g);
            (gen, current) = self.read_opts(opts);
        }
    }

    fn running(&self) -> bool {
        lock(&self.child).as_mut().is_some_and(|c| matches!(c.try_wait(), Ok(None)))
    }

    /// Stops our engine if one runs, then starts the host and waits for its first line.
    /// `opts` is read before waiting for the lock (the keychain may ask the person first, and
    /// quitting waits for this lock) and again if a key changed meanwhile, so a key saved
    /// while an earlier start ran is never lost. Blocking: call off the main thread.
    pub fn start(&self, opts: impl Fn() -> StartOptions) -> Phase {
        let (_g, gen, opts) = self.lock_current(&opts);
        self.keys_read.store(gen, Ordering::SeqCst);
        if let Some(c) = lock(&self.child).take() {
            stop_child(c, &*opts.log);
        }
        self.start_locked(opts)
    }

    /// Restart for key change `change` (from keys_changed) so the engine gets the keys, once
    /// any start under way is done. Not when a start that read the keys after the change
    /// already ran (several keys saved during one start), when no engine of ours runs, or when
    /// `active_jobs(port)` says the engine is busy: it resumes interrupted jobs as it starts,
    /// and a key is no reason to pause them. `on_restart` is called when the restart begins.
    pub fn restart_for_keys(&self, change: u64, opts: impl Fn() -> StartOptions, active_jobs: impl FnOnce(u16) -> usize, on_restart: impl FnOnce()) -> KeyRestart {
        let (_g, gen, opts) = self.lock_current(&opts);
        if self.closed.load(Ordering::SeqCst) {
            return KeyRestart::NotRunning(self.phase()); // quitting: close() stops the engine
        }
        if self.keys_read.load(Ordering::SeqCst) >= change {
            return KeyRestart::Covered(self.phase());
        }
        if !self.running() {
            return KeyRestart::NotRunning(self.phase());
        }
        // (A restart already asked for may have set Starting: it would stop the engine anyway.)
        if let Phase::Ready { port, owned: true, .. } = self.phase() {
            let n = active_jobs(port);
            if n > 0 {
                return KeyRestart::Busy(n);
            }
        }
        self.keys_read.store(gen, Ordering::SeqCst);
        on_restart();
        if let Some(c) = lock(&self.child).take() {
            stop_child(c, &*opts.log);
        }
        KeyRestart::Restarted(self.start_locked(opts))
    }

    /// Like `start`, but leaves a running engine of ours alone (someone else already
    /// restarted it): returns None then. For the crash restart.
    pub fn start_if_stopped(&self, opts: impl Fn() -> StartOptions) -> Option<Phase> {
        if self.running() {
            return None; // without reading the keys
        }
        let (_g, gen, opts) = self.lock_current(&opts);
        {
            let mut child = lock(&self.child);
            match child.as_mut().map(|c| c.try_wait()) {
                Some(Ok(None)) => return None,
                Some(_) => *child = None,
                None => {}
            }
        }
        self.keys_read.store(gen, Ordering::SeqCst);
        Some(self.start_locked(opts))
    }

    fn start_locked(&self, opts: StartOptions) -> Phase {
        if self.closed.load(Ordering::SeqCst) {
            return self.set_phase(Phase::Failed { message: "Orchez is quitting.".into() });
        }
        // Never a relative folder: the host would look for it wherever the app was started.
        let Some(web) = opts.web_dir.as_deref().filter(|p| p.is_absolute()).map(|p| p.to_string_lossy().to_string()) else {
            (opts.log)(&format!("no folder for the app's pages ({:?}): not starting the engine", opts.web_dir));
            return self.set_phase(Phase::Failed {
                message: "Orchez could not find its own pages next to the app. Reinstall Orchez, and if it keeps happening, send the log from Help > Show Logs.".into(),
            });
        };
        self.set_phase(Phase::Starting);
        let started = Instant::now();
        let mut cmd = command_for(&self.bin, &["serve", "--web", &web, "--app-version", &opts.version]);
        cmd.envs(opts.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => return self.set_phase(Phase::Failed { message: format!("Could not start the Orchez engine ({}): {e}", self.bin.display()) }),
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
        // Wait in short steps so quitting doesn't wait out a slow start.
        let first = loop {
            if self.closed.load(Ordering::SeqCst) {
                log("engine start given up: Orchez is quitting");
                stop_child(child, &*log);
                return self.set_phase(Phase::Failed { message: "Orchez is quitting.".into() });
            }
            let left = self.start_timeout.saturating_sub(started.elapsed());
            if left.is_zero() {
                log(&format!("engine did not answer within {} s", self.start_timeout.as_secs()));
                // Closing stdin lets a host that is still starting stop cleanly once it is up.
                stop_child(child, &*log);
                return self.set_phase(Phase::Failed {
                    message: format!("The Orchez engine did not start within {} seconds. Try again, and if it keeps happening, send the log from Help > Show Logs.", self.start_timeout.as_secs().max(1)),
                });
            }
            match rx.recv_timeout(left.min(Duration::from_millis(100))) {
                Ok(line) => break line,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => break String::new(),
            }
        };
        log(&format!("engine first line: {first}"));
        let phase = match parse_line(&first) {
            HostLine::Ready { port, ms, note } => {
                *lock(&self.child) = Some(child);
                Phase::Ready { port, owned: true, version: opts.version.clone(), note, ms: ms.max(started.elapsed().as_millis() as u64) }
            }
            HostLine::Reuse { port, version } => {
                // Someone's `orchez serve`: the host already exited, there is nothing of ours to stop.
                let _ = child.wait();
                Phase::Ready { port, owned: false, version, note: None, ms: started.elapsed().as_millis() as u64 }
            }
            HostLine::Error { message } => {
                drop(child.stdin.take());
                let _ = child.kill();
                let _ = child.wait();
                Phase::Failed { message }
            }
        };
        self.set_phase(phase)
    }

    /// Close the host's stdin, then wait for its clean shutdown (agents stopped, worktrees and
    /// temp folders released). Kill it only if it hangs.
    pub fn stop(&self, log: &dyn Fn(&str)) {
        let _g = lock(&self.lifecycle);
        if let Some(c) = lock(&self.child).take() {
            stop_child(c, log);
        }
    }

    /// Stop for good (the app is quitting): a start in progress gives up and none follows.
    pub fn close(&self, log: &dyn Fn(&str)) {
        self.closed.store(true, Ordering::SeqCst);
        self.stop(log);
    }

    /// Our host exited on its own (a crash): returns its status once and forgets it.
    pub fn exited(&self) -> Option<String> {
        let mut guard = lock(&self.child);
        let status = guard.as_mut().and_then(|c| c.try_wait().ok().flatten());
        if let Some(s) = status {
            *guard = None;
            return Some(s.to_string());
        }
        None
    }

    pub fn owns_child(&self) -> bool {
        lock(&self.child).is_some()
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
        let _g = lock(&self.lock);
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
        let phase = e.start(|| StartOptions { web_dir: Some(PathBuf::from("/nonexistent")), version: "0".into(), env: vec![], log: Box::new(|_| {}) });
        assert!(matches!(phase, Phase::Failed { ref message } if message.contains("Could not start the Orchez engine")), "{phase:?}");
        assert!(!e.owns_child());
        e.stop(&|_| {});
    }

    /// A stand-in host: a shell script that records its pid, says it is ready (unless told to
    /// stay silent) and runs until its stdin closes, like the real one.
    #[cfg(unix)]
    struct FakeHost {
        dir: PathBuf,
    }

    #[cfg(unix)]
    impl FakeHost {
        fn new(name: &str) -> FakeHost {
            use std::os::unix::fs::PermissionsExt;
            let dir = std::env::temp_dir().join(format!("orchez-fake-host-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let bin = dir.join("orchez-host");
            std::fs::write(
                &bin,
                "#!/bin/sh\necho $$ >> \"$FAKE_HOST_PIDS\"\n[ \"$FAKE_HOST_MODE\" = slow ] && sleep 0.4\n[ \"$FAKE_HOST_MODE\" = silent ] || echo '{\"type\":\"ready\",\"port\":4999,\"ms\":1}'\ncat > /dev/null\n",
            )
            .unwrap();
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            FakeHost { dir }
        }
        fn engine(&self, timeout: Duration) -> Engine {
            Engine::with_binary(self.dir.join("orchez-host"), timeout)
        }
        fn opts(&self, mode: &str) -> StartOptions {
            StartOptions {
                web_dir: Some(self.dir.clone()),
                version: "0".into(),
                env: vec![("FAKE_HOST_PIDS".into(), self.dir.join("pids").to_string_lossy().into()), ("FAKE_HOST_MODE".into(), mode.into())],
                log: Box::new(|_| {}),
            }
        }
        fn pids(&self) -> Vec<u32> {
            std::fs::read_to_string(self.dir.join("pids")).unwrap_or_default().lines().filter_map(|l| l.trim().parse().ok()).collect()
        }
    }

    #[cfg(unix)]
    impl Drop for FakeHost {
        fn drop(&mut self) {
            for pid in self.pids() {
                let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[cfg(unix)]
    fn alive(pid: u32) -> bool {
        Command::new("kill").args(["-0", &pid.to_string()]).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false)
    }

    #[cfg(unix)]
    fn wait_dead(pid: u32) -> bool {
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end {
            if !alive(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        false
    }

    #[cfg(unix)]
    #[test]
    fn starting_again_stops_the_engine_that_is_running() {
        let fake = FakeHost::new("again");
        let e = fake.engine(Duration::from_secs(10));
        assert!(matches!(e.start(|| fake.opts("ready")), Phase::Ready { owned: true, .. }));
        assert!(matches!(e.start(|| fake.opts("ready")), Phase::Ready { owned: true, .. }));
        let pids = fake.pids();
        assert_eq!(pids.len(), 2);
        assert!(wait_dead(pids[0]), "the first host was stopped, not orphaned");
        assert!(alive(pids[1]));
        e.stop(&|_| {});
        assert!(wait_dead(pids[1]));
    }

    #[cfg(unix)]
    #[test]
    fn starts_and_stops_from_many_threads_leave_at_most_one_engine() {
        let fake = std::sync::Arc::new(FakeHost::new("threads"));
        let e = std::sync::Arc::new(fake.engine(Duration::from_secs(10)));
        let threads: Vec<_> = (0..6)
            .map(|i| {
                let e = e.clone();
                let fake = fake.clone();
                std::thread::spawn(move || {
                    if i % 3 == 2 {
                        e.stop(&|_| {});
                    } else {
                        e.start(|| fake.opts("ready"));
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let pids = fake.pids();
        let running: Vec<_> = pids.iter().filter(|p| !wait_dead_quick(**p)).collect();
        assert!(running.len() <= 1, "only the engine we hold may still run: {running:?} of {pids:?}");
        assert_eq!(running.len() == 1, e.owns_child());
        e.stop(&|_| {});
        assert!(pids.iter().all(|p| wait_dead(*p)), "stop leaves nothing behind");
    }

    #[cfg(unix)]
    fn wait_dead_quick(pid: u32) -> bool {
        let end = Instant::now() + Duration::from_millis(500);
        while Instant::now() < end {
            if !alive(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        false
    }

    #[cfg(unix)]
    #[test]
    fn a_host_that_never_answers_is_reported_as_a_timeout_and_stopped() {
        let fake = FakeHost::new("silent");
        let e = fake.engine(Duration::from_millis(500));
        let phase = e.start(|| fake.opts("silent"));
        assert!(matches!(phase, Phase::Failed { ref message } if message.contains("did not start within")), "{phase:?}");
        assert!(!e.owns_child());
        let pids = fake.pids();
        assert_eq!(pids.len(), 1);
        assert!(wait_dead(pids[0]));
    }

    #[cfg(unix)]
    #[test]
    fn a_closed_engine_does_not_start_again() {
        let fake = FakeHost::new("closed");
        let e = fake.engine(Duration::from_secs(10));
        assert!(matches!(e.start(|| fake.opts("ready")), Phase::Ready { .. }));
        e.close(&|_| {});
        assert!(matches!(e.start(|| fake.opts("ready")), Phase::Failed { .. }));
        assert_eq!(fake.pids().len(), 1);
        assert!(!e.owns_child());
    }

    /// A key saved while a start waited for the one before must reach the engine: the start
    /// reads the keys again, under the lock, when they changed after it first read them.
    #[cfg(unix)]
    #[test]
    fn a_start_reads_the_keys_again_if_they_changed_while_it_waited() {
        let fake = std::sync::Arc::new(FakeHost::new("order"));
        let e = std::sync::Arc::new(fake.engine(Duration::from_millis(600)));
        let first = {
            let (e, fake) = (e.clone(), fake.clone());
            std::thread::spawn(move || e.start(|| fake.opts("silent")))
        };
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(e.phase(), Phase::Starting, "the first start is still waiting for its host");
        let reads = std::sync::atomic::AtomicUsize::new(0);
        let unlocked = std::sync::atomic::AtomicBool::new(true);
        let second = e.start(|| {
            if reads.fetch_add(1, Ordering::SeqCst) == 0 {
                e.keys_changed(); // a key saved just after this start read them
            } else if e.lifecycle.try_lock().is_err() {
                unlocked.store(false, Ordering::SeqCst);
            }
            fake.opts("ready")
        });
        assert!(matches!(first.join().unwrap(), Phase::Failed { .. }));
        assert_eq!(reads.load(Ordering::SeqCst), 2, "read again after the key change");
        assert!(unlocked.load(Ordering::SeqCst), "the second read ran under the engine's lock (a keychain prompt there holds up Quit)");
        assert!(matches!(second, Phase::Ready { .. }));
        let reads = std::sync::atomic::AtomicUsize::new(0);
        e.start(|| {
            reads.fetch_add(1, Ordering::SeqCst);
            fake.opts("ready")
        });
        assert_eq!(reads.load(Ordering::SeqCst), 1, "no change, no second read");
        e.stop(&|_| {});
    }

    /// Three keys pasted while the engine starts: one restart picks up all three, not three
    /// stop-and-start cycles one after another.
    #[cfg(unix)]
    #[test]
    fn key_changes_queued_during_a_start_restart_the_engine_once() {
        let fake = std::sync::Arc::new(FakeHost::new("coalesce"));
        let e = std::sync::Arc::new(fake.engine(Duration::from_secs(10)));
        let first = {
            let (e, fake) = (e.clone(), fake.clone());
            std::thread::spawn(move || e.start(|| fake.opts("slow")))
        };
        std::thread::sleep(Duration::from_millis(100));
        let told = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let restarts: Vec<_> = (0..3)
            .map(|_| e.keys_changed())
            .collect::<Vec<_>>()
            .into_iter()
            .map(|change| {
                let (e, fake, told) = (e.clone(), fake.clone(), told.clone());
                std::thread::spawn(move || {
                    e.restart_for_keys(change, || fake.opts("ready"), |_| 0, || {
                        told.fetch_add(1, Ordering::SeqCst);
                    })
                })
            })
            .collect();
        assert!(matches!(first.join().unwrap(), Phase::Ready { .. }));
        let done: Vec<_> = restarts.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(done.iter().filter(|o| matches!(o, KeyRestart::Restarted(_))).count(), 1, "{done:?}");
        assert_eq!(done.iter().filter(|o| matches!(o, KeyRestart::Covered(_))).count(), 2, "{done:?}");
        assert_eq!(fake.pids().len(), 2, "the first engine and one restart");
        assert_eq!(told.load(Ordering::SeqCst), 1, "the page hears of the one restart that runs");
        // A change no start has read yet still restarts.
        let change = e.keys_changed();
        assert!(matches!(e.restart_for_keys(change, || fake.opts("ready"), |_| 0, || {}), KeyRestart::Restarted(Phase::Ready { .. })));
        assert_eq!(fake.pids().len(), 3);
        e.stop(&|_| {});
    }

    /// The engine resumes interrupted jobs when it starts. A key saved during that start must
    /// not pause them: whether jobs run is asked of the engine once the start is done.
    #[cfg(unix)]
    #[test]
    fn a_key_saved_during_a_start_leaves_the_jobs_it_resumed_alone() {
        let fake = std::sync::Arc::new(FakeHost::new("resumed"));
        let e = std::sync::Arc::new(fake.engine(Duration::from_secs(10)));
        let first = {
            let (e, fake) = (e.clone(), fake.clone());
            std::thread::spawn(move || e.start(|| fake.opts("slow")))
        };
        std::thread::sleep(Duration::from_millis(100));
        let change = e.keys_changed();
        let mut asked = None;
        let outcome = e.restart_for_keys(
            change,
            || fake.opts("ready"),
            |port| {
                asked = Some(port);
                2
            },
            || panic!("no restart for a busy engine"),
        );
        assert!(matches!(first.join().unwrap(), Phase::Ready { .. }));
        assert_eq!(outcome, KeyRestart::Busy(2));
        assert_eq!(asked, Some(4999), "asked the engine that had just started");
        let pids = fake.pids();
        assert_eq!(pids.len(), 1, "not restarted");
        assert!(alive(pids[0]) && e.owns_child());
        // Idle: restarted.
        assert!(matches!(e.restart_for_keys(change, || fake.opts("ready"), |_| 0, || {}), KeyRestart::Restarted(Phase::Ready { .. })));
        assert_eq!(fake.pids().len(), 2);
        e.stop(&|_| {});
    }

    #[cfg(unix)]
    #[test]
    fn a_key_change_starts_nothing_when_no_engine_of_ours_runs() {
        let fake = FakeHost::new("notrunning");
        let e = fake.engine(Duration::from_secs(10));
        e.set_phase(Phase::Failed { message: "x".into() });
        let change = e.keys_changed();
        assert_eq!(e.restart_for_keys(change, || fake.opts("ready"), |_| panic!("no engine to ask"), || panic!("nothing to restart")), KeyRestart::NotRunning(Phase::Failed { message: "x".into() }));
        assert!(fake.pids().is_empty());
    }

    /// A key restart that waited for the lock while the app quit does nothing: no question
    /// to the engine, no stop, no keychain read again.
    #[cfg(unix)]
    #[test]
    fn a_key_restart_after_quitting_began_does_nothing() {
        let fake = FakeHost::new("closedkeys");
        let e = fake.engine(Duration::from_secs(10));
        assert!(matches!(e.start(|| fake.opts("ready")), Phase::Ready { .. }));
        e.closed.store(true, Ordering::SeqCst); // close() has begun and waits for the lock
        let change = e.keys_changed();
        let outcome = e.restart_for_keys(change, || fake.opts("ready"), |_| panic!("asked a quitting engine about its jobs"), || panic!("restarted while quitting"));
        assert!(matches!(outcome, KeyRestart::NotRunning(_)), "{outcome:?}");
        assert!(e.owns_child(), "left for close() to stop");
        e.close(&|_| {});
        assert!(fake.pids().iter().all(|p| wait_dead(*p)));
    }

    /// The same for a key restart: when a key changed while it waited, it reads the keys
    /// again with the lock let go.
    #[cfg(unix)]
    #[test]
    fn a_key_restart_reads_changed_keys_again_without_the_lock() {
        let fake = FakeHost::new("restartread");
        let e = fake.engine(Duration::from_secs(10));
        assert!(matches!(e.start(|| fake.opts("ready")), Phase::Ready { .. }));
        let change = e.keys_changed();
        let reads = std::sync::atomic::AtomicUsize::new(0);
        let unlocked = std::sync::atomic::AtomicBool::new(true);
        let outcome = e.restart_for_keys(
            change,
            || {
                if reads.fetch_add(1, Ordering::SeqCst) == 0 {
                    e.keys_changed();
                } else if e.lifecycle.try_lock().is_err() {
                    unlocked.store(false, Ordering::SeqCst);
                }
                fake.opts("ready")
            },
            |_| 0,
            || {},
        );
        assert!(matches!(outcome, KeyRestart::Restarted(Phase::Ready { .. })), "{outcome:?}");
        assert_eq!(reads.load(Ordering::SeqCst), 2);
        assert!(unlocked.load(Ordering::SeqCst), "the second read ran under the engine's lock");
        e.stop(&|_| {});
    }

    /// Reading the keys can wait on the person (a keychain prompt). Quitting must not wait
    /// for that: the keys are read before the start takes the engine's lock.
    #[cfg(unix)]
    #[test]
    fn quitting_does_not_wait_for_a_start_that_is_still_reading_the_keys() {
        let fake = std::sync::Arc::new(FakeHost::new("slowkeys"));
        let e = std::sync::Arc::new(fake.engine(Duration::from_secs(10)));
        let start = {
            let (e, fake) = (e.clone(), fake.clone());
            std::thread::spawn(move || {
                e.start(|| {
                    std::thread::sleep(Duration::from_millis(800));
                    fake.opts("ready")
                })
            })
        };
        std::thread::sleep(Duration::from_millis(100));
        let t = Instant::now();
        e.close(&|_| {});
        assert!(t.elapsed() < Duration::from_millis(400), "quit waited {:?} for the keychain", t.elapsed());
        assert!(matches!(start.join().unwrap(), Phase::Failed { .. }));
        assert!(fake.pids().is_empty(), "no host started after quitting");
    }

    /// A relative folder would be looked up wherever the app was started (often the home
    /// folder), and the daemon would serve whatever index.html it found there.
    #[cfg(unix)]
    #[test]
    fn no_pages_folder_or_a_relative_one_fails_without_running_the_host() {
        let fake = FakeHost::new("noweb");
        let e = fake.engine(Duration::from_secs(10));
        for web_dir in [None, Some(PathBuf::from("web"))] {
            let phase = e.start(|| StartOptions { web_dir: web_dir.clone(), ..fake.opts("ready") });
            assert!(matches!(phase, Phase::Failed { ref message } if message.contains("its own pages")), "{phase:?}");
        }
        assert!(fake.pids().is_empty(), "no host ran");
        assert!(!e.owns_child());
    }

    #[cfg(unix)]
    #[test]
    fn a_crash_restart_reads_no_options_when_the_engine_runs() {
        let fake = FakeHost::new("ifstopped");
        let e = fake.engine(Duration::from_secs(10));
        assert!(matches!(e.start(|| fake.opts("ready")), Phase::Ready { .. }));
        assert_eq!(e.start_if_stopped(|| panic!("the keychain was read for nothing")), None);
        e.stop(&|_| {});
    }

    /// A panic while a lock is held must not take every later start, stop and quit with it
    /// (quitting closes the engine from RunEvent::Exit).
    #[cfg(unix)]
    #[test]
    fn a_panic_holding_the_engines_locks_does_not_break_quitting() {
        let fake = FakeHost::new("poison");
        let e = std::sync::Arc::new(fake.engine(Duration::from_secs(10)));
        assert!(matches!(e.start(|| fake.opts("ready")), Phase::Ready { .. }));
        let poison = e.clone();
        let _ = std::thread::spawn(move || {
            let _l = poison.lifecycle.lock().unwrap();
            let _c = poison.child.lock().unwrap();
            let _p = poison.phase.lock().unwrap();
            panic!("poison the engine's locks");
        })
        .join();
        assert!(e.lifecycle.is_poisoned());
        assert!(e.owns_child());
        assert!(matches!(e.phase(), Phase::Ready { .. }));
        assert!(matches!(e.start(|| fake.opts("ready")), Phase::Ready { .. }));
        assert_eq!(e.exited(), None);
        e.close(&|_| {});
        assert!(!e.owns_child());
        assert!(fake.pids().iter().all(|p| wait_dead(*p)));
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
