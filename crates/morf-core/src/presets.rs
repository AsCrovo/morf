//! Built-in presets (`morf-preset-v1`), parameterized rendering into `JobSpec`
//! objects, and portable JSON export/import validation.

use std::collections::BTreeMap;
use std::path::Path;

use crate::schema::{
    ConflictPolicy, JobSpec, PlanMode, PresetParameter, PresetParameterType,
    PresetTemplate, RiskLevel, PRESET_VERSION,
};

/// Portable parameter values: rendered with `to_string()` when substituted into
/// argv templates.
pub type ParamValue = serde_json::Value;

fn param_string(key: &str, label: &str, default: &str) -> PresetParameter {
    PresetParameter {
        key: key.to_string(),
        label: label.to_string(),
        param_type: PresetParameterType::String,
        default_value: serde_json::Value::String(default.to_string()),
        options: None,
        min: None,
        max: None,
    }
}

fn param_number(key: &str, label: &str, default: f64, min: Option<f64>, max: Option<f64>) -> PresetParameter {
    let value = if default.fract() == 0.0 {
        serde_json::Value::Number(serde_json::Number::from(default as i64))
    } else {
        serde_json::json!(default)
    };
    PresetParameter {
        key: key.to_string(),
        label: label.to_string(),
        param_type: PresetParameterType::Number,
        default_value: value,
        options: None,
        min,
        max,
    }
}

fn param_select(key: &str, label: &str, default: &str, options: &[&str]) -> PresetParameter {
    PresetParameter {
        key: key.to_string(),
        label: label.to_string(),
        param_type: PresetParameterType::Select,
        default_value: serde_json::Value::String(default.to_string()),
        options: Some(options.iter().map(|s| s.to_string()).collect()),
        min: None,
        max: None,
    }
}

fn args(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| value.to_string()).collect()
}

