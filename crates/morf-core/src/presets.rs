//! Built-in presets (`morf-preset-v1`), parameterized rendering into `JobSpec`
//! objects (command templates) or natural-language prompts (prompt presets),
//! and portable JSON export/import validation.

use std::collections::BTreeMap;
use std::path::Path;

use crate::multi_range::{build_multi_range_jobs, build_multi_range_prompt, MULTI_RANGE_PRESET_ID};
use crate::schema::{
    ConflictPolicy, JobSpec, PlanMode, PresetKind, PresetParameter, PresetParameterType,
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

/// Twelve portable built-in presets (`morf-preset-v1`). Every argvTemplate uses
/// only `{{INPUT_n}}`, `{{OUTPUT}}`, and `{{param}}` placeholders; prompt
/// presets (`kind: Prompt`) expand into a natural-language AI instruction;
/// multi-range presets (`kind: MultiRange`) expand `mode` + `ranges` into a
/// deterministic chained trim/concat plan (or a natural-language prompt).
pub fn builtin_presets() -> Vec<PresetTemplate> {
    vec![
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "editing-mp4-h264".to_string(),
            name: "剪辑兼容 H.264 MP4".to_string(),
            description: "转码为 8-bit yuv420p H.264 + AAC 音频并写入 faststart，兼容 Premiere / 达芬奇等非编软件与浏览器流畅播放。".to_string(),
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
                param_number("crf", "CRF 画质系数（数值越小画质越高）", 20.0, Some(0.0), Some(51.0)),
                param_select("audioBitrate", "音频码率", "192k", &["128k", "192k", "256k", "320k"]),
            ],
            kind: None,
            prompt_template: None,
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "hardware-accelerated-compression".to_string(),
            name: "硬件加速高画质压缩".to_string(),
            description: "调用已验证的本机硬件编码器压缩视频体积，采用 AMD AMF 恒定 QP 控码（-rc cqp -qp_i/-qp_p -quality balanced），可选 h264_amf / hevc_amf / av1_amf。".to_string(),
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
                param_select("videoEncoder", "硬件视频编码器", "h264_amf", &["h264_amf", "hevc_amf", "av1_amf"]),
                param_number("qp", "恒定 QP 值（数值越小画质越高）", 22.0, Some(0.0), Some(51.0)),
            ],
            kind: None,
            prompt_template: None,
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "lossless-trim".to_string(),
            name: "保留指定区间（无损裁剪）".to_string(),
            description: "通过流拷贝无重编码截取指定片段，秒级完成且零画质损失；时间支持 HH:MM:SS.mmm 或秒数。".to_string(),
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
                param_string("start", "开始时间", "00:00:00"),
                param_string("end", "结束时间", "00:00:05"),
            ],
            kind: Some(PresetKind::Command),
            prompt_template: Some("保留视频 {{start}} 到 {{end}} 之间的片段，优先不重编码无损导出".to_string()),
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "remove-time-range".to_string(),
            name: "删除指定区间（无损去片并拼接）".to_string(),
            description: "删除视频中指定起止时间内的片段，保留其余部分并无损拼接导出。".to_string(),
            category: "trim".to_string(),
            mode: PlanMode::PerFile,
            output_ext: "mp4".to_string(),
            output_suffix: Some("_edited".to_string()),
            argv_template: vec![],
            parameters: vec![
                param_string("start", "开始时间", "00:00:00"),
                param_string("end", "结束时间", "00:00:10"),
            ],
            kind: Some(PresetKind::Prompt),
            prompt_template: Some("把 {{start}}-{{end}} 的部分删去，其余部分拼接起来，优先不重编码无损导出".to_string()),
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "extract-audio".to_string(),
            name: "提取纯净音轨".to_string(),
            description: "提取首个音频流并导出为 M4A（AAC）、FLAC 或 MP3；请保持容器与编码器匹配（m4a/aac、flac/flac、mp3/libmp3lame）。".to_string(),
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
                param_select("container", "输出音频格式", "m4a", &["m4a", "flac", "mp3"]),
                param_select("codec", "音频编码器", "aac", &["aac", "flac", "libmp3lame"]),
                param_string("audioOptions", "额外编码参数", "-b:a 192k"),
            ],
            kind: None,
            prompt_template: None,
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "extract-subtitles-srt".to_string(),
            name: "提取内嵌字幕为 SRT".to_string(),
            description: "将视频容器中的文本型内嵌字幕流无损提取为 .srt 文件（不支持 PGS / DVD / DVB 图形字幕）。".to_string(),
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
            parameters: vec![param_number("subtitleStream", "字幕流序号（从 0 开始）", 0.0, Some(0.0), None)],
            kind: None,
            prompt_template: None,
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "burn-external-subtitles".to_string(),
            name: "烧录外挂字幕".to_string(),
            description: "将外挂字幕硬烧进视频画面并导出为 H.264 MP4（第 1 个输入为视频，第 2 个输入为 .srt/.ass 字幕文件）。".to_string(),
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
            parameters: vec![param_number("crf", "CRF 画质系数", 20.0, Some(0.0), Some(51.0))],
            kind: None,
            prompt_template: None,
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "palette-gif".to_string(),
            name: "高画质调色板 GIF".to_string(),
            description: "采用 palettegen / paletteuse 双通道调色板生成高色彩保真、低噪点的 GIF 动图。".to_string(),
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
                param_number("fps", "帧率（FPS）", 15.0, Some(1.0), Some(60.0)),
                param_number("width", "输出宽度（像素）", 480.0, Some(16.0), Some(1920.0)),
            ],
            kind: None,
            prompt_template: None,
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "batch-image-convert".to_string(),
            name: "图片批量格式转换（WebP / AVIF / PNG）".to_string(),
            description: "单帧批量转换图片格式；请保持输出格式与编码器匹配（webp/libwebp、avif/libsvtav1 或 libaom-av1、png/png）。".to_string(),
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
                param_select("format", "输出图片格式", "webp", &["webp", "avif", "png"]),
                param_select("codec", "图片编码器", "libwebp", &["libwebp", "libaom-av1", "libsvtav1", "png"]),
                param_string("encoderOptions", "编码器参数", "-quality 85"),
            ],
            kind: None,
            prompt_template: None,
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "sync-speed-adjust".to_string(),
            name: "音视频同步倍速调整".to_string(),
            description: "同步调整画面与声音播放速度（setpts 联动 atempo）；单级 atempo 范围为 0.5–2.0（例如 4 倍速填 atempo=2.0,atempo=2.0），默认 1.5 倍速。".to_string(),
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
                param_string("setptsExpr", "视频 setpts 表达式", "0.666667*PTS"),
                param_string("atempoFilter", "音频 atempo 滤镜链", "atempo=1.5"),
                param_number("crf", "CRF 画质系数", 22.0, Some(0.0), Some(51.0)),
            ],
            kind: None,
            prompt_template: None,
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "lossless-concat".to_string(),
            name: "多片段无损拼接".to_string(),
            description: "使用 concat 分离器无重编码合并多个视频片段；需将包含 file 列表的清单文件作为首个输入，且各片段编码参数须一致。".to_string(),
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
            kind: None,
            prompt_template: None,
        },
        PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: MULTI_RANGE_PRESET_ID.to_string(),
            name: "保留/删除多个指定区间并拼接".to_string(),
            description: "支持一次填写多个时间区间：保留这些区间并按时间顺序无损拼接，或删除这些区间后把剩余部分无损拼接导出；区间之间重叠会自动提示，多个文件时逐文件独立生成片段链。".to_string(),
            category: "trim".to_string(),
            mode: PlanMode::PerFile,
            output_ext: "mp4".to_string(),
            output_suffix: Some("_edited".to_string()),
            argv_template: vec![],
            parameters: vec![
                param_select("mode", "处理方式（keep=保留区间，remove=删除区间）", "keep", &["keep", "remove"]),
                param_string(
                    "ranges",
                    "时间区间列表（JSON 数组，例如 [{\"start\":\"00:00:00\",\"end\":\"00:01:30\"}]）",
                    "[{\"start\":\"00:00:00\",\"end\":\"00:00:10\"}]",
                ),
            ],
            kind: Some(PresetKind::MultiRange),
            prompt_template: Some("保留视频 {{ranges}} 中的区间，优先不重编码无损导出".to_string()),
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

