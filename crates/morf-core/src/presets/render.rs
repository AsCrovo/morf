//! Preset validation, placeholder substitution, command/prompt rendering, and
//! portable JSON export/import helpers.

use std::collections::BTreeMap;
use std::path::Path;

use crate::schema::{
    JobSpec, PlanMode, PresetKind, PresetTemplate, RiskLevel, PRESET_VERSION,
};

/// Portable parameter values: rendered with `to_string()` when substituted into
/// argv or prompt templates.
pub type ParamValue = serde_json::Value;

fn error_text(error: &str) -> String {
    error.to_string()
}

fn stem_of(file_path: &str) -> String {
    let path = Path::new(file_path);
    path.file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_else(|| file_path.to_string())
}

pub(crate) fn render_arg_with_params(
    arg: &str,
    params: &BTreeMap<String, serde_json::Value>,
    missing: &mut Vec<String>,
) -> String {
    let mut out = String::with_capacity(arg.len());
    let mut cursor = 0;
    while let Some(found_start) = arg[cursor..].find("{{") {
        let start = cursor + found_start;
        out.push_str(&arg[cursor..start]);
        let rest = &arg[start + 2..];
        if let Some(end_rel) = rest.find("}}") {
            let key = &rest[..end_rel];
            let valid = !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
            if valid && (key.starts_with("INPUT_") || key == "OUTPUT") {
                out.push_str(&arg[start..start + 2 + end_rel + 2]);
                cursor = start + 2 + end_rel + 2;
                continue;
            }
            if valid {
                if let Some(value) = params.get(key) {
                    out.push_str(&value_to_param_string(value));
                    cursor = start + 2 + end_rel + 2;
                    continue;
                }
                if !missing.contains(&key.to_string()) {
                    missing.push(key.to_string());
                }
                out.push_str(&arg[start..start + 2 + end_rel + 2]);
                cursor = start + 2 + end_rel + 2;
                continue;
            }
        }
        // Malformed placeholder: keep literal "{{" and advance.
        out.push_str("{{");
        cursor = start + 2;
    }
    out.push_str(&arg[cursor..]);
    out
}

fn value_to_param_string(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(text) => text.clone(),
        serde_json::Value::Number(number) => {
            if let Some(int) = number.as_i64() {
                int.to_string()
            } else if let Some(float) = number.as_f64() {
                if float.fract() == 0.0 {
                    format!("{}", float as i64)
                } else {
                    format!("{float}")
                }
            } else {
                number.to_string()
            }
        }
        serde_json::Value::Bool(flag) => flag.to_string(),
        serde_json::Value::Null => String::new(),
        other => other.to_string(),
    }
}

pub(crate) fn classify_risk(argv: &[String]) -> RiskLevel {
    if argv.iter().any(|arg| arg == "-an" || arg == "-vn" || arg == "-sn") {
        return RiskLevel::Destructive;
    }
    for (index, arg) in argv.iter().enumerate() {
        let is_codec_flag = arg == "-c"
            || arg == "-codec"
            || (arg.starts_with("-c:") && arg.len() == 4);
        if is_codec_flag {
            if let Some(value) = argv.get(index + 1) {
                if value != "copy" {
                    return RiskLevel::Reencode;
                }
            }
        }
    }
    RiskLevel::Safe
}

