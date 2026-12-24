//! Persistent app configuration (`config.json`) with corrupt-file backup and
//! recovery to clean defaults.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::schema::{
    AppConfig, AppConfigPatch, ConflictPolicy, ExecutionMode, OutputDirMode, OutputNamingMode,
    ProviderConfig, ProviderKind, ThemeMode, DEFAULT_OUTPUT_CUSTOM_SUFFIX,
};

pub const CONFIG_FILE_NAME: &str = "config.json";
pub const DEFAULT_OUTPUT_SUBFOLDER: &str = "morf-output";

/// Provider templates pre-populated on first launch. No secrets are stored
/// here — API keys live exclusively in the OS credential store.
pub fn default_provider_configs() -> Vec<ProviderConfig> {
    vec![
        ProviderConfig {
            id: "openai-default".to_string(),
            name: "OpenAI-compatible endpoint".to_string(),
            kind: ProviderKind::OpenaiCompatible,
            base_url: "https://api.openai.com/v1".to_string(),
            model: "gpt-4o-mini".to_string(),
            temperature: Some(0.2),
            timeout_ms: Some(60_000),
        },
        ProviderConfig {
            id: "ollama-local".to_string(),
            name: "Ollama (local)".to_string(),
            kind: ProviderKind::Ollama,
            base_url: "http://127.0.0.1:11434".to_string(),
            model: "llama3.1:8b".to_string(),
            temperature: Some(0.2),
            timeout_ms: Some(120_000),
        },
        ProviderConfig {
            id: "anthropic-default".to_string(),
            name: "Anthropic".to_string(),
            kind: ProviderKind::Anthropic,
            base_url: "https://api.anthropic.com".to_string(),
            model: "claude-3-5-haiku-latest".to_string(),
            temperature: Some(0.2),
            timeout_ms: Some(60_000),
        },
        ProviderConfig {
            id: "gemini-default".to_string(),
            name: "Google Gemini".to_string(),
            kind: ProviderKind::Gemini,
            base_url: "https://generativelanguage.googleapis.com/v1beta".to_string(),
            model: "gemini-2.0-flash".to_string(),
            temperature: Some(0.2),
            timeout_ms: Some(60_000),
        },
    ]
}

pub fn create_default_config() -> AppConfig {
    AppConfig {
        providers: default_provider_configs(),
        active_provider_id: "ollama-local".to_string(),
        output_dir_mode: OutputDirMode::SameDirSubfolder,
        output_subfolder: DEFAULT_OUTPUT_SUBFOLDER.to_string(),
        custom_output_dir: String::new(),
        conflict_policy: ConflictPolicy::Rename,
        concurrency: 1,
        execution_mode: ExecutionMode::Confirm,
        auto_repair: true,
        max_repair_attempts: 2,
        use_hardware_accel: true,
        theme: ThemeMode::Dark,
        ffmpeg_path: String::new(),
        ffprobe_path: String::new(),
        output_naming_mode: OutputNamingMode::PresetDefault,
        output_custom_suffix: DEFAULT_OUTPUT_CUSTOM_SUFFIX.to_string(),
        auto_clear_completed: false,
        auto_clear_media_pool_on_complete: false,
        replace_original: false,
    }
}

/// Keep persisted config usable when provider ids or the active provider
/// reference were edited externally, and clamp ranges to the schema bounds.
fn normalize_config(mut config: AppConfig) -> AppConfig {
    if config.providers.is_empty() {
        config.providers = default_provider_configs();
    }
    // Drop providers with empty ids and deduplicate by id (first wins).
    let mut seen = std::collections::HashSet::new();
    config.providers.retain(|provider| !provider.id.is_empty() && seen.insert(provider.id.clone()));
    if config.providers.is_empty() {
        config.providers = default_provider_configs();
    }
    if !config.providers.iter().any(|p| p.id == config.active_provider_id) {
        config.active_provider_id = config
            .providers
            .first()
            .map(|p| p.id.clone())
            .unwrap_or_else(|| "openai-default".to_string());
    }
    if config.output_subfolder.trim().is_empty() {
        config.output_subfolder = DEFAULT_OUTPUT_SUBFOLDER.to_string();
    }
    config.concurrency = config.concurrency.clamp(1, 4);
    config.max_repair_attempts = config.max_repair_attempts.min(5);
    // Empty custom suffix falls back to the default so the sanitized result
    // can always be previewed in the renderer.
    if config.output_custom_suffix.trim().is_empty() {
        config.output_custom_suffix = DEFAULT_OUTPUT_CUSTOM_SUFFIX.to_string();
    }
    // Sanitize provider fields.
    for provider in &mut config.providers {
        if provider.name.trim().is_empty() {
            provider.name = provider.id.clone();
        }
        if provider.base_url.trim().is_empty() {
            provider.base_url = "https://api.openai.com/v1".to_string();
        }
        if provider.model.trim().is_empty() {
            provider.model = "gpt-4o-mini".to_string();
        }
        if let Some(temp) = provider.temperature {
            provider.temperature = Some(temp.clamp(0.0, 2.0));
        }
        if let Some(timeout) = provider.timeout_ms {
            if timeout == 0 {
                provider.timeout_ms = Some(60_000);
            }
        }
    }
    config
}

