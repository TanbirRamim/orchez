//! Provider API keys, kept in the OS keychain (macOS Keychain, Windows Credential Manager,
//! the Secret Service on Linux) and never in a file. All keys live in one keychain item, so
//! an unsigned update (whose new signature macOS asks about again) prompts once, not per key.
//! The daemon gets them as environment variables when the app starts it.

use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::Mutex;

/// All keys share one keychain item, so every change is read, edit, write. Two quick saves
/// (two keys pasted one after the other) must not both read the old item: one would be lost.
static CHANGE: Mutex<()> = Mutex::new(());

fn change_lock() -> std::sync::MutexGuard<'static, ()> {
    CHANGE.lock().unwrap_or_else(|e| e.into_inner())
}

pub const SERVICE: &str = "com.tanbirramim.orchez";
pub const ACCOUNT: &str = "provider-api-keys";

/// The keys the settings screen offers: (environment variable, label, where to get one).
pub const PROVIDERS: &[(&str, &str, &str)] = &[
    ("ANTHROPIC_API_KEY", "Anthropic", "https://console.anthropic.com/settings/keys"),
    ("OPENAI_API_KEY", "OpenAI", "https://platform.openai.com/api-keys"),
    ("GEMINI_API_KEY", "Google Gemini", "https://aistudio.google.com/apikey"),
    ("OPENROUTER_API_KEY", "OpenRouter", "https://openrouter.ai/settings/keys"),
    ("NEBIUS_API_KEY", "Nebius Token Factory", "https://studio.nebius.com/settings/api-keys"),
];

#[derive(Debug, Clone, PartialEq)]
pub enum KeyError {
    /// No keychain to talk to (no Secret Service on Linux, a locked or denied keychain).
    Unavailable(String),
    Invalid(String),
}

impl std::fmt::Display for KeyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            KeyError::Unavailable(d) => write!(f, "The system keychain did not answer: {d}. Keys are only ever stored there, never in a file."),
            KeyError::Invalid(d) => write!(f, "{d}"),
        }
    }
}

/// Where the one secret blob lives. The real one is the OS keychain; tests use memory.
pub trait SecretStore {
    fn get(&self) -> Result<Option<String>, KeyError>;
    fn set(&self, value: &str) -> Result<(), KeyError>;
    fn delete(&self) -> Result<(), KeyError>;
}

pub struct Keychain {
    pub service: String,
    pub account: String,
}

impl Default for Keychain {
    fn default() -> Self {
        Keychain { service: SERVICE.into(), account: ACCOUNT.into() }
    }
}

fn unavailable(e: keyring::Error) -> KeyError {
    KeyError::Unavailable(e.to_string())
}

