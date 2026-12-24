//! Deterministic multi-range keep/remove + concat plan generation for the
//! built-in `multi-time-range-concat` preset.
//!
//! Inputs come from the resolved preset parameters:
//! - `mode`: `"keep"` (keep the listed ranges and concatenate them in order) or
//!   `"remove"` (delete the listed ranges and concatenate what remains)
//! - `ranges`: either a JSON array of `{ "start": "HH:MM:SS", "end": "HH:MM:SS" }`
//!   objects (also accepts `"HH:MM:SS-HH:MM:SS"` strings / `[start, end]` pairs)
//!   or a semicolon/newline separated list of `HH:MM:SS-HH:MM:SS` entries.
//!
//! Every kept segment is cut with a lossless stream-copy trim job. When more
//! than one segment remains, the segments are marked `intermediate: true` and a
//! final concat job joins them through `{{CONCAT_LIST:...}}`.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::Value;

use crate::schema::{JobSpec, PresetTemplate, RiskLevel};

pub const MULTI_RANGE_PRESET_ID: &str = "multi-time-range-concat";
/// Kept intervals shorter than this (seconds) are discarded as negligible slivers.
pub const MIN_SEGMENT_SECONDS: f64 = 0.05;
const EPSILON: f64 = 1e-9;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MultiRangeMode {
    Keep,
    Remove,
}

impl MultiRangeMode {
    pub fn as_str(self) -> &'static str {
        match self {
            MultiRangeMode::Keep => "keep",
            MultiRangeMode::Remove => "remove",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "keep" | "保留" | "保留区间" | "保留指定区间" => Ok(MultiRangeMode::Keep),
            "remove" | "删除" | "删除区间" | "删除指定区间" => Ok(MultiRangeMode::Remove),
            other => Err(format!(
                "处理方式无效：\"{other}\"（仅支持 keep=保留区间 或 remove=删除区间）"
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TimeRange {
    pub start_sec: f64,
    pub end_sec: f64,
}

/// A kept segment. `end_sec == None` means "runs to end of file" (omit `-to`).
#[derive(Debug, Clone, PartialEq)]
pub struct KeptSegment {
    pub start_sec: f64,
    pub end_sec: Option<f64>,
}

fn timestamp_error(raw: &str) -> String {
    format!("时间戳格式无效：\"{raw}\"（请使用 HH:MM:SS、MM:SS 或秒数）")
}

/// Parse `HH:MM:SS` (also `H:MM:SS`, `MM:SS`, plain seconds and fractional
/// seconds such as `00:00:01.500`) into seconds.
pub fn parse_timestamp_to_seconds(raw: &str) -> Result<f64, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("时间戳不能为空（请使用 HH:MM:SS、MM:SS 或秒数）".to_string());
    }
    let parts: Vec<&str> = trimmed.split(':').map(str::trim).collect();
    if parts.is_empty() || parts.len() > 3 || parts.iter().any(|part| part.is_empty()) {
        return Err(timestamp_error(raw));
    }

    fn parse_whole(part: &str) -> Option<u64> {
        if !part.is_empty() && part.chars().all(|ch| ch.is_ascii_digit()) {
            part.parse::<u64>().ok()
        } else {
            None
        }
    }

    fn parse_seconds(part: &str) -> Option<f64> {
        if part.is_empty() {
            return None;
        }
        let mut seen_dot = false;
        for ch in part.chars() {
            if ch == '.' {
                if seen_dot {
                    return None;
                }
                seen_dot = true;
            } else if !ch.is_ascii_digit() {
                return None;
            }
        }
        if part == "." {
            return None;
        }
        part.parse::<f64>().ok().filter(|value| value.is_finite() && *value >= 0.0)
    }

    let seconds = match parts.len() {
        1 => parse_seconds(parts[0]),
        2 => match (parse_whole(parts[0]), parse_seconds(parts[1]).filter(|v| *v < 60.0)) {
            (Some(minutes), Some(seconds)) => Some(minutes as f64 * 60.0 + seconds),
            _ => None,
        },
        3 => match (
            parse_whole(parts[0]),
            parse_whole(parts[1]).filter(|v| *v < 60),
            parse_seconds(parts[2]).filter(|v| *v < 60.0),
        ) {
            (Some(hours), Some(minutes), Some(seconds)) => {
                Some(hours as f64 * 3600.0 + minutes as f64 * 60.0 + seconds)
            }
            _ => None,
        },
        _ => None,
    };

    match seconds {
        Some(value) if value.is_finite() && value >= 0.0 => Ok(value),
        _ => Err(timestamp_error(raw)),
    }
}

/// Format seconds as `HH:MM:SS` (or `HH:MM:SS.mmm` when sub-second precision is
/// present). Whole seconds produce the plain `HH:MM:SS` form.
pub fn format_seconds_hms(seconds: f64) -> String {
    let clamped = if seconds.is_finite() && seconds > 0.0 { seconds } else { 0.0 };
    let total_ms = (clamped * 1000.0).round() as i64;
    let ms = total_ms % 1000;
    let total_secs = total_ms / 1000;
    let hours = total_secs / 3600;
    let minutes = (total_secs % 3600) / 60;
    let secs = total_secs % 60;
    if ms == 0 {
        format!("{hours:02}:{minutes:02}:{secs:02}")
    } else {
        format!("{hours:02}:{minutes:02}:{secs:02}.{ms:03}")
    }
}

fn parse_range_pair(start_raw: &str, end_raw: &str, index: usize) -> Result<TimeRange, String> {
    let start = parse_timestamp_to_seconds(start_raw).map_err(|error| format!("第 {index} 个区间：{error}"))?;
    let end = parse_timestamp_to_seconds(end_raw).map_err(|error| format!("第 {index} 个区间：{error}"))?;
    if start >= end {
        return Err(format!(
            "第 {index} 个区间的开始时间必须小于结束时间：{}（{}）不小于 {}（{}）",
            start_raw.trim(),
            format_seconds_hms(start),
            end_raw.trim(),
            format_seconds_hms(end)
        ));
    }
    Ok(TimeRange {
        start_sec: start,
        end_sec: end,
    })
}

fn json_time_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => number.as_f64().map(|value| value.to_string()),
        _ => None,
    }
}

