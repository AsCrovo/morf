//! Self-contained preset subsystem (`morf-preset-v1`).
//!
//! Layout:
//! - [`builtin`]: domain-grouped built-in preset definitions.
//! - [`registry`]: single built-in preset list, `PresetKind` dispatch, and
//!   execution-plan summary/warning builder.
//! - [`render`]: validation, placeholder substitution, command/prompt rendering,
//!   and portable JSON export/import.
//! - [`multi_range`]: deterministic multi-range keep/remove + concat generator.
//! - [`store`]: `presets.json` persistence, merging built-ins with custom presets.

pub mod builtin;
pub mod multi_range;
pub mod registry;
pub mod render;
pub mod store;

use std::collections::BTreeMap;
use std::path::Path;

use crate::schema::{ConflictPolicy, ExecutionPlan, JobSpec, PresetTemplate};

pub use multi_range::{
    build_multi_range_jobs, build_multi_range_prompt, format_seconds_hms, parse_mode_param,
    parse_ranges_param, parse_timestamp_to_seconds, KeptSegment, MultiRangeMode, TimeRange,
    MIN_SEGMENT_SECONDS, MULTI_RANGE_PRESET_ID,
};
pub use registry::{build_preset_execution_plan, builtin_presets, preset_plan_warnings};
pub use render::{export_presets_json, import_presets_json, validate_preset, ParamValue};
pub use store::{
    PresetImportOutcome, PresetMutation, PresetStore, PresetStoreError, PRESETS_FILE_NAME,
};

/// Render a `kind: Prompt` or `kind: MultiRange` preset into a natural-language
/// instruction by interpolating `{{param}}` slots.
pub fn render_preset_prompt(
    preset: &PresetTemplate,
    param_values: &BTreeMap<String, serde_json::Value>,
) -> Result<String, String> {
    registry::dispatch_render_prompt(preset, param_values)
}

/// Validate and render a `PresetTemplate` into concrete `JobSpec` objects (one
/// per job) with placeholder substitution and parameter-slot resolution.
pub fn render_preset(
    preset: &PresetTemplate,
    input_paths: &[String],
    param_values: &BTreeMap<String, serde_json::Value>,
) -> Result<Vec<JobSpec>, String> {
    render_preset_with_durations(preset, input_paths, param_values, &[])
}

/// Like [`render_preset`] but accepts per-input media durations (seconds) for
/// duration-dependent presets (`remove` mode computes the complement of removed
/// ranges inside `[0, duration]`).
pub fn render_preset_with_durations(
    preset: &PresetTemplate,
    input_paths: &[String],
    param_values: &BTreeMap<String, serde_json::Value>,
    durations_sec: &[Option<f64>],
) -> Result<Vec<JobSpec>, String> {
    registry::dispatch_render_jobs(preset, input_paths, param_values, durations_sec)
}

/// Convenience: render + validate/resolve through the guard in one step.
pub async fn render_and_guard_preset(
    preset: &PresetTemplate,
    input_paths: &[String],
    output_dir: &Path,
    param_values: &BTreeMap<String, serde_json::Value>,
    conflict_policy: Option<ConflictPolicy>,
) -> Result<Vec<crate::guard::GuardedJob>, String> {
    render_and_guard_preset_with_durations(
        preset,
        input_paths,
        output_dir,
        param_values,
        conflict_policy,
        &[],
    )
    .await
}

/// Like [`render_and_guard_preset`] but accepts per-input durations for
/// duration-dependent presets (`remove` mode).
pub async fn render_and_guard_preset_with_durations(
    preset: &PresetTemplate,
    input_paths: &[String],
    output_dir: &Path,
    param_values: &BTreeMap<String, serde_json::Value>,
    conflict_policy: Option<ConflictPolicy>,
    durations_sec: &[Option<f64>],
) -> Result<Vec<crate::guard::GuardedJob>, String> {
    let jobs = render_preset_with_durations(preset, input_paths, param_values, durations_sec)?;
    let options = crate::guard::GuardOptions {
        conflict_policy,
        allow_network_protocols: false,
    };
    let mut guarded = Vec::with_capacity(jobs.len());
    for job in &jobs {
        let resolved = crate::guard::validate_and_resolve_job(job, input_paths, output_dir, &options)
            .await
            .map_err(|error| format!("[{}] {}", error.code, error.message))?;
        guarded.push(resolved);
    }
    Ok(guarded)
}

