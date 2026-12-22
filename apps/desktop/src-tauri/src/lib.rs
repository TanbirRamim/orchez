//! Orchez for the desktop. A Tauri shell around the Orchez daemon: it starts the engine (a
//! Node single-executable sidecar) or reuses one already running, shows the daemon's web UI
//! in a native window, and adds what a browser tab can't: a menu-bar status, notifications,
//! a first-run check, API keys in the OS keychain, open at login and updates.

pub mod keys;
pub mod settings;
pub mod sidecar;
pub mod status;

use serde::Serialize;
use serde_json::{json, Value};
use settings::Settings;
use sidecar::{Engine, KeyRestart, Log, Phase, StartOptions};
use status::{RunLite, Summary};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{AboutMetadata, Menu, MenuBuilder, MenuItem, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;

const DOCS_URL: &str = "https://github.com/TanbirRamim/orchez#readme";
const ISSUES_URL: &str = "https://github.com/TanbirRamim/orchez/issues/new/choose";
const SITE_URL: &str = "https://orchez.tanbirramim.com";

/// Loaded into the daemon's page (not the app's own pages) on macOS: the window has no title
/// bar, so the sidebar's top row makes room for the traffic lights and moves the window.
const MAC_DAEMON_PAGE_SCRIPT: &str = r#"
(function () {
  if (location.hostname !== '127.0.0.1') return;
  var css = [
    'html.orchez-mac .side-head { padding-left: 86px !important; }',
    'html.orchez-mac .sidebar > .brand { padding: 15px 14px 10px 92px !important; min-height: 52px; box-sizing: border-box; }',
    'html.orchez-mac .side-head, html.orchez-mac .sidebar > .brand, html.orchez-mac .topbar { -webkit-user-select: none; user-select: none; cursor: default; }'
  ].join('\n');
  function apply() {
    document.documentElement.classList.add('orchez-desktop', 'orchez-mac');
    if (document.getElementById('orchez-desktop-style')) return;
    var s = document.createElement('style');
    s.id = 'orchez-desktop-style';
    s.textContent = css;
    document.head.appendChild(s);
  }
  if (document.head) apply(); else document.addEventListener('DOMContentLoaded', apply);
  var DRAG = '.side-head, .sidebar > .brand, .topbar, [data-drag-window]';
  var INTERACTIVE = 'button, a, input, textarea, select, label, summary, [role="button"], [role="tab"], [role="menuitem"], [contenteditable=""], [contenteditable="true"]';
  document.addEventListener('mousedown', function (e) {
    if (e.button !== 0 || !e.target || !e.target.closest) return;
    if (e.target.closest(INTERACTIVE) || !e.target.closest(DRAG)) return;
    var ipc = window.__TAURI_INTERNALS__;
    if (!ipc) return;
    e.preventDefault();
    ipc.invoke(e.detail === 2 ? 'plugin:window|internal_toggle_maximize' : 'plugin:window|start_dragging');
  });
})();
"#;

struct AppState {
    engine: Engine,
    settings: Mutex<Settings>,
    settings_path: PathBuf,
    log: Arc<Log>,
    summary: Mutex<Summary>,
    tray: Mutex<Option<(TrayIcon<Wry>, MenuItem<Wry>)>>,
    /// The daemon's port while the main window shows its page; None on the app's own page
    /// (until the engine is ready). Kept through a restart (see window_navigation).
    daemon_page: Mutex<Option<u16>>,
    /// The port of someone's `orchez serve` that stopped answering the poll (see window_phase).
    unanswered: Mutex<Option<u16>>,
    quitting: Mutex<bool>,
}

fn state(app: &AppHandle) -> tauri::State<'_, AppState> {
    app.state::<AppState>()
}

fn log(app: &AppHandle, line: &str) {
    state(app).log.write(line);
}

fn local_url(path: &str) -> Url {
    // How Tauri serves the app's own files on each platform.
    let base = if cfg!(windows) { "http://tauri.localhost/" } else { "tauri://localhost/" };
    Url::parse(base).unwrap().join(path).unwrap()
}

fn daemon_url(port: u16) -> Url {
    Url::parse(&format!("http://127.0.0.1:{port}/")).unwrap()
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("main")
}