fn validate_config(config: &AppConfig) -> Result<(), String> {
    if config.active_provider_id.trim().is_empty() {
        return Err("activeProviderId must not be empty".to_string());
    }
    if config.output_subfolder.trim().is_empty() {
        return Err("outputSubfolder must not be empty".to_string());
    }
    if config.providers.is_empty() {
        return Err("providers must contain at least one entry".to_string());
    }
    for provider in &config.providers {
        if provider.id.trim().is_empty() || provider.name.trim().is_empty() {
            return Err("provider id and name must not be empty".to_string());
        }
        if provider.base_url.trim().is_empty() || provider.model.trim().is_empty() {
            return Err("provider baseUrl and model must not be empty".to_string());
        }
        if let Some(temp) = provider.temperature {
            if !(0.0..=2.0).contains(&temp) {
                return Err("provider temperature must be within 0..2".to_string());
            }
        }
        if let Some(0) = provider.timeout_ms {
            return Err("provider timeoutMs must be positive".to_string());
        }
    }
    Ok(())
}

fn apply_patch(mut config: AppConfig, patch: &AppConfigPatch) -> AppConfig {
    if let Some(value) = &patch.providers {
        config.providers = value.clone();
    }
    if let Some(value) = &patch.active_provider_id {
        config.active_provider_id = value.clone();
    }
    if let Some(value) = patch.output_dir_mode {
        config.output_dir_mode = value;
    }
    if let Some(value) = &patch.output_subfolder {
        config.output_subfolder = value.clone();
    }
    if let Some(value) = &patch.custom_output_dir {
        config.custom_output_dir = value.clone();
    }
    if let Some(value) = patch.conflict_policy {
        config.conflict_policy = value;
    }
    if let Some(value) = patch.concurrency {
        config.concurrency = value;
    }
    if let Some(value) = patch.execution_mode {
        config.execution_mode = value;
    }
    if let Some(value) = patch.auto_repair {
        config.auto_repair = value;
    }
    if let Some(value) = patch.max_repair_attempts {
        config.max_repair_attempts = value;
    }
    if let Some(value) = patch.use_hardware_accel {
        config.use_hardware_accel = value;
    }
    if let Some(value) = patch.theme {
        config.theme = value;
    }
    if let Some(value) = &patch.ffmpeg_path {
        config.ffmpeg_path = value.clone();
    }
    if let Some(value) = &patch.ffprobe_path {
        config.ffprobe_path = value.clone();
    }
    if let Some(value) = patch.output_naming_mode {
        config.output_naming_mode = value;
    }
    if let Some(value) = &patch.output_custom_suffix {
        config.output_custom_suffix = value.clone();
    }
    if let Some(value) = patch.auto_clear_completed {
        config.auto_clear_completed = value;
    }
    if let Some(value) = patch.auto_clear_media_pool_on_complete {
        config.auto_clear_media_pool_on_complete = value;
    }
    if let Some(value) = patch.replace_original {
        config.replace_original = value;
    }
    config
}

/// Thread-safe `config.json` store rooted at `user_data_dir`.
pub struct ConfigStore {
    user_data_dir: PathBuf,
    file_path: PathBuf,
    cache: Mutex<Option<AppConfig>>,
}

