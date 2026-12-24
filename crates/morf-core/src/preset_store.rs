//! Preset store: merges built-in presets with user-defined `presets.json`.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::presets::{builtin_presets, export_presets_json, import_presets_json};
use crate::schema::PresetTemplate;

pub const PRESETS_FILE_NAME: &str = "presets.json";
const PRESETS_FILE_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PresetStoreError {
    BuiltinProtected,
    NotFound,
    InvalidPreset,
    InvalidImport,
}

impl PresetStoreError {
    pub fn code(&self) -> &'static str {
        match self {
            PresetStoreError::BuiltinProtected => "BUILTIN_PROTECTED",
            PresetStoreError::NotFound => "NOT_FOUND",
            PresetStoreError::InvalidPreset => "INVALID_PRESET",
            PresetStoreError::InvalidImport => "INVALID_IMPORT",
        }
    }
}

#[derive(Debug)]
pub enum PresetMutation {
    Ok(Vec<PresetTemplate>),
    Err { code: PresetStoreError, message: String },
}

#[derive(Debug)]
pub struct PresetImportOutcome {
    pub imported_count: usize,
    pub presets: Vec<PresetTemplate>,
}

fn validate_preset_template(preset: &PresetTemplate) -> Result<(), String> {
    crate::presets::validate_preset(preset)
}

pub struct PresetStore {
    user_data_dir: PathBuf,
    file_path: PathBuf,
    builtins: Vec<PresetTemplate>,
    cache: Mutex<Option<Vec<PresetTemplate>>>,
}

impl PresetStore {
    pub fn new(user_data_dir: impl Into<PathBuf>) -> Self {
        Self::with_builtins(user_data_dir, builtin_presets())
    }

    pub fn with_builtins(user_data_dir: impl Into<PathBuf>, builtins: Vec<PresetTemplate>) -> Self {
        let user_data_dir = user_data_dir.into();
        let file_path = user_data_dir.join(PRESETS_FILE_NAME);
        Self {
            user_data_dir,
            file_path,
            builtins,
            cache: Mutex::new(None),
        }
    }

    pub fn file_path(&self) -> &Path {
        &self.file_path
    }

    fn read_custom_from_disk(&self) -> (Vec<PresetTemplate>, bool) {
        if !self.file_path.exists() {
            return (Vec::new(), false);
        }
        let raw = match std::fs::read_to_string(&self.file_path) {
            Ok(raw) => raw,
            Err(_) => return (Vec::new(), true),
        };
        let parsed: serde_json::Value = match serde_json::from_str(&raw) {
            Ok(value) => value,
            Err(_) => return (Vec::new(), true),
        };
        let is_v1 = parsed.get("version").and_then(|v| v.as_u64()) == Some(PRESETS_FILE_VERSION as u64)
            && parsed.get("presets").map(|v| v.is_array()).unwrap_or(false);
        if !is_v1 {
            return (Vec::new(), true);
        }
        let items = parsed
            .get("presets")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut valid = Vec::new();
        let mut recovered = false;
        for item in items {
            match serde_json::from_value::<PresetTemplate>(item) {
                Ok(preset) if validate_preset_template(&preset).is_ok() => valid.push(preset),
                _ => recovered = true,
            }
        }
        (valid, recovered)
    }

    fn backup_corrupted_file(&self) {
        if !self.file_path.exists() {
            return;
        }
        let stamp = chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ").to_string();
        let mut backup_name = self.file_path.as_os_str().to_os_string();
        backup_name.push(format!(".corrupt-{stamp}.bak"));
        let _ = std::fs::rename(&self.file_path, PathBuf::from(backup_name));
    }

    fn load_custom(&self) -> Vec<PresetTemplate> {
        if let Ok(cache) = self.cache.lock() {
            if let Some(presets) = cache.as_ref() {
                return presets.clone();
            }
        }
        let (presets, recovered) = self.read_custom_from_disk();
        if recovered {
            self.backup_corrupted_file();
        }
        if let Ok(mut cache) = self.cache.lock() {
            *cache = Some(presets.clone());
        }
        presets
    }

