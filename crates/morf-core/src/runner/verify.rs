//! Output verification: confirms a produced file exists, is non-empty, and
//! probes cleanly with at least one valid media stream.

use std::path::Path;

use crate::probe::probe_media;
use crate::schema::{MediaProbeSummary, VerificationSummary};

#[derive(Debug, Clone)]
pub struct VerifyOutputResult {
    pub valid: bool,
    pub summary: Option<VerificationSummary>,
    pub probe: Option<MediaProbeSummary>,
    pub reason: Option<String>,
}

const IMAGE_FORMAT_HINTS: &[&str] = &[
    "image2", "png_pipe", "webp_pipe", "jpeg_pipe", "mjpeg", "image2pipe", "gif", "apng",
];

fn is_image_like(probe: &MediaProbeSummary) -> bool {
    let format = probe.format_name.to_ascii_lowercase();
    if IMAGE_FORMAT_HINTS.iter().any(|hint| format.contains(hint)) {
        return true;
    }
    !probe.video_streams.is_empty()
        && probe.audio_streams.is_empty()
        && probe.duration_sec.is_none()
}

/// Verify an FFmpeg output file: exists, non-empty, and probes cleanly with at
/// least one valid stream (or a valid image format).
pub async fn verify_output_media(ffprobe_path: &str, output_path: &str) -> VerifyOutputResult {
    let metadata = match tokio::fs::metadata(output_path).await {
        Ok(metadata) => metadata,
        Err(_) => {
            return VerifyOutputResult {
                valid: false,
                summary: None,
                probe: None,
                reason: Some("Output file does not exist.".to_string()),
            };
        }
    };
    if !metadata.is_file() {
        return VerifyOutputResult {
            valid: false,
            summary: None,
            probe: None,
            reason: Some("Output path is not a file.".to_string()),
        };
    }
    let size_bytes = metadata.len();
    if size_bytes == 0 {
        return VerifyOutputResult {
            valid: false,
            summary: None,
            probe: None,
            reason: Some("Output file is empty.".to_string()),
        };
    }

    let probe = match probe_media(ffprobe_path, output_path).await {
        Ok(probe) => probe,
        Err(error) => {
            return VerifyOutputResult {
                valid: false,
                summary: None,
                probe: None,
                reason: Some(format!("ffprobe failed on output: {error}")),
            };
        }
    };

    let has_streams = !probe.video_streams.is_empty()
        || !probe.audio_streams.is_empty()
        || !probe.subtitle_streams.is_empty();
    let has_valid_video = probe
        .video_streams
        .iter()
        .any(|stream| stream.width > 0 && stream.height > 0);
    let valid = has_streams
        && (has_valid_video
            || !probe.audio_streams.is_empty()
            || !probe.subtitle_streams.is_empty()
            || is_image_like(&probe));

    let summary = VerificationSummary {
        output_path: output_path.to_string(),
        size_bytes: size_bytes as i64,
        duration_sec: probe.duration_sec,
        video_streams: probe.video_streams.len() as u32,
        audio_streams: probe.audio_streams.len() as u32,
        subtitle_streams: probe.subtitle_streams.len() as u32,
        valid,
    };

    VerifyOutputResult {
        valid,
        summary: Some(summary),
        probe: Some(probe),
        reason: if valid {
            None
        } else {
            Some("Output has no valid media streams.".to_string())
        },
    }
}

/// Verify a synthetic summary without touching the filesystem (used by hosts
/// that already probed the output).
pub fn summarize_probe(output_path: &str, size_bytes: u64, probe: &MediaProbeSummary) -> VerificationSummary {
    let has_streams = !probe.video_streams.is_empty()
        || !probe.audio_streams.is_empty()
        || !probe.subtitle_streams.is_empty();
    let has_valid_video = probe
        .video_streams
        .iter()
        .any(|stream| stream.width > 0 && stream.height > 0);
    let valid = has_streams
        && (has_valid_video || !probe.audio_streams.is_empty() || is_image_like(probe));
    VerificationSummary {
        output_path: output_path.to_string(),
        size_bytes: size_bytes as i64,
        duration_sec: probe.duration_sec,
        video_streams: probe.video_streams.len() as u32,
        audio_streams: probe.audio_streams.len() as u32,
        subtitle_streams: probe.subtitle_streams.len() as u32,
        valid,
    }
}

/// Returns true when `output_path` exists and is a non-empty file.
pub async fn output_file_is_non_empty(output_path: &str) -> bool {
    matches!(
        tokio::fs::metadata(Path::new(output_path)).await,
        Ok(metadata) if metadata.is_file() && metadata.len() > 0
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{AudioStreamInfo, VideoStreamInfo};

    fn probe_with_video() -> MediaProbeSummary {
        MediaProbeSummary {
            path: "out.mp4".into(),
            file_name: "out.mp4".into(),
            ext: "mp4".into(),
            size_bytes: 2048,
            format_name: "mp4".into(),
            duration_sec: Some(5.0),
            bit_rate: Some(1000),
            video_streams: vec![VideoStreamInfo {
                index: 0,
                codec: "h264".into(),
                width: 1280,
                height: 720,
                fps: Some(30.0),
                pix_fmt: Some("yuv420p".into()),
                bit_depth: Some(8),
                is_hdr: false,
            }],
            audio_streams: vec![],
            subtitle_streams: vec![],
        }
    }

    #[test]
    fn summarizes_valid_video_probe() {
        let probe = probe_with_video();
        let summary = summarize_probe("out.mp4", 2048, &probe);
        assert!(summary.valid);
        assert_eq!(summary.video_streams, 1);
        assert_eq!(summary.output_path, "out.mp4");
    }

    #[test]
    fn rejects_probe_with_no_streams() {
        let probe = MediaProbeSummary {
            path: "empty.mp4".into(),
            file_name: "empty.mp4".into(),
            ext: "mp4".into(),
            size_bytes: 0,
            format_name: "mp4".into(),
            duration_sec: None,
            bit_rate: None,
            video_streams: vec![],
            audio_streams: vec![],
            subtitle_streams: vec![],
        };
        assert!(!summarize_probe("empty.mp4", 0, &probe).valid);
    }

    #[test]
    fn accepts_audio_only_output() {
        let mut probe = probe_with_video();
        probe.video_streams.clear();
        probe.audio_streams.push(AudioStreamInfo {
            index: 0,
            codec: "aac".into(),
            channels: Some(2),
            sample_rate: Some(48000),
            language: None,
        });
        assert!(summarize_probe("out.m4a", 1024, &probe).valid);
    }

    #[tokio::test]
    async fn missing_and_empty_files_are_invalid() {
        let result = verify_output_media("ffprobe", "/definitely/not/here.mp4").await;
        assert!(!result.valid);
        assert_eq!(result.reason.as_deref(), Some("Output file does not exist."));

        let dir = std::env::temp_dir().join(format!("morf-verify-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let empty = dir.join("empty.mp4");
        tokio::fs::write(&empty, b"").await.unwrap();
        let result = verify_output_media("ffprobe", &empty.to_string_lossy()).await;
        assert!(!result.valid);
        assert_eq!(result.reason.as_deref(), Some("Output file is empty."));
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
}