fn parse_range_array(items: &[Value]) -> Result<Vec<TimeRange>, String> {
    if items.is_empty() {
        return Err("请至少填写 1 个时间区间".to_string());
    }
    let mut ranges = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let position = index + 1;
        match item {
            Value::Object(map) => {
                let start = map
                    .get("start")
                    .ok_or_else(|| format!("第 {position} 个区间缺少 start 字段"))?;
                let end = map
                    .get("end")
                    .ok_or_else(|| format!("第 {position} 个区间缺少 end 字段"))?;
                let start_raw = json_time_text(start)
                    .ok_or_else(|| format!("第 {position} 个区间的 start 必须是时间文本或秒数"))?;
                let end_raw = json_time_text(end)
                    .ok_or_else(|| format!("第 {position} 个区间的 end 必须是时间文本或秒数"))?;
                ranges.push(parse_range_pair(&start_raw, &end_raw, position)?);
            }
            Value::String(text) => {
                let Some((start_raw, end_raw)) = text.split_once('-') else {
                    return Err(format!(
                        "第 {position} 个区间格式无效：\"{text}\"（请使用 开始时间-结束时间，例如 00:00:00-00:01:30）"
                    ));
                };
                ranges.push(parse_range_pair(start_raw.trim(), end_raw.trim(), position)?);
            }
            _ => {
                return Err(format!(
                    "第 {position} 个区间格式无效：需要包含 start 与 end 的对象"
                ));
            }
        }
    }
    Ok(ranges)
}

/// Parse the `ranges` preset parameter (JSON array or `start-end;...` text).
pub fn parse_ranges_param(value: Option<&Value>) -> Result<Vec<TimeRange>, String> {
    let Some(value) = value else {
        return Err("请至少填写 1 个时间区间".to_string());
    };
    match value {
        Value::Null => Err("请至少填写 1 个时间区间".to_string()),
        Value::Array(items) => parse_range_array(items),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Err("请至少填写 1 个时间区间".to_string());
            }
            if trimmed.starts_with('[') {
                let parsed: Value = serde_json::from_str(trimmed)
                    .map_err(|error| format!("时间区间 JSON 格式无效：{error}"))?;
                match parsed {
                    Value::Array(items) => parse_range_array(&items),
                    _ => Err("时间区间必须为 JSON 数组".to_string()),
                }
            } else {
                let mut ranges: Vec<TimeRange> = Vec::new();
                for entry in trimmed.split([';', '；', '\n', '\r']) {
                    let entry = entry.trim();
                    if entry.is_empty() {
                        continue;
                    }
                    let position = ranges.len() + 1;
                    let Some((start_raw, end_raw)) = entry.split_once('-') else {
                        return Err(format!(
                            "第 {position} 个区间格式无效：\"{entry}\"（请使用 开始时间-结束时间，例如 00:00:00-00:01:30）"
                        ));
                    };
                    ranges.push(parse_range_pair(start_raw.trim(), end_raw.trim(), position)?);
                }
                if ranges.is_empty() {
                    return Err("请至少填写 1 个时间区间".to_string());
                }
                Ok(ranges)
            }
        }
        _ => Err(
            "时间区间参数格式无效：请使用 JSON 数组，例如 [{\"start\":\"00:00:00\",\"end\":\"00:01:30\"}]"
                .to_string(),
        ),
    }
}

/// Parse the `mode` parameter (`keep` / `remove`, also accepts Chinese labels).
pub fn parse_mode_param(value: Option<&Value>) -> Result<MultiRangeMode, String> {
    match value {
        None | Some(Value::Null) => Ok(MultiRangeMode::Keep),
        Some(Value::String(text)) => MultiRangeMode::parse(text),
        Some(other) => Err(format!(
            "处理方式无效：{other}（仅支持 keep=保留区间 或 remove=删除区间）"
        )),
    }
}

/// Sort ranges by start time and reject any overlap (keep mode).
fn sort_and_validate_non_overlapping(ranges: &[TimeRange]) -> Result<Vec<TimeRange>, String> {
    let mut indexed: Vec<(usize, TimeRange)> = ranges
        .iter()
        .cloned()
        .enumerate()
        .map(|(index, range)| (index, range))
        .collect();
    indexed.sort_by(|a, b| {
        a.1.start_sec
            .partial_cmp(&b.1.start_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.0.cmp(&b.0))
    });
    for pair in indexed.windows(2) {
        let (first_index, first) = &pair[0];
        let (second_index, second) = &pair[1];
        if first.end_sec > second.start_sec + EPSILON {
            return Err(format!(
                "区间 {}（{}-{}）与区间 {}（{}-{}）存在重叠，请调整时间范围以避免重复片段",
                first_index + 1,
                format_seconds_hms(first.start_sec),
                format_seconds_hms(first.end_sec),
                second_index + 1,
                format_seconds_hms(second.start_sec),
                format_seconds_hms(second.end_sec)
            ));
        }
    }
    Ok(indexed.into_iter().map(|(_, range)| range).collect())
}