/// Convenience alias for [`registry::build_preset_execution_plan`].
pub fn render_preset_plan(
    preset: &PresetTemplate,
    input_paths: &[String],
    param_values: &BTreeMap<String, serde_json::Value>,
    durations_sec: &[Option<f64>],
) -> Result<ExecutionPlan, String> {
    registry::build_preset_execution_plan(preset, input_paths, param_values, durations_sec)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{PlanMode, PresetKind, RiskLevel, PRESET_VERSION};

    #[test]
    fn has_exactly_twelve_unique_builtin_presets() {
        let presets = builtin_presets();
        assert_eq!(presets.len(), 12);
        let mut ids: Vec<&str> = presets.iter().map(|p| p.id.as_str()).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), 12);
        for preset in &presets {
            assert_eq!(preset.version, PRESET_VERSION);
            validate_preset(preset).unwrap();
        }
    }

    #[test]
    fn builtin_presets_are_localized_to_simplified_chinese() {
        fn has_chinese(text: &str) -> bool {
            text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
        }
        let presets = builtin_presets();
        assert_eq!(presets.len(), 12);
        for preset in &presets {
            validate_preset(preset).unwrap();
            assert!(
                has_chinese(&preset.name),
                "preset {} name is not localized: {}",
                preset.id,
                preset.name
            );
            assert!(
                has_chinese(&preset.description),
                "preset {} description is not localized: {}",
                preset.id,
                preset.description
            );
            if let Some(prompt) = &preset.prompt_template {
                assert!(
                    has_chinese(prompt),
                    "preset {} promptTemplate is not localized: {}",
                    preset.id,
                    prompt
                );
            }
            for parameter in &preset.parameters {
                assert!(
                    has_chinese(&parameter.label),
                    "preset {} parameter {} label is not localized: {}",
                    preset.id,
                    parameter.key,
                    parameter.label
                );
            }
        }
    }

    #[test]
    fn registry_dispatches_every_preset_kind_cleanly() {
        let presets = builtin_presets();
        for preset in &presets {
            match preset.effective_kind() {
                PresetKind::Prompt => {
                    assert!(render_preset_prompt(preset, &BTreeMap::new()).is_ok());
                    assert!(render_preset(preset, &["a.mp4".to_string()], &BTreeMap::new()).is_err());
                }
                PresetKind::MultiRange => {
                    assert!(render_preset_prompt(preset, &BTreeMap::new()).is_ok());
                    assert!(render_preset(preset, &["a.mp4".to_string()], &BTreeMap::new()).is_ok());
                }
                PresetKind::Command => {
                    assert!(render_preset(preset, &["a.mp4".to_string()], &BTreeMap::new()).is_ok());
                    assert!(render_preset_prompt(preset, &BTreeMap::new()).is_err());
                }
            }
        }
    }

    #[test]
    fn multi_range_builtin_preset_is_localized_and_declares_mode_and_ranges() {
        let presets = builtin_presets();
        let multi = presets
            .iter()
            .find(|p| p.id == MULTI_RANGE_PRESET_ID)
            .expect("multi-range preset must exist");
        assert_eq!(multi.name, "保留/删除多个指定区间并拼接");
        assert_eq!(multi.effective_kind(), PresetKind::MultiRange);
        assert_eq!(multi.category, "trim");
        assert_eq!(multi.mode, PlanMode::PerFile);
        assert_eq!(multi.output_ext, "mp4");
        assert_eq!(multi.output_suffix.as_deref(), Some("_edited"));
        assert!(multi.argv_template.is_empty());
        let keys: Vec<&str> = multi.parameters.iter().map(|p| p.key.as_str()).collect();
        assert_eq!(keys, vec!["mode", "ranges"]);
        assert_eq!(multi.parameters[0].default_value, serde_json::json!("keep"));
        assert_eq!(
            multi.parameters[1].default_value,
            serde_json::json!("[{\"start\":\"00:00:00\",\"end\":\"00:00:10\"}]")
        );
        assert_eq!(
            render_preset_prompt(multi, &BTreeMap::new()).unwrap(),
            "保留视频 00:00:00 到 00:00:10 之间的片段，优先不重编码无损导出"
        );
        assert!(render_preset(multi, &["a.mp4".to_string()], &BTreeMap::new()).is_ok());
        let remove = presets.iter().find(|p| p.id == "remove-time-range").unwrap();
        assert!(render_preset(remove, &["a.mp4".to_string()], &BTreeMap::new()).is_err());
    }

    #[test]
    fn builtin_prompt_and_trim_presets_match_spec() {
        let presets = builtin_presets();
        let remove = presets.iter().find(|p| p.id == "remove-time-range").unwrap();
        assert_eq!(remove.effective_kind(), PresetKind::Prompt);
        assert_eq!(remove.category, "trim");
        assert_eq!(remove.name, "删除指定区间（无损去片并拼接）");
        assert_eq!(
            remove.description,
            "删除视频中指定起止时间内的片段，保留其余部分并无损拼接导出。"
        );
        assert_eq!(
            remove.prompt_template.as_deref(),
            Some("把 {{start}}-{{end}} 的部分删去，其余部分拼接起来，优先不重编码无损导出")
        );
        assert!(remove.argv_template.is_empty());
        let keys: Vec<&str> = remove.parameters.iter().map(|p| p.key.as_str()).collect();
        assert_eq!(keys, vec!["start", "end"]);
        assert_eq!(remove.parameters[0].default_value, serde_json::json!("00:00:00"));
        assert_eq!(remove.parameters[1].default_value, serde_json::json!("00:00:10"));

        let keep = presets.iter().find(|p| p.id == "lossless-trim").unwrap();
        assert_eq!(keep.name, "保留指定区间（无损裁剪）");
        assert_eq!(keep.effective_kind(), PresetKind::Command);
        assert_eq!(
            keep.prompt_template.as_deref(),
            Some("保留视频 {{start}} 到 {{end}} 之间的片段，优先不重编码无损导出")
        );
    }

    #[test]
    fn renders_prompt_preset_by_interpolating_parameters() {
        let remove = builtin_presets()
            .into_iter()
            .find(|p| p.id == "remove-time-range")
            .unwrap();
        let mut params = BTreeMap::new();
        params.insert("start".to_string(), serde_json::json!("00:01:10"));
        params.insert("end".to_string(), serde_json::json!("00:02:20"));
        let prompt = render_preset_prompt(&remove, &params).unwrap();
        assert_eq!(
            prompt,
            "把 00:01:10-00:02:20 的部分删去，其余部分拼接起来，优先不重编码无损导出"
        );
        let default_prompt = render_preset_prompt(&remove, &BTreeMap::new()).unwrap();
        assert_eq!(
            default_prompt,
            "把 00:00:00-00:00:10 的部分删去，其余部分拼接起来，优先不重编码无损导出"
        );
        let keep = builtin_presets().into_iter().find(|p| p.id == "lossless-trim").unwrap();
        assert!(render_preset_prompt(&keep, &BTreeMap::new()).is_err());
        assert!(render_preset(&remove, &["a.mp4".to_string()], &BTreeMap::new()).is_err());
    }

    #[test]
    fn validates_prompt_and_command_preset_kinds_strictly() {
        let mut prompt_preset = PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "custom-prompt".to_string(),
            name: "自定义指令".to_string(),
            description: "d".to_string(),
            category: "custom".to_string(),
            mode: PlanMode::PerFile,
            output_ext: String::new(),
            output_suffix: None,
            argv_template: vec![],
            parameters: vec![],
            kind: Some(PresetKind::Prompt),
            prompt_template: Some("把视频压缩到 {{target}}".to_string()),
        };
        assert!(validate_preset(&prompt_preset).is_ok());

        prompt_preset.prompt_template = Some("   ".to_string());
        let err = validate_preset(&prompt_preset).unwrap_err();
        assert!(err.contains("promptTemplate"), "{err}");

        let mut command_preset = PresetTemplate {
            kind: Some(PresetKind::Command),
            prompt_template: None,
            output_ext: "mp4".to_string(),
            argv_template: vec!["-i".into(), "{{INPUT_0}}".into(), "{{OUTPUT}}".into()],
            ..prompt_preset.clone()
        };
        assert!(validate_preset(&command_preset).is_ok());
        command_preset.argv_template.clear();
        assert!(validate_preset(&command_preset).unwrap_err().contains("argvTemplate"));
        command_preset.argv_template = vec!["-i".into(), "{{INPUT_0}}".into(), "{{OUTPUT}}".into()];
        command_preset.output_ext = String::new();
        assert!(validate_preset(&command_preset).unwrap_err().contains("outputExt"));
    }

    #[test]
    fn renders_per_file_preset_with_template_and_params() {
        let presets = builtin_presets();
        let editing = presets.iter().find(|p| p.id == "editing-mp4-h264").unwrap();
        let mut params = BTreeMap::new();
        params.insert("crf".to_string(), serde_json::json!(18));
        params.insert("audioBitrate".to_string(), serde_json::json!("256k"));
        let inputs = vec!["C:\\media\\a.mp4".to_string(), "C:\\media\\b.mov".to_string()];
        let jobs = render_preset(editing, &inputs, &params).unwrap();
        assert_eq!(jobs.len(), 2);
        assert_eq!(jobs[0].id, "editing-mp4-h264-0");
        assert_eq!(jobs[0].output_file_name, "a_editing.mp4");
        assert_eq!(jobs[1].output_file_name, "b_editing.mp4");
        assert_eq!(jobs[0].input_indices, vec![0]);
        assert_eq!(jobs[1].input_indices, vec![1]);
        assert!(jobs[0].argv.contains(&"{{INPUT_0}}".to_string()));
        assert!(jobs[1].argv.contains(&"{{INPUT_1}}".to_string()));
        assert!(jobs[0].argv.contains(&"18".to_string()));
        assert!(jobs[0].argv.contains(&"256k".to_string()));
        assert_eq!(jobs[0].risk_level, RiskLevel::Reencode);
    }

    #[test]
    fn renders_merge_all_preset_with_dynamic_output_ext() {
        let presets = builtin_presets();
        let extract = presets.iter().find(|p| p.id == "extract-audio").unwrap();
        let mut params = BTreeMap::new();
        params.insert("container".to_string(), serde_json::json!("flac"));
        params.insert("codec".to_string(), serde_json::json!("flac"));
        let inputs = vec!["C:\\media\\song.mp4".to_string()];
        let jobs = render_preset(extract, &inputs, &params).unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].output_ext, "flac");
        assert_eq!(jobs[0].output_file_name, "song_audio.flac");
        assert_eq!(jobs[0].risk_level, RiskLevel::Destructive);

        let burn = presets.iter().find(|p| p.id == "burn-external-subtitles").unwrap();
        let merge_inputs = vec!["C:\\media\\v.mp4".to_string(), "C:\\media\\s.srt".to_string()];
        let merged = render_preset(burn, &merge_inputs, &BTreeMap::new()).unwrap();
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].input_indices, vec![0, 1]);
        assert_eq!(merged[0].output_file_name, "v_merged_subbed.mp4");
        assert!(merged[0].argv.contains(&"subtitles={{INPUT_1}}".to_string()));
    }

    #[test]
    fn missing_parameter_reports_error() {
        let preset = builtin_presets()
            .into_iter()
            .find(|p| p.id == "editing-mp4-h264")
            .unwrap();
        let mut stripped = preset.clone();
        stripped.parameters.clear();
        let err = render_preset(&stripped, &["a.mp4".to_string()], &BTreeMap::new()).unwrap_err();
        assert!(err.contains("audioBitrate"));
        assert!(err.contains("crf"));
    }

    #[test]
    fn preset_json_export_import_roundtrip() {
        let all = builtin_presets();
        let exported = export_presets_json(&all).unwrap();
        let imported = import_presets_json(&exported).unwrap();
        assert_eq!(imported.len(), all.len());
        assert_eq!(imported[0].id, all[0].id);
        assert_eq!(imported[0].argv_template, all[0].argv_template);

        assert!(import_presets_json("not json").unwrap_err().contains("Invalid presets JSON"));
        assert!(import_presets_json("{\"nope\":1}").is_err());
        assert!(import_presets_json("[{\"version\":\"wrong\"}]").is_err());
    }

    #[test]
    fn build_preset_execution_plan_formats_warnings_and_summaries() {
        let presets = builtin_presets();
        let concat = presets.iter().find(|p| p.id == "lossless-concat").unwrap();
        let plan = render_preset_plan(concat, &["list.txt".to_string()], &BTreeMap::new(), &[]).unwrap();
        assert!(plan.summary.contains("多片段无损拼接"));
        assert!(plan.warnings.iter().any(|w| w.contains("相同的编码参数")));

        let audio = presets.iter().find(|p| p.id == "extract-audio").unwrap();
        let plan = render_preset_plan(audio, &["a.mp4".to_string()], &BTreeMap::new(), &[]).unwrap();
        assert!(plan.warnings.iter().any(|w| w.contains("-an / -vn / -sn")));

        let prompt = presets.iter().find(|p| p.id == "remove-time-range").unwrap();
        let plan = render_preset_plan(prompt, &[], &BTreeMap::new(), &[]).unwrap();
        assert!(plan.summary.contains("自然语言指令预设"));
        assert_eq!(plan.jobs.len(), 1);
    }
}
