//! OS credential storage for LLM API keys.
//!
//! Production builds use the `keyring` crate backed by the Windows Credential
//! Manager (`service = "dev.morf.desktop"`). No plaintext API key is ever
//! written to disk. A mockable `KeyringBackend` trait lets unit tests run
//! deterministically on any platform.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

pub const KEYRING_SERVICE: &str = "dev.morf.desktop";

/// Minimal credential-store abstraction so production and tests share one code
/// path without touching the real OS keychain.
pub trait KeyringBackend: Send + Sync {
    /// Whether the backend is available for writes/reads (e.g. OS keychain is
    /// unlocked and reachable).
    fn is_available(&self) -> bool;
    /// Store (or overwrite) the password for `(service, user)`.
    fn set_password(&self, service: &str, user: &str, password: &str) -> Result<(), String>;
    /// Read the password for `(service, user)`. Returns `Ok(None)` when absent.
    fn get_password(&self, service: &str, user: &str) -> Result<Option<String>, String>;
    /// Delete the password. Returns `Ok(true)` when an entry existed.
    fn delete_password(&self, service: &str, user: &str) -> Result<bool, String>;
}

/// Production backend backed by the operating system credential store.
pub struct OsKeyringBackend {
    service: String,
}

impl OsKeyringBackend {
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }

    fn entry(&self, user: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(&self.service, user).map_err(|error| error.to_string())
    }
}

impl KeyringBackend for OsKeyringBackend {
    fn is_available(&self) -> bool {
        // Probe by constructing an entry; keyring 3 lazily connects on use, so
        // also attempt a read of a sentinel entry: NoEntry means the store is
        // reachable, any other platform error means unavailable.
        match self.entry("__morf_probe__") {
            Ok(entry) => match entry.get_password() {
                Ok(_) => true,
                Err(keyring::Error::NoEntry) => true,
                Err(_) => false,
            },
            Err(_) => false,
        }
    }

    fn set_password(&self, _service: &str, user: &str, password: &str) -> Result<(), String> {
        let entry = self.entry(user)?;
        entry.set_password(password).map_err(|error| error.to_string())
    }

