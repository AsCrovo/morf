//! Planner: LLM provider clients, media-engineering system prompt, robust JSON
//! extraction, schema validation and one automatic correction retry.

use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::schema::{
    ExecutionPlan, HardwareCapabilityReport, MediaProbeSummary, ProviderConfig, ProviderKind,
    RepairProposal,
};

/* -------------------------------------------------------------------------- */
/* Message model & LLM client trait                                           */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMessage {
    pub role: &'static str,
    pub content: String,
}

impl ChatMessage {
    pub fn system(content: impl Into<String>) -> Self {
        Self { role: "system", content: content.into() }
    }
    pub fn user(content: impl Into<String>) -> Self {
        Self { role: "user", content: content.into() }
    }
    pub fn assistant(content: impl Into<String>) -> Self {
        Self { role: "assistant", content: content.into() }
    }
}

#[derive(Debug, Clone, Default)]
pub struct GenerateStructuredRequest {
    pub messages: Vec<ChatMessage>,
    pub schema_name: String,
    pub schema_description: String,
    pub schema: Option<Value>,
    pub temperature: Option<f64>,
    pub timeout_ms: Option<u64>,
}

impl GenerateStructuredRequest {
    pub fn new(messages: Vec<ChatMessage>) -> Self {
        Self {
            messages,
            ..Default::default()
        }
    }
}

#[async_trait]
pub trait LlmClient: Send + Sync {
    /// Return the model's raw text response (expected to contain a JSON object).
    async fn generate_structured(&self, request: &GenerateStructuredRequest) -> Result<String, String>;
}

/* -------------------------------------------------------------------------- */
/* System prompt                                                              */
/* -------------------------------------------------------------------------- */

pub const PLANNER_SYSTEM_PROMPT: &str = r#"You are the Morf planning engine, an expert FFmpeg media engineer.
Translate the user's request into a safe, deterministic, array-only FFmpeg execution plan.

OUTPUT FORMAT
Return a single JSON object matching the ExecutionPlan schema:
{
  "mode": "per_file" | "merge_all",
  "summary": string,
  "warnings": string[],
  "usedHardwareAccel": string | null,
  "jobs": [{
    "id": string,
    "title": string,
    "inputIndices": number[],
    "outputFileName": string,
    "outputExt": string,
    "argv": string[],
    "riskLevel": "safe" | "reencode" | "destructive",
    "explanation": string,
    "dependsOn": string[],
    "intermediate": boolean
  }]
}

LANGUAGE MATCHING (CRITICAL)
- The user-facing text fields "summary", "warnings", "title", "explanation" MUST be written in the SAME language as the user's prompt.
- If the user writes in Simplified Chinese, EVERY descriptive field (summary, warnings, every job title and explanation) MUST be concise Simplified Chinese. Never reply in English to a Chinese request.
- Only the technical JSON keys, FFmpeg flags and placeholders stay in ASCII.

HARD RULES
1. argv is passed directly to FFmpeg with no shell. NEVER include the ffmpeg executable name in argv. argv[0] must be an FFmpeg option such as "-i".
2. inputIndices is STRICTLY a list of zero-based indices into the ORIGINAL loaded files only (0 .. N-1). NEVER put a job index or a predicted upstream index into inputIndices.
   - Every {{INPUT_i}} placeholder MUST be declared in inputIndices.
   - For multi-step chained jobs that consume upstream job outputs, use "inputIndices": [] plus "dependsOn": [...] and reference upstream outputs with {{JOB_<jobId>_OUTPUT}} or {{CONCAT_LIST:<ref1>,<ref2>,...}}.