fn show_main(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn keychain_env(app: &AppHandle) -> Vec<(String, String)> {
    match keys::env_vars(&keys::Keychain::default()) {
        Ok(v) => v,
        Err(e) => {
            log(app, &format!("keychain: {e}"));
            vec![]
        }
    }
}

fn emit_phase(app: &AppHandle) {
    let phase = state(app).engine.phase();
    let _ = app.emit("engine", &phase);
}

/// Show the daemon's page in the main window (after the first-run check, or right away).
fn open_daemon_page(app: &AppHandle) {
    if let Phase::Ready { port, .. } = state(app).engine.phase() {
        if let Some(w) = main_window(app) {
            // First: the navigation check lets only this port into the window.
            *state(app).daemon_page.lock().unwrap() = Some(port);
            let _ = w.navigate(daemon_url(port));
        }
    }
}

fn start_options(app: &AppHandle) -> StartOptions {
    let log_ref = state(app).log.clone();
    let web_dir = match app.path().resource_dir() {
        Ok(res) => Some(res.join("web")),
        Err(e) => {
            let exe = std::env::current_exe().and_then(|p| p.canonicalize()).ok();
            let dir = exe.as_deref().and_then(web_dir_beside_exe);
            log_ref.write(&format!("resource folder not found ({e}); pages beside the app: {dir:?}"));
            dir
        }
    };
    let version = app.package_info().version.to_string();
    let env = keychain_env(app);
    StartOptions { web_dir, version, env, log: Box::new(move |l| log_ref.write(l)) }
}

/// Where the bundled pages are, worked out from the app's own executable. Tauri won't give the
/// resource folder when the app was started through a symbolic link (`/tmp` on macOS is one).
/// None if they aren't there: the engine then doesn't start (a relative "web" would be looked
/// up in the folder the app was started from).
fn web_dir_beside_exe(exe: &std::path::Path) -> Option<PathBuf> {
    let dir = exe.parent()?;
    let candidates = if cfg!(target_os = "macos") {
        vec![dir.parent()?.join("Resources").join("web")]
    } else {
        // Windows and a plain folder: beside the exe. The .deb and the AppImage: usr/bin and usr/lib/Orchez.
        let mut c = vec![dir.join("web")];
        if cfg!(target_os = "linux") {
            if let Some(usr) = dir.parent() {
                c.push(usr.join("lib").join("Orchez").join("web"));
            }
        }
        c
    };
    candidates.into_iter().find(|web| web.join("index.html").is_file())
}

/// Start (or find) the engine, then show it. A running engine of ours is stopped first; the
/// engine makes sure two starts never overlap. Blocking: runs on its own thread.
fn start_engine(app: &AppHandle) {
    let phase = state(app).engine.start(|| start_options(app));
    after_start(app, phase);
}

/// The crash restart: start the engine unless a retry or restart already brought it back.
fn start_engine_if_stopped(app: &AppHandle) {
    match state(app).engine.start_if_stopped(|| start_options(app)) {
        Some(phase) => after_start(app, phase),
        None => log(app, "engine already running again: no restart needed"),
    }
}

fn after_start(app: &AppHandle, phase: Phase) {
    log(app, &format!("engine phase: {}", serde_json::to_string(&phase).unwrap_or_default()));
    emit_phase(app);
    match phase {
        Phase::Ready { .. } => {
            let onboarded = state(app).settings.lock().unwrap().onboarded;
            if onboarded {
                open_daemon_page(app);
            }
        }
        Phase::Failed { .. } => {
            // Back to the app's own page, which explains what happened and offers a retry.
            if state(app).daemon_page.lock().unwrap().take().is_some() {
                if let Some(w) = main_window(app) {
                    let _ = w.navigate(local_url("index.html"));
                }
            }
        }
        Phase::Starting => {}
    }
}

fn restart_engine_blocking(app: &AppHandle) {
    // Say "starting" now: stopping a busy engine can take a while. start() stops it.
    state(app).engine.set_phase(Phase::Starting);
    emit_phase(app);
    start_engine(app);
}

// ---------------------------------------------------------------------------------- status

fn fetch_runs(port: u16) -> Result<Vec<RunLite>, String> {
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(3)).build();
    agent.get(&format!("http://127.0.0.1:{port}/api/runs")).call().map_err(|e| e.to_string())?.into_json::<Vec<RunLite>>().map_err(|e| e.to_string())
}

fn set_tray(app: &AppHandle, summary: Summary, label: Option<&str>) {
    if let Some((tray, item)) = state(app).tray.lock().unwrap().as_ref() {
        let text = label.map(String::from).unwrap_or_else(|| summary.label());
        let _ = item.set_text(&text);
        let _ = tray.set_tooltip(Some(format!("Orchez: {text}")));
        let icon = if summary.needs_you > 0 { include_bytes!("../icons/tray-attention.png").as_slice() } else { include_bytes!("../icons/tray.png").as_slice() };
        if let Ok(img) = tauri::image::Image::from_bytes(icon) {
            let _ = tray.set_icon_templated(Some(img));
        }
        // macOS shows a number next to the icon while agents work.
        #[cfg(target_os = "macos")]
        let _ = tray.set_title(if summary.active > 0 { Some(summary.active.to_string()) } else { None });
    }
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    if !state(app).settings.lock().unwrap().notifications {
        return;
    }
    // Someone looking at the window already sees it.
    if let Some(w) = main_window(app) {
        if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
            log(app, &format!("notification skipped (window focused): {title}"));
            return;
        }
    }
    log(app, &format!("notification: {title} | {body}"));
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        log(app, &format!("notification failed: {e}"));
    }
}

/// After this long without a crash, the engine gets its full three restarts again.
const RESTART_WINDOW: Duration = Duration::from_secs(10 * 60);

/// The engine's crash count after one more crash: crashes far apart don't add up, so three
/// crashes over a few days never turn the automatic restart off for good.
fn next_restart_count(count: u32, since_last_crash: Option<Duration>) -> u32 {
    match since_last_crash {
        Some(d) if d < RESTART_WINDOW => count + 1,
        _ => 1,
    }
}