/// Ten portable built-in presets (`morf-preset-v1`). Every argvTemplate uses
/// only `{{INPUT_n}}`, `{{OUTPUT}}`, and `{{param}}` placeholders.
pub fn builtin_presets() -> Vec<PresetTemplate> {
    vec![
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "editing-mp4-h264".to_string(),
            name: "Editing-compatible H.264 MP4".to_string(),
            description: "Transcode to 8-bit yuv420p H.264 + AAC MP4 with faststart for smooth editing in NLEs and browsers.".to_string(),
            category: "transcode".to_string(),
            mode: PlanMode::PerFile,
            output_ext: "mp4".to_string(),
            output_suffix: Some("_editing".to_string()),
            argv_template: args(&[
                "-i", "{{INPUT_0}}",
                "-map", "0:v:0",
                "-map", "0:a:0?",
                "-c:v", "libx264",
                "-preset", "medium",
                "-crf", "{{crf}}",
                "-pix_fmt", "yuv420p",
                "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                "-c:a", "aac",
                "-b:a", "{{audioBitrate}}",
                "-movflags", "+faststart",
                "{{OUTPUT}}",
            ]),
            parameters: vec![
                param_number("crf", "CRF quality (lower = better)", 20.0, Some(0.0), Some(51.0)),
                param_select("audioBitrate", "Audio bitrate", "192k", &["128k", "192k", "256k", "320k"]),
            ],
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "hardware-accelerated-compression".to_string(),
            name: "Hardware-accelerated compression".to_string(),
            description: "Compress video with a verified hardware encoder. Uses AMD AMF constant-QP rate control (-rc cqp -qp_i/-qp_p -quality balanced); pick an AMF encoder (h264_amf / hevc_amf / av1_amf) verified on this host.".to_string(),
            category: "compress".to_string(),
            mode: PlanMode::PerFile,
            output_ext: "mp4".to_string(),
            output_suffix: Some("_compressed".to_string()),
            argv_template: args(&[
                "-i", "{{INPUT_0}}",
                "-c:v", "{{videoEncoder}}",
                "-rc", "cqp",
                "-qp_i", "{{qp}}",
                "-qp_p", "{{qp}}",
                "-quality", "balanced",
                "-c:a", "copy",
                "-movflags", "+faststart",
                "{{OUTPUT}}",
            ]),
            parameters: vec![
                param_select("videoEncoder", "Hardware video encoder", "h264_amf", &["h264_amf", "hevc_amf", "av1_amf"]),
                param_number("qp", "Constant QP", 22.0, Some(0.0), Some(51.0)),
            ],
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "lossless-trim".to_string(),
            name: "Lossless trim".to_string(),
            description: "Trim a clip without re-encoding using stream copy. Times are FFmpeg timestamps (HH:MM:SS.mmm or seconds).".to_string(),
            category: "trim".to_string(),
            mode: PlanMode::PerFile,
            output_ext: "mp4".to_string(),
            output_suffix: Some("_trimmed".to_string()),
            argv_template: args(&[
                "-ss", "{{start}}",
                "-i", "{{INPUT_0}}",
                "-to", "{{end}}",
                "-c", "copy",
                "-avoid_negative_ts", "make_zero",
                "{{OUTPUT}}",
            ]),
            parameters: vec![
                param_string("start", "Start time", "00:00:00"),
                param_string("end", "End time", "00:00:05"),
            ],
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "extract-audio".to_string(),
            name: "Extract audio".to_string(),
            description: "Extract the first audio stream to AAC (m4a), FLAC, or MP3. Keep the container and codec parameters matched (aac/m4a, flac/flac, libmp3lame/mp3).".to_string(),
            category: "audio".to_string(),
            mode: PlanMode::PerFile,
            output_ext: "{{container}}".to_string(),
            output_suffix: Some("_audio".to_string()),
            argv_template: args(&[
                "-i", "{{INPUT_0}}",
                "-map", "0:a:0",
                "-vn",
                "-sn",
                "-c:a", "{{codec}}",
                "{{audioOptions}}",
                "{{OUTPUT}}",
            ]),
            parameters: vec![
                param_select("container", "Audio container", "m4a", &["m4a", "flac", "mp3"]),
                param_select("codec", "Audio codec", "aac", &["aac", "flac", "libmp3lame"]),
                param_string("audioOptions", "Extra encoder options", "-b:a 192k"),
            ],
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "extract-subtitles-srt".to_string(),
            name: "Extract embedded subtitles to SRT".to_string(),
            description: "Extract a text-based embedded subtitle stream to an .srt file. Image-based subtitles (PGS / DVD / DVB) are not supported by SRT.".to_string(),
            category: "subtitles".to_string(),
            mode: PlanMode::PerFile,
            output_ext: "srt".to_string(),
            output_suffix: Some("_subtitles".to_string()),
            argv_template: args(&[
                "-i", "{{INPUT_0}}",
                "-map", "0:s:{{subtitleStream}}",
                "-c:s", "srt",
                "{{OUTPUT}}",
            ]),
            parameters: vec![param_number("subtitleStream", "Subtitle stream index", 0.0, Some(0.0), None)],
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "burn-external-subtitles".to_string(),
            name: "Burn external subtitle file".to_string(),
            description: "Hard-burn an external subtitle file (input 0 = video, input 1 = .srt/.ass subtitle) into a re-encoded H.264 MP4.".to_string(),
            category: "subtitles".to_string(),
            mode: PlanMode::MergeAll,
            output_ext: "mp4".to_string(),
            output_suffix: Some("_subbed".to_string()),
            argv_template: args(&[
                "-i", "{{INPUT_0}}",
                "-i", "{{INPUT_1}}",
                "-map", "0:v:0",
                "-map", "0:a:0?",
                "-vf", "subtitles={{INPUT_1}}",
                "-c:v", "libx264",
                "-preset", "medium",
                "-crf", "{{crf}}",
                "-pix_fmt", "yuv420p",
                "-c:a", "aac",
                "-movflags", "+faststart",
                "{{OUTPUT}}",
            ]),
            parameters: vec![param_number("crf", "CRF quality", 20.0, Some(0.0), Some(51.0))],
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "palette-gif".to_string(),
            name: "High-quality palette GIF".to_string(),
            description: "Render a GIF with a generated color palette (palettegen / paletteuse) for far better quality than a naive conversion.".to_string(),
            category: "gif".to_string(),
            mode: PlanMode::PerFile,
            output_ext: "gif".to_string(),
            output_suffix: Some("_palette".to_string()),
            argv_template: args(&[
                "-i", "{{INPUT_0}}",
                "-vf", "fps={{fps}},scale={{width}}:-2:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3",
                "-loop", "0",
                "{{OUTPUT}}",
            ]),
            parameters: vec![
                param_number("fps", "Frame rate", 15.0, Some(1.0), Some(60.0)),
                param_number("width", "Width in pixels", 480.0, Some(16.0), Some(1920.0)),
            ],
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "batch-image-convert".to_string(),
            name: "Batch image conversion (WebP / AVIF / PNG)".to_string(),
            description: "Convert images one frame at a time. Choose a matching format and codec: webp/libwebp, avif/libsvtav1 or libaom-av1, png/png.".to_string(),
            category: "image".to_string(),
            mode: PlanMode::PerFile,
            output_ext: "{{format}}".to_string(),
            output_suffix: Some("_converted".to_string()),
            argv_template: args(&[
                "-i", "{{INPUT_0}}",
                "-frames:v", "1",
                "-c:v", "{{codec}}",
                "{{encoderOptions}}",
                "{{OUTPUT}}",
            ]),
            parameters: vec![
                param_select("format", "Output image format", "webp", &["webp", "avif", "png"]),
                param_select("codec", "Image codec", "libwebp", &["libwebp", "libaom-av1", "libsvtav1", "png"]),
                param_string("encoderOptions", "Encoder options", "-quality 85"),
            ],
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "sync-speed-adjust".to_string(),
            name: "Synchronized video + audio speed adjustment".to_string(),
            description: "Change playback speed while keeping audio and video in sync: video setpts paired with a chained atempo filter. Each atempo stage must stay within 0.5..2.0 (e.g. 4x -> atempo=2.0,atempo=2.0; 0.25x -> atempo=0.5,atempo=0.5). Default is 1.5x.".to_string(),
            category: "speed".to_string(),
            mode: PlanMode::PerFile,
            output_ext: "mp4".to_string(),
            output_suffix: Some("_speed".to_string()),
            argv_template: args(&[
                "-i", "{{INPUT_0}}",
                "-vf", "setpts={{setptsExpr}}",
                "-af", "{{atempoFilter}}",
                "-c:v", "libx264",
                "-preset", "fast",
                "-crf", "{{crf}}",
                "-pix_fmt", "yuv420p",
                "-c:a", "aac",
                "-b:a", "192k",
                "-movflags", "+faststart",
                "{{OUTPUT}}",
            ]),
            parameters: vec![
                param_string("setptsExpr", "Video setpts expression", "0.666667*PTS"),
                param_string("atempoFilter", "Audio atempo chain", "atempo=1.5"),
                param_number("crf", "CRF quality", 22.0, Some(0.0), Some(51.0)),
            ],
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "lossless-concat".to_string(),
            name: "Lossless concatenation helper".to_string(),
            description: "Lossless stream-copy concatenation using the concat demuxer. Provide a concat list file (with `file` entries) as the first input; all parts must share codec parameters.".to_string(),
            category: "concat".to_string(),
            mode: PlanMode::MergeAll,
            output_ext: "mp4".to_string(),
            output_suffix: Some("_concat".to_string()),
            argv_template: args(&[
                "-f", "concat",
                "-safe", "0",
                "-i", "{{INPUT_0}}",
                "-c", "copy",
                "{{OUTPUT}}",
            ]),
            parameters: vec![],
        },
    ]
}

