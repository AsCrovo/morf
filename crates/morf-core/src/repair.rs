//! Repair: cleans FFmpeg stderr noise and asks an LLM to diagnose failures and
//! propose a corrected argv, re-validated through the guard.

use crate::guard::{validate_job_spec, GuardError, GuardOptions};
use crate::planner::{build_repair_messages, generate_repair_proposal, LlmClient};
use crate::schema::{
    HardwareCapabilityReport, JobSpec, MediaProbeSummary, RepairProposal,
};

const MAX_LINE_LENGTH: usize = 400;

fn is_noise(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("ffmpeg version")
        || lower.starts_with("ffprobe version")
        || lower.starts_with("built with")
        || lower.starts_with("configuration:")
        || lower.starts_with("libav")
        || lower.starts_with("libsw")
        || lower.starts_with("libpostproc")
        || lower.starts_with("--enable-")
        || lower.starts_with("stream mapping:")
        || lower.starts_with("press [q]")
        || lower.starts_with("frame=")
        || lower.starts_with("size=")
        || lower.starts_with("input #")
        || lower.starts_with("output #")
        || lower.starts_with("metadata:")
        || lower.starts_with("video:")
    {
        return true;
    }
    // Container progress banners: "[mov,mp4,... @ 0x...] Estimating duration:"
    if trimmed.starts_with('[') && trimmed.contains('@') && trimmed.contains("0x") {
        if trimmed.contains("Estimating duration")
            || trimmed.contains("fps,")
            || trimmed.contains("Stream mapping:")
            || trimmed.contains("Press [q]")
        {
            return true;
        }
    }
    // Stream metadata lines: "Stream #0:0: Video: h264 ..."
    if trimmed.starts_with("Stream #") {
        return true;
    }
    // Indented metadata keys.
    if line.starts_with(' ') || line.starts_with('\t') {
        for key in [
            "encoder",
            "handler_name",
            "vendor_id",
            "major_brand",
            "minor_version",
            "compatible_brands",
            "creation_time",
            "duration",
            "bitrate",
            "title",
            "language",
            "rotate",
            "displaymatrix",
            "comment",
        ] {
            if lower.starts_with(&format!("{key} ")) || lower.starts_with(&format!("{key}:")) {
                return true;
            }
        }
    }
    false
}

/// Strip FFmpeg banner/configuration noise and repetitive progress lines,
/// keeping at most the last `max_lines` meaningful lines (default 40).
pub fn clean_stderr(raw_stderr: &str, max_lines: usize) -> String {
    let limit = max_lines.max(1);
    let mut meaningful: Vec<String> = Vec::new();
    for raw_line in raw_stderr.split('\n') {
        let line = raw_line.trim_end_matches('\r').trim_end();
        if is_noise(line) {
            continue;
        }
        let normalized = if line.chars().count() > MAX_LINE_LENGTH {
            let mut truncated: String = line.chars().take(MAX_LINE_LENGTH - 3).collect();
            truncated.push_str("...");
            truncated
        } else {
            line.to_string()
        };
        meaningful.push(normalized);
    }

    // Collapse consecutive identical lines (repetitive warnings).
    let mut deduped: Vec<String> = Vec::new();
    for line in meaningful {
        if deduped.last().map(|last| last == &line).unwrap_or(false) {
            continue;
        }
        deduped.push(line);
    }

    if deduped.len() > limit {
        deduped.drain(0..deduped.len() - limit);
    }
    deduped.join("\n")
}