3. Reference the output ONLY with the {{OUTPUT}} placeholder, and include it EXACTLY ONCE across argv (prefer a separate output path argument).
4. Never use shell chaining (&&, ||, ;, |, >, >>, backticks, $()). A semicolon is allowed ONLY inside -filter_complex / -vf / -af filter graph values to separate filter chains.
5. Never use network or concat protocols (http://, https://, rtsp://, rtmp://, tcp://, udp://, concat:). Lossless concatenation uses the concat demuxer: "-f concat -safe 0 -i {{CONCAT_LIST:...}}" (which the runner materializes into a manifest file).
6. outputFileName is a plain file name (no directory traversal), and outputExt describes the container extension without a leading dot.
7. NEVER pair -vf / -af / -filter_complex with "-c copy" / "-c:v copy" / "-c:a copy": stream copy cannot run filtergraphs. Either remove the stream copy (re-encode) or use the concat demuxer for lossless joins.
8. Chained jobs: every id in "dependsOn" and every {{JOB_<id>_OUTPUT}} / {{CONCAT_LIST:...}} reference MUST name a job declared EARLIER in the jobs array (no forward references, no cycles). Job ids may only contain letters, digits, "_" and "-".

LOSSLESS RANGE KEEP / REMOVE + MULTI-SEGMENT CONCAT PATTERN (CRITICAL)
This applies whenever the user asks to KEEP one or more time ranges and join them losslessly, or to DELETE one or more time ranges and join whatever remains. It covers arbitrary N segments (N = 1, 2, 3, ...), not just two.
- NEVER emit "-filter_complex concat" together with "-c copy". Lossless joins use the concat demuxer.
- Lossless trim argv (stream copy) MUST place both -ss and -to BEFORE -i so -to is an absolute input timestamp:
    ["-ss", "<start>", "-to", "<end>", "-i", "{{INPUT_0}}", "-c", "copy", "-avoid_negative_ts", "make_zero", "{{OUTPUT}}"]
  When a segment runs to the end of the file (end unknown / equals duration), OMIT "-to" entirely:
    ["-ss", "<start>", "-i", "{{INPUT_0}}", "-c", "copy", "-avoid_negative_ts", "make_zero", "{{OUTPUT}}"]
  Do NOT place "-to" after "-i" with "-c copy" (there it is relative to the seek point and yields the wrong length).
- KEEP mode (e.g. "保留以下多个区间并按顺序无损拼接：00:00:00-00:01:30、00:03:00-00:05:00"):
  * Sort the kept ranges by start time; if two kept ranges overlap, stop and warn instead of duplicating footage.
  * If 1 range remains: emit ONE standalone final trim job (no intermediates, no concat).
  * If N >= 2 ranges remain: emit N "intermediate": true trim jobs named seg_1 .. seg_N (or seg_0 .. seg_{N-1}) with unique ids, THEN one final concat job whose "dependsOn" lists every segment id in chronological order and whose argv is:
    { "id": "concat", "title": "按顺序无损拼接保留片段", "inputIndices": [], "outputFileName": "<stem>_edited.mp4", "outputExt": "mp4",
      "argv": ["-f", "concat", "-safe", "0", "-i", "{{CONCAT_LIST:seg_1,seg_2,seg_3}}", "-c", "copy", "{{OUTPUT}}"],
      "riskLevel": "safe", "explanation": "...", "dependsOn": ["seg_1", "seg_2", "seg_3"], "intermediate": false }
  * Use the same shape with two segments: "-i {{CONCAT_LIST:seg_0,seg_1}}" and "dependsOn": ["seg_0", "seg_1"].
- REMOVE mode (e.g. "删除以下多个区间，将剩余部分按顺序无损拼接：00:01:00-00:02:00、00:04:00-00:05:00" or "把 01:09:00-01:23:39 的部分删去，其余部分拼接起来，不重编码"):
  * Read the probed duration D of each input from INPUT FILES above.
  * Clamp every removed range to [0, D], sort them by start time and merge overlapping/adjacent ranges.
  * Compute the complement (kept intervals) inside [0, D]; discard negligible slivers shorter than 0.05s.
  * If NO kept interval remains (the removed ranges cover the whole file), do NOT emit a plan: report a warning/error explaining the deletion covers the entire duration.
  * If 1 kept interval remains (e.g. only trimming the start or the end): emit ONE final trim job; omit "-to" when the kept interval runs to EOF.
  * If N >= 2 kept intervals remain: emit N "intermediate": true trim jobs (omit "-to" on the last segment when it reaches EOF D), THEN one final concat job with "dependsOn": [all segment ids] and "-i {{CONCAT_LIST:seg_1,seg_2,seg_3}}" exactly like KEEP mode (for N = 2: "{{CONCAT_LIST:seg_0,seg_1}}").
- Mark every temporary segment job "intermediate": true so Morf deletes them automatically after the merged output passes verification.
- Multi-file plans: when several files are loaded and the request is per-file, emit an independent chain per input file. Every job id MUST be unique across the whole plan (e.g. seg_0_1, seg_0_2, concat_0 for input 0 and seg_1_1, seg_1_2, concat_1 for input 1) so {{CONCAT_LIST:...}} never mixes segments from different files.
- Use "mode": "per_file" when each input file gets its own chain, and "mode": "merge_all" when one single chain consumes the original files together.
- For a single kept segment on a single input file, a plain standalone trim job is enough — do not add a redundant concat step.

MEDIA ENGINEERING RULES
- Prefer "-c copy" for container remux and lossless trim; only re-encode when the request demands a format, codec, resolution, or filter change.
- Editing-compatible MP4: convert 10-bit / HDR sources to 8-bit yuv420p H.264 video ("-c:v libx264 -pix_fmt yuv420p") with AAC audio ("-c:a aac -b:a 192k") and "-movflags +faststart".
- When scaling or padding, force even dimensions: scale=trunc(iw/2)*2:trunc(ih/2)*2 (or scale=w:h:force_original_aspect_ratio=decrease and pad to even numbers).
- Speed changes: combine video setpts (e.g. setpts=0.5*PTS for 2x) with an audio atempo chain. Each atempo stage must stay within 0.5..2.0, so chain them for larger factors (e.g. 4x -> atempo=2.0,atempo=2.0).
- Encoder-specific parameter mapping:
  * h264_amf / hevc_amf / av1_amf (AMD): use "-rc cqp -qp_i <n> -qp_p <n>" or "-quality balanced"; NEVER pass -crf or -cq to AMF encoders.
  * h264_nvenc / hevc_nvenc / av1_nvenc (NVIDIA): use "-cq <n>" or "-rc constqp" and "-preset p4..p7"; NEVER pass -crf to NVENC encoders.
  * h264_qsv / hevc_qsv (Intel): use "-global_quality <n>"; avoid -crf.
  * libx264 / libx265 (software): use "-crf <n>" and "-preset veryfast|fast|medium".
  * Only choose hardware encoders listed under VERIFIED WORKING ENCODERS for this host. If a requested hardware encoder is not verified, fall back to the software encoder and record it in warnings and usedHardwareAccel.
- Audio extraction: copy with "-c:a copy" when the container matches, otherwise encode (e.g. "-c:a libmp3lame" / "-c:a aac" / "-c:a flac"). Map the requested audio stream with "-map 0:a:<index>" when appropriate.
- Subtitle extraction: embedded text subtitles convert to SRT with "-c:s srt" (or "-c:s webvtt"); image-based subtitles (PGS / DVD / DVB) cannot become SRT — warn instead.
- Subtitle burning: "-vf subtitles=<file>" (requires an external subtitle input referenced with {{INPUT_n}}).
- Palette GIF: use a single command with filter_complex "split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer" and "-loop 0".
- Batch image conversion: use "-frames:v 1" and an explicit codec such as libwebp, libaom-av1, libsvtav1, png, or mjpeg.
- Lossless concatenation of multiple ORIGINAL input files can either use "-f concat -safe 0 -i {{CONCAT_LIST:INPUT_0,INPUT_1}}" with "-c copy" (only when all inputs share codec parameters) or the concat filter with explicit stream mapping and re-encoding (never with -c copy).
- Set "mode": "merge_all" for concatenation / overlays that consume multiple inputs in ONE job, and for chained range-deletion / multi-segment plans; "per_file" when each input produces its own job.
- Output file names should be descriptive and derived from the input stem, with a clear suffix such as "_editing", "_compressed", "_trimmed", "_part1", "_edited", "_audio", "_subtitles", "_palette", "_speed", "_concat".

QUALITY BAR
- Be explicit about stream mapping when multiple streams exist: add "-map 0:v:0 -map 0:a:0" style mappings so FFmpeg never guesses wrong.
- Explain every job in one or two plain sentences. Add warnings for lossy changes, dropped streams, unsupported combinations, or fallbacks.
- riskLevel: "safe" for stream copy / lossless operations, "reencode" for lossy transforms, "destructive" when streams or quality are irreversibly discarded."#;

pub const REPAIR_SYSTEM_PROMPT: &str = r#"You are the Morf repair engine. An FFmpeg job failed. Diagnose the failure and propose a corrected argv array using the same rules as the planner: argv[0] must be an FFmpeg option, never the ffmpeg binary; use {{INPUT_n}} and {{OUTPUT}} placeholders exactly once for the output; never use shell chaining; only use verified working encoders.

Return JSON matching:
{ "diagnosis": string, "fixedArgv": string[], "fallbackToSoftware": boolean, "explanation": string }"#;

pub const STRUCTURED_INSTRUCTION: &str =
    "Respond with a single JSON object only. Do not wrap it in prose or code fences.";

fn summarize_file(file: &MediaProbeSummary, index: usize) -> String {
    let mut lines = Vec::new();
    lines.push(format!("[{index}] {} (path: {})", file.file_name, file.path));
    let duration = match file.duration_sec {
        Some(value) => format!("{value:.3}"),
        None => "null (indeterminate / image)".to_string(),
    };
    let bit_rate = match file.bit_rate {
        Some(value) => value.to_string(),
        None => "null".to_string(),
    };
    lines.push(format!(
        "    format={} ext={} sizeBytes={} durationSec={} bitRate={}",
        file.format_name, file.ext, file.size_bytes, duration, bit_rate
    ));
    if file.video_streams.is_empty() {
        lines.push("    video: none".to_string());
    } else {
        for stream in &file.video_streams {
            lines.push(format!(
                "    video stream #{}: codec={} {}x{} fps={} pixFmt={} bitDepth={} isHdr={}",
                stream.index,
                stream.codec,
                stream.width,
                stream.height,
                stream.fps.map(|v| v.to_string()).unwrap_or_else(|| "null".into()),
                stream.pix_fmt.as_deref().unwrap_or("unknown"),
                stream.bit_depth.map(|v| v.to_string()).unwrap_or_else(|| "unknown".into()),
                stream.is_hdr
            ));
        }
    }
    if file.audio_streams.is_empty() {
        lines.push("    audio: none".to_string());
    } else {
        for stream in &file.audio_streams {
            let language = stream
                .language
                .as_ref()
                .map(|lang| format!(" language={lang}"))
                .unwrap_or_default();
            lines.push(format!(
                "    audio stream #{}: codec={} channels={} sampleRate={}{}",
                stream.index,
                stream.codec,
                stream.channels.map(|v| v.to_string()).unwrap_or_else(|| "unknown".into()),
                stream.sample_rate.map(|v| v.to_string()).unwrap_or_else(|| "unknown".into()),
                language
            ));
        }
    }
    if file.subtitle_streams.is_empty() {
        lines.push("    subtitles: none".to_string());
    } else {
        for stream in &file.subtitle_streams {
            let language = stream
                .language
                .as_ref()
                .map(|lang| format!(" language={lang}"))
                .unwrap_or_default();
            lines.push(format!(
                "    subtitle stream #{}: codec={} imageBased={}{}",
                stream.index, stream.codec, stream.is_image_based, language
            ));
        }
    }
    lines.join("\n")
}

fn summarize_hardware(hardware: &HardwareCapabilityReport) -> String {
    let mut lines = Vec::new();
    lines.push(format!("Probed at: {}", hardware.probed_at));
    lines.push(format!("Preferred H.264 encoder: {}", hardware.preferred_h264_encoder));
    lines.push(format!("Preferred HEVC encoder: {}", hardware.preferred_hevc_encoder));
    if hardware.working_encoders.is_empty() {
        lines.push("VERIFIED WORKING ENCODERS: none — use software encoders (libx264 / libx265).".to_string());
    } else {
        lines.push("VERIFIED WORKING ENCODERS (smoke-tested on this host):".to_string());
        for encoder in &hardware.working_encoders {
            let latency = encoder
                .probe_latency_ms
                .map(|v| v.to_string())
                .unwrap_or_else(|| "n/a".to_string());
            lines.push(format!(
                "  - {} (vendor={} codec={} latencyMs={})",
                encoder.encoder,
                encoder.vendor.as_str(),
                encoder.codec.as_str(),
                latency
            ));
        }
    }
    let unavailable: Vec<&str> = hardware
        .tested_encoders
        .iter()
        .filter(|encoder| !encoder.available)
        .map(|encoder| encoder.encoder.as_str())
        .collect();
    if !unavailable.is_empty() {
        lines.push(format!("UNAVAILABLE ENCODERS (do NOT use): {}", unavailable.join(", ")));
    }
    lines.join("\n")
}

pub fn build_planner_messages(
    files: &[MediaProbeSummary],
    hardware: &HardwareCapabilityReport,
    user_prompt: &str,
) -> Vec<ChatMessage> {
    let file_blocks: Vec<String> = files
        .iter()
        .enumerate()
        .map(|(index, file)| summarize_file(file, index))
        .collect();
    let files_text = if file_blocks.is_empty() {
        "(no files provided)".to_string()
    } else {
        file_blocks.join("\n\n")
    };
    let user_content = [
        "INPUT FILES (use these exact zero-based indices in {{INPUT_n}} placeholders):".to_string(),
        files_text,
        String::new(),
        "HARDWARE CAPABILITIES:".to_string(),
        summarize_hardware(hardware),
        String::new(),
        "USER REQUEST:".to_string(),
        user_prompt.to_string(),
        String::new(),
        "Return the ExecutionPlan JSON object now.".to_string(),
    ]
    .join("\n");

    vec![
        ChatMessage::system(PLANNER_SYSTEM_PROMPT),
        ChatMessage::user(user_content),
    ]
}

pub fn build_repair_messages(
    job_title: &str,
    job_argv: &[String],
    input_summaries: &str,
    hardware_summary: &str,
    raw_stderr: &str,
) -> Vec<ChatMessage> {
    let user_content = [
        format!("JOB: {job_title}"),
        format!("CURRENT ARGV: {}", serde_json::to_string(job_argv).unwrap_or_else(|_| "[]".into())),
        String::new(),
        "INPUT FILES:".to_string(),
        input_summaries.to_string(),
        String::new(),
        "HARDWARE:".to_string(),
        hardware_summary.to_string(),
        String::new(),
        "STDERR (tail):".to_string(),
        raw_stderr.to_string(),
    ]
    .join("\n");
    vec![
        ChatMessage::system(REPAIR_SYSTEM_PROMPT),
        ChatMessage::user(user_content),
    ]
}

/* -------------------------------------------------------------------------- */
/* JSON extraction                                                            */
/* -------------------------------------------------------------------------- */

/// Extract the first complete JSON object from model text, tolerating markdown
/// code fences and leading/trailing prose.
pub fn extract_json_object(text: &str) -> Result<String, String> {
    let trimmed = text.trim();
    let candidate = extract_fence(trimmed).unwrap_or_else(|| trimmed.to_string());

    if let Ok(parsed) = serde_json::from_str::<Value>(&candidate) {
        if parsed.is_object() {
            return Ok(serde_json::to_string(&parsed).map_err(|e| e.to_string())?);
        }
    }

    let start = match candidate.find('{') {
        Some(index) => index,
        None => return Err("No JSON object found in model response.".to_string()),
    };
    let bytes = candidate.as_bytes();
    let mut depth = 0i64;
    let mut in_string = false;
    let mut escaped = false;
    for index in start..candidate.len() {
        let ch = bytes[index] as char;
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    let slice = &candidate[start..=index];
                    if let Ok(parsed) = serde_json::from_str::<Value>(slice) {
                        if parsed.is_object() {
                            return Ok(slice.to_string());
                        }
                    }
                }
            }
            _ => {}
        }
    }
    Err("No valid JSON object found in model response.".to_string())
}