/// Validate a preset template.
///
/// - `kind == Prompt`: requires a non-empty `prompt_template`; allows empty
///   `argv_template` and empty `output_ext`.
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
fn resolve_params(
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

/// Render a `kind: Prompt` preset into a natural-language instruction by
/// interpolating `{{param}}` slots. Unknown params are preserved verbatim
/// (matching argv templates) unless `strict` is requested via `render_preset`.
///
/// `kind: MultiRange` presets render the same deterministic multi-range
/// Chinese phrasing used by the `TimeRangeBuilder` UI (single range → existing
/// clean phrasing; multiple ranges → `保留以下多个区间并按顺序无损拼接：…`).
pub fn render_preset_prompt(
    preset: &PresetTemplate,
    param_values: &BTreeMap<String, serde_json::Value>,
) -> Result<String, String> {
    validate_preset(preset)?;
    if preset.effective_kind() == PresetKind::MultiRange {
        let params = resolve_params(preset, param_values);
        return build_multi_range_prompt(&params);
    }
    if preset.effective_kind() != PresetKind::Prompt {
        return Err(format!(
            "Preset \"{}\" is a command preset and has no promptTemplate.",
            preset.id
        ));
    }
    let template = preset.prompt_template.as_deref().unwrap_or("").trim();
    if template.is_empty() {
        return Err(format!(
            "Preset \"{}\" has an empty promptTemplate.",
            preset.id
        ));
    }
    let params = resolve_params(preset, param_values);
    let mut missing: Vec<String> = Vec::new();
    let rendered = render_arg_with_params(template, &params, &mut missing);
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
/// presets whose plan depends on the probed duration (`remove` mode computes
/// the complement of the removed ranges inside `[0, duration]`).
///
/// `durations_sec` is indexed by input position; missing entries (or `None`)
/// mean the duration is unknown and the last kept interval stays open-ended.
pub fn render_preset_with_durations(
    preset: &PresetTemplate,
    input_paths: &[String],
    param_values: &BTreeMap<String, serde_json::Value>,
    durations_sec: &[Option<f64>],
) -> Result<Vec<JobSpec>, String> {
    validate_preset(preset)?;
    if preset.effective_kind() == PresetKind::Prompt {
        return Err(format!(
            "Preset \"{}\" is a natural-language prompt preset; use render_preset_prompt() and the AI planner instead of rendering argv.",
            preset.id
        ));
    }
    if input_paths.is_empty() {
        return Err(format!(
            "Preset \"{}\" requires at least one input file.",
            preset.id
        ));
    }

    let params = resolve_params(preset, param_values);

    let mut missing: Vec<String> = Vec::new();
    if preset.effective_kind() == PresetKind::MultiRange {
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
        return build_multi_range_jobs(
            preset,
            input_paths,
            &params,
            &rendered_ext,
            &rendered_suffix,
            durations_sec,
        );
    }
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
                jobs.push(JobSpec::standalone(
                    format!("{}-{index}", preset.id),
                    format!("{}：{}", preset.name, Path::new(input_path)
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_else(|| input_path.clone())),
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
    fn multi_range_builtin_preset_is_localized_and_declares_mode_and_ranges() {
        let presets = builtin_presets();
        let multi = presets
            .iter()
            .find(|p| p.id == crate::multi_range::MULTI_RANGE_PRESET_ID)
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
        // Defaults render the keep-mode single-range prompt.
        assert_eq!(
            render_preset_prompt(multi, &BTreeMap::new()).unwrap(),
            "保留视频 00:00:00 到 00:00:10 之间的片段，优先不重编码无损导出"
        );
        // Prompt presets still reject argv rendering; command presets reject prompts.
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
        // Defaults are used when params are omitted.
        let default_prompt = render_preset_prompt(&remove, &BTreeMap::new()).unwrap();
        assert_eq!(
            default_prompt,
            "把 00:00:00-00:00:10 的部分删去，其余部分拼接起来，优先不重编码无损导出"
        );
        // Command presets have no prompt and prompt presets cannot render argv.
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

        // Command preset still requires argvTemplate + outputExt.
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
}
