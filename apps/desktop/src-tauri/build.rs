fn main() {
    // Listing the app's commands makes each one need an explicit permission, so only the
    // app's own pages (capabilities/local.json) can call them, never the daemon's web page.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
        "app_state",
        "run_checks",
        "finish_onboarding",
        "retry_start",
        "open_app",
        "list_keys",
        "set_key",
        "delete_key",
        "restart_engine",
        "get_settings",
        "set_setting",
        "set_autostart",
        "check_for_updates",
        "open_url",
        "open_logs",
        "open_settings",
    ])))
    .expect("failed to run the tauri build script");
}