fn extract_fence(text: &str) -> Option<String> {
    let start_idx = text.find("```")?;
    let after_ticks = &text[start_idx + 3..];
    // Skip an optional language tag up to the newline.
    let newline = after_ticks.find('\n')?;
    let body_start = start_idx + 3 + newline + 1;
    let closing = text[body_start..].find("```")?;
    let body = &text[body_start..body_start + closing];
    let trimmed = body.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/* -------------------------------------------------------------------------- */
/* Execution plan generation                                                  */
/* -------------------------------------------------------------------------- */

fn schema_error_list(error: &serde_json::Error) -> String {
    error.to_string()
}

/// Generate and validate an `ExecutionPlan`. One automatic correction retry is
/// performed when the model output fails JSON extraction, serde validation or
/// the safety/guard plan validation (`validate_plan_jobs`).
pub async fn generate_plan(
    client: &dyn LlmClient,
    files: &[MediaProbeSummary],
    hardware: &HardwareCapabilityReport,
    user_prompt: &str,
) -> Result<ExecutionPlan, String> {
    let input_paths: Vec<String> = files.iter().map(|file| file.path.clone()).collect();
    let guard_options = crate::guard::GuardOptions::default();
    let messages = build_planner_messages(files, hardware, user_prompt);
    let schema = execution_plan_json_schema();
    let mut last_error = String::new();

    for attempt in 0..2 {
        let request_messages = if attempt == 0 {
            messages.clone()
        } else {
            let mut extended = messages.clone();
            extended.push(ChatMessage::assistant(
                "The previous response was invalid and must be corrected.",
            ));
            extended.push(ChatMessage::user(format!(
                "Your previous response was invalid. Error: {last_error}\nFix the exact error and return a corrected ExecutionPlan JSON object that satisfies the schema and ALL hard rules exactly (inputIndices must only contain 0..{max} original input indices; chained jobs use inputIndices: [] + dependsOn + {{{{JOB_<id>_OUTPUT}}}} / {{{{CONCAT_LIST:...}}}}; never combine -vf/-af/-filter_complex with -c copy). Do not include prose or code fences.",
                max = input_paths.len().saturating_sub(1),
            )));
            extended
        };

        let request = GenerateStructuredRequest {
            messages: request_messages,
            schema_name: "morf_execution_plan".to_string(),
            schema_description: "A Morf FFmpeg execution plan".to_string(),
            schema: Some(schema.clone()),
            temperature: None,
            timeout_ms: None,
        };

        let raw = match client.generate_structured(&request).await {
            Ok(text) => text,
            Err(error) => {
                last_error = error;
                continue;
            }
        };

        let extracted = match extract_json_object(&raw) {
            Ok(value) => value,
            Err(error) => {
                last_error = error;
                continue;
            }
        };

        let plan = match serde_json::from_str::<Value>(&extracted)
            .map_err(|error| schema_error_list(&error))
            .and_then(|value| validate_execution_plan(&value))
        {
            Ok(plan) => plan,
            Err(error) => {
                last_error = error;
                continue;
            }
        };

        // Run the full-plan guard validation BEFORE returning: out-of-bounds
        // inputIndices, unknown/cyclic dependencies and -filter_complex +
        // -c copy combinations are fed back into the retry loop.
        if let Err(error) = crate::guard::validate_plan_jobs(&plan.jobs, &input_paths, &guard_options) {
            last_error = format!("[{}] {}", error.code, error.message);
            continue;
        }
        return Ok(plan);
    }

    Err(format!(
        "Failed to produce a valid ExecutionPlan after retry: {last_error}"
    ))
}

/// Serde-based validation for `ExecutionPlan` payloads (returns a structured
/// error listing missing/invalid fields via serde's own deserializer).
pub fn validate_execution_plan(value: &Value) -> Result<ExecutionPlan, String> {
    if !value.is_object() {
        return Err("(root): expected a JSON object".to_string());
    }
    let plan: ExecutionPlan = serde_json::from_value(value.clone())
        .map_err(|error| format!("invalid ExecutionPlan: {error}"))?;
    if plan.jobs.is_empty() {
        return Err("jobs: must contain at least one job".to_string());
    }
    let mut seen_ids: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for (index, job) in plan.jobs.iter().enumerate() {
        if job.id.is_empty() {
            return Err(format!("jobs.{index}.id: must not be empty"));
        }
        if !seen_ids.insert(job.id.as_str()) {
            return Err(format!("jobs.{index}.id: duplicate job id \"{}\"", job.id));
        }
        let uses_upstream = crate::guard::job_uses_upstream_outputs(&job.argv);
        if job.input_indices.is_empty() && !uses_upstream {
            return Err(format!(
                "jobs.{index}.inputIndices: must contain at least one index, or consume upstream outputs via {{{{JOB_<id>_OUTPUT}}}} / {{{{CONCAT_LIST:...}}}}"
            ));
        }
        if job.output_file_name.is_empty() || job.output_ext.is_empty() {
            return Err(format!("jobs.{index}: outputFileName and outputExt are required"));
        }
    }
    Ok(plan)
}

/// A compact JSON schema for `ExecutionPlan`, supplied to OpenAI-compatible
/// endpoints that support `response_format: json_schema`.
pub fn execution_plan_json_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["mode", "summary", "warnings", "usedHardwareAccel", "jobs"],
        "properties": {
            "mode": { "type": "string", "enum": ["per_file", "merge_all"] },
            "summary": { "type": "string" },
            "warnings": { "type": "array", "items": { "type": "string" } },
            "usedHardwareAccel": { "type": ["string", "null"] },
            "jobs": {
                "type": "array",
                "minItems": 1,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["id", "title", "inputIndices", "outputFileName", "outputExt", "argv", "riskLevel", "explanation"],
                    "properties": {
                        "id": { "type": "string" },
                        "title": { "type": "string" },
                        "inputIndices": { "type": "array", "items": { "type": "integer", "minimum": 0 } },
                        "outputFileName": { "type": "string" },
                        "outputExt": { "type": "string" },
                        "argv": { "type": "array", "items": { "type": "string" } },
                        "riskLevel": { "type": "string", "enum": ["safe", "reencode", "destructive"] },
                        "explanation": { "type": "string" },
                        "dependsOn": { "type": "array", "items": { "type": "string" } },
                        "intermediate": { "type": "boolean" }
                    }
                }
            }
        }
    })
}