fn error_text(error: &str) -> String {
    error.to_string()
}

fn stem_of(file_path: &str) -> String {
    let path = Path::new(file_path);
    path.file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_else(|| file_path.to_string())
}

fn render_arg_with_params(arg: &str, params: &BTreeMap<String, serde_json::Value>, missing: &mut Vec<String>) -> String {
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

fn classify_risk(argv: &[String]) -> RiskLevel {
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

fn validate_preset(preset: &PresetTemplate) -> Result<(), String> {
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
    if preset.output_ext.trim().is_empty() {
        return Err("preset outputExt must not be empty".to_string());
    }
    if preset.argv_template.is_empty() {
        return Err("preset argvTemplate must contain at least one element".to_string());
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

/// Validate and render a `PresetTemplate` into concrete `JobSpec` objects (one
/// per job) with placeholder substitution and parameter-slot resolution.
pub fn render_preset(
    preset: &PresetTemplate,
    input_paths: &[String],
    param_values: &BTreeMap<String, serde_json::Value>,
) -> Result<Vec<JobSpec>, String> {
    validate_preset(preset)?;
    if input_paths.is_empty() {
        return Err(format!(
            "Preset \"{}\" requires at least one input file.",
            preset.id
        ));
    }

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

    let mut missing: Vec<String> = Vec::new();
    let base_argv: Vec<String> = preset
        .argv_template
        .iter()
        .map(|arg| render_arg_with_params(arg, &params, &mut missing))
        .collect();
    let rendered_ext = render_arg_with_params(&preset.output_ext, &params, &mut missing)
        .trim_start_matches('.')
        .to_string();
    let rendered_suffix = render_arg_with_params(
        preset.output_suffix.as_deref().unwrap_or(""),
        &params,
        &mut missing,
    );
    if !missing.is_empty() {
        missing.sort();
        return Err(format!(
            "Preset \"{}\" is missing values for parameter(s): {}.",
            preset.id,
            missing.join(", ")
        ));
    }

    let risk = classify_risk(&base_argv);
    let mut jobs = Vec::new();

    match preset.mode {
        PlanMode::PerFile => {
            for (index, input_path) in input_paths.iter().enumerate() {
                let stem = stem_of(input_path);
                let argv: Vec<String> = base_argv
                    .iter()
                    .map(|arg| arg.replace("{{INPUT_0}}", &format!("{{{{INPUT_{index}}}}}")) )
                    .collect();
                jobs.push(JobSpec {
                    id: format!("{}-{index}", preset.id),
                    title: format!("{}: {}", preset.name, Path::new(input_path)
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_else(|| input_path.clone())),
                    input_indices: vec![index],
                    output_file_name: format!("{stem}{rendered_suffix}.{rendered_ext}"),
                    output_ext: rendered_ext.clone(),
                    argv,
                    risk_level: risk,
                    explanation: preset.description.clone(),
                });
            }
            Ok(jobs)
        }
        PlanMode::MergeAll => {
            let first_stem = stem_of(input_paths.first().map(|s| s.as_str()).unwrap_or("output"));
            jobs.push(JobSpec {
                id: format!("{}-merged", preset.id),
                title: format!("{}: {} file(s)", preset.name, input_paths.len()),
                input_indices: (0..input_paths.len()).collect(),
                output_file_name: format!("{first_stem}_merged{rendered_suffix}.{rendered_ext}"),
                output_ext: rendered_ext.clone(),
                argv: base_argv,
                risk_level: risk,
                explanation: preset.description.clone(),
            });
            Ok(jobs)
        }
    }
}

/// Convenience: render + validate/resolve through the guard in one step.
pub async fn render_and_guard_preset(
    preset: &PresetTemplate,
    input_paths: &[String],
    output_dir: &Path,
    param_values: &BTreeMap<String, serde_json::Value>,
    conflict_policy: Option<ConflictPolicy>,
) -> Result<Vec<crate::guard::GuardedJob>, String> {
    let jobs = render_preset(preset, input_paths, param_values)?;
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
        return Err("Presets JSON must be an array or an object with a \"presets\" array.".to_string());
    };
    let mut presets = Vec::with_capacity(list.len());
    for (index, item) in list.iter().enumerate() {
        let preset: PresetTemplate = serde_json::from_value(item.clone()).map_err(|error| {
            let id = item.get("id").and_then(|value| value.as_str()).unwrap_or("unknown");
            format!("Invalid preset at index {index} ({id}): {error}")
        })?;
        validate_preset(&preset).map_err(|error| {
            let id = item.get("id").and_then(|value| value.as_str()).unwrap_or("unknown");
            format!("Invalid preset at index {index} ({id}): {error}")
        })?;
        presets.push(preset);
    }
    Ok(presets)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_exactly_ten_unique_builtin_presets() {
        let presets = builtin_presets();
        assert_eq!(presets.len(), 10);
        let mut ids: Vec<&str> = presets.iter().map(|p| p.id.as_str()).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), 10);
        for preset in &presets {
            assert_eq!(preset.version, PRESET_VERSION);
            validate_preset(preset).unwrap();
        }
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
}