/// Validate a preset template.
///
/// - `kind == Prompt`: requires a non-empty `prompt_template`; allows empty
///   `argv_template` and empty `output_ext`.
/// - `kind == MultiRange`: requires a non-empty `output_ext` plus the `"mode"`
///   and `"ranges"` parameters.
/// - `kind == Command` (default when omitted): requires a non-empty
///   `argv_template` and `output_ext`.
pub fn validate_preset(preset: &PresetTemplate) -> Result<(), String> {
    if preset.version != PRESET_VERSION {
        return Err(format!(
            "preset version must be \"{PRESET_VERSION}\", got \"{}\"",
            preset.version
        ));
    }
    if preset.id.trim().is_empty() {
        return Err("preset id must not be empty".to_string());
    }
    if preset.name.trim().is_empty() {
        return Err("preset name must not be empty".to_string());
    }
    if preset.category.trim().is_empty() {
        return Err("preset category must not be empty".to_string());
    }
    match preset.effective_kind() {
        PresetKind::Prompt => {
            let prompt = preset.prompt_template.as_deref().unwrap_or("").trim();
            if prompt.is_empty() {
                return Err("prompt preset promptTemplate must not be empty".to_string());
            }
        }
        PresetKind::MultiRange => {
            if preset.output_ext.trim().is_empty() {
                return Err("preset outputExt must not be empty".to_string());
            }
            let keys: Vec<&str> = preset.parameters.iter().map(|p| p.key.as_str()).collect();
            if !keys.contains(&"mode") || !keys.contains(&"ranges") {
                return Err(
                    "multi-range preset must declare the \"mode\" and \"ranges\" parameters".to_string(),
                );
            }
        }
        PresetKind::Command => {
            if preset.output_ext.trim().is_empty() {
                return Err("preset outputExt must not be empty".to_string());
            }
            if preset.argv_template.is_empty() {
                return Err("preset argvTemplate must contain at least one element".to_string());
            }
        }
    }
    for parameter in &preset.parameters {
        if parameter.key.trim().is_empty() {
            return Err("preset parameter key must not be empty".to_string());
        }
        if parameter.label.trim().is_empty() {
            return Err("preset parameter label must not be empty".to_string());
        }
    }
    Ok(())
}

/// Collect effective parameter values (defaults merged with supplied values).
pub(crate) fn resolve_params(
    preset: &PresetTemplate,
    param_values: &BTreeMap<String, serde_json::Value>,
) -> BTreeMap<String, serde_json::Value> {
    let mut params: BTreeMap<String, serde_json::Value> = BTreeMap::new();
    for parameter in &preset.parameters {
        let value = param_values
            .get(&parameter.key)
            .cloned()
            .unwrap_or_else(|| parameter.default_value.clone());
        params.insert(parameter.key.clone(), value);
    }
    for (key, value) in param_values {
        params.insert(key.clone(), value.clone());
    }
    params
}

/// Resolve `output_ext` (without leading `.`) and `output_suffix` placeholders,
/// returning an error if any parameter slot is missing.
pub(crate) fn render_output_affixes(
    preset: &PresetTemplate,
    params: &BTreeMap<String, serde_json::Value>,
    missing: &mut Vec<String>,
) -> Result<(String, String), String> {
    let rendered_ext = render_arg_with_params(&preset.output_ext, params, missing)
        .trim_start_matches('.')
        .to_string();
    let rendered_suffix = render_arg_with_params(
        preset.output_suffix.as_deref().unwrap_or(""),
        params,
        missing,
    );
    if !missing.is_empty() {
        missing.sort();
        return Err(format!(
            "Preset \"{}\" is missing values for parameter(s): {}.",
            preset.id,
            missing.join(", ")
        ));
    }
    Ok((rendered_ext, rendered_suffix))
}

/// Render a `kind: Prompt` template by interpolating `{{param}}` slots.
pub(crate) fn render_prompt_template(
    preset: &PresetTemplate,
    params: &BTreeMap<String, serde_json::Value>,
) -> Result<String, String> {
    let template = preset.prompt_template.as_deref().unwrap_or("").trim();
    if template.is_empty() {
        return Err(format!(
            "Preset \"{}\" has an empty promptTemplate.",
            preset.id
        ));
    }
    let mut missing: Vec<String> = Vec::new();
    let rendered = render_arg_with_params(template, params, &mut missing);
    if !missing.is_empty() {
        missing.sort();
        return Err(format!(
            "Preset \"{}\" is missing values for parameter(s): {}.",
            preset.id,
            missing.join(", ")
        ));
    }
    Ok(rendered.trim().to_string())
}