pub fn repair_proposal_json_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["diagnosis", "fixedArgv", "fallbackToSoftware", "explanation"],
        "properties": {
            "diagnosis": { "type": "string" },
            "fixedArgv": { "type": "array", "items": { "type": "string" } },
            "fallbackToSoftware": { "type": "boolean" },
            "explanation": { "type": "string" }
        }
    })
}

/// Generate and validate a `RepairProposal` with a single correction retry.
pub async fn generate_repair_proposal(
    client: &dyn LlmClient,
    messages: Vec<ChatMessage>,
) -> Result<RepairProposal, String> {
    let schema = repair_proposal_json_schema();
    let mut last_error = String::new();
    for attempt in 0..2 {
        let request_messages = if attempt == 0 {
            messages.clone()
        } else {
            let mut extended = messages.clone();
            extended.push(ChatMessage::assistant(
                "The previous response was invalid and must be corrected.",
            ));
            extended.push(ChatMessage::user(format!(
                "Your previous response was invalid. Error: {last_error}\nReturn a corrected RepairProposal JSON object that satisfies the schema exactly. Do not include prose or code fences."
            )));
            extended
        };
        let request = GenerateStructuredRequest {
            messages: request_messages,
            schema_name: "morf_repair_proposal".to_string(),
            schema_description: "A proposed repair for a failed FFmpeg job".to_string(),
            schema: Some(schema.clone()),
            temperature: None,
            timeout_ms: None,
        };
        let raw = match client.generate_structured(&request).await {
            Ok(text) => text,
            Err(error) => {
                last_error = error;
                continue;
            }
        };
        let extracted = match extract_json_object(&raw) {
            Ok(value) => value,
            Err(error) => {
                last_error = error;
                continue;
            }
        };
        match serde_json::from_str::<RepairProposal>(&extracted) {
            Ok(proposal) => {
                if proposal.fixed_argv.is_empty() {
                    last_error = "fixedArgv: must not be empty".to_string();
                    continue;
                }
                return Ok(proposal);
            }
            Err(error) => last_error = format!("invalid RepairProposal: {error}"),
        }
    }
    Err(format!(
        "Failed to produce a valid RepairProposal after retry: {last_error}"
    ))
}