impl ConfigStore {
    pub fn new(user_data_dir: impl Into<PathBuf>) -> Self {
        let user_data_dir = user_data_dir.into();
        let file_path = user_data_dir.join(CONFIG_FILE_NAME);
        Self {
            user_data_dir,
            file_path,
            cache: Mutex::new(None),
        }
    }

    pub fn file_path(&self) -> &Path {
        &self.file_path
    }

    pub fn user_data_dir(&self) -> &Path {
        &self.user_data_dir
    }

    fn read_from_disk(&self) -> (AppConfig, bool) {
        if !self.file_path.exists() {
            return (create_default_config(), false);
        }
        let raw = match std::fs::read_to_string(&self.file_path) {
            Ok(text) => text,
            Err(_) => return (create_default_config(), true),
        };
        match serde_json::from_str::<AppConfig>(&raw) {
            Ok(config) if validate_config(&config).is_ok() => (normalize_config(config), false),
            _ => (create_default_config(), true),
        }
    }

    fn backup_corrupted_file(&self) -> Option<PathBuf> {
        if !self.file_path.exists() {
            return None;
        }
        let stamp = chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ").to_string();
        let mut backup_name = self.file_path.as_os_str().to_os_string();
        backup_name.push(format!(".corrupt-{stamp}.bak"));
        let backup_path = PathBuf::from(backup_name);
        match std::fs::rename(&self.file_path, &backup_path) {
            Ok(_) => Some(backup_path),
            Err(_) => None,
        }
    }

    fn write_to_disk(&self, config: &AppConfig) -> Result<(), String> {
        std::fs::create_dir_all(&self.user_data_dir)
            .map_err(|error| format!("failed to create config directory: {error}"))?;
        let temp_path = self.file_path.with_extension("json.tmp");
        let pretty = serde_json::to_string_pretty(config).map_err(|error| error.to_string())?;
        std::fs::write(&temp_path, format!("{pretty}\n"))
            .map_err(|error| format!("failed to write config temp file: {error}"))?;
        std::fs::rename(&temp_path, &self.file_path)
            .map_err(|error| format!("failed to commit config file: {error}"))?;
        Ok(())
    }

    /// Load (or reload) config, backing up and replacing corrupt JSON with
    /// clean defaults. Returns the loaded config.
    pub fn load(&self) -> AppConfig {
        if !self.file_path.exists() {
            let defaults = normalize_config(create_default_config());
            let _ = self.write_to_disk(&defaults);
            if let Ok(mut cache) = self.cache.lock() {
                *cache = Some(defaults.clone());
            }
            return defaults;
        }
        let (config, recovered) = self.read_from_disk();
        if recovered {
            self.backup_corrupted_file();
            let defaults = normalize_config(config);
            let _ = self.write_to_disk(&defaults);
            if let Ok(mut cache) = self.cache.lock() {
                *cache = Some(defaults.clone());
            }
            return defaults;
        }
        if let Ok(mut cache) = self.cache.lock() {
            *cache = Some(config.clone());
        }
        config
    }

    pub fn get(&self) -> AppConfig {
        if let Ok(cache) = self.cache.lock() {
            if let Some(config) = cache.as_ref() {
                return config.clone();
            }
        }
        self.load()
    }

    /// Apply a partial update, validate, persist, and return the merged config.
    pub fn update(&self, patch: &AppConfigPatch) -> Result<AppConfig, String> {
        let current = self.get();
        let merged = normalize_config(apply_patch(current, patch));
        validate_config(&merged)?;
        self.write_to_disk(&merged)?;
        if let Ok(mut cache) = self.cache.lock() {
            *cache = Some(merged.clone());
        }
        Ok(merged)
    }

    /// Replace the config wholesale (tests and reset flows).
    pub fn replace(&self, config: AppConfig) -> Result<AppConfig, String> {
        let validated = normalize_config(config);
        validate_config(&validated)?;
        self.write_to_disk(&validated)?;
        if let Ok(mut cache) = self.cache.lock() {
            *cache = Some(validated.clone());
        }
        Ok(validated)
    }

    pub fn get_provider(&self, provider_id: &str) -> Option<ProviderConfig> {
        self.get()
            .providers
            .into_iter()
            .find(|provider| provider.id == provider_id)
    }

