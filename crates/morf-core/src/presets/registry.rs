//! Built-in preset registry and unified `PresetKind` dispatch.
//!
//! Adding a new built-in preset requires only:
//! 1. Defining a constructor function in `presets/builtin/<domain>.rs`.
//! 2. Registering one line inside [`builtin_presets`] below.

use std::collections::BTreeMap;

use crate::schema::{ExecutionPlan, JobSpec, PresetKind, PresetTemplate, RiskLevel};

use super::builtin;
use super::multi_range::{build_multi_range_jobs, build_multi_range_prompt};
use super::render::{
    render_command_jobs, render_output_affixes, render_prompt_template, resolve_params,
    validate_preset,
};

/// Twelve portable built-in presets (`morf-preset-v1`), assembled in display order.
pub fn builtin_presets() -> Vec<PresetTemplate> {
    vec![
        builtin::transcode::editing_mp4_h264(),
        builtin::transcode::hardware_accelerated_compression(),
        builtin::clip_range::lossless_trim(),
        builtin::clip_range::remove_time_range(),
        builtin::audio_subtitle::extract_audio(),
        builtin::audio_subtitle::extract_subtitles_srt(),
        builtin::audio_subtitle::burn_external_subtitles(),
        builtin::gif_image::palette_gif(),
        builtin::gif_image::batch_image_convert(),
        builtin::transcode::sync_speed_adjust(),
        builtin::clip_range::lossless_concat(),
        builtin::clip_range::multi_time_range_concat(),
    ]
}

/// Dispatch natural-language prompt rendering by [`PresetKind`].
pub fn dispatch_render_prompt(
    preset: &PresetTemplate,
    param_values: &BTreeMap<String, serde_json::Value>,
) -> Result<String, String> {
    validate_preset(preset)?;
    let params = resolve_params(preset, param_values);
    match preset.effective_kind() {
        PresetKind::MultiRange => build_multi_range_prompt(&params),
        PresetKind::Prompt => render_prompt_template(preset, &params),
        PresetKind::Command => Err(format!(
            "Preset \"{}\" is a command preset and has no promptTemplate.",
            preset.id
        )),
    }
}

/// Dispatch concrete `JobSpec` rendering by [`PresetKind`].
pub fn dispatch_render_jobs(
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
    match preset.effective_kind() {
        PresetKind::MultiRange => {
            let mut missing: Vec<String> = Vec::new();
            let (rendered_ext, rendered_suffix) =
                render_output_affixes(preset, &params, &mut missing)?;
            build_multi_range_jobs(
                preset,
                input_paths,
                &params,
                &rendered_ext,
                &rendered_suffix,
                durations_sec,
            )
        }
        PresetKind::Command => render_command_jobs(preset, input_paths, &params),
        PresetKind::Prompt => unreachable!("prompt presets returned early above"),
    }
}

/// Collect Chinese warning banners describing risks or prerequisites of a
/// rendered preset plan.
pub fn preset_plan_warnings(preset: &PresetTemplate, jobs: &[JobSpec]) -> Vec<String> {
    let mut warnings: Vec<String> = Vec::new();
    if preset.category == "concat" {
        warnings.push("无损拼接要求所有输入片段具有相同的编码参数与封装格式。".to_string());
    }
    if jobs.iter().any(|job| job.depends_on.len() >= 2) {
        warnings.push(
            "无损拼接要求所有片段具有相同的编码参数与封装格式；临时片段会在拼接完成后自动清理。"
                .to_string(),
        );
    }
    if jobs
        .iter()
        .any(|job| matches!(job.risk_level, RiskLevel::Destructive))
    {
        warnings.push(
            "该预设会移除部分轨道（-an / -vn / -sn），建议执行前核对命令预览。".to_string(),
        );
    }
    warnings
}

/// Build a full [`ExecutionPlan`] for a preset (prompt instruction plan or
/// deterministic job plan with Chinese summary and warnings).
pub fn build_preset_execution_plan(
    preset: &PresetTemplate,
    input_paths: &[String],
    param_values: &BTreeMap<String, serde_json::Value>,
    durations_sec: &[Option<f64>],
) -> Result<ExecutionPlan, String> {
    if preset.effective_kind() == PresetKind::Prompt {
        let prompt = dispatch_render_prompt(preset, param_values)?;
        return Ok(ExecutionPlan {
            mode: preset.mode,
            summary: format!("将自然语言指令预设「{}」填入 AI 指令台：{}", preset.name, prompt),
            warnings: vec![
                "该预设为自然语言指令预设，请将其填入指令台后由 AI 生成方案。".to_string(),
            ],
            used_hardware_accel: None,
            jobs: vec![JobSpec::standalone(
                format!("{}-prompt", preset.id),
                format!("自然语言指令：{}", preset.name),
                vec![0],
                String::new(),
                String::new(),
                vec![prompt],
                RiskLevel::Safe,
                preset.description.clone(),
            )],
        });
    }

    let jobs = dispatch_render_jobs(preset, input_paths, param_values, durations_sec)?;
    let warnings = preset_plan_warnings(preset, &jobs);
    Ok(ExecutionPlan {
        mode: preset.mode,
        summary: format!(
            "将使用预设「{}」处理 {} 个文件，共生成 {} 个任务。",
            preset.name,
            input_paths.len(),
            jobs.len()
        ),
        warnings,
        used_hardware_accel: None,
        jobs,
    })
}