/* -------------------------------------------------------------------------- */
/* HTTP providers                                                             */
/* -------------------------------------------------------------------------- */

fn collect_text(messages: &[ChatMessage]) -> (String, String) {
    let mut system = Vec::new();
    let mut user = Vec::new();
    for message in messages {
        match message.role {
            "system" => system.push(message.content.clone()),
            _ => user.push(message.content.clone()),
        }
    }
    (system.join("\n\n"), user.join("\n\n"))
}

struct HttpResult {
    status: u16,
    ok: bool,
    text: String,
    json: Option<Value>,
}

async fn post_json(
    client: &reqwest::Client,
    url: &str,
    headers: &[(&str, String)],
    body: &Value,
    timeout_ms: u64,
) -> Result<HttpResult, String> {
    let mut request = client
        .post(url)
        .header("content-type", "application/json")
        .timeout(Duration::from_millis(timeout_ms));
    for (name, value) in headers {
        request = request.header(*name, value);
    }
    let response = request
        .json(body)
        .send()
        .await
        .map_err(|error| format!("request to {url} failed: {error}"))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("failed to read response body: {error}"))?;
    let json = serde_json::from_str::<Value>(&text).ok();
    Ok(HttpResult {
        status: status.as_u16(),
        ok: status.is_success(),
        text,
        json,
    })
}