    fn persist(&self, custom: &[PresetTemplate]) -> Result<(), String> {
        std::fs::create_dir_all(&self.user_data_dir)
            .map_err(|error| format!("failed to create preset directory: {error}"))?;
        let root = serde_json::json!({
            "version": PRESETS_FILE_VERSION,
            "presets": custom,
        });
        let pretty = serde_json::to_string_pretty(&root).map_err(|error| error.to_string())?;
        let temp_path = self.file_path.with_extension("json.tmp");
        std::fs::write(&temp_path, format!("{pretty}\n"))
            .map_err(|error| format!("failed to write presets temp file: {error}"))?;
        std::fs::rename(&temp_path, &self.file_path)
            .map_err(|error| format!("failed to commit presets file: {error}"))?;
        if let Ok(mut cache) = self.cache.lock() {
            *cache = Some(custom.to_vec());
        }
        Ok(())
    }

    pub fn get_builtins(&self) -> Vec<PresetTemplate> {
        self.builtins.clone()
    }

    pub fn get_custom(&self) -> Vec<PresetTemplate> {
        self.load_custom()
    }

    pub fn is_builtin(&self, id: &str) -> bool {
        self.builtins.iter().any(|preset| preset.id == id)
    }

    /// Built-ins first, then user presets; a custom preset may not shadow a
    /// built-in id.
    pub fn list(&self) -> Vec<PresetTemplate> {
        let mut all = self.builtins.clone();
        all.extend(self.load_custom());
        all
    }

    pub fn get_by_id(&self, id: &str) -> Option<PresetTemplate> {
        self.list().into_iter().find(|preset| preset.id == id)
    }

    /// Create or update a custom preset. Built-in ids are protected.
    pub fn save(&self, preset: PresetTemplate) -> PresetMutation {
        if let Err(error) = validate_preset_template(&preset) {
            return PresetMutation::Err {
                code: PresetStoreError::InvalidPreset,
                message: format!("Invalid preset: {error}"),
            };
        }
        if self.is_builtin(&preset.id) {
            return PresetMutation::Err {
                code: PresetStoreError::BuiltinProtected,
                message: format!(
                    "Preset \"{}\" is a built-in preset and cannot be overwritten. Save it under a new id to customize it.",
                    preset.id
                ),
            };
        }
        let mut custom = self.load_custom();
        match custom.iter().position(|entry| entry.id == preset.id) {
            Some(index) => custom[index] = preset,
            None => custom.push(preset),
        }
        match self.persist(&custom) {
            Ok(()) => PresetMutation::Ok(self.list()),
            Err(error) => PresetMutation::Err {
                code: PresetStoreError::InvalidPreset,
                message: error,
            },
        }
    }

    /// Delete a custom preset. Built-ins cannot be deleted.
    pub fn remove(&self, id: &str) -> PresetMutation {
        if self.is_builtin(id) {
            return PresetMutation::Err {
                code: PresetStoreError::BuiltinProtected,
                message: format!("Preset \"{id}\" is a built-in preset and cannot be deleted."),
            };
        }
        let mut custom = self.load_custom();
        match custom.iter().position(|entry| entry.id == id) {
            Some(index) => {
                custom.remove(index);
            }
            None => {
                return PresetMutation::Err {
                    code: PresetStoreError::NotFound,
                    message: format!("Custom preset \"{id}\" was not found."),
                };
            }
        }
        match self.persist(&custom) {
            Ok(()) => PresetMutation::Ok(self.list()),
            Err(error) => PresetMutation::Err {
                code: PresetStoreError::InvalidPreset,
                message: error,
            },
        }
    }

    pub fn export_json(&self, ids: Option<&[String]>) -> Result<String, String> {
        let all = self.list();
        let selected: Vec<PresetTemplate> = match ids {
            None => all,
            Some(ids) if ids.is_empty() => all,
            Some(ids) => all
                .into_iter()
                .filter(|preset| ids.iter().any(|id| id == &preset.id))
                .collect(),
        };
        export_presets_json(&selected)
    }