/// Render a standard `kind: Command` preset into `JobSpec` entries.
pub(crate) fn render_command_jobs(
    preset: &PresetTemplate,
    input_paths: &[String],
    params: &BTreeMap<String, serde_json::Value>,
) -> Result<Vec<JobSpec>, String> {
    let mut missing: Vec<String> = Vec::new();
    let base_argv: Vec<String> = preset
        .argv_template
        .iter()
        .map(|arg| render_arg_with_params(arg, params, &mut missing))
        .collect();
    let (rendered_ext, rendered_suffix) = render_output_affixes(preset, params, &mut missing)?;

    let risk = classify_risk(&base_argv);
    let mut jobs = Vec::new();

    match preset.mode {
        PlanMode::PerFile => {
            for (index, input_path) in input_paths.iter().enumerate() {
                let stem = stem_of(input_path);
                let argv: Vec<String> = base_argv
                    .iter()
                    .map(|arg| arg.replace("{{INPUT_0}}", &format!("{{{{INPUT_{index}}}}}")))
                    .collect();
                jobs.push(JobSpec::standalone(
                    format!("{}-{index}", preset.id),
                    format!(
                        "{}：{}",
                        preset.name,
                        Path::new(input_path)
                            .file_name()
                            .map(|name| name.to_string_lossy().into_owned())
                            .unwrap_or_else(|| input_path.clone())
                    ),
                    vec![index],
                    format!("{stem}{rendered_suffix}.{rendered_ext}"),
                    rendered_ext.clone(),
                    argv,
                    risk,
                    preset.description.clone(),
                ));
            }
            Ok(jobs)
        }
        PlanMode::MergeAll => {
            let first_stem = stem_of(input_paths.first().map(|s| s.as_str()).unwrap_or("output"));
            jobs.push(JobSpec::standalone(
                format!("{}-merged", preset.id),
                format!("{}：共 {} 个文件", preset.name, input_paths.len()),
                (0..input_paths.len()).collect(),
                format!("{first_stem}_merged{rendered_suffix}.{rendered_ext}"),
                rendered_ext.clone(),
                base_argv,
                risk,
                preset.description.clone(),
            ));
            Ok(jobs)
        }
    }
}

pub fn export_presets_json(presets: &[PresetTemplate]) -> Result<String, String> {
    for preset in presets {
        validate_preset(preset)?;
    }
    let root = serde_json::json!({
        "version": PRESET_VERSION,
        "presets": presets,
    });
    serde_json::to_string_pretty(&root).map_err(|error| error_text(&error.to_string()))
}

pub fn import_presets_json(json_text: &str) -> Result<Vec<PresetTemplate>, String> {
    let parsed: serde_json::Value =
        serde_json::from_str(json_text).map_err(|error| format!("Invalid presets JSON: {error}"))?;
    let list: Vec<serde_json::Value> = if let Some(array) = parsed.as_array() {
        array.clone()
    } else if let Some(array) = parsed.get("presets").and_then(|value| value.as_array()) {
        array.clone()
    } else {
        return Err(
            "Presets JSON must be an array or an object with a \"presets\" array.".to_string(),
        );
    };
    let mut presets = Vec::with_capacity(list.len());
    for (index, item) in list.iter().enumerate() {
        let preset: PresetTemplate = serde_json::from_value(item.clone()).map_err(|error| {
            let id = item
                .get("id")
                .and_then(|value| value.as_str())
                .unwrap_or("unknown");
            format!("Invalid preset at index {index} ({id}): {error}")
        })?;
        validate_preset(&preset).map_err(|error| {
            let id = item
                .get("id")
                .and_then(|value| value.as_str())
                .unwrap_or("unknown");
            format!("Invalid preset at index {index} ({id}): {error}")
        })?;
        presets.push(preset);
    }
    Ok(presets)
}