/// Watch the daemon: the tray, notifications, and recovery if the engine goes away.
fn poll_loop(app: AppHandle) {
    let mut prev: HashMap<String, (String, bool)> = HashMap::new();
    let mut seeded = false;
    let mut failures = 0u32;
    let mut last_crash: Option<Instant> = None;
    loop {
        std::thread::sleep(Duration::from_secs(2));
        if *state(&app).quitting.lock().unwrap() {
            return;
        }
        let st = state(&app);
        if let Some(status) = st.engine.exited() {
            log(&app, &format!("engine exited on its own ({status})"));
            let n = {
                let mut r = st.engine.restarts.lock().unwrap();
                *r = next_restart_count(*r, last_crash.map(|t| t.elapsed()));
                *r
            };
            last_crash = Some(Instant::now());
            if n <= 3 {
                set_tray(&app, Summary::default(), Some("Restarting the engine…"));
                start_engine_if_stopped(&app);
            } else {
                st.engine.set_phase(Phase::Failed { message: format!("The Orchez engine stopped unexpectedly ({status}) and kept stopping after restarts.") });
                emit_phase(&app);
                set_tray(&app, Summary::default(), Some("Engine stopped"));
                if let Some(w) = main_window(&app) {
                    let _ = w.navigate(local_url("index.html"));
                }
                *st.daemon_page.lock().unwrap() = None;
            }
            continue;
        }
        let Phase::Ready { port, owned, .. } = st.engine.phase() else {
            continue;
        };
        match fetch_runs(port) {
            Ok(runs) => {
                failures = 0;
                *st.unanswered.lock().unwrap() = None;
                let summary = status::summarize(&runs);
                *st.summary.lock().unwrap() = summary;
                set_tray(&app, summary, None);
                for n in status::notices(&prev, seeded, &runs) {
                    notify(&app, &n.title, &n.body);
                }
                prev = status::snapshot(&runs);
                seeded = true;
            }
            Err(e) => {
                failures += 1;
                if !owned && st.unanswered.lock().unwrap().replace(port).is_none() {
                    log(&app, &format!("the Orchez on port {port} did not answer: its page stays out of the window until it does"));
                }
                if failures == 3 {
                    log(&app, &format!("the daemon on port {port} stopped answering: {e}"));
                    set_tray(&app, Summary::default(), Some("Reconnecting…"));
                    if !owned {
                        // The terminal's `orchez serve` went away: run our own engine instead.
                        start_engine_if_stopped(&app);
                        if state(&app).settings.lock().unwrap().onboarded {
                            open_daemon_page(&app);
                        }
                        failures = 0;
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------------- quit

fn quit(app: &AppHandle) {
    let active = state(app).summary.lock().unwrap().active;
    let owned = state(app).engine.owns_child();
    if owned && active > 0 {
        let app = app.clone();
        std::thread::spawn(move || {
            let jobs = if active == 1 { "1 job is".to_string() } else { format!("{active} jobs are") };
            let ok = app
                .dialog()
                .message(format!("{jobs} running. They pause now and pick up where they left off the next time Orchez starts."))
                .title("Quit Orchez?")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom("Quit".into(), "Cancel".into()))
                .blocking_show();
            if ok {
                app.exit(0);
            }
        });
    } else {
        app.exit(0);
    }
}

#[derive(Debug, PartialEq)]
enum Close {
    Hide,
    Quit,
    Close,
}

/// Closing the main window keeps Orchez in the menu bar; jobs keep running. With no menu bar
/// icon there would be no way back, so it quits instead, asking first like Quit does.
fn on_close(label: &str, has_tray: bool, quitting: bool) -> Close {
    match (label, has_tray, quitting) {
        (_, _, true) => Close::Close,
        ("main", true, _) => Close::Hide,
        ("main", false, _) => Close::Quit,
        _ => Close::Close,
    }
}

fn shutdown(app: &AppHandle) {
    let st = state(app);
    {
        let mut q = st.quitting.lock().unwrap();
        if *q {
            return;
        }
        *q = true;
    }
    log(app, "quit: stopping the engine");
    let l = st.log.clone();
    st.engine.close(&move |s| l.write(s));
    log(app, "quit: done");
}

// ---------------------------------------------------------------------------------- updates

async fn check_updates(app: AppHandle, interactive: bool) -> Result<String, String> {
    let current = app.package_info().version.to_string();
    // On Windows the installer exits the app from inside download_and_install, so the code
    // after it never runs: stop the engine in the updater's exit hook, before the installer
    // replaces a running orchez-host.exe. (The hook replaces the default one, so it also does
    // the default cleanup.)
    let hook = app.clone();
    let updater = app
        .updater_builder()
        .on_before_exit(move || {
            shutdown(&hook);
            hook.cleanup_before_exit();
        })
        .build()
        .map_err(|e| e.to_string())?;
    let found = updater.check().await;
    match found {
        Ok(Some(update)) => {
            let version = update.version.clone();
            log(&app, &format!("update available: {version}"));
            let a = app.clone();
            let v = version.clone();
            let install = tauri::async_runtime::spawn_blocking(move || {
                a.dialog()
                    .message(format!("You have {current}. Orchez restarts to finish, and running jobs pick up where they left off."))
                    .title(format!("Orchez {v} is available"))
                    .buttons(MessageDialogButtons::OkCancelCustom("Install and Restart".into(), "Later".into()))
                    .blocking_show()
            })
            .await
            .unwrap_or(false);
            if !install {
                return Ok(format!("available:{version}"));
            }
            update.download_and_install(|_, _| {}, || {}).await.map_err(|e| format!("The update could not be installed: {e}"))?;
            shutdown(&app);
            app.restart();
        }
        Ok(None) => {
            if interactive {
                let a = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    a.dialog().message(format!("Orchez {current} is the newest version.")).title("You're up to date").blocking_show();
                });
            }
            Ok("current".into())
        }
        Err(e) => {
            log(&app, &format!("update check failed: {e}"));
            if interactive {
                let a = app.clone();
                let msg = e.to_string();
                tauri::async_runtime::spawn_blocking(move || {
                    a.dialog().message(format!("Orchez could not reach the update server. Try again later.\n\n{msg}")).title("Couldn't check for updates").kind(MessageDialogKind::Warning).blocking_show();
                });
            }
            Err(e.to_string())
        }
    }
}

fn update_loop(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio_sleep(Duration::from_secs(20)).await;
        loop {
            if state(&app).settings.lock().unwrap().auto_update {
                let _ = check_updates(app.clone(), false).await;
            }
            tokio_sleep(Duration::from_secs(24 * 60 * 60)).await;
        }
    });
}

async fn tokio_sleep(d: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await;
}

// ---------------------------------------------------------------------------------- commands

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    engine: Phase,
    onboarded: bool,
    version: String,
    platform: &'static str,
    log_dir: String,
}

#[tauri::command]
fn app_state(app: AppHandle) -> AppInfo {
    let st = state(&app);
    let onboarded = st.settings.lock().unwrap().onboarded;
    AppInfo {
        engine: st.engine.phase(),
        onboarded,
        version: app.package_info().version.to_string(),
        platform: std::env::consts::OS,
        log_dir: st.log.dir().to_string_lossy().into(),
    }
}