impl SecretStore for Keychain {
    fn get(&self) -> Result<Option<String>, KeyError> {
        let entry = keyring::Entry::new(&self.service, &self.account).map_err(unavailable)?;
        match entry.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(unavailable(e)),
        }
    }
    fn set(&self, value: &str) -> Result<(), KeyError> {
        keyring::Entry::new(&self.service, &self.account).map_err(unavailable)?.set_password(value).map_err(unavailable)
    }
    fn delete(&self) -> Result<(), KeyError> {
        match keyring::Entry::new(&self.service, &self.account).map_err(unavailable)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(unavailable(e)),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeyInfo {
    pub env: String,
    pub label: String,
    pub url: String,
    pub set: bool,
    /// The last four characters, to tell keys apart. The key itself never leaves the keychain
    /// except into the daemon's environment.
    pub hint: Option<String>,
}

fn load(store: &dyn SecretStore) -> Result<BTreeMap<String, String>, KeyError> {
    match store.get()? {
        None => Ok(BTreeMap::new()),
        // A damaged item is treated as empty rather than locking the user out of settings.
        Some(s) => Ok(serde_json::from_str(&s).unwrap_or_default()),
    }
}

fn save(store: &dyn SecretStore, map: &BTreeMap<String, String>) -> Result<(), KeyError> {
    if map.is_empty() {
        store.delete()
    } else {
        store.set(&serde_json::to_string(map).expect("a string map serializes"))
    }
}

fn known(env: &str) -> Result<(), KeyError> {
    if PROVIDERS.iter().any(|p| p.0 == env) {
        Ok(())
    } else {
        Err(KeyError::Invalid(format!("Unknown key {env}.")))
    }
}

pub fn list(store: &dyn SecretStore) -> Result<Vec<KeyInfo>, KeyError> {
    let map = load(store)?;
    Ok(PROVIDERS
        .iter()
        .map(|(env, label, url)| {
            let v = map.get(*env);
            KeyInfo {
                env: env.to_string(),
                label: label.to_string(),
                url: url.to_string(),
                set: v.is_some(),
                hint: v.map(|v| v.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect()),
            }
        })
        .collect())
}

pub fn set(store: &dyn SecretStore, env: &str, value: &str) -> Result<(), KeyError> {
    known(env)?;
    let v = value.trim();
    if v.is_empty() {
        return Err(KeyError::Invalid("Paste a key first.".into()));
    }
    if v.len() < 8 || v.len() > 512 || v.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(KeyError::Invalid("That doesn't look like an API key: it should be one line with no spaces.".into()));
    }
    let _g = change_lock();
    let mut map = load(store)?;
    map.insert(env.into(), v.into());
    save(store, &map)
}

pub fn delete(store: &dyn SecretStore, env: &str) -> Result<(), KeyError> {
    known(env)?;
    let _g = change_lock();
    let mut map = load(store)?;
    if map.remove(env).is_some() {
        save(store, &map)?;
    }
    Ok(())
}