/// Sort removed ranges and merge overlapping or adjacent intervals.
fn merge_intervals(mut ranges: Vec<TimeRange>) -> Vec<TimeRange> {
    ranges.sort_by(|a, b| {
        a.start_sec
            .partial_cmp(&b.start_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut merged: Vec<TimeRange> = Vec::with_capacity(ranges.len());
    for range in ranges {
        if let Some(last) = merged.last_mut() {
            if range.start_sec <= last.end_sec + EPSILON {
                if range.end_sec > last.end_sec {
                    last.end_sec = range.end_sec;
                }
                continue;
            }
        }
        merged.push(range);
    }
    merged
}

/// Compute the kept intervals that remain after removing `removed` from the
/// media. When `duration_sec` is known the removed ranges are clamped to
/// `[0, D]`, the complement is computed against `[0, D]`, and the final kept
/// interval that reaches EOF is stored as `end_sec: None` so the trim job
/// omits `-to`. When the duration is unknown the trailing interval is always
/// kept open-ended to EOF.
fn compute_kept_segments(removed: Vec<TimeRange>, duration_sec: Option<f64>) -> Result<Vec<KeptSegment>, String> {
    match duration_sec.filter(|value| value.is_finite() && *value > 0.0) {
        Some(duration) => {
            let mut clamped: Vec<TimeRange> = Vec::with_capacity(removed.len());
            for range in removed {
                let start = range.start_sec.max(0.0);
                let end = range.end_sec.min(duration);
                if end > start + EPSILON {
                    clamped.push(TimeRange {
                        start_sec: start,
                        end_sec: end,
                    });
                }
            }
            if clamped.is_empty() {
                return Err(format!(
                    "删除区间超出了视频时长（{}），没有可删除的内容",
                    format_seconds_hms(duration)
                ));
            }
            let merged = merge_intervals(clamped);
            let mut kept: Vec<KeptSegment> = Vec::new();
            let mut cursor = 0.0_f64;
            for range in &merged {
                if range.start_sec - cursor >= MIN_SEGMENT_SECONDS - EPSILON {
                    kept.push(KeptSegment {
                        start_sec: cursor,
                        end_sec: Some(range.start_sec),
                    });
                }
                if range.end_sec > cursor {
                    cursor = range.end_sec;
                }
            }
            if duration - cursor >= MIN_SEGMENT_SECONDS - EPSILON {
                // Last kept interval reaches EOF: omit `-to`.
                kept.push(KeptSegment {
                    start_sec: cursor,
                    end_sec: None,
                });
            }
            if kept.is_empty() {
                return Err("删除区间覆盖了整个视频时长，没有剩余片段可拼接".to_string());
            }
            Ok(kept)
        }
        None => {
            let merged = merge_intervals(removed);
            let mut kept: Vec<KeptSegment> = Vec::new();
            let mut cursor = 0.0_f64;
            for range in &merged {
                if range.start_sec - cursor >= MIN_SEGMENT_SECONDS - EPSILON {
                    kept.push(KeptSegment {
                        start_sec: cursor,
                        end_sec: Some(range.start_sec),
                    });
                }
                if range.end_sec > cursor {
                    cursor = range.end_sec;
                }
            }
            // Unknown duration: keep the trailing part open-ended to EOF.
            kept.push(KeptSegment {
                start_sec: cursor,
                end_sec: None,
            });
            Ok(kept)
        }
    }
}

fn trim_argv(input_index: usize, start_sec: f64, end_sec: Option<f64>) -> Vec<String> {
    let mut argv: Vec<String> = Vec::with_capacity(11);
    argv.push("-ss".to_string());
    argv.push(format_seconds_hms(start_sec));
    if let Some(end) = end_sec {
        argv.push("-to".to_string());
        argv.push(format_seconds_hms(end));
    }
    argv.push("-i".to_string());
    argv.push(format!("{{{{INPUT_{input_index}}}}}"));
    argv.push("-c".to_string());
    argv.push("copy".to_string());
    argv.push("-avoid_negative_ts".to_string());
    argv.push("make_zero".to_string());
    argv.push("{{OUTPUT}}".to_string());
    argv
}

fn file_stem(file_path: &str) -> String {
    Path::new(file_path)
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_else(|| file_path.to_string())
}

/// Build the deterministic job chain(s) for the multi-range preset.
///
/// Every input file gets its own independent chain (per-file): one final trim
/// job when a single segment remains, or `N` intermediate trim jobs plus one
/// final concat job when `N >= 2` segments remain. Job ids and intermediate
/// file names are unique per input file so `{{CONCAT_LIST:...}}` references
/// never collide across files.
pub fn build_multi_range_jobs(
    preset: &PresetTemplate,
    input_paths: &[String],
    params: &BTreeMap<String, Value>,
    rendered_ext: &str,
    rendered_suffix: &str,
    durations_sec: &[Option<f64>],
) -> Result<Vec<JobSpec>, String> {
    if input_paths.is_empty() {
        return Err(format!("预设 \"{}\" 至少需要 1 个输入文件。", preset.id));
    }
    let mode = parse_mode_param(params.get("mode"))?;
    let ranges = parse_ranges_param(params.get("ranges"))?;
    let keep_segments: Vec<KeptSegment> = match mode {
        MultiRangeMode::Keep => sort_and_validate_non_overlapping(&ranges)?
            .into_iter()
            .map(|range| KeptSegment {
                start_sec: range.start_sec,
                end_sec: Some(range.end_sec),
            })
            .collect(),
        MultiRangeMode::Remove => Vec::new(),
    };

    let ext = rendered_ext.trim().trim_start_matches('.');
    let ext = if ext.is_empty() { "mp4" } else { ext };
    let multi_file = input_paths.len() > 1;
    let mut jobs: Vec<JobSpec> = Vec::new();

    for (file_index, input_path) in input_paths.iter().enumerate() {
        let stem = file_stem(input_path);
        let segments: Vec<KeptSegment> = match mode {
            MultiRangeMode::Keep => keep_segments.clone(),
            MultiRangeMode::Remove => {
                let duration = durations_sec
                    .get(file_index)
                    .copied()
                    .flatten()
                    .filter(|value| value.is_finite() && *value > 0.0);
                compute_kept_segments(ranges.clone(), duration)?
            }
        };
        let final_name = format!("{stem}{rendered_suffix}.{ext}");

        if segments.len() == 1 {
            let segment = &segments[0];
            let start_text = format_seconds_hms(segment.start_sec);
            let end_label = segment
                .end_sec
                .map(format_seconds_hms)
                .unwrap_or_else(|| "片尾".to_string());
            let (title, explanation) = match mode {
                MultiRangeMode::Keep => (
                    format!("保留指定区间 {start_text} 到 {end_label}"),
                    format!("无损流拷贝保留指定区间 {start_text} 到 {end_label}，直接输出最终文件"),
                ),
                MultiRangeMode::Remove => (
                    format!("保留剩余片段 {start_text} 到 {end_label}"),
                    format!("无损流拷贝保留删除后剩余的区间 {start_text} 到 {end_label}，直接输出最终文件"),
                ),
            };
            jobs.push(JobSpec {
                id: format!("{}-{}", preset.id, file_index),
                title,
                input_indices: vec![file_index],
                output_file_name: final_name,
                output_ext: ext.to_string(),
                argv: trim_argv(file_index, segment.start_sec, segment.end_sec),
                risk_level: RiskLevel::Safe,
                explanation,
                depends_on: Vec::new(),
                intermediate: false,
            });
            continue;
        }

        let mut segment_ids: Vec<String> = Vec::with_capacity(segments.len());
        for (segment_index, segment) in segments.iter().enumerate() {
            let segment_number = segment_index + 1;
            let segment_id = format!("{}-{}-seg-{}", preset.id, file_index, segment_number);
            let intermediate_name = if multi_file {
                format!("{stem}_f{}-part{}.{ext}", file_index + 1, segment_number)
            } else {
                format!("{stem}_part{}.{ext}", segment_number)
            };
            let start_text = format_seconds_hms(segment.start_sec);
            let end_label = segment
                .end_sec
                .map(format_seconds_hms)
                .unwrap_or_else(|| "片尾".to_string());
            let (title, explanation) = match mode {
                MultiRangeMode::Keep => (
                    format!("截取保留区间 {segment_number}（{start_text} 到 {end_label}）"),
                    format!(
                        "无损流拷贝截取第 {segment_number} 个保留区间 {start_text} 到 {end_label}，作为临时片段等待拼接"
                    ),
                ),
                MultiRangeMode::Remove => (
                    format!("截取剩余片段 {segment_number}（{start_text} 到 {end_label}）"),
                    format!(
                        "无损流拷贝截取第 {segment_number} 个剩余片段 {start_text} 到 {end_label}，作为临时片段等待拼接"
                    ),
                ),
            };
            jobs.push(JobSpec {
                id: segment_id.clone(),
                title,
                input_indices: vec![file_index],
                output_file_name: intermediate_name,
                output_ext: ext.to_string(),
                argv: trim_argv(file_index, segment.start_sec, segment.end_sec),
                risk_level: RiskLevel::Safe,
                explanation,
                depends_on: Vec::new(),
                intermediate: true,
            });
            segment_ids.push(segment_id);
        }

        let concat_id = format!("{}-{}-concat", preset.id, file_index);
        let concat_argv = vec![
            "-f".to_string(),
            "concat".to_string(),
            "-safe".to_string(),
            "0".to_string(),
            "-i".to_string(),
            format!("{{{{CONCAT_LIST:{}}}}}", segment_ids.join(",")),
            "-c".to_string(),
            "copy".to_string(),
            "{{OUTPUT}}".to_string(),
        ];
        let (title, explanation) = match mode {
            MultiRangeMode::Keep => (
                format!("按顺序无损拼接 {} 个保留区间", segment_ids.len()),
                format!(
                    "使用 concat 分离器按时间顺序无损拼接 {} 个保留片段",
                    segment_ids.len()
                ),
            ),
            MultiRangeMode::Remove => (
                format!("按顺序无损拼接 {} 个剩余片段", segment_ids.len()),
                format!(
                    "使用 concat 分离器按时间顺序无损拼接删除后剩余的 {} 个片段",
                    segment_ids.len()
                ),
            ),
        };
        jobs.push(JobSpec {
            id: concat_id,
            title,
            input_indices: Vec::new(),
            output_file_name: final_name,
            output_ext: ext.to_string(),
            argv: concat_argv,
            risk_level: RiskLevel::Safe,
            explanation,
            depends_on: segment_ids,
            intermediate: false,
        });
    }

    Ok(jobs)
}

/// Build the natural-language Chinese prompt for the multi-range preset so
/// "填入指令台" can hand a clear, AI-friendly instruction to `PromptConsole`.
pub fn build_multi_range_prompt(params: &BTreeMap<String, Value>) -> Result<String, String> {
    let mode = parse_mode_param(params.get("mode"))?;
    let ranges = parse_ranges_param(params.get("ranges"))?;
    if mode == MultiRangeMode::Keep {
        // Keep prompts must reject overlapping ranges just like plan generation.
        let _ = sort_and_validate_non_overlapping(&ranges)?;
    }
    let formatted: Vec<(String, String)> = ranges
        .iter()
        .map(|range| (format_seconds_hms(range.start_sec), format_seconds_hms(range.end_sec)))
        .collect();
    let joined = formatted
        .iter()
        .map(|(start, end)| format!("{start}-{end}"))
        .collect::<Vec<_>>()
        .join("、");
    let prompt = match (mode, formatted.len()) {
        (MultiRangeMode::Keep, 1) => {
            let (start, end) = &formatted[0];
            format!("保留视频 {start} 到 {end} 之间的片段，优先不重编码无损导出")
        }
        (MultiRangeMode::Keep, _) => format!("保留以下多个区间并按顺序无损拼接：{joined}"),
        (MultiRangeMode::Remove, 1) => {
            let (start, end) = &formatted[0];
            format!("把 {start}-{end} 的部分删去，其余部分拼接起来，优先不重编码无损导出")
        }
        (MultiRangeMode::Remove, _) => format!("删除以下多个区间，将剩余部分按顺序无损拼接：{joined}"),
    };
    Ok(prompt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::guard::{validate_plan_jobs, GuardOptions};
    use crate::naming::{plan_source_indices, resolve_output_file_name};
    use crate::presets::{builtin_presets, render_preset_prompt, render_preset_with_durations};
    use crate::schema::{OutputNamingMode, PlanMode, PresetKind, PRESET_VERSION};
    use serde_json::json;

    fn preset() -> PresetTemplate {
        builtin_presets()
            .into_iter()
            .find(|entry| entry.id == MULTI_RANGE_PRESET_ID)
            .expect("multi-range builtin preset must exist")
    }

    fn params(mode: &str, ranges: Value) -> BTreeMap<String, Value> {
        let mut map = BTreeMap::new();
        map.insert("mode".to_string(), json!(mode));
        map.insert("ranges".to_string(), ranges);
        map
    }

    fn ranges_json(pairs: &[(&str, &str)]) -> Value {
        Value::Array(
            pairs
                .iter()
                .map(|(start, end)| json!({ "start": start, "end": end }))
                .collect(),
        )
    }

    fn build_keep(ranges: &[(&str, &str)], inputs: &[&str]) -> Vec<JobSpec> {
        let paths: Vec<String> = inputs.iter().map(|value| value.to_string()).collect();
        render_preset_with_durations(
            &preset(),
            &paths,
            &params("keep", ranges_json(ranges)),
            &[],
        )
        .unwrap()
    }

    fn build_remove(ranges: &[(&str, &str)], inputs: &[&str], durations: &[Option<f64>]) -> Result<Vec<JobSpec>, String> {
        let paths: Vec<String> = inputs.iter().map(|value| value.to_string()).collect();
        render_preset_with_durations(
            &preset(),
            &paths,
            &params("remove", ranges_json(ranges)),
            durations,
        )
    }

    fn trim_argv_of(job: &JobSpec) -> Vec<String> {
        job.argv.clone()
    }

    #[test]
    fn parses_hms_ms_and_plain_seconds() {
        assert_eq!(parse_timestamp_to_seconds("00:01:30").unwrap(), 90.0);
        assert_eq!(parse_timestamp_to_seconds("01:09:00").unwrap(), 4140.0);
        assert_eq!(parse_timestamp_to_seconds("1:23:39").unwrap(), 5019.0);
        assert_eq!(parse_timestamp_to_seconds("02:30").unwrap(), 150.0);
        assert_eq!(parse_timestamp_to_seconds("90").unwrap(), 90.0);
        assert_eq!(parse_timestamp_to_seconds("00:00:01.500").unwrap(), 1.5);
        assert_eq!(parse_timestamp_to_seconds(" 00:00:10 ").unwrap(), 10.0);
        assert_eq!(format_seconds_hms(90.0), "00:01:30");
        assert_eq!(format_seconds_hms(4140.0), "01:09:00");
        assert_eq!(format_seconds_hms(1.5), "00:00:01.500");
        assert_eq!(format_seconds_hms(10.02), "00:00:10.020");
        assert_eq!(format_seconds_hms(0.0), "00:00:00");
    }

    #[test]
    fn rejects_malformed_timestamps_with_chinese_errors() {
        for raw in ["", "abc", "1:2:3:4", "00:60:00", "00:00:60", "-1", "1:xx", "00::10"] {
            let error = parse_timestamp_to_seconds(raw).unwrap_err();
            assert!(error.contains("时间戳"), "raw={raw} error={error}");
        }
    }

    #[test]
    fn requires_at_least_one_range_and_rejects_malformed_ranges() {
        let error = parse_ranges_param(Some(&json!([]))).unwrap_err();
        assert!(error.contains("至少"), "{error}");
        let error = parse_ranges_param(Some(&json!("   "))).unwrap_err();
        assert!(error.contains("至少"), "{error}");
        let error = parse_ranges_param(Some(&json!("not-a-range"))).unwrap_err();
        assert!(error.contains("格式无效"), "{error}");
        let error = parse_ranges_param(Some(&json!("00:00:10"))).unwrap_err();
        assert!(error.contains("格式无效"), "{error}");
        let error = parse_ranges_param(Some(&json!(ranges_json(&[("00:00:10", "00:00:10")])))).unwrap_err();
        assert!(error.contains("开始时间必须小于结束时间"), "{error}");
        let error = parse_ranges_param(Some(&json!(ranges_json(&[("00:00:20", "00:00:10")])))).unwrap_err();
        assert!(error.contains("开始时间必须小于结束时间"), "{error}");
    }

    #[test]
    fn keep_single_range_generates_single_final_trim_job() {
        let jobs = build_keep(&[("00:00:10", "00:01:00")], &["C:\\media\\clip.mp4"]);
        assert_eq!(jobs.len(), 1);
        let job = &jobs[0];
        assert_eq!(job.id, "multi-time-range-concat-0");
        assert_eq!(job.output_file_name, "clip_edited.mp4");
        assert_eq!(job.output_ext, "mp4");
        assert!(!job.intermediate);
        assert!(job.depends_on.is_empty());
        assert_eq!(job.input_indices, vec![0]);
        assert_eq!(job.risk_level, RiskLevel::Safe);
        assert_eq!(
            trim_argv_of(job),
            vec![
                "-ss",
                "00:00:10",
                "-to",
                "00:01:00",
                "-i",
                "{{INPUT_0}}",
                "-c",
                "copy",
                "-avoid_negative_ts",
                "make_zero",
                "{{OUTPUT}}"
            ]
        );
    }

    #[test]
    fn keep_two_ranges_generates_two_intermediates_and_concat() {
        let jobs = build_keep(
            &[("00:00:10", "00:00:30"), ("00:01:00", "00:01:30")],
            &["C:\\media\\clip.mp4"],
        );
        assert_eq!(jobs.len(), 3);
        assert_eq!(jobs[0].id, "multi-time-range-concat-0-seg-1");
        assert_eq!(jobs[1].id, "multi-time-range-concat-0-seg-2");
        assert_eq!(jobs[2].id, "multi-time-range-concat-0-concat");
        assert!(jobs[0].intermediate && jobs[1].intermediate && !jobs[2].intermediate);
        assert_eq!(jobs[0].output_file_name, "clip_part1.mp4");
        assert_eq!(jobs[1].output_file_name, "clip_part2.mp4");
        assert_eq!(jobs[2].output_file_name, "clip_edited.mp4");
        assert!(jobs[2].input_indices.is_empty());
        assert_eq!(
            jobs[2].depends_on,
            vec![
                "multi-time-range-concat-0-seg-1".to_string(),
                "multi-time-range-concat-0-seg-2".to_string()
            ]
        );
        assert_eq!(
            jobs[2].argv,
            vec![
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                "{{CONCAT_LIST:multi-time-range-concat-0-seg-1,multi-time-range-concat-0-seg-2}}",
                "-c",
                "copy",
                "{{OUTPUT}}"
            ]
        );
        assert_eq!(jobs[0].argv, trim_argv(0, 10.0, Some(30.0)));
        assert_eq!(jobs[1].argv, trim_argv(0, 60.0, Some(90.0)));
    }

    #[test]
    fn keep_three_ranges_generates_three_intermediates_and_concat() {
        let jobs = build_keep(
            &[
                ("00:00:00", "00:00:05"),
                ("00:01:00", "00:01:05"),
                ("00:02:00", "00:02:05"),
            ],
            &["C:\\media\\clip.mp4"],
        );
        assert_eq!(jobs.len(), 4);
        for (index, job) in jobs[..3].iter().enumerate() {
            assert!(job.intermediate, "segment {index} must be intermediate");
            assert_eq!(job.id, format!("multi-time-range-concat-0-seg-{}", index + 1));
            assert_eq!(job.output_file_name, format!("clip_part{}.mp4", index + 1));
        }
        let concat = &jobs[3];
        assert!(!concat.intermediate);
        assert_eq!(concat.depends_on.len(), 3);
        assert!(concat.argv.iter().any(|arg| {
            arg == "{{CONCAT_LIST:multi-time-range-concat-0-seg-1,multi-time-range-concat-0-seg-2,multi-time-range-concat-0-seg-3}}"
        }));
    }

    #[test]
    fn keep_unsorted_ranges_are_sorted_chronologically() {
        let jobs = build_keep(
            &[("00:03:00", "00:04:00"), ("00:00:00", "00:01:00")],
            &["C:\\media\\clip.mp4"],
        );
        assert_eq!(jobs.len(), 3);
        assert_eq!(jobs[0].argv[1], "00:00:00");
        assert_eq!(jobs[0].argv[3], "00:01:00");
        assert_eq!(jobs[1].argv[1], "00:03:00");
        assert_eq!(jobs[1].argv[3], "00:04:00");
        assert!(jobs[2]
            .depends_on
            .iter()
            .all(|dep| dep == "multi-time-range-concat-0-seg-1" || dep == "multi-time-range-concat-0-seg-2"));
    }

    #[test]
    fn keep_accepts_adjacent_ranges() {
        let jobs = build_keep(
            &[("00:00:00", "00:00:30"), ("00:00:30", "00:01:00")],
            &["C:\\media\\clip.mp4"],
        );
        assert_eq!(jobs.len(), 3);
        assert!(jobs[0].intermediate && jobs[1].intermediate);
    }

    #[test]
    fn keep_rejects_overlapping_ranges_with_clear_chinese_error() {
        let paths = vec!["C:\\media\\clip.mp4".to_string()];
        let error = render_preset_with_durations(
            &preset(),
            &paths,
            &params("keep", ranges_json(&[("00:00:00", "00:00:30"), ("00:00:20", "00:01:00")])),
            &[],
        )
        .unwrap_err();
        assert!(error.contains("重叠"), "{error}");
        assert!(error.contains("区间 1"), "{error}");
        assert!(error.contains("区间 2"), "{error}");
        assert!(error.contains("00:00:00-00:00:30"), "{error}");
        assert!(error.contains("00:00:20-00:01:00"), "{error}");

        // Contained overlap is rejected too.
        let error = render_preset_with_durations(
            &preset(),
            &paths,
            &params("keep", ranges_json(&[("00:00:00", "00:01:00"), ("00:00:10", "00:00:20")])),
            &[],
        )
        .unwrap_err();
        assert!(error.contains("重叠"), "{error}");
    }

    #[test]
    fn remove_single_middle_range_generates_two_segments_and_concat() {
        let jobs = build_remove(&[("00:00:20", "00:00:30")], &["C:\\media\\clip.mp4"], &[Some(60.0)]).unwrap();
        assert_eq!(jobs.len(), 3);
        assert_eq!(jobs[0].id, "multi-time-range-concat-0-seg-1");
        assert_eq!(jobs[1].id, "multi-time-range-concat-0-seg-2");
        assert_eq!(jobs[2].id, "multi-time-range-concat-0-concat");
        assert!(jobs[0].intermediate && jobs[1].intermediate && !jobs[2].intermediate);
        assert_eq!(
            jobs[0].argv,
            vec![
                "-ss",
                "00:00:00",
                "-to",
                "00:00:20",
                "-i",
                "{{INPUT_0}}",
                "-c",
                "copy",
                "-avoid_negative_ts",
                "make_zero",
                "{{OUTPUT}}"
            ]
        );
        // Last kept interval runs to EOF: no `-to`.
        assert_eq!(
            jobs[1].argv,
            vec![
                "-ss",
                "00:00:30",
                "-i",
                "{{INPUT_0}}",
                "-c",
                "copy",
                "-avoid_negative_ts",
                "make_zero",
                "{{OUTPUT}}"
            ]
        );
        assert_eq!(jobs[2].depends_on.len(), 2);
    }

    #[test]
    fn remove_two_middle_ranges_generates_three_segments_and_concat() {
        let jobs = build_remove(
            &[("00:00:10", "00:00:20"), ("00:00:40", "00:00:50")],
            &["C:\\media\\clip.mp4"],
            &[Some(60.0)],
        )
        .unwrap();
        assert_eq!(jobs.len(), 4);
        assert_eq!(jobs[0].argv[1], "00:00:00");
        assert_eq!(jobs[0].argv[3], "00:00:10");
        assert_eq!(jobs[1].argv[1], "00:00:20");
        assert_eq!(jobs[1].argv[3], "00:00:40");
        assert_eq!(jobs[2].argv[1], "00:00:50");
        assert!(!jobs[2].argv.contains(&"-to".to_string()));
        assert_eq!(jobs[3].depends_on.len(), 3);
        assert!(jobs[3]
            .argv
            .iter()
            .any(|arg| arg == "{{CONCAT_LIST:multi-time-range-concat-0-seg-1,multi-time-range-concat-0-seg-2,multi-time-range-concat-0-seg-3}}"));
    }

    #[test]
    fn remove_start_only_generates_single_segment_to_eof() {
        let jobs = build_remove(&[("00:00:00", "00:00:10")], &["C:\\media\\clip.mp4"], &[Some(60.0)]).unwrap();
        assert_eq!(jobs.len(), 1);
        let job = &jobs[0];
        assert!(!job.intermediate);
        assert!(job.depends_on.is_empty());
        assert_eq!(job.output_file_name, "clip_edited.mp4");
        assert_eq!(
            job.argv,
            vec![
                "-ss",
                "00:00:10",
                "-i",
                "{{INPUT_0}}",
                "-c",
                "copy",
                "-avoid_negative_ts",
                "make_zero",
                "{{OUTPUT}}"
            ]
        );
    }

    #[test]
    fn remove_end_only_generates_single_segment_from_zero() {
        let jobs = build_remove(&[("00:00:50", "00:01:00")], &["C:\\media\\clip.mp4"], &[Some(60.0)]).unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(
            jobs[0].argv,
            vec![
                "-ss",
                "00:00:00",
                "-to",
                "00:00:50",
                "-i",
                "{{INPUT_0}}",
                "-c",
                "copy",
                "-avoid_negative_ts",
                "make_zero",
                "{{OUTPUT}}"
            ]
        );
    }

    #[test]
    fn remove_overlapping_and_adjacent_ranges_are_merged_cleanly() {
        let jobs = build_remove(
            &[
                ("00:00:10", "00:00:20"),
                ("00:00:15", "00:00:25"),
                ("00:00:25", "00:00:30"),
                ("00:00:40", "00:00:50"),
            ],
            &["C:\\media\\clip.mp4"],
            &[Some(60.0)],
        )
        .unwrap();
        // Merged removals: [10, 30] and [40, 50] → kept [0,10], [30,40], [50, EOF].
        assert_eq!(jobs.len(), 4);
        assert_eq!(jobs[0].argv[1], "00:00:00");
        assert_eq!(jobs[0].argv[3], "00:00:10");
        assert_eq!(jobs[1].argv[1], "00:00:30");
        assert_eq!(jobs[1].argv[3], "00:00:40");
        assert_eq!(jobs[2].argv[1], "00:00:50");
        assert!(!jobs[2].argv.contains(&"-to".to_string()));
    }

    #[test]
    fn remove_entire_duration_returns_clear_chinese_error() {
        let error = build_remove(&[("00:00:00", "00:01:00")], &["C:\\media\\clip.mp4"], &[Some(60.0)]).unwrap_err();
        assert_eq!(error, "删除区间覆盖了整个视频时长，没有剩余片段可拼接");

        let error = build_remove(
            &[("00:00:00", "00:00:30"), ("00:00:30", "00:01:00")],
            &["C:\\media\\clip.mp4"],
            &[Some(60.0)],
        )
        .unwrap_err();
        assert_eq!(error, "删除区间覆盖了整个视频时长，没有剩余片段可拼接");

        // Covering beyond the end also removes everything.
        let error = build_remove(&[("00:00:00", "00:05:00")], &["C:\\media\\clip.mp4"], &[Some(60.0)]).unwrap_err();
        assert_eq!(error, "删除区间覆盖了整个视频时长，没有剩余片段可拼接");
    }

    #[test]
    fn remove_with_unknown_duration_keeps_last_segment_open_ended() {
        let jobs = build_remove(&[("00:00:10", "00:00:20")], &["C:\\media\\clip.mp4"], &[None]).unwrap();
        assert_eq!(jobs.len(), 3);
        assert_eq!(jobs[0].argv[1], "00:00:00");
        assert_eq!(jobs[0].argv[3], "00:00:10");
        assert_eq!(jobs[1].argv[1], "00:00:20");
        assert!(!jobs[1].argv.contains(&"-to".to_string()));

        let start_only = build_remove(&[("00:00:00", "00:00:10")], &["C:\\media\\clip.mp4"], &[]).unwrap();
        assert_eq!(start_only.len(), 1);
        assert_eq!(
            start_only[0].argv,
            vec![
                "-ss",
                "00:00:10",
                "-i",
                "{{INPUT_0}}",
                "-c",
                "copy",
                "-avoid_negative_ts",
                "make_zero",
                "{{OUTPUT}}"
            ]
        );
    }

    #[test]
    fn remove_filters_negligible_slivers_under_50ms() {
        let jobs = build_remove(
            &[("00:00:00", "00:00:10"), ("00:00:10.020", "00:00:30")],
            &["C:\\media\\clip.mp4"],
            &[Some(60.0)],
        )
        .unwrap();
        // The 20ms gap is discarded; only [30, EOF] remains.
        assert_eq!(jobs.len(), 1);
        assert!(!jobs[0].intermediate);
        assert_eq!(
            jobs[0].argv,
            vec![
                "-ss",
                "00:00:30",
                "-i",
                "{{INPUT_0}}",
                "-c",
                "copy",
                "-avoid_negative_ts",
                "make_zero",
                "{{OUTPUT}}"
            ]
        );
    }

    #[test]
    fn remove_clamps_ranges_to_known_duration() {
        let jobs = build_remove(&[("00:00:20", "00:01:00")], &["C:\\media\\clip.mp4"], &[Some(30.0)]).unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(
            jobs[0].argv,
            vec![
                "-ss",
                "00:00:00",
                "-to",
                "00:00:20",
                "-i",
                "{{INPUT_0}}",
                "-c",
                "copy",
                "-avoid_negative_ts",
                "make_zero",
                "{{OUTPUT}}"
            ]
        );

        // A range entirely beyond the known duration removes nothing.
        let error = build_remove(&[("00:01:00", "00:02:00")], &["C:\\media\\clip.mp4"], &[Some(30.0)]).unwrap_err();
        assert!(error.contains("超出了视频时长"), "{error}");
    }

    #[test]
    fn multi_file_keep_chain_isolation_uses_unique_job_ids_and_names() {
        let jobs = build_keep(
            &[("00:00:00", "00:00:10"), ("00:00:20", "00:00:30")],
            &["C:\\media\\one.mp4", "D:\\other\\two.mp4"],
        );
        assert_eq!(jobs.len(), 6);
        let mut ids: Vec<&str> = jobs.iter().map(|job| job.id.as_str()).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), 6, "job ids must be unique across files");

        let file0_ids: Vec<&str> = jobs[..3].iter().map(|job| job.id.as_str()).collect();
        assert_eq!(
            file0_ids,
            vec![
                "multi-time-range-concat-0-seg-1",
                "multi-time-range-concat-0-seg-2",
                "multi-time-range-concat-0-concat"
            ]
        );
        let file1_ids: Vec<&str> = jobs[3..].iter().map(|job| job.id.as_str()).collect();
        assert_eq!(
            file1_ids,
            vec![
                "multi-time-range-concat-1-seg-1",
                "multi-time-range-concat-1-seg-2",
                "multi-time-range-concat-1-concat"
            ]
        );
        assert_eq!(jobs[0].input_indices, vec![0]);
        assert_eq!(jobs[1].input_indices, vec![0]);
        assert_eq!(jobs[2].depends_on, vec!["multi-time-range-concat-0-seg-1", "multi-time-range-concat-0-seg-2"]);
        assert_eq!(jobs[3].input_indices, vec![1]);
        assert_eq!(jobs[4].input_indices, vec![1]);
        assert_eq!(jobs[5].depends_on, vec!["multi-time-range-concat-1-seg-1", "multi-time-range-concat-1-seg-2"]);
        assert!(jobs[2].argv.iter().all(|arg| !arg.contains("-1-seg-")));
        assert!(jobs[5].argv.iter().all(|arg| !arg.contains("-0-seg-")));
        assert!(jobs[5]
            .argv
            .iter()
            .any(|arg| arg == "{{CONCAT_LIST:multi-time-range-concat-1-seg-1,multi-time-range-concat-1-seg-2}}"));

        assert_eq!(jobs[0].output_file_name, "one_f1-part1.mp4");
        assert_eq!(jobs[1].output_file_name, "one_f1-part2.mp4");
        assert_eq!(jobs[2].output_file_name, "one_edited.mp4");
        assert_eq!(jobs[3].output_file_name, "two_f2-part1.mp4");
        assert_eq!(jobs[4].output_file_name, "two_f2-part2.mp4");
        assert_eq!(jobs[5].output_file_name, "two_edited.mp4");
    }

    #[test]
    fn multi_file_remove_uses_each_files_own_duration() {
        // File 0 is 15s, file 1 is 60s; removing 10-20 yields different chains.
        let jobs = build_remove(
            &[("00:00:10", "00:00:20")],
            &["C:\\media\\short.mp4", "C:\\media\\long.mp4"],
            &[Some(15.0), Some(60.0)],
        )
        .unwrap();
        // File 0: clamped removal [10, 15] → kept [0, 10] → single final trim.
        assert_eq!(jobs[0].id, "multi-time-range-concat-0");
        assert!(!jobs[0].intermediate);
        assert_eq!(jobs[0].output_file_name, "short_edited.mp4");
        assert_eq!(jobs[0].argv[3], "00:00:10");
        // File 1: kept [0, 10] and [20, EOF] → 2 intermediates + concat.
        assert_eq!(jobs[1].id, "multi-time-range-concat-1-seg-1");
        assert_eq!(jobs[2].id, "multi-time-range-concat-1-seg-2");
        assert_eq!(jobs[3].id, "multi-time-range-concat-1-concat");
        assert!(jobs[1].intermediate && jobs[2].intermediate && !jobs[3].intermediate);
        assert_eq!(jobs[3].output_file_name, "long_edited.mp4");
        assert_eq!(jobs[3].depends_on.len(), 2);
    }

    #[test]
    fn generated_plans_pass_guard_and_naming_rules() {
        let inputs = vec!["C:\\media\\clip.mp4".to_string()];
        let keep_jobs = build_keep(
            &[("00:00:00", "00:00:10"), ("00:00:20", "00:00:30")],
            &["C:\\media\\clip.mp4"],
        );
        assert!(validate_plan_jobs(&keep_jobs, &inputs, &GuardOptions::default()).is_ok());

        let remove_jobs = build_remove(&[("00:00:10", "00:00:20")], &["C:\\media\\clip.mp4"], &[Some(60.0)]).unwrap();
        assert!(validate_plan_jobs(&remove_jobs, &inputs, &GuardOptions::default()).is_ok());

        // Transitive source indices resolve the final concat to the single source.
        let sources = plan_source_indices(&keep_jobs);
        let concat = keep_jobs.last().unwrap();
        assert_eq!(sources.get(&concat.id), Some(&vec![0]));
        let source_pairs = vec![(0usize, "C:\\media\\clip.mp4".to_string())];
        assert_eq!(
            resolve_output_file_name(concat, &source_pairs, OutputNamingMode::KeepOriginal, "_morf").as_deref(),
            Some("clip.mp4")
        );
        assert_eq!(
            resolve_output_file_name(concat, &source_pairs, OutputNamingMode::CustomSuffix, "_final").as_deref(),
            Some("clip_final.mp4")
        );
        // Intermediate segments are never renamed.
        assert_eq!(
            resolve_output_file_name(&keep_jobs[0], &source_pairs, OutputNamingMode::KeepOriginal, "_morf"),
            None
        );
        assert_eq!(
            resolve_output_file_name(&keep_jobs[0], &source_pairs, OutputNamingMode::CustomSuffix, "_final"),
            None
        );
    }

    #[test]
    fn prompt_rendering_matches_single_and_multi_range_phrasing() {
        let preset = preset();
        assert_eq!(preset.effective_kind(), PresetKind::MultiRange);
        assert_eq!(preset.mode, PlanMode::PerFile);

        // Keep single range.
        let single_keep = params("keep", ranges_json(&[("00:00:00", "00:00:10")]));
        assert_eq!(
            render_preset_prompt(&preset, &single_keep).unwrap(),
            "保留视频 00:00:00 到 00:00:10 之间的片段，优先不重编码无损导出"
        );

        // Keep multiple ranges.
        let multi_keep = params(
            "keep",
            ranges_json(&[("00:00:00", "00:01:30"), ("00:03:00", "00:05:00")]),
        );
        assert_eq!(
            render_preset_prompt(&preset, &multi_keep).unwrap(),
            "保留以下多个区间并按顺序无损拼接：00:00:00-00:01:30、00:03:00-00:05:00"
        );

        // Remove single range.
        let single_remove = params("remove", ranges_json(&[("00:01:20", "00:03:45")]));
        assert_eq!(
            render_preset_prompt(&preset, &single_remove).unwrap(),
            "把 00:01:20-00:03:45 的部分删去，其余部分拼接起来，优先不重编码无损导出"
        );

        // Remove multiple ranges (semicolon-separated param format also works).
        let multi_remove = params("remove", json!("00:01:00-00:02:00;00:04:00-00:05:00"));
        assert_eq!(
            render_preset_prompt(&preset, &multi_remove).unwrap(),
            "删除以下多个区间，将剩余部分按顺序无损拼接：00:01:00-00:02:00、00:04:00-00:05:00"
        );

        // Defaults (no params) use keep + 00:00:00-00:00:10.
        assert_eq!(
            render_preset_prompt(&preset, &BTreeMap::new()).unwrap(),
            "保留视频 00:00:00 到 00:00:10 之间的片段，优先不重编码无损导出"
        );

        // Invalid overlap in keep mode is rejected for prompts too.
        let overlapping = params(
            "keep",
            ranges_json(&[("00:00:00", "00:00:30"), ("00:00:20", "00:01:00")]),
        );
        assert!(render_preset_prompt(&preset, &overlapping).unwrap_err().contains("重叠"));
    }

    #[test]
    fn preset_template_roundtrips_as_multi_range_kind() {
        let template = PresetTemplate {
            version: PRESET_VERSION.to_string(),
            id: "custom-multi".to_string(),
            name: "自定义多区间".to_string(),
            description: "d".to_string(),
            category: "trim".to_string(),
            mode: PlanMode::PerFile,
            output_ext: "mp4".to_string(),
            output_suffix: Some("_multi".to_string()),
            argv_template: vec![],
            parameters: vec![],
            kind: Some(PresetKind::MultiRange),
            prompt_template: Some("多区间无损拼接".to_string()),
        };
        let value = serde_json::to_value(&template).unwrap();
        assert_eq!(value["kind"], "multi-range");
        let decoded: PresetTemplate = serde_json::from_value(value).unwrap();
        assert_eq!(decoded.effective_kind(), PresetKind::MultiRange);
        assert_eq!(decoded.prompt_template.as_deref(), Some("多区间无损拼接"));
    }
}