#[tauri::command]
async fn run_checks(app: AppHandle, fresh: bool) -> Result<Value, String> {
    let env = keychain_env(&app);
    tauri::async_runtime::spawn_blocking(move || sidecar::run_checks(fresh, &env)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn finish_onboarding(app: AppHandle) -> Result<(), String> {
    let st = state(&app);
    let mut s = st.settings.lock().unwrap();
    s.onboarded = true;
    s.save(&st.settings_path).map_err(|e| e.to_string())?;
    drop(s);
    open_daemon_page(&app);
    Ok(())
}

#[tauri::command]
fn open_app(app: AppHandle) {
    show_main(&app);
    open_daemon_page(&app);
}

#[tauri::command]
fn retry_start(app: AppHandle) {
    *state(&app).engine.restarts.lock().unwrap() = 0;
    std::thread::spawn(move || restart_engine_blocking(&app));
}

#[tauri::command]
fn restart_engine(app: AppHandle) {
    std::thread::spawn(move || restart_engine_blocking(&app));
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct KeysView {
    keys: Vec<keys::KeyInfo>,
    error: Option<String>,
}

#[tauri::command]
async fn list_keys() -> KeysView {
    tauri::async_runtime::spawn_blocking(|| match keys::list(&keys::Keychain::default()) {
        Ok(keys) => KeysView { keys, error: None },
        // Still list the providers (none saved) so the page keeps its shape; Add is disabled.
        Err(e) => KeysView { keys: keys::PROVIDERS.iter().map(|(env, label, url)| keys::KeyInfo { env: env.to_string(), label: label.to_string(), url: url.to_string(), set: false, hint: None }).collect(), error: Some(e.to_string()) },
    })
    .await
    .unwrap_or(KeysView { keys: vec![], error: Some("The keychain did not answer.".into()) })
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct KeyChange {
    /// The engine was restarted with the new keys.
    restarted: bool,
    /// Jobs running right now (the engine was left alone).
    active: usize,
    /// The engine is someone's `orchez serve`: keys saved here don't reach it.
    external: bool,
}

/// What the keys page says after a change: from the phase the start ended in, since a start
/// can find someone's `orchez serve` and leave it alone (the key never reaches it).
fn key_change(outcome: &KeyRestart) -> KeyChange {
    let none = KeyChange { restarted: false, active: 0, external: false };
    match outcome {
        KeyRestart::Restarted(phase) | KeyRestart::Covered(phase) => match phase {
            Phase::Ready { owned: true, .. } => KeyChange { restarted: true, ..none },
            Phase::Ready { owned: false, .. } => KeyChange { external: true, ..none },
            _ => none,
        },
        KeyRestart::Busy(n) => KeyChange { active: *n, ..none },
        KeyRestart::NotRunning(Phase::Ready { owned: false, .. }) => KeyChange { external: true, ..none },
        KeyRestart::NotRunning(_) => none,
    }
}

/// Jobs running on the engine at `port`: asked now, since the last poll may predate a start
/// that resumed some. The last poll's count if the engine doesn't answer.
fn active_jobs(app: &AppHandle, port: u16) -> usize {
    match fetch_runs(port) {
        Ok(runs) => status::summarize(&runs).active,
        Err(e) => {
            log(app, &format!("keys: could not ask the engine about running jobs: {e}"));
            state(app).summary.lock().unwrap().active
        }
    }
}

/// Apply changed keys: restart our engine unless jobs are running (after a start under way,
/// which may resume some). Waits for the restart, so the page says what really happened.
async fn after_key_change(app: AppHandle) -> KeyChange {
    let change = state(&app).engine.keys_changed();
    tauri::async_runtime::spawn_blocking(move || {
        // The keys page says "restarting" while the engine stops and starts.
        let outcome = state(&app).engine.restart_for_keys(change, || start_options(&app), |port| active_jobs(&app, port), || {
            let _ = app.emit("keys-restarting", ());
        });
        log(&app, &format!("keys: change {change}: {outcome:?}"));
        if let KeyRestart::Restarted(phase) = &outcome {
            // Also moves the window to the new engine's page.
            after_start(&app, phase.clone());
        }
        key_change(&outcome)
    })
    .await
    .unwrap_or(KeyChange { restarted: false, active: 0, external: false })
}

#[tauri::command]
async fn set_key(app: AppHandle, env: String, value: String) -> Result<KeyChange, String> {
    tauri::async_runtime::spawn_blocking(move || keys::set(&keys::Keychain::default(), &env, &value).map_err(|e| e.to_string())).await.map_err(|e| e.to_string())??;
    Ok(after_key_change(app).await)
}

#[tauri::command]
async fn delete_key(app: AppHandle, env: String) -> Result<KeyChange, String> {
    tauri::async_runtime::spawn_blocking(move || keys::delete(&keys::Keychain::default(), &env).map_err(|e| e.to_string())).await.map_err(|e| e.to_string())??;
    Ok(after_key_change(app).await)
}

#[tauri::command]
fn get_settings(app: AppHandle) -> Value {
    let s = state(&app).settings.lock().unwrap().clone();
    let autostart = app.autolaunch().is_enabled().unwrap_or(false);
    json!({ "notifications": s.notifications, "autoUpdate": s.auto_update, "autostart": autostart })
}

#[tauri::command]
fn set_setting(app: AppHandle, key: String, value: bool) -> Result<(), String> {
    let st = state(&app);
    let mut s = st.settings.lock().unwrap();
    s.set(&key, value)?;
    s.save(&st.settings_path).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let a = app.autolaunch();
    if enabled { a.enable() } else { a.disable() }.map_err(|e| format!("Could not change the login item: {e}"))?;
    a.is_enabled().map_err(|e| e.to_string())
}

#[tauri::command]
async fn check_for_updates(app: AppHandle) -> Result<String, String> {
    check_updates(app, true).await
}

#[tauri::command]
fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    if !url.starts_with("https://") {
        return Err("Only https links open from here.".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
fn open_logs(app: AppHandle) -> Result<(), String> {
    let dir = state(&app).log.dir();
    app.opener().open_path(dir.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------------- windows and menus


#[tauri::command]
fn open_settings(app: AppHandle, page: Option<String>) {
    let page = match page.as_deref() {
        Some(p @ ("general" | "keys" | "check")) => p.to_string(),
        _ => "general".into(),
    };
    open_settings_page(&app, &page);
}

fn open_settings_page(app: &AppHandle, page: &str) {
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        let _ = w.emit("settings-page", page);
        return;
    }
    let b = WebviewWindowBuilder::new(app, "settings", WebviewUrl::App(format!("index.html#/settings/{page}").into()))
        .title("Settings")
        .inner_size(780.0, 620.0)
        .min_inner_size(680.0, 520.0)
        .resizable(true)
        .minimizable(false)
        .maximizable(false);
    #[cfg(target_os = "macos")]
    let b = b.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true).traffic_light_position(tauri::LogicalPosition::new(18.0, 22.0));
    if let Err(e) = b.build() {
        log(app, &format!("settings window: {e}"));
    }
}

fn new_job(app: &AppHandle) {
    show_main(app);
    if state(app).daemon_page.lock().unwrap().is_some() {
        if let Some(w) = main_window(app) {
            let _ = w.eval("location.hash = '#/new'");
        }
    }
}

fn reload(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.eval("location.reload()");
    }
}

fn open_external(app: &AppHandle, url: &str) {
    let _ = app.opener().open_url(url, None::<&str>);
}

fn on_menu(app: &AppHandle, id: &str) {
    match id {
        "open" => show_main(app),
        "new-job" => new_job(app),
        "settings" => open_settings_page(app, "general"),
        "updates" => {
            let a = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = check_updates(a, true).await;
            });
        }
        "reload" => reload(app),
        "docs" => open_external(app, DOCS_URL),
        "issues" => open_external(app, ISSUES_URL),
        "site" => open_external(app, SITE_URL),
        "logs" => {
            let _ = open_logs(app.clone());
        }
        "quit" => quit(app),
        _ => {}
    }
}

fn app_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let version = app.package_info().version.to_string();
    let about = AboutMetadata {
        name: Some("Orchez".into()),
        version: Some(version.clone()),
        short_version: Some(String::new()),
        copyright: Some("Copyright 2026 Tanbir Hossain Ramim. MIT License.".into()),
        website: Some(SITE_URL.into()),
        website_label: Some("orchez.tanbirramim.com".into()),
        credits: Some("A small team of AI agents on a shared task board.".into()),
        ..Default::default()
    };
    let settings = MenuItemBuilder::with_id("settings", if cfg!(target_os = "macos") { "Settings…" } else { "Settings" }).accelerator("CmdOrCtrl+,").build(app)?;
    let updates = MenuItemBuilder::with_id("updates", "Check for Updates…").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", if cfg!(target_os = "macos") { "Quit Orchez" } else { "Quit" }).accelerator("CmdOrCtrl+Q").build(app)?;
    let new_job = MenuItemBuilder::with_id("new-job", "New Job").accelerator("CmdOrCtrl+N").build(app)?;
    let about_item = PredefinedMenuItem::about(app, Some("About Orchez"), Some(about))?;

    let mut menu = MenuBuilder::new(app);
    #[cfg(target_os = "macos")]
    {
        let app_sub = SubmenuBuilder::new(app, "Orchez")
            .item(&about_item)
            .item(&updates)
            .separator()
            .item(&settings)
            .separator()
            .services()
            .separator()
            .hide()
            .hide_others()
            .show_all()
            .separator()
            .item(&quit)
            .build()?;
        let file = SubmenuBuilder::new(app, "File").item(&new_job).separator().close_window().build()?;
        menu = menu.item(&app_sub).item(&file);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let file = SubmenuBuilder::new(app, "File").item(&new_job).separator().item(&settings).separator().item(&quit).build()?;
        menu = menu.item(&file);
    }
    let edit = SubmenuBuilder::new(app, "Edit").undo().redo().separator().cut().copy().paste().select_all().build()?;
    let reload = MenuItemBuilder::with_id("reload", "Reload").accelerator("CmdOrCtrl+R").build(app)?;
    let view = SubmenuBuilder::new(app, "View").item(&reload).separator().fullscreen().build()?;
    let open = MenuItemBuilder::with_id("open", "Orchez").accelerator("CmdOrCtrl+0").build(app)?;
    let window = SubmenuBuilder::new(app, "Window").minimize().maximize().separator().item(&open).build()?;
    let docs = MenuItemBuilder::with_id("docs", "Orchez Documentation").build(app)?;
    let issues = MenuItemBuilder::with_id("issues", "Report an Issue…").build(app)?;
    let site = MenuItemBuilder::with_id("site", "Orchez Website").build(app)?;
    let logs = MenuItemBuilder::with_id("logs", "Show Logs").build(app)?;
    let help = SubmenuBuilder::new(app, "Help").item(&docs).item(&issues).separator().item(&site).item(&logs);
    #[cfg(not(target_os = "macos"))]
    let help = help.separator().item(&updates).item(&about_item);
    menu.item(&edit).item(&view).item(&window).item(&help.build()?).build()
}

/// On Linux the tray needs an appindicator library, which the tray crate loads at run time
/// and panics without (an abort, in a release build). The .deb depends on it; an AppImage or
/// a desktop without it gets no tray instead of no app.
#[cfg(target_os = "linux")]
fn tray_supported() -> Result<(), String> {
    const LIBS: [&str; 4] = ["libayatana-appindicator3.so.1", "libappindicator3.so.1", "libayatana-appindicator3.so", "libappindicator3.so"];
    // SAFETY: these libraries run no code of their own when loaded; the handle is dropped at once.
    if LIBS.iter().any(|name| unsafe { libloading::Library::new(*name) }.is_ok()) {
        Ok(())
    } else {
        Err("no appindicator library (install libayatana-appindicator3-1)".into())
    }
}

#[cfg(not(target_os = "linux"))]
fn tray_supported() -> Result<(), String> {
    Ok(())
}

fn build_tray(app: &AppHandle) -> Result<(), String> {
    tray_supported()?;
    build_tray_menu(app).map_err(|e| e.to_string())
}

fn build_tray_menu(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItemBuilder::with_id("status", "Starting…").enabled(false).build(app)?;
    let menu = MenuBuilder::new(app)
        .item(&status)
        .separator()
        .item(&MenuItemBuilder::with_id("open", "Open Orchez").build(app)?)
        .item(&MenuItemBuilder::with_id("new-job", "New Job").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("settings", if cfg!(target_os = "macos") { "Settings…" } else { "Settings" }).build(app)?)
        .item(&MenuItemBuilder::with_id("updates", "Check for Updates…").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("quit", "Quit Orchez").build(app)?)
        .build()?;
    let tray = TrayIconBuilder::with_id("orchez")
        .icon_templated(tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?)
        .tooltip("Orchez")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .build(app)?;
    *state(app).tray.lock().unwrap() = Some((tray, status));
    Ok(())
}

#[derive(Debug, PartialEq)]
enum Nav {
    /// The app's own pages and the daemon's: load in the window.
    Stay,
    /// Everything else a link may go to, a run's page on its own local port included.
    Browser,
    Block,
}

/// Where a navigation in the main window goes. Only the app's own origin (`app`, see
/// local_url) and the daemon's (http://127.0.0.1 on its port, the page the window's capability
/// is for) load in the window, matched exactly: other ports and other local servers open in the
/// browser.
fn navigation(url: &Url, app: &Url, daemon_port: Option<u16>) -> Nav {
    let host = url.host_str();
    let app_origin = url.scheme() == app.scheme() && host == app.host_str() && url.port() == app.port();
    if app_origin || url.scheme() == "about" {
        return Nav::Stay;
    }
    let daemon = url.scheme() == "http" && host == Some("127.0.0.1") && daemon_port.is_some() && url.port() == daemon_port;
    if daemon {
        return Nav::Stay;
    }
    let local = matches!(host, Some("127.0.0.1" | "localhost"));
    match url.scheme() {
        "https" => Nav::Browser,
        "http" if local => Nav::Browser,
        _ => Nav::Block,
    }
}

/// A navigation in the main window, given the engine's state. Only a ready engine's port loads.
/// While it restarts, the port the window's page came from does nothing: nothing of ours is on
/// it (anything may bind it), and Reload shouldn't open the browser either. The window moves
/// to the new engine once it is ready.
fn window_navigation(url: &Url, app: &Url, daemon_page: Option<u16>, phase: &Phase) -> Nav {
    let ready = match phase {
        Phase::Ready { port, .. } => Some(*port),
        _ => None,
    };
    let nav = navigation(url, app, ready);
    let held = ready.is_none() && daemon_page.is_some() && url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port() == daemon_page;
    if held {
        Nav::Block
    } else {
        nav
    }
}

/// The engine as the window should see it. Someone's `orchez serve` that stopped answering
/// counts as starting from its first missed poll: the switch to our own engine waits for three,
/// and meanwhile another program could take its port.
fn window_phase(phase: Phase, unanswered: Option<u16>) -> Phase {
    match phase {
        Phase::Ready { port, owned: false, .. } if unanswered == Some(port) => Phase::Starting,
        p => p,
    }
}

fn build_main_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let opener = app.clone();
    let nav = app.clone();
    let loaded = app.clone();
    let b = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Orchez")
        .inner_size(1280.0, 820.0)
        .min_inner_size(960.0, 600.0)
        .visible(false)
        .on_navigation(move |url| {
            let st = state(&nav);
            let page = *st.daemon_page.lock().unwrap();
            let unanswered = *st.unanswered.lock().unwrap();
            match window_navigation(url, &local_url(""), page, &window_phase(st.engine.phase(), unanswered)) {
                Nav::Stay => true,
                Nav::Browser => {
                    let _ = nav.opener().open_url(url.as_str(), None::<&str>);
                    false
                }
                Nav::Block => false,
            }
        })
        .on_new_window(move |url, _| {
            if url.scheme() == "https" || url.scheme() == "http" {
                let _ = opener.opener().open_url(url.as_str(), None::<&str>);
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |_w, p| {
            if let tauri::webview::PageLoadEvent::Finished = p.event() {
                log(&loaded, &format!("page loaded: {}", p.url()));
            }
        });
    #[cfg(target_os = "macos")]
    let b = b
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(18.0, 20.0))
        .initialization_script(MAC_DAEMON_PAGE_SCRIPT);
    b.build()
}

pub fn run() {
    let app = tauri::Builder::default()
        // First: a second launch hands over to this one and exits.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            log(app, "second launch: focusing the window");
            show_main(app);
        }))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::VISIBLE)
                .with_denylist(&["settings"])
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            app_state,
            run_checks,
            finish_onboarding,
            retry_start,
            open_app,
            list_keys,
            set_key,
            delete_key,
            restart_engine,
            get_settings,
            set_setting,
            set_autostart,
            check_for_updates,
            open_url,
            open_logs,
            open_settings
        ])
        .on_menu_event(|app, e| on_menu(app, e.id().as_ref()))
        .on_window_event(|w, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                let st = state(w.app_handle());
                let has_tray = st.tray.lock().unwrap().is_some();
                let quitting = *st.quitting.lock().unwrap();
                match on_close(w.label(), has_tray, quitting) {
                    Close::Hide => {
                        api.prevent_close();
                        let _ = w.hide();
                    }
                    Close::Quit => {
                        api.prevent_close();
                        quit(w.app_handle());
                    }
                    Close::Close => {}
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let log_dir = app.path().app_log_dir()?;
            let settings_path = app.path().app_config_dir()?.join("settings.json");
            app.manage(AppState {
                engine: Engine::default(),
                settings: Mutex::new(Settings::load(&settings_path)),
                settings_path,
                log: Arc::new(Log::new(log_dir)),
                summary: Mutex::new(Summary::default()),
                tray: Mutex::new(None),
                daemon_page: Mutex::new(None),
                unanswered: Mutex::new(None),
                quitting: Mutex::new(false),
            });
            log(&handle, &format!("start: Orchez {} ({} {})", handle.package_info().version, std::env::consts::OS, std::env::consts::ARCH));
            handle.set_menu(app_menu(&handle)?)?;
            // Without a tray the app still works; closing the window then quits (see on_window_event).
            if let Err(e) = build_tray(&handle) {
                log(&handle, &format!("no menu bar icon: {e}"));
            }
            let w = build_main_window(&handle)?;
            let _ = w.show();
            let _ = w.set_focus();
            std::thread::spawn({
                let h = handle.clone();
                move || {
                    start_engine(&h);
                    poll_loop(h);
                }
            });
            update_loop(handle.clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Orchez");

    app.run(|app, event| match event {
        RunEvent::Exit => shutdown(app),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_main(app),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn web_dir_beside_exe_finds_the_bundled_pages() {
        let root = std::env::temp_dir().join(format!("oz-webdir-{}", std::process::id()));
        let (exe_dir, web) = if cfg!(target_os = "macos") {
            (root.join("Orchez.app/Contents/MacOS"), root.join("Orchez.app/Contents/Resources/web"))
        } else {
            (root.clone(), root.join("web"))
        };
        std::fs::create_dir_all(&exe_dir).unwrap();
        let exe = exe_dir.join("orchez-desktop");
        assert_eq!(super::web_dir_beside_exe(&exe), None, "no pages, no folder");
        std::fs::create_dir_all(&web).unwrap();
        std::fs::write(web.join("index.html"), "<!doctype html>").unwrap();
        assert_eq!(super::web_dir_beside_exe(&exe), Some(web));
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// The .deb and the AppImage put the app in usr/bin and its resources in usr/lib/Orchez.
    #[cfg(target_os = "linux")]
    #[test]
    fn web_dir_beside_exe_finds_the_linux_package_layout() {
        let root = std::env::temp_dir().join(format!("oz-webdir-linux-{}", std::process::id()));
        let (bin, web) = (root.join("usr/bin"), root.join("usr/lib/Orchez/web"));
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&web).unwrap();
        std::fs::write(web.join("index.html"), "<!doctype html>").unwrap();
        assert_eq!(super::web_dir_beside_exe(&bin.join("orchez-desktop")), Some(web));
        std::fs::remove_dir_all(&root).unwrap();
    }

    use super::*;

    #[test]
    fn only_the_daemons_port_loads_in_the_window() {
        let u = |s: &str| Url::parse(s).unwrap();
        let app = u("tauri://localhost/");
        assert_eq!(navigation(&u("http://127.0.0.1:4317/#/runs/x"), &app, Some(4317)), Nav::Stay);
        assert_eq!(navigation(&u("tauri://localhost/index.html"), &app, Some(4317)), Nav::Stay);
        assert_eq!(navigation(&u("about:blank"), &app, Some(4317)), Nav::Stay);
        // a run's page on its own server, or anything else on this computer: the browser
        assert_eq!(navigation(&u("http://127.0.0.1:51234/index.html"), &app, Some(4317)), Nav::Browser);
        assert_eq!(navigation(&u("http://localhost:3000/"), &app, Some(4317)), Nav::Browser);
        assert_eq!(navigation(&u("http://127.0.0.1:4317/"), &app, None), Nav::Browser, "no engine: nothing local is ours");
        assert_eq!(navigation(&u("https://github.com/TanbirRamim/orchez"), &app, Some(4317)), Nav::Browser);
        assert_eq!(navigation(&u("http://example.com/"), &app, Some(4317)), Nav::Block);
        assert_eq!(navigation(&u("file:///etc/passwd"), &app, Some(4317)), Nav::Block);
    }

    #[test]
    fn only_the_exact_app_and_daemon_origins_load_in_the_window() {
        let u = |s: &str| Url::parse(s).unwrap();
        let mac = u("tauri://localhost/");
        let win = u("http://tauri.localhost/");
        // The daemon binds 127.0.0.1 only; `localhost` may be ::1, where anyone can listen.
        assert_eq!(navigation(&u("http://localhost:4317/"), &mac, Some(4317)), Nav::Browser);
        assert_eq!(navigation(&u("http://[::1]:4317/"), &mac, Some(4317)), Nav::Block);
        assert_ne!(navigation(&u("https://127.0.0.1:4317/"), &mac, Some(4317)), Nav::Stay);
        // The app's own origin, and nothing that only looks like it.
        assert_eq!(navigation(&u("http://tauri.localhost/index.html"), &win, Some(4317)), Nav::Stay);
        assert_eq!(navigation(&u("http://tauri.localhost/index.html"), &mac, Some(4317)), Nav::Block, "on macOS and Linux this is a loopback server");
        assert_eq!(navigation(&u("http://tauri.localhost:8080/"), &win, Some(4317)), Nav::Block);
        assert_eq!(navigation(&u("http://tauri.localhost:4317/"), &mac, Some(4317)), Nav::Block);
        assert_ne!(navigation(&u("https://tauri.localhost/"), &win, Some(4317)), Nav::Stay);
        assert_eq!(navigation(&u("tauri://localhost/index.html"), &win, Some(4317)), Nav::Block);
        assert_eq!(navigation(&u("tauri://localhost:9000/"), &mac, Some(4317)), Nav::Block);
        assert_eq!(navigation(&u("tauri://evil/"), &mac, Some(4317)), Nav::Block);
    }

    #[test]
    fn while_the_engine_restarts_its_old_port_neither_loads_nor_opens_the_browser() {
        let u = |s: &str| Url::parse(s).unwrap();
        let app = u("tauri://localhost/");
        let ready = |port| Phase::Ready { port, owned: true, version: "0".into(), note: None, ms: 1 };
        let old = u("http://127.0.0.1:4317/");
        // Nothing of ours is on the old port while the engine restarts, and anything may bind
        // it: Reload does nothing instead of loading it or opening the browser.
        assert_eq!(window_navigation(&old, &app, Some(4317), &Phase::Starting), Nav::Block);
        assert_eq!(window_navigation(&old, &app, Some(4317), &Phase::Failed { message: "x".into() }), Nav::Block);
        assert_eq!(window_navigation(&u("http://127.0.0.1:5173/"), &app, Some(4317), &Phase::Starting), Nav::Browser);
        // Ready: only the live port, never a remembered one.
        assert_eq!(window_navigation(&old, &app, Some(4317), &ready(4317)), Nav::Stay);
        assert_eq!(window_navigation(&old, &app, Some(4317), &ready(4318)), Nav::Browser);
        assert_eq!(window_navigation(&u("http://127.0.0.1:4318/"), &app, Some(4317), &ready(4318)), Nav::Stay);
        assert_eq!(window_navigation(&u("http://127.0.0.1:4318/"), &app, None, &ready(4318)), Nav::Stay, "the first-run page opens the daemon's");
        assert_eq!(window_navigation(&old, &app, None, &Phase::Starting), Nav::Browser);
    }

    #[test]
    fn closing_the_main_window_without_a_tray_asks_like_quit_does() {
        assert_eq!(on_close("main", true, false), Close::Hide, "the menu bar icon brings it back");
        assert_eq!(on_close("main", false, false), Close::Quit, "through quit(), which asks while jobs run");
        assert_eq!(on_close("main", false, true), Close::Close, "already quitting");
        assert_eq!(on_close("main", true, true), Close::Close);
        assert_eq!(on_close("settings", false, false), Close::Close);
    }

    #[test]
    fn a_terminal_engine_that_stopped_answering_loses_the_window_at_once() {
        let u = |s: &str| Url::parse(s).unwrap();
        let app = u("tauri://localhost/");
        let page = u("http://127.0.0.1:4317/");
        let theirs = Phase::Ready { port: 4317, owned: false, version: "0".into(), note: None, ms: 1 };
        let ours = Phase::Ready { port: 4317, owned: true, version: "0".into(), note: None, ms: 1 };
        // Answering: it loads.
        assert_eq!(window_navigation(&page, &app, Some(4317), &window_phase(theirs.clone(), None)), Nav::Stay);
        // One unanswered poll: the port does nothing until a new engine is up (another program may take it).
        assert_eq!(window_phase(theirs.clone(), Some(4317)), Phase::Starting);
        assert_eq!(window_navigation(&page, &app, Some(4317), &window_phase(theirs.clone(), Some(4317))), Nav::Block);
        assert_eq!(window_phase(theirs.clone(), Some(4318)), theirs, "another port's silence says nothing about this one");
        assert_eq!(window_phase(ours.clone(), Some(4317)), ours, "our own engine gets the crash check instead");
    }

    #[test]
    fn what_the_keys_page_is_told_after_a_key_change() {
        let ready = |owned| Phase::Ready { port: 4317, owned, version: "0".into(), note: None, ms: 1 };
        let change = |restarted, active, external| KeyChange { restarted, active, external };
        assert_eq!(key_change(&KeyRestart::Restarted(ready(true))), change(true, 0, false));
        assert_eq!(key_change(&KeyRestart::Covered(ready(true))), change(true, 0, false), "a later start has the key");
        assert_eq!(key_change(&KeyRestart::Busy(2)), change(false, 2, false), "running jobs are not paused for a key");
        assert_eq!(key_change(&KeyRestart::NotRunning(ready(false))), change(false, 0, true), "a terminal's `orchez serve` is not ours to restart");
        assert_eq!(key_change(&KeyRestart::NotRunning(Phase::Failed { message: "x".into() })), change(false, 0, false), "Try Again reads the keys");
        // Said from where the start ended: a restart that found someone's `orchez serve` gave it no key.
        assert_eq!(key_change(&KeyRestart::Restarted(ready(false))), change(false, 0, true));
        assert_eq!(key_change(&KeyRestart::Covered(ready(false))), change(false, 0, true));
        assert_eq!(key_change(&KeyRestart::Restarted(Phase::Failed { message: "x".into() })), change(false, 0, false), "the app's page says the engine failed");
        assert_eq!(key_change(&KeyRestart::Covered(Phase::Starting)), change(false, 0, false));
    }

    #[test]
    fn crashes_close_together_add_up_and_far_apart_ones_start_over() {
        assert_eq!(next_restart_count(0, None), 1);
        assert_eq!(next_restart_count(1, Some(Duration::from_secs(5))), 2);
        assert_eq!(next_restart_count(3, Some(Duration::from_secs(60))), 4, "a fourth quick crash goes past the limit");
        assert_eq!(next_restart_count(3, Some(Duration::from_secs(2 * 24 * 3600))), 1, "crashes days apart never use up the restarts");
        assert_eq!(next_restart_count(2, Some(RESTART_WINDOW)), 1);
    }
}