    pub fn get_active_provider(&self) -> Option<ProviderConfig> {
        let config = self.get();
        config
            .providers
            .iter()
            .find(|provider| provider.id == config.active_provider_id)
            .cloned()
            .or_else(|| config.providers.first().cloned())
    }

    /// Renderer-safe view of settings plus a masked API key preview map.
    pub fn settings_view(
        &self,
        api_keys: BTreeMap<String, Option<String>>,
        safe_storage_available: bool,
    ) -> crate::schema::SettingsView {
        crate::schema::SettingsView {
            config: self.get(),
            api_keys,
            safe_storage_available,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("morf-config-{tag}-{}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn first_launch_persists_clean_defaults() {
        let dir = temp_dir("defaults");
        let store = ConfigStore::new(&dir);
        let config = store.load();
        assert_eq!(config.active_provider_id, "ollama-local");
        assert_eq!(config.concurrency, 1);
        assert_eq!(config.output_subfolder, "morf-output");
        assert_eq!(config.providers.len(), 4);
        assert!(store.file_path().exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_json_is_backed_up_and_recovered() {
        let dir = temp_dir("corrupt");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(CONFIG_FILE_NAME);
        std::fs::write(&file, "{ this is not valid json").unwrap();
        let store = ConfigStore::new(&dir);
        let config = store.load();
        assert_eq!(config.active_provider_id, "ollama-local");
        assert_eq!(config.providers.len(), 4);
        // A .corrupt-*.bak backup was written alongside a fresh valid config.
        let backups: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".corrupt-") && name.ends_with(".bak"))
            .collect();
        assert_eq!(backups.len(), 1, "expected one backup, got {backups:?}");
        let persisted: AppConfig =
            serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(persisted.active_provider_id, "ollama-local");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema_invalid_json_is_also_recovered() {
        let dir = temp_dir("schema-invalid");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(CONFIG_FILE_NAME);
        std::fs::write(&file, "{\"providers\": [], \"unknownKey\": true}").unwrap();
        let store = ConfigStore::new(&dir);
        let config = store.load();
        assert_eq!(config.providers.len(), 4);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn update_merges_patch_and_persists() {
        let dir = temp_dir("update");
        let store = ConfigStore::new(&dir);
        store.load();
        let updated = store
            .update(&AppConfigPatch {
                concurrency: Some(3),
                theme: Some(ThemeMode::Light),
                active_provider_id: Some("openai-default".to_string()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(updated.concurrency, 3);
        assert_eq!(updated.theme, ThemeMode::Light);
        let reloaded = ConfigStore::new(&dir).load();
        assert_eq!(reloaded.concurrency, 3);
        assert_eq!(reloaded.active_provider_id, "openai-default");

        // Out-of-range values are normalized rather than rejected outright.
        let clamped = store
            .update(&AppConfigPatch {
                concurrency: Some(99),
                max_repair_attempts: Some(12),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(clamped.concurrency, 4);
        assert_eq!(clamped.max_repair_attempts, 5);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unknown_active_provider_falls_back_to_first() {
        let dir = temp_dir("active-fallback");
        let store = ConfigStore::new(&dir);
        store.load();
        let updated = store
            .update(&AppConfigPatch {
                active_provider_id: Some("does-not-exist".to_string()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(updated.active_provider_id, "openai-default");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_config_json_without_new_fields_uses_safe_defaults() {
        let dir = temp_dir("legacy-json");
        std::fs::create_dir_all(&dir).unwrap();
        let legacy = serde_json::json!({
            "providers": default_provider_configs(),
            "activeProviderId": "ollama-local",
            "outputDirMode": "same-dir-subfolder",
            "outputSubfolder": "morf-output",
            "customOutputDir": "",
            "conflictPolicy": "rename",
            "concurrency": 1,
            "executionMode": "confirm",
            "autoRepair": true,
            "maxRepairAttempts": 2,
            "useHardwareAccel": true,
            "theme": "dark",
            "ffmpegPath": "",
            "ffprobePath": ""
        });
        std::fs::write(dir.join(CONFIG_FILE_NAME), serde_json::to_string(&legacy).unwrap()).unwrap();
        let store = ConfigStore::new(&dir);
        let config = store.load();
        assert_eq!(config.output_naming_mode, OutputNamingMode::PresetDefault);
        assert_eq!(config.output_custom_suffix, "_morf");
        assert!(!config.auto_clear_completed);
        assert!(!config.auto_clear_media_pool_on_complete);
        assert!(!config.replace_original);
        // A corrupt-style backup must NOT have been produced: the file parsed cleanly.
        let backups: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".bak"))
            .collect();
        assert!(backups.is_empty(), "legacy config must load without recovery backup: {backups:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn new_output_and_cleanup_fields_round_trip_through_patch_and_json() {
        let dir = temp_dir("roundtrip");
        let store = ConfigStore::new(&dir);
        store.load();
        let updated = store
            .update(&AppConfigPatch {
                output_naming_mode: Some(OutputNamingMode::CustomSuffix),
                output_custom_suffix: Some("_final".to_string()),
                auto_clear_completed: Some(true),
                auto_clear_media_pool_on_complete: Some(true),
                replace_original: Some(true),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(updated.output_naming_mode, OutputNamingMode::CustomSuffix);
        assert_eq!(updated.output_custom_suffix, "_final");
        assert!(updated.auto_clear_completed);
        assert!(updated.auto_clear_media_pool_on_complete);
        assert!(updated.replace_original);

        let raw = std::fs::read_to_string(dir.join(CONFIG_FILE_NAME)).unwrap();
        let parsed: AppConfig = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed.output_naming_mode, OutputNamingMode::CustomSuffix);
        assert_eq!(parsed.output_custom_suffix, "_final");
        assert!(parsed.auto_clear_completed);
        assert!(parsed.auto_clear_media_pool_on_complete);
        assert!(parsed.replace_original);
        let reloaded = ConfigStore::new(&dir).load();
        assert_eq!(reloaded, parsed);

        // Enum kebab-case wire values match the TypeScript union.
        assert_eq!(
            serde_json::to_value(OutputNamingMode::PresetDefault).unwrap(),
            serde_json::json!("preset-default")
        );
        assert_eq!(
            serde_json::to_value(OutputNamingMode::KeepOriginal).unwrap(),
            serde_json::json!("keep-original")
        );
        assert_eq!(
            serde_json::to_value(OutputNamingMode::CustomSuffix).unwrap(),
            serde_json::json!("custom-suffix")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn auto_clear_media_pool_on_complete_defaults_false_and_round_trips_true() {
        // Legacy JSON predating the field deserializes cleanly with `false`.
        let legacy = serde_json::json!({
            "providers": default_provider_configs(),
            "activeProviderId": "ollama-local",
            "outputDirMode": "same-dir-subfolder",
            "outputSubfolder": "morf-output",
            "customOutputDir": "",
            "conflictPolicy": "rename",
            "concurrency": 1,
            "executionMode": "confirm",
            "autoRepair": true,
            "maxRepairAttempts": 2,
            "useHardwareAccel": true,
            "theme": "dark",
            "ffmpegPath": "",
            "ffprobePath": ""
        });
        let parsed: AppConfig = serde_json::from_value(legacy).unwrap();
        assert!(!parsed.auto_clear_media_pool_on_complete);

        // The default config also keeps it off.
        assert!(!create_default_config().auto_clear_media_pool_on_complete);

        // `true` serializes as the camelCase wire key and round-trips.
        let dir = temp_dir("auto-clear-pool");
        let store = ConfigStore::new(&dir);
        store.load();
        let updated = store
            .update(&AppConfigPatch {
                auto_clear_media_pool_on_complete: Some(true),
                ..Default::default()
            })
            .unwrap();
        assert!(updated.auto_clear_media_pool_on_complete);
        let raw = std::fs::read_to_string(dir.join(CONFIG_FILE_NAME)).unwrap();
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            value.get("autoClearMediaPoolOnComplete"),
            Some(&serde_json::json!(true))
        );
        let reloaded: AppConfig = serde_json::from_str(&raw).unwrap();
        assert!(reloaded.auto_clear_media_pool_on_complete);
        assert_eq!(ConfigStore::new(&dir).load(), reloaded);

        // Turning it back off round-trips too.
        let reset = store
            .update(&AppConfigPatch {
                auto_clear_media_pool_on_complete: Some(false),
                ..Default::default()
            })
            .unwrap();
        assert!(!reset.auto_clear_media_pool_on_complete);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