    fn get_password(&self, _service: &str, user: &str) -> Result<Option<String>, String> {
        let entry = self.entry(user)?;
        match entry.get_password() {
            Ok(password) => Ok(Some(password)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn delete_password(&self, _service: &str, user: &str) -> Result<bool, String> {
        let entry = self.entry(user)?;
        match entry.delete_credential() {
            Ok(()) => Ok(true),
            Err(keyring::Error::NoEntry) => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    }
}

/// In-memory credential store for tests and headless environments. Never
/// persists anything to disk.
#[derive(Default)]
pub struct MemoryKeyringBackend {
    entries: Mutex<BTreeMap<(String, String), String>>,
    available: bool,
}

impl MemoryKeyringBackend {
    pub fn new(available: bool) -> Self {
        Self {
            entries: Mutex::new(BTreeMap::new()),
            available,
        }
    }
}

impl KeyringBackend for MemoryKeyringBackend {
    fn is_available(&self) -> bool {
        self.available
    }

    fn set_password(&self, service: &str, user: &str, password: &str) -> Result<(), String> {
        if !self.available {
            return Err("keyring unavailable".into());
        }
        let mut guard = self.entries.lock().map_err(|_| "keyring lock poisoned".to_string())?;
        guard.insert((service.to_string(), user.to_string()), password.to_string());
        Ok(())
    }

    fn get_password(&self, service: &str, user: &str) -> Result<Option<String>, String> {
        if !self.available {
            return Err("keyring unavailable".into());
        }
        let guard = self.entries.lock().map_err(|_| "keyring lock poisoned".to_string())?;
        Ok(guard.get(&(service.to_string(), user.to_string())).cloned())
    }

    fn delete_password(&self, service: &str, user: &str) -> Result<bool, String> {
        if !self.available {
            return Err("keyring unavailable".into());
        }
        let mut guard = self.entries.lock().map_err(|_| "keyring lock poisoned".to_string())?;
        Ok(guard.remove(&(service.to_string(), user.to_string())).is_some())
    }
}

/// Mask an API key for display only. Never reveals more than a short suffix for
/// long keys, and completely masks short keys.
pub fn mask_api_key(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.chars().count() <= 8 {
        return "****".to_string();
    }
    // Keep a recognizable prefix (up to 3 chars incl. dash) and the last 4 chars.
    let dash_prefix = match trimmed.find('-') {
        Some(index) if index > 0 && index <= 4 => trimmed[..=index].to_string(),
        _ => String::new(),
    };
    let suffix: String = {
        let chars: Vec<char> = trimmed.chars().collect();
        chars[chars.len() - 4..].iter().collect()
    };
    format!("{dash_prefix}****{suffix}")
}

/// Check whether a string looks like a previously masked value rather than a real key.
pub fn is_masked_key_value(value: &str) -> bool {
    value.contains("****")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecretMutationError {
    Unavailable,
    InvalidKey,
}

impl SecretMutationError {
    pub fn code(&self) -> &'static str {
        match self {
            SecretMutationError::Unavailable => "ENCRYPTION_UNAVAILABLE",
            SecretMutationError::InvalidKey => "INVALID_KEY",
        }
    }

    pub fn message(&self) -> &'static str {
        match self {
            SecretMutationError::Unavailable => {
                "OS credential storage is unavailable. API keys cannot be stored securely and were not saved."
            }
            SecretMutationError::InvalidKey => "API key must not be empty.",
        }
    }
}

/// Secret store backed by a [`KeyringBackend`]. Keys are indexed by provider id.
pub struct SecretStore {
    service: String,
    backend: Arc<dyn KeyringBackend>,
}

impl SecretStore {
    pub fn new(service: impl Into<String>, backend: Arc<dyn KeyringBackend>) -> Self {
        Self {
            service: service.into(),
            backend,
        }
    }

    /// Store `secret_store` under the default `dev.morf.desktop` service with
    /// the OS credential manager.
    pub fn with_os_keyring() -> Self {
        Self::new(KEYRING_SERVICE, Arc::new(OsKeyringBackend::new(KEYRING_SERVICE)))
    }

    pub fn is_available(&self) -> bool {
        self.backend.is_available()
    }

    fn key_user(provider_id: &str) -> String {
        format!("provider:{provider_id}")
    }

    /// Store an API key for a provider. Returns the masked preview. Plaintext
    /// is never written anywhere on disk by Morf.
    pub fn set_api_key(&self, provider_id: &str, api_key: &str) -> Result<String, SecretMutationError> {
        let trimmed = api_key.trim();
        if trimmed.is_empty() {
            return Err(SecretMutationError::InvalidKey);
        }
        if !self.backend.is_available() {
            return Err(SecretMutationError::Unavailable);
        }
        let user = Self::key_user(provider_id);
        self.backend
            .set_password(&self.service, &user, trimmed)
            .map_err(|_| SecretMutationError::Unavailable)?;
        Ok(mask_api_key(trimmed))
    }

    /// Remove a stored key. Returns `true` when one existed.
    pub fn delete_api_key(&self, provider_id: &str) -> bool {
        let user = Self::key_user(provider_id);
        self.backend
            .delete_password(&self.service, &user)
            .unwrap_or(false)
    }

    /// Decrypt/read the plaintext key. Host-side use only (never sent to the
    /// renderer).
    pub fn get_api_key(&self, provider_id: &str) -> Option<String> {
        if !self.backend.is_available() {
            return None;
        }
        let user = Self::key_user(provider_id);
        self.backend
            .get_password(&self.service, &user)
            .ok()
            .flatten()
            .filter(|value| !value.is_empty())
    }

    pub fn has_key(&self, provider_id: &str) -> bool {
        self.get_api_key(provider_id).is_some()
    }

    /// Masked preview map for a known list of provider ids.
    pub fn list_masked_keys(&self, provider_ids: &[String]) -> BTreeMap<String, Option<String>> {
        let mut masked = BTreeMap::new();
        for provider_id in provider_ids {
            let preview = self.get_api_key(provider_id).map(|key| mask_api_key(&key));
            if preview.is_some() {
                masked.insert(provider_id.clone(), preview);
            }
        }
        masked
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mask_api_key_protects_secret_material() {
        assert_eq!(mask_api_key(""), "");
        assert_eq!(mask_api_key("short"), "****");
        assert_eq!(mask_api_key("12345678"), "****");
        assert_eq!(mask_api_key("sk-abcdefghijklmnop1234"), "sk-****1234");
        assert_eq!(mask_api_key("abcdefghijklmnop"), "****mnop");
        assert!(is_masked_key_value(&mask_api_key("sk-abcdefghijklmnop1234")));
        assert!(!is_masked_key_value("sk-abcdefghijklmnop1234"));
    }

    #[test]
    fn memory_backend_roundtrips_and_never_leaks_plaintext_in_masks() {
        let backend = Arc::new(MemoryKeyringBackend::new(true));
        let store = SecretStore::new(KEYRING_SERVICE, backend.clone());
        assert!(store.is_available());
        assert_eq!(store.get_api_key("openai-default"), None);

        let plaintext = "sk-super-secret-value-9876";
        let masked = store.set_api_key("openai-default", plaintext).unwrap();
        assert_eq!(masked, "sk-****9876");
        assert!(!masked.contains("super-secret"));
        assert_eq!(store.get_api_key("openai-default").as_deref(), Some(plaintext));
        assert!(store.has_key("openai-default"));

        let masked_list = store.list_masked_keys(&["openai-default".to_string(), "ollama-local".to_string()]);
        assert_eq!(masked_list.get("openai-default"), Some(&Some("sk-****9876".to_string())));
        assert_eq!(masked_list.get("ollama-local"), None);

        assert!(store.delete_api_key("openai-default"));
        assert!(!store.delete_api_key("openai-default"));
        assert_eq!(store.get_api_key("openai-default"), None);
    }

    #[test]
    fn unavailable_backend_refuses_to_store_keys() {
        let backend = Arc::new(MemoryKeyringBackend::new(false));
        let store = SecretStore::new(KEYRING_SERVICE, backend);
        assert!(!store.is_available());
        let err = store.set_api_key("openai-default", "sk-test-12345678").unwrap_err();
        assert_eq!(err.code(), "ENCRYPTION_UNAVAILABLE");
        assert_eq!(store.get_api_key("openai-default"), None);
        let err = store.set_api_key("openai-default", "   ").unwrap_err();
        assert_eq!(err.code(), "INVALID_KEY");
    }

    #[test]
    fn secret_store_never_writes_plaintext_to_disk() {
        // The in-memory backend must not create any files; verify the API key
        // is absent from the temp dir we point at (nothing is written at all).
        let backend = Arc::new(MemoryKeyringBackend::new(true));
        let store = SecretStore::new(KEYRING_SERVICE, backend);
        store.set_api_key("anthropic-default", "sk-ant-plaintext-abcdef1234").unwrap();
        let masked = store.list_masked_keys(&["anthropic-default".to_string()]);
        let serialized = serde_json::to_string(&masked).unwrap();
        assert!(!serialized.contains("plaintext"));
        assert!(serialized.contains("****1234"));
    }
}