fn default_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(format!("morf-desktop/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

fn build_structured_messages(messages: &[ChatMessage]) -> Vec<Value> {
    let mut out = Vec::new();
    for message in messages {
        if message.role == "system" {
            let combined = if message.content.contains(STRUCTURED_INSTRUCTION) {
                message.content.clone()
            } else {
                format!("{STRUCTURED_INSTRUCTION}\n\n{}", message.content).trim().to_string()
            };
            out.push(json!({ "role": "system", "content": combined }));
        } else {
            out.push(json!({ "role": message.role, "content": message.content }));
        }
    }
    if !messages.iter().any(|m| m.role == "system") {
        out.insert(0, json!({ "role": "system", "content": STRUCTURED_INSTRUCTION }));
    }
    out
}

/// OpenAI-compatible chat completions provider (`json_schema`, with automatic
/// fallback to `json_object` when the endpoint rejects `json_schema`).
pub struct OpenAiCompatibleProvider {
    pub config: ProviderConfig,
    api_key: Option<String>,
    http: reqwest::Client,
}

impl OpenAiCompatibleProvider {
    pub fn new(config: ProviderConfig, api_key: Option<String>) -> Self {
        Self {
            config,
            api_key,
            http: default_http_client(),
        }
    }

    pub fn with_client(mut self, client: reqwest::Client) -> Self {
        self.http = client;
        self
    }

    fn endpoint(&self) -> String {
        format!("{}/chat/completions", self.config.base_url.trim_end_matches('/'))
    }

    fn headers(&self) -> Vec<(&'static str, String)> {
        let mut headers = Vec::new();
        if let Some(key) = self.api_key.as_deref().filter(|k| !k.is_empty()) {
            headers.push(("authorization", format!("Bearer {key}")));
        }
        headers
    }

    fn parse_completion(json: &Value) -> Result<String, String> {
        let content = json
            .get("choices")
            .and_then(|v| v.get(0))
            .and_then(|choice| choice.get("message"))
            .and_then(|message| message.get("content"));
        match content {
            Some(Value::String(text)) => Ok(text.clone()),
            Some(Value::Array(parts)) => {
                let joined: String = parts
                    .iter()
                    .map(|part| part.get("text").and_then(|v| v.as_str()).unwrap_or(""))
                    .collect();
                Ok(joined)
            }
            _ => {
                if let Some(legacy) = json
                    .get("choices")
                    .and_then(|v| v.get(0))
                    .and_then(|choice| choice.get("text"))
                    .and_then(|v| v.as_str())
                {
                    Ok(legacy.to_string())
                } else {
                    Err("OpenAI-compatible provider returned no message content.".to_string())
                }
            }
        }
    }
}

#[async_trait]
impl LlmClient for OpenAiCompatibleProvider {
    async fn generate_structured(&self, request: &GenerateStructuredRequest) -> Result<String, String> {
        let timeout_ms = request.timeout_ms.or(self.config.timeout_ms).unwrap_or(60_000);
        let temperature = request.temperature.or(self.config.temperature).unwrap_or(0.2);
        let messages = build_structured_messages(&request.messages);
        let base_body = json!({
            "model": self.config.model,
            "messages": messages,
            "temperature": temperature,
        });

        let schema = request.schema.clone().unwrap_or_else(execution_plan_json_schema);
        let structured_body = json!({
            "model": self.config.model,
            "messages": messages,
            "temperature": temperature,
            "response_format": {
                "type": "json_schema",
                "json_schema": {
                    "name": if request.schema_name.is_empty() { "morf_response" } else { &request.schema_name },
                    "description": if request.schema_description.is_empty() { "Structured response for Morf." } else { &request.schema_description },
                    "schema": schema,
                    "strict": true,
                }
            }
        });

        let url = self.endpoint();
        let headers = self.headers();
        let mut result = post_json(&self.http, &url, &headers, &structured_body, timeout_ms).await?;
        if !result.ok {
            // Automatic fallback to json_object mode when the endpoint rejects json_schema.
            let fallback_body = json!({
                "model": base_body["model"],
                "messages": base_body["messages"],
                "temperature": base_body["temperature"],
                "response_format": { "type": "json_object" }
            });
            let fallback = post_json(&self.http, &url, &headers, &fallback_body, timeout_ms).await?;
            if !fallback.ok {
                return Err(format!(
                    "OpenAI-compatible request failed ({}: {}); json_object fallback also failed ({}: {}).",
                    result.status,
                    result.text.chars().take(400).collect::<String>(),
                    fallback.status,
                    fallback.text.chars().take(400).collect::<String>()
                ));
            }
            result = fallback;
        }
        let json = result
            .json
            .as_ref()
            .ok_or_else(|| "OpenAI-compatible provider returned non-JSON body.".to_string())?;
        Self::parse_completion(json)
    }
}

/// Local Ollama provider (`http://127.0.0.1:11434`, `/api/tags`, `/api/chat`).
pub struct OllamaProvider {
    pub config: ProviderConfig,
    api_key: Option<String>,
    http: reqwest::Client,
}

impl OllamaProvider {
    pub fn new(config: ProviderConfig, api_key: Option<String>) -> Self {
        Self {
            config,
            api_key,
            http: default_http_client(),
        }
    }

    pub fn with_client(mut self, client: reqwest::Client) -> Self {
        self.http = client;
        self
    }

    fn base_url(&self) -> String {
        let raw = if self.config.base_url.trim().is_empty() {
            "http://127.0.0.1:11434"
        } else {
            self.config.base_url.trim()
        };
        raw.trim_end_matches('/').to_string()
    }

    /// List locally installed Ollama models via `GET /api/tags`.
    pub async fn list_models(&self, timeout_ms: u64) -> Result<Vec<String>, String> {
        let url = format!("{}/api/tags", self.base_url());
        let response = self
            .http
            .get(&url)
            .timeout(Duration::from_millis(timeout_ms))
            .send()
            .await
            .map_err(|error| format!("Ollama /api/tags request failed: {error}"))?;
        if !response.status().is_success() {
            return Err(format!("Ollama /api/tags failed with {}.", response.status().as_u16()));
        }
        let json: Value = response
            .json()
            .await
            .map_err(|error| format!("Ollama /api/tags returned invalid JSON: {error}"))?;
        let models = json
            .get("models")
            .and_then(|v| v.as_array())
            .map(|items| {
                let mut names: Vec<String> = items
                    .iter()
                    .filter_map(|item| {
                        item.get("name")
                            .or_else(|| item.get("model"))
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string())
                    })
                    .filter(|name| !name.is_empty())
                    .collect();
                names.sort();
                names
            })
            .unwrap_or_default();
        Ok(models)
    }
}

#[async_trait]
impl LlmClient for OllamaProvider {
    async fn generate_structured(&self, request: &GenerateStructuredRequest) -> Result<String, String> {
        let timeout_ms = request.timeout_ms.or(self.config.timeout_ms).unwrap_or(120_000);
        let (system, user) = collect_text(&request.messages);
        let schema = request.schema.clone().unwrap_or_else(execution_plan_json_schema);
        let system_content = format!(
            "{STRUCTURED_INSTRUCTION}\nSchema: {}\n\n{system}",
            serde_json::to_string(&schema).unwrap_or_default()
        )
        .trim()
        .to_string();
        let body = json!({
            "model": self.config.model,
            "stream": false,
            "format": "json",
            "options": {
                "temperature": request.temperature.or(self.config.temperature).unwrap_or(0.2)
            },
            "messages": [
                { "role": "system", "content": system_content },
                { "role": "user", "content": user }
            ]
        });
        let url = format!("{}/api/chat", self.base_url());
        let mut headers = Vec::new();
        if let Some(key) = self.api_key.as_deref().filter(|k| !k.is_empty()) {
            headers.push(("authorization", format!("Bearer {key}")));
        }
        let result = post_json(&self.http, &url, &headers, &body, timeout_ms).await?;
        if !result.ok {
            return Err(format!(
                "Ollama request failed ({}): {}",
                result.status,
                result.text.chars().take(600).collect::<String>()
            ));
        }
        result
            .json
            .as_ref()
            .and_then(|json| json.get("message"))
            .and_then(|message| message.get("content"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .ok_or_else(|| "Ollama provider returned no message content.".to_string())
    }
}

/// Anthropic Messages API provider.
pub struct AnthropicProvider {
    pub config: ProviderConfig,
    api_key: Option<String>,
    http: reqwest::Client,
}

impl AnthropicProvider {
    pub fn new(config: ProviderConfig, api_key: Option<String>) -> Self {
        Self {
            config,
            api_key,
            http: default_http_client(),
        }
    }

    pub fn with_client(mut self, client: reqwest::Client) -> Self {
        self.http = client;
        self
    }
}

#[async_trait]
impl LlmClient for AnthropicProvider {
    async fn generate_structured(&self, request: &GenerateStructuredRequest) -> Result<String, String> {
        let timeout_ms = request.timeout_ms.or(self.config.timeout_ms).unwrap_or(60_000);
        let (system, user) = collect_text(&request.messages);
        let base = if self.config.base_url.trim().is_empty() {
            "https://api.anthropic.com".to_string()
        } else {
            self.config.base_url.trim_end_matches('/').to_string()
        };
        let mut headers = vec![("anthropic-version", "2023-06-01".to_string())];
        if let Some(key) = self.api_key.as_deref().filter(|k| !k.is_empty()) {
            headers.push(("x-api-key", key.to_string()));
        }
        let body = json!({
            "model": self.config.model,
            "max_tokens": 8192,
            "temperature": request.temperature.or(self.config.temperature).unwrap_or(0.2),
            "system": format!("{STRUCTURED_INSTRUCTION}\n\n{system}").trim(),
            "messages": [{ "role": "user", "content": user }]
        });
        let result = post_json(&self.http, &format!("{base}/v1/messages"), &headers, &body, timeout_ms).await?;
        if !result.ok {
            return Err(format!(
                "Anthropic request failed ({}): {}",
                result.status,
                result.text.chars().take(600).collect::<String>()
            ));
        }
        let text: String = result
            .json
            .as_ref()
            .and_then(|json| json.get("content"))
            .and_then(|v| v.as_array())
            .map(|blocks| {
                blocks
                    .iter()
                    .filter(|block| block.get("type").and_then(|v| v.as_str()) == Some("text"))
                    .filter_map(|block| block.get("text").and_then(|v| v.as_str()))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        if text.is_empty() {
            return Err("Anthropic provider returned no text content.".to_string());
        }
        Ok(text)
    }
}

/// Google Gemini `generateContent` provider.
pub struct GeminiProvider {
    pub config: ProviderConfig,
    api_key: Option<String>,
    http: reqwest::Client,
}

impl GeminiProvider {
    pub fn new(config: ProviderConfig, api_key: Option<String>) -> Self {
        Self {
            config,
            api_key,
            http: default_http_client(),
        }
    }

    pub fn with_client(mut self, client: reqwest::Client) -> Self {
        self.http = client;
        self
    }
}

#[async_trait]
impl LlmClient for GeminiProvider {
    async fn generate_structured(&self, request: &GenerateStructuredRequest) -> Result<String, String> {
        let timeout_ms = request.timeout_ms.or(self.config.timeout_ms).unwrap_or(60_000);
        let (system, user) = collect_text(&request.messages);
        let base = if self.config.base_url.trim().is_empty() {
            "https://generativelanguage.googleapis.com/v1beta".to_string()
        } else {
            self.config.base_url.trim_end_matches('/').to_string()
        };
        let model = self.config.model.trim_start_matches("models/");
        let key_query = self
            .api_key
            .as_deref()
            .filter(|k| !k.is_empty())
            .map(|key| format!("?key={}", urlencode(key)))
            .unwrap_or_default();
        let url = format!("{base}/models/{model}:generateContent{key_query}");
        let body = json!({
            "systemInstruction": {
                "parts": [{ "text": format!("{STRUCTURED_INSTRUCTION}\n\n{system}").trim() }]
            },
            "contents": [{
                "role": "user",
                "parts": [{ "text": user }]
            }],
            "generationConfig": {
                "temperature": request.temperature.or(self.config.temperature).unwrap_or(0.2),
                "responseMimeType": "application/json"
            }
        });
        let result = post_json(&self.http, &url, &[], &body, timeout_ms).await?;
        if !result.ok {
            return Err(format!(
                "Gemini request failed ({}): {}",
                result.status,
                result.text.chars().take(600).collect::<String>()
            ));
        }
        let text: String = result
            .json
            .as_ref()
            .and_then(|json| json.get("candidates"))
            .and_then(|v| v.get(0))
            .and_then(|candidate| candidate.get("content"))
            .and_then(|content| content.get("parts"))
            .and_then(|v| v.as_array())
            .map(|parts| {
                parts
                    .iter()
                    .filter_map(|part| part.get("text").and_then(|v| v.as_str()))
                    .collect::<Vec<_>>()
                    .join("")
            })
            .unwrap_or_default();
        if text.is_empty() {
            return Err("Gemini provider returned no text content.".to_string());
        }
        Ok(text)
    }
}

fn urlencode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// Create the appropriate LLM client for a provider configuration.
pub fn create_provider(kind: ProviderKind, config: ProviderConfig, api_key: Option<String>) -> Box<dyn LlmClient> {
    match kind {
        ProviderKind::OpenaiCompatible => Box::new(OpenAiCompatibleProvider::new(config, api_key)),
        ProviderKind::Ollama => Box::new(OllamaProvider::new(config, api_key)),
        ProviderKind::Anthropic => Box::new(AnthropicProvider::new(config, api_key)),
        ProviderKind::Gemini => Box::new(GeminiProvider::new(config, api_key)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{HardwareCapabilityReport, MediaProbeSummary};
    use std::sync::Mutex;

    struct MockClient {
        responses: Mutex<Vec<String>>,
    }

    impl MockClient {
        fn new(responses: Vec<&str>) -> Self {
            Self {
                responses: Mutex::new(responses.iter().map(|s| s.to_string()).collect()),
            }
        }
    }

    #[async_trait::async_trait]
    impl LlmClient for MockClient {
        async fn generate_structured(&self, _request: &GenerateStructuredRequest) -> Result<String, String> {
            let mut guard = self.responses.lock().unwrap();
            if guard.is_empty() {
                Err("no more responses".into())
            } else {
                Ok(guard.remove(0))
            }
        }
    }

    fn sample_file() -> MediaProbeSummary {
        MediaProbeSummary {
            path: "C:\\clip.mp4".into(),
            file_name: "clip.mp4".into(),
            ext: "mp4".into(),
            size_bytes: 1000,
            format_name: "mp4".into(),
            duration_sec: Some(10.0),
            bit_rate: Some(800_000),
            video_streams: vec![],
            audio_streams: vec![],
            subtitle_streams: vec![],
        }
    }

    const VALID_PLAN: &str = r#"```json
{
  "mode": "per_file",
  "summary": "Remux",
  "warnings": [],
  "usedHardwareAccel": null,
  "jobs": [{
    "id": "job-1",
    "title": "Remux clip",
    "inputIndices": [0],
    "outputFileName": "clip_remux.mp4",
    "outputExt": "mp4",
    "argv": ["-i", "{{INPUT_0}}", "-c", "copy", "{{OUTPUT}}"],
    "riskLevel": "safe",
    "explanation": "Copies streams."
  }]
}
```"#;

    #[test]
    fn extracts_json_from_code_fence_and_prose() {
        let fenced = extract_json_object(VALID_PLAN).unwrap();
        assert!(fenced.starts_with('{'));
        let prose = "Here you go:\n{\"a\": 1, \"nested\": {\"b\": \"}\"}}\nThanks!";
        assert_eq!(extract_json_object(prose).unwrap(), "{\"a\": 1, \"nested\": {\"b\": \"}\"}}");
        assert!(extract_json_object("no json here").is_err());
    }

    #[test]
    fn system_prompt_contains_encoder_specific_rules() {
        assert!(PLANNER_SYSTEM_PROMPT.contains("-rc cqp"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("NEVER pass -crf or -cq to AMF encoders"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("atempo"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("scale=trunc(iw/2)*2:trunc(ih/2)*2"));
    }

    #[test]
    fn system_prompt_documents_chained_lossless_concat_and_language_matching() {
        assert!(PLANNER_SYSTEM_PROMPT.contains("LANGUAGE MATCHING"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("Simplified Chinese"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("{{CONCAT_LIST:seg_0,seg_1}}"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("{{JOB_<jobId>_OUTPUT}}"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("\"intermediate\": true"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("\"inputIndices\": []"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("NEVER pair -vf / -af / -filter_complex with"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("-f concat -safe 0 -i"));
        // Multi-range keep/remove + concat rules (arbitrary N segments).
        assert!(PLANNER_SYSTEM_PROMPT.contains("LOSSLESS RANGE KEEP / REMOVE + MULTI-SEGMENT CONCAT PATTERN"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("{{CONCAT_LIST:seg_1,seg_2,seg_3}}"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("N = 2"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("arbitrary N segments"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("KEEP mode"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("REMOVE mode"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("0.05s"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("runs to EOF"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("unique across the whole plan"));
        assert!(PLANNER_SYSTEM_PROMPT.contains("BEFORE -i"));
        // Schema exposes the new optional fields.
        let schema = execution_plan_json_schema();
        let job_props = &schema["properties"]["jobs"]["items"]["properties"];
        assert_eq!(job_props["dependsOn"]["type"], "array");
        assert_eq!(job_props["intermediate"]["type"], "boolean");
        assert!(schema["properties"]["jobs"]["items"]["properties"]["inputIndices"].get("minItems").is_none());
    }

    #[tokio::test]
    async fn generate_plan_feeds_guard_validation_error_back_for_retry() {
        // First response: out-of-bounds inputIndices (the exact bug from the
        // user screenshot: 1 loaded file, job #1 references index 1).
        let bad_plan = r#"{
          "mode": "merge_all",
          "summary": "Trim and concat",
          "warnings": [],
          "usedHardwareAccel": null,
          "jobs": [
            { "id": "trim1", "title": "Trim 1", "inputIndices": [0], "outputFileName": "part1.mp4", "outputExt": "mp4",
              "argv": ["-ss", "00:00:00", "-i", "{{INPUT_0}}", "-to", "01:09:00", "-c", "copy", "{{OUTPUT}}"],
              "riskLevel": "safe", "explanation": "first clip", "intermediate": true },
            { "id": "trim2", "title": "Trim 2", "inputIndices": [1], "outputFileName": "part2.mp4", "outputExt": "mp4",
              "argv": ["-ss", "01:23:39", "-i", "{{INPUT_1}}", "-c", "copy", "{{OUTPUT}}"],
              "riskLevel": "safe", "explanation": "second clip", "intermediate": true },
            { "id": "concat", "title": "Concat", "inputIndices": [0, 1], "outputFileName": "edited.mp4", "outputExt": "mp4",
              "argv": ["-i", "{{INPUT_0}}", "-i", "{{INPUT_1}}", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]", "-c", "copy", "{{OUTPUT}}"],
              "riskLevel": "safe", "explanation": "join" }
          ]
        }"#;
        let good_plan = r#"{
          "mode": "merge_all",
          "summary": "删除 01:09:00-01:23:39 并无损拼接其余片段",
          "warnings": ["无损拼接要求两个片段编码参数一致"],
          "usedHardwareAccel": null,
          "jobs": [
            { "id": "seg_0", "title": "截取保留片段 1", "inputIndices": [0], "outputFileName": "part1.mp4", "outputExt": "mp4",
              "argv": ["-ss", "00:00:00", "-i", "{{INPUT_0}}", "-to", "01:09:00", "-c", "copy", "{{OUTPUT}}"],
              "riskLevel": "safe", "explanation": "保留开头片段", "intermediate": true },
            { "id": "seg_1", "title": "截取保留片段 2", "inputIndices": [0], "outputFileName": "part2.mp4", "outputExt": "mp4",
              "argv": ["-ss", "01:23:39", "-i", "{{INPUT_0}}", "-c", "copy", "{{OUTPUT}}"],
              "riskLevel": "safe", "explanation": "保留片尾片段", "intermediate": true },
            { "id": "concat", "title": "无损拼接保留片段", "inputIndices": [], "outputFileName": "edited.mp4", "outputExt": "mp4",
              "argv": ["-f", "concat", "-safe", "0", "-i", "{{CONCAT_LIST:seg_0,seg_1}}", "-c", "copy", "-movflags", "+faststart", "{{OUTPUT}}"],
              "riskLevel": "safe", "explanation": "无损拼接", "dependsOn": ["seg_0", "seg_1"] }
          ]
        }"#;
        let client = MockClient::new(vec![bad_plan, good_plan]);
        let plan = generate_plan(
            &client,
            &[sample_file()],
            &HardwareCapabilityReport::default(),
            "把01:09:00-01:23:39的部分删去，其余部分拼接起来，不重编码",
        )
        .await
        .unwrap();
        assert_eq!(plan.jobs.len(), 3);
        assert_eq!(plan.jobs[2].id, "concat");
        assert!(plan.jobs[2].input_indices.is_empty());
        assert_eq!(plan.jobs[2].depends_on, vec!["seg_0".to_string(), "seg_1".to_string()]);
        assert!(plan.jobs[0].intermediate && plan.jobs[1].intermediate);
    }

    #[tokio::test]
    async fn generate_plan_rejects_filter_complex_with_stream_copy_and_retries() {
        let bad_plan = r#"{
          "mode": "merge_all",
          "summary": "concat",
          "warnings": [],
          "usedHardwareAccel": null,
          "jobs": [{
            "id": "concat", "title": "concat", "inputIndices": [0], "outputFileName": "out.mp4", "outputExt": "mp4",
            "argv": ["-i", "{{INPUT_0}}", "-filter_complex", "[0:v]concat=n=1:v=1[v]", "-map", "[v]", "-c", "copy", "{{OUTPUT}}"],
            "riskLevel": "safe", "explanation": "join"
          }]
        }"#;
        let good_plan = r#"{
          "mode": "per_file",
          "summary": "重编码输出",
          "warnings": [],
          "usedHardwareAccel": null,
          "jobs": [{
            "id": "j1", "title": "转码", "inputIndices": [0], "outputFileName": "out.mp4", "outputExt": "mp4",
            "argv": ["-i", "{{INPUT_0}}", "-vf", "scale=640:-2", "-c:v", "libx264", "{{OUTPUT}}"],
            "riskLevel": "reencode", "explanation": "scale"
          }]
        }"#;
        let client = MockClient::new(vec![bad_plan, good_plan]);
        let plan = generate_plan(&client, &[sample_file()], &HardwareCapabilityReport::default(), "scale")
            .await
            .unwrap();
        assert_eq!(plan.jobs.len(), 1);
        assert_eq!(plan.jobs[0].id, "j1");
    }

    #[tokio::test]
    async fn generate_plan_fails_when_guard_error_persists_after_retry() {
        let bad_plan = r#"{
          "mode": "per_file",
          "summary": "x",
          "warnings": [],
          "usedHardwareAccel": null,
          "jobs": [{
            "id": "j1", "title": "t", "inputIndices": [3], "outputFileName": "out.mp4", "outputExt": "mp4",
            "argv": ["-i", "{{INPUT_0}}", "-c", "copy", "{{OUTPUT}}"],
            "riskLevel": "safe", "explanation": "x"
          }]
        }"#;
        let client = MockClient::new(vec![bad_plan, bad_plan]);
        let err = generate_plan(&client, &[sample_file()], &HardwareCapabilityReport::default(), "x")
            .await
            .unwrap_err();
        assert!(err.contains("INPUT_INDEX_OUT_OF_BOUNDS"), "{err}");
    }

    #[tokio::test]
    async fn generates_plan_and_retries_once_on_invalid_json() {
        let client = MockClient::new(vec!["not json at all", VALID_PLAN]);
        let plan = generate_plan(
            &client,
            &[sample_file()],
            &HardwareCapabilityReport::default(),
            "remux",
        )
        .await
        .unwrap();
        assert_eq!(plan.mode, crate::schema::PlanMode::PerFile);
        assert_eq!(plan.jobs.len(), 1);
        assert_eq!(plan.jobs[0].id, "job-1");
    }

    #[tokio::test]
    async fn fails_after_two_invalid_attempts() {
        let client = MockClient::new(vec!["{}", "{}"]);
        let err = generate_plan(
            &client,
            &[sample_file()],
            &HardwareCapabilityReport::default(),
            "remux",
        )
        .await
        .unwrap_err();
        assert!(err.contains("Failed to produce a valid ExecutionPlan"));
    }
}