/// The variables to give the daemon. Only known names: a tampered item can't set PATH.
pub fn env_vars(store: &dyn SecretStore) -> Result<Vec<(String, String)>, KeyError> {
    Ok(load(store)?.into_iter().filter(|(k, _)| known(k).is_ok()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Mem(RefCell<Option<String>>);
    impl SecretStore for Mem {
        fn get(&self) -> Result<Option<String>, KeyError> {
            Ok(self.0.borrow().clone())
        }
        fn set(&self, v: &str) -> Result<(), KeyError> {
            *self.0.borrow_mut() = Some(v.into());
            Ok(())
        }
        fn delete(&self) -> Result<(), KeyError> {
            *self.0.borrow_mut() = None;
            Ok(())
        }
    }

    struct Broken;
    impl SecretStore for Broken {
        fn get(&self) -> Result<Option<String>, KeyError> {
            Err(KeyError::Unavailable("no Secret Service on this session".into()))
        }
        fn set(&self, _: &str) -> Result<(), KeyError> {
            Err(KeyError::Unavailable("no Secret Service on this session".into()))
        }
        fn delete(&self) -> Result<(), KeyError> {
            Err(KeyError::Unavailable("no Secret Service on this session".into()))
        }
    }

    #[test]
    fn set_list_and_delete_keep_one_item() {
        let m = Mem::default();
        assert!(list(&m).unwrap().iter().all(|k| !k.set));
        set(&m, "ANTHROPIC_API_KEY", "  sk-ant-api03-abcdWXYZ \n").unwrap();
        set(&m, "OPENAI_API_KEY", "sk-proj-12345678").unwrap();
        let l = list(&m).unwrap();
        let a = l.iter().find(|k| k.env == "ANTHROPIC_API_KEY").unwrap();
        assert!(a.set);
        assert_eq!(a.hint.as_deref(), Some("WXYZ"));
        assert_eq!(env_vars(&m).unwrap(), vec![("ANTHROPIC_API_KEY".into(), "sk-ant-api03-abcdWXYZ".into()), ("OPENAI_API_KEY".into(), "sk-proj-12345678".into())]);
        delete(&m, "ANTHROPIC_API_KEY").unwrap();
        delete(&m, "OPENAI_API_KEY").unwrap();
        assert_eq!(*m.0.borrow(), None, "the last delete removes the keychain item");
    }

    #[test]
    fn bad_input_is_refused_before_touching_the_keychain() {
        let m = Mem::default();
        assert!(matches!(set(&m, "PATH", "/evil"), Err(KeyError::Invalid(_))));
        assert!(matches!(set(&m, "OPENAI_API_KEY", "   "), Err(KeyError::Invalid(_))));
        assert!(matches!(set(&m, "OPENAI_API_KEY", "sk two words"), Err(KeyError::Invalid(_))));
        assert!(matches!(set(&m, "OPENAI_API_KEY", "short"), Err(KeyError::Invalid(_))));
        assert_eq!(*m.0.borrow(), None);
    }

    #[test]
    fn a_tampered_item_cannot_set_other_variables() {
        let m = Mem(RefCell::new(Some(r#"{"PATH":"/tmp/evil","GEMINI_API_KEY":"AIzaSyExample01"}"#.into())));
        assert_eq!(env_vars(&m).unwrap(), vec![("GEMINI_API_KEY".into(), "AIzaSyExample01".into())]);
        let damaged = Mem(RefCell::new(Some("not json".into())));
        assert!(env_vars(&damaged).unwrap().is_empty());
    }

    #[test]
    fn keychain_unavailable_is_an_error_with_a_plain_message_and_no_fallback() {
        let e = set(&Broken, "OPENAI_API_KEY", "sk-proj-12345678").unwrap_err();
        assert!(matches!(e, KeyError::Unavailable(_)));
        assert!(e.to_string().contains("never in a file"));
        assert!(list(&Broken).is_err());
        assert!(env_vars(&Broken).is_err());
    }

    /// A store as slow as a keychain prompt, shared between threads.
    #[derive(Default)]
    struct Slow(std::sync::Mutex<Option<String>>);
    impl SecretStore for Slow {
        fn get(&self) -> Result<Option<String>, KeyError> {
            let v = self.0.lock().unwrap().clone();
            std::thread::sleep(std::time::Duration::from_millis(50));
            Ok(v)
        }
        fn set(&self, v: &str) -> Result<(), KeyError> {
            *self.0.lock().unwrap() = Some(v.into());
            Ok(())
        }
        fn delete(&self) -> Result<(), KeyError> {
            *self.0.lock().unwrap() = None;
            Ok(())
        }
    }

    #[test]
    fn two_keys_saved_at_once_are_both_kept() {
        let store = std::sync::Arc::new(Slow::default());
        let threads: Vec<_> = [("ANTHROPIC_API_KEY", "sk-ant-11111111"), ("OPENAI_API_KEY", "sk-proj-22222222"), ("GEMINI_API_KEY", "AIzaSy33333333")]
            .into_iter()
            .map(|(env, v)| {
                let s = store.clone();
                std::thread::spawn(move || set(&*s, env, v).unwrap())
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        assert_eq!(env_vars(&*store).unwrap().len(), 3, "no save overwrote another");
    }

    /// The real OS keychain, under a throwaway service name. Run with
    /// `ORCHEZ_KEYCHAIN_TEST=1 cargo test keychain_round_trip`.
    #[test]
    fn keychain_round_trip() {
        if std::env::var("ORCHEZ_KEYCHAIN_TEST").is_err() {
            return;
        }
        let k = Keychain { service: format!("{SERVICE}.test"), account: format!("test-{}", std::process::id()) };
        set(&k, "OPENAI_API_KEY", "sk-test-roundtrip-1234").unwrap();
        assert_eq!(env_vars(&k).unwrap(), vec![("OPENAI_API_KEY".to_string(), "sk-test-roundtrip-1234".to_string())]);
        assert_eq!(list(&k).unwrap().iter().find(|i| i.env == "OPENAI_API_KEY").unwrap().hint.as_deref(), Some("1234"));
        delete(&k, "OPENAI_API_KEY").unwrap();
        assert_eq!(k.get().unwrap(), None, "deleted from the keychain");
    }
}
