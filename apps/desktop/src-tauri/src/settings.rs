//! The app's own preferences (not secrets): a small JSON file in the app config folder.

use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Notify when a run needs the user or finishes.
    pub notifications: bool,
    /// Look for updates at start and once a day.
    pub auto_update: bool,
    /// The first-run check was seen and closed.
    pub onboarded: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { notifications: true, auto_update: true, onboarded: false }
    }
}

impl Settings {
    pub fn load(path: &Path) -> Settings {
        std::fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }

    /// Written to a temp file and renamed: a crash mid-write never leaves half a file.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self).expect("settings serialize"))?;
        std::fs::rename(tmp, path)
    }

    pub fn set(&mut self, key: &str, value: bool) -> Result<(), String> {
        match key {
            "notifications" => self.notifications = value,
            "autoUpdate" => self.auto_update = value,
            _ => return Err(format!("Unknown setting {key}.")),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_save_and_load() {
        let dir = std::env::temp_dir().join(format!("orchez-settings-{}", std::process::id()));
        let p = dir.join("settings.json");
        assert_eq!(Settings::load(&p), Settings::default());
        let mut s = Settings::default();
        s.set("notifications", false).unwrap();
        s.onboarded = true;
        s.save(&p).unwrap();
        assert_eq!(Settings::load(&p), s);
        assert!(s.set("onboarded", false).is_err(), "only user settings can be set from the UI");
        std::fs::write(&p, "{ broken").unwrap();
        assert_eq!(Settings::load(&p), Settings::default());
        // An older file without a field gets the default for it.
        std::fs::write(&p, r#"{"onboarded":true}"#).unwrap();
        assert_eq!(Settings::load(&p), Settings { onboarded: true, ..Settings::default() });
        std::fs::remove_dir_all(dir).unwrap();
    }
}