    /// Import presets from JSON. Built-in id collisions are skipped (built-ins
    /// win); matching custom ids are replaced.
    pub fn import_json(&self, json_text: &str) -> Result<PresetImportOutcome, String> {
        let incoming = import_presets_json(json_text).map_err(|error| {
            format!("[{}] {error}", PresetStoreError::InvalidImport.code())
        })?;
        let mut custom = self.load_custom();
        let mut imported_count = 0usize;
        for preset in incoming {
            if self.is_builtin(&preset.id) {
                continue;
            }
            match custom.iter().position(|entry| entry.id == preset.id) {
                Some(index) => custom[index] = preset,
                None => custom.push(preset),
            }
            imported_count += 1;
        }
        self.persist(&custom)?;
        Ok(PresetImportOutcome {
            imported_count,
            presets: self.list(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{PlanMode, PresetKind, PresetParameter, PresetParameterType};

    fn temp_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("morf-presets-{tag}-{}", uuid::Uuid::new_v4()))
    }

    fn sample_custom(id: &str) -> PresetTemplate {
        PresetTemplate {
            version: crate::schema::PRESET_VERSION.to_string(),
            id: id.to_string(),
            name: "My preset".to_string(),
            description: "desc".to_string(),
            category: "custom".to_string(),
            mode: PlanMode::PerFile,
            output_ext: "mp4".to_string(),
            output_suffix: Some("_mine".to_string()),
            argv_template: vec![
                "-i".into(),
                "{{INPUT_0}}".into(),
                "-c".into(),
                "copy".into(),
                "{{OUTPUT}}".into(),
            ],
            parameters: vec![],
            kind: None,
            prompt_template: None,
        }
    }

    fn sample_prompt_custom(id: &str, prompt: &str) -> PresetTemplate {
        PresetTemplate {
            version: crate::schema::PRESET_VERSION.to_string(),
            id: id.to_string(),
            name: "我的指令预设".to_string(),
            description: "自然语言指令".to_string(),
            category: "custom".to_string(),
            mode: PlanMode::PerFile,
            output_ext: String::new(),
            output_suffix: None,
            argv_template: vec![],
            parameters: vec![PresetParameter {
                key: "target".into(),
                label: "目标大小".into(),
                param_type: PresetParameterType::String,
                default_value: serde_json::json!("100MB"),
                options: None,
                min: None,
                max: None,
            }],
            kind: Some(PresetKind::Prompt),
            prompt_template: Some(prompt.to_string()),
        }
    }

    #[test]
    fn lists_builtins_first_and_saves_custom() {
        let dir = temp_dir("save");
        let store = PresetStore::new(&dir);
        assert_eq!(store.list().len(), 12);
        assert!(store.is_builtin("editing-mp4-h264"));
        assert!(store.is_builtin("remove-time-range"));
        assert!(store.is_builtin("multi-time-range-concat"));

        match store.save(sample_custom("custom-mine")) {
            PresetMutation::Ok(presets) => {
                assert_eq!(presets.len(), 13);
                assert_eq!(presets.last().unwrap().id, "custom-mine");
            }
            other => panic!("unexpected {other:?}"),
        }
        // Persisted across instances.
        let reloaded = PresetStore::new(&dir);
        assert_eq!(reloaded.list().len(), 13);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn protected_builtins_cannot_be_overwritten_or_deleted() {
        let dir = temp_dir("protect");
        let store = PresetStore::new(&dir);
        match store.save(sample_custom("editing-mp4-h264")) {
            PresetMutation::Err { code, .. } => assert_eq!(code, PresetStoreError::BuiltinProtected),
            other => panic!("unexpected {other:?}"),
        }
        match store.save(sample_prompt_custom("remove-time-range", "x {{target}}")) {
            PresetMutation::Err { code, .. } => assert_eq!(code, PresetStoreError::BuiltinProtected),
            other => panic!("unexpected {other:?}"),
        }
        match store.remove("editing-mp4-h264") {
            PresetMutation::Err { code, .. } => assert_eq!(code, PresetStoreError::BuiltinProtected),
            other => panic!("unexpected {other:?}"),
        }
        match store.remove("nope") {
            PresetMutation::Err { code, .. } => assert_eq!(code, PresetStoreError::NotFound),
            other => panic!("unexpected {other:?}"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_skips_builtin_collisions_and_replaces_custom() {
        let dir = temp_dir("import");
        let store = PresetStore::new(&dir);
        store.save(sample_custom("custom-a"));
        let first = store.list().into_iter().find(|p| p.id == "custom-a").unwrap();
        let mut updated = first.clone();
        updated.name = "Updated name".to_string();
        let builtin_copy = store.get_by_id("palette-gif").unwrap();
        let json = crate::presets::export_presets_json(&[updated.clone(), builtin_copy]).unwrap();
        let outcome = store.import_json(&json).unwrap();
        assert_eq!(outcome.imported_count, 1);
        let stored = store.get_by_id("custom-a").unwrap();
        assert_eq!(stored.name, "Updated name");
        assert_eq!(store.list().len(), 13);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_presets_file_is_backed_up_and_recovers() {
        let dir = temp_dir("corrupt");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(PRESETS_FILE_NAME), "not json").unwrap();
        let store = PresetStore::new(&dir);
        // Builtins still list cleanly, custom list is empty and a backup exists.
        assert_eq!(store.list().len(), 12);
        let backups = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().contains(".corrupt-"))
            .count();
        assert_eq!(backups, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn custom_preset_crud_lifecycle_and_roundtrip() {
        let dir = temp_dir("crud");
        let store = PresetStore::new(&dir);

        // Create a prompt preset + a command preset.
        let prompt = sample_prompt_custom("custom-prompt-1", "把视频压缩到 {{target}}");
        let mut command = sample_custom("custom-cmd-1");
        command.parameters = vec![PresetParameter {
            key: "crf".into(),
            label: "画质".into(),
            param_type: PresetParameterType::Number,
            default_value: serde_json::json!(20),
            options: None,
            min: Some(0.0),
            max: Some(51.0),
        }];
        let mut state = match store.save(prompt.clone()) {
            PresetMutation::Ok(presets) => presets,
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(state.len(), 13);
        match store.save(command.clone()) {
            PresetMutation::Ok(presets) => state = presets,
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(state.len(), 14);
        assert_eq!(store.get_by_id("custom-prompt-1").unwrap().effective_kind(), PresetKind::Prompt);

        // Update by id keeps position and replaces content.
        let mut edited = command.clone();
        edited.name = "更新后的命令预设".to_string();
        edited.output_ext = "mkv".to_string();
        edited.parameters[0].default_value = serde_json::json!(18);
        match store.save(edited.clone()) {
            PresetMutation::Ok(presets) => {
                let custom: Vec<&PresetTemplate> = presets
                    .iter()
                    .filter(|preset| !store.is_builtin(&preset.id))
                    .collect();
                assert_eq!(custom.len(), 2);
                assert_eq!(custom[0].id, "custom-prompt-1");
                assert_eq!(custom[1].id, "custom-cmd-1");
                assert_eq!(custom[1].name, "更新后的命令预设");
                assert_eq!(custom[1].output_ext, "mkv");
            }
            other => panic!("unexpected {other:?}"),
        }

        // Persisted across a fresh store instance; JSON export/import round-trip.
        let reloaded = PresetStore::new(&dir);
        let exported = reloaded.export_json(None).unwrap();
        let imported = crate::presets::import_presets_json(&exported).unwrap();
        assert_eq!(imported.len(), 14);
        let imported_prompt = imported.iter().find(|p| p.id == "custom-prompt-1").unwrap();
        assert_eq!(imported_prompt.effective_kind(), PresetKind::Prompt);
        assert_eq!(imported_prompt.prompt_template.as_deref(), Some("把视频压缩到 {{target}}"));
        let imported_cmd = imported.iter().find(|p| p.id == "custom-cmd-1").unwrap();
        assert_eq!(imported_cmd.name, "更新后的命令预设");
        assert_eq!(imported_cmd.parameters[0].default_value, serde_json::json!(18));

        // Importing into a second store replaces by id and counts imports.
        let other_dir = temp_dir("crud-import");
        let other_store = PresetStore::new(&other_dir);
        let outcome = other_store.import_json(&exported).unwrap();
        assert_eq!(outcome.imported_count, 2);
        assert_eq!(other_store.list().len(), 14);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&other_dir);

        // Delete custom presets (returns remaining list); builtins survive.
        match store.remove("custom-prompt-1") {
            PresetMutation::Ok(presets) => {
                assert_eq!(presets.len(), 13);
                assert!(presets.iter().all(|p| p.id != "custom-prompt-1"));
            }
            other => panic!("unexpected {other:?}"),
        }
        match store.remove("custom-cmd-1") {
            PresetMutation::Ok(presets) => {
                assert_eq!(presets.len(), 12);
            }
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(PresetStore::new(&dir).list().len(), 12);
    }

    #[test]
    fn invalid_custom_prompt_preset_is_rejected() {
        let dir = temp_dir("invalid");
        let store = PresetStore::new(&dir);
        let mut bad = sample_prompt_custom("custom-bad", "x {{target}}");
        bad.prompt_template = Some(String::new());
        match store.save(bad) {
            PresetMutation::Err { code, message } => {
                assert_eq!(code, PresetStoreError::InvalidPreset);
                assert!(message.contains("promptTemplate"), "{message}");
            }
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(store.list().len(), 12);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