fn summarize_inputs(inputs: &[MediaProbeSummary]) -> String {
    if inputs.is_empty() {
        return "(none)".to_string();
    }
    inputs
        .iter()
        .enumerate()
        .map(|(index, file)| {
            let video = file
                .video_streams
                .iter()
                .map(|s| {
                    format!(
                        "v#{}:{} {}x{} pixFmt={} bitDepth={} hdr={}",
                        s.index,
                        s.codec,
                        s.width,
                        s.height,
                        s.pix_fmt.as_deref().unwrap_or("?"),
                        s.bit_depth.map(|v| v.to_string()).unwrap_or_else(|| "?".into()),
                        s.is_hdr
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            let audio = file
                .audio_streams
                .iter()
                .map(|s| {
                    format!(
                        "a#{}:{} ch={} rate={}",
                        s.index,
                        s.codec,
                        s.channels.map(|v| v.to_string()).unwrap_or_else(|| "?".into()),
                        s.sample_rate.map(|v| v.to_string()).unwrap_or_else(|| "?".into())
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            let subtitles = file
                .subtitle_streams
                .iter()
                .map(|s| format!("s#{}:{} imageBased={}", s.index, s.codec, s.is_image_based))
                .collect::<Vec<_>>()
                .join(", ");
            format!(
                "[{index}] {} format={} durationSec={} | video: {} | audio: {} | subtitles: {}",
                file.file_name,
                file.format_name,
                file.duration_sec.map(|v| v.to_string()).unwrap_or_else(|| "null".into()),
                if video.is_empty() { "none" } else { &video },
                if audio.is_empty() { "none" } else { &audio },
                if subtitles.is_empty() { "none" } else { &subtitles }
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn summarize_hardware(hardware: &HardwareCapabilityReport) -> String {
    let working = hardware
        .working_encoders
        .iter()
        .map(|enc| format!("{}({}/{})", enc.encoder, enc.vendor.as_str(), enc.codec.as_str()))
        .collect::<Vec<_>>()
        .join(", ");
    let failed = hardware
        .tested_encoders
        .iter()
        .filter(|enc| !enc.available)
        .map(|enc| match &enc.error {
            Some(error) => format!("{}: {error}", enc.encoder),
            None => enc.encoder.clone(),
        })
        .collect::<Vec<_>>()
        .join("; ");
    [
        format!("preferredH264={}", hardware.preferred_h264_encoder),
        format!("preferredHevc={}", hardware.preferred_hevc_encoder),
        format!("working={}", if working.is_empty() { "(none)" } else { &working }),
        format!("unavailable={}", if failed.is_empty() { "(none)" } else { &failed }),
    ]
    .join("\n")
}

/// Context passed to the repair engine.
pub struct ProposeRepairContext<'a> {
    pub job: &'a JobSpec,
    pub resolved_argv: &'a [String],
    pub raw_stderr: &'a str,
    pub inputs: &'a [MediaProbeSummary],
    pub hardware: &'a HardwareCapabilityReport,
}

/// Ask the LLM to diagnose an FFmpeg failure and propose a corrected argv,
/// then re-validate the proposal through the guard. Returns the proposal and
/// the validated argv (with placeholders still unreplaced).
pub async fn propose_repair(
    client: &dyn LlmClient,
    context: &ProposeRepairContext<'_>,
    input_paths: &[String],
    options: &GuardOptions,
) -> Result<RepairProposal, String> {
    let cleaned = clean_stderr(context.raw_stderr, 40);
    let stderr_text = if cleaned.is_empty() {
        "(no stderr captured)".to_string()
    } else {
        cleaned
    };
    let messages = build_repair_messages(
        &context.job.title,
        context.resolved_argv,
        &summarize_inputs(context.inputs),
        &summarize_hardware(context.hardware),
        &stderr_text,
    );

    let proposal = generate_repair_proposal(client, messages).await?;

    // Re-validate the proposed argv through the guard before accepting it.
    let repaired_job = JobSpec {
        argv: proposal.fixed_argv.clone(),
        output_file_name: context.job.output_file_name.clone(),
        ..context.job.clone()
    };
    validate_job_spec(&repaired_job, input_paths, options).map_err(|error: GuardError| {
        format!("repair proposal rejected by guard [{}]: {}", error.code, error.message)
    })?;
    Ok(proposal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_stderr_drops_banner_and_progress_noise() {
        let raw = "\
ffmpeg version 7.1-essentials_build Copyright (c) 2000-2024
  built with gcc 14.2.0
  configuration: --enable-gpl --enable-libx264
  libavutil      59. 39.100 / 59. 39.100
[mov,mp4,m4a @ 0x55d1c8] Estimating duration from bitrate, this may be inaccurate
Input #0, mov,mp4,m4a, from 'clip.mp4':
  Duration: 00:00:10.00, start: 0.000000, bitrate: 800 kb/s
  Stream #0:0: Video: h264 (High), yuv420p, 1920x1080, 30 fps
    encoder         : Lavf60.16.100
Stream mapping:
  Stream #0:0 -> #0:0 (h264 (native) -> h264 (libx264))
Press [q] to stop, [?] for help
frame=  120 fps= 60 q=28.0 size=     512kB time=00:00:04.00 bitrate=1048.6kbits/s speed=2.0x
[libx264 @ 0x55d1c8] unknown option 'crf'
[libx264 @ 0x55d1c8] unknown option 'crf'
[libx264 @ 0x55d1c8] Error setting option crf to value 28
Conversion failed!
";
        let cleaned = clean_stderr(raw, 40);
        let lines: Vec<&str> = cleaned.lines().collect();
        assert_eq!(
            lines,
            vec![
                "[libx264 @ 0x55d1c8] unknown option 'crf'",
                "[libx264 @ 0x55d1c8] Error setting option crf to value 28",
                "Conversion failed!",
            ]
        );
    }

    #[test]
    fn clean_stderr_limits_tail_lines() {
        let raw: Vec<String> = (0..100).map(|i| format!("error line {i}")).collect();
        let cleaned = clean_stderr(&raw.join("\n"), 5);
        let lines: Vec<&str> = cleaned.lines().collect();
        assert_eq!(lines.len(), 5);
        assert_eq!(lines[0], "error line 95");
        assert_eq!(lines[4], "error line 99");
    }

    #[test]
    fn clean_stderr_truncates_very_long_lines() {
        let long = "x".repeat(600);
        let cleaned = clean_stderr(&long, 40);
        assert_eq!(cleaned.chars().count(), MAX_LINE_LENGTH);
        assert!(cleaned.ends_with("..."));
    }
}
