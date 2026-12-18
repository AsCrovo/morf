//! Media probing (`ffprobe`) and hardware encoder capability detection
//! (`ffmpeg -encoders` plus a 1-frame `lavfi` smoke probe per candidate).

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::env::{hidden_command, run_executable};
use crate::schema::{
    AudioStreamInfo, HardwareCapabilityReport, HardwareCodec, HardwareEncoderInfo, HardwareVendor,
    MediaProbeSummary, SubtitleStreamInfo, VideoStreamInfo,
};

const IMAGE_FORMAT_HINTS: &[&str] = &[
    "image2",
    "png_pipe",
    "webp_pipe",
    "jpeg_pipe",
    "mjpeg",
    "image2pipe",
    "gif",
    "apng",
    "bmp_pipe",
    "tiff_pipe",
];

const IMAGE_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff", "gif", "avif", "ico",
];

const IMAGE_BASED_SUBTITLE_CODECS: &[&str] = &[
    "hdmv_pgs_subtitle",
    "dvd_subtitle",
    "dvb_subtitle",
    "xsub",
];

const VENDOR_SUFFIXES: &[(&str, HardwareVendor, u8)] = &[
    ("_amf", HardwareVendor::Amd, 1),
    ("_nvenc", HardwareVendor::Nvidia, 2),
    ("_qsv", HardwareVendor::Intel, 3),
    ("_videotoolbox", HardwareVendor::Apple, 4),
    ("_vaapi", HardwareVendor::Vaapi, 5),
];

/* -------------------------------------------------------------------------- */
/* Normalization helpers                                                      */
/* -------------------------------------------------------------------------- */

pub fn to_finite_number(value: Option<&serde_json::Value>) -> Option<f64> {
    match value? {
        serde_json::Value::Number(n) => n.as_f64().filter(|v| v.is_finite()),
        serde_json::Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() || trimmed == "N/A" {
                return None;
            }
            trimmed.parse::<f64>().ok().filter(|v| v.is_finite())
        }
        _ => None,
    }
}

/// Safely parse an FFmpeg rational frame-rate string such as `30000/1001`.
pub fn parse_frame_rate(fraction: Option<&serde_json::Value>) -> Option<f64> {
    let raw = match fraction? {
        serde_json::Value::String(s) => s.trim().to_string(),
        serde_json::Value::Number(n) => n.to_string(),
        _ => return None,
    };
    if raw.is_empty() || raw == "0/0" || raw == "N/A" {
        return None;
    }
    if let Some((num, den)) = raw.split_once('/') {
        let numerator: f64 = num.trim().parse().ok()?;
        let denominator: f64 = den.trim().parse().ok()?;
        if !numerator.is_finite() || !denominator.is_finite() || denominator == 0.0 {
            return None;
        }
        let value = numerator / denominator;
        if !value.is_finite() || value <= 0.0 {
            return None;
        }
        return Some((value * 1000.0).round() / 1000.0);
    }
    let direct: f64 = raw.parse().ok()?;
    if !direct.is_finite() || direct <= 0.0 {
        return None;
    }
    Some((direct * 1000.0).round() / 1000.0)
}

pub fn infer_bit_depth(pix_fmt: Option<&str>, bits_per_raw_sample: Option<&serde_json::Value>) -> Option<i64> {
    if let Some(raw) = to_finite_number(bits_per_raw_sample) {
        if raw > 0.0 {
            return Some(raw.round() as i64);
        }
    }
    let normalized = pix_fmt?.to_ascii_lowercase();
    match normalized.as_str() {
        "nv12" | "nv21" => return Some(8),
        _ => {}
    }
    if normalized.starts_with("p010") {
        return Some(10);
    }
    if normalized.starts_with("p016") {
        return Some(16);
    }
    if normalized.starts_with("p210") {
        return Some(10);
    }
    if normalized.starts_with("p216") {
        return Some(16);
    }
    if normalized.starts_with("p410") {
        return Some(10);
    }
    if normalized.starts_with("p416") {
        return Some(16);
    }

    for depth in [9, 10, 12, 14, 16] {
        let suffix_le = format!("{depth}le");
        let suffix_be = format!("{depth}be");
        if normalized.ends_with(&suffix_le) || normalized.ends_with(&suffix_be) {
            return Some(depth);
        }
    }
    if normalized.starts_with("rgb48") {
        return Some(16);
    }
    if normalized.starts_with("rgb24") || normalized.starts_with("bgr24") {
        return Some(8);
    }
    if normalized.starts_with("rgba")
        || normalized.starts_with("bgra")
        || normalized.starts_with("argb")
        || normalized.starts_with("abgr")
    {
        return Some(8);
    }
    if normalized.starts_with("gbrp") || normalized.starts_with("gbr") {
        return Some(8);
    }
    if normalized.starts_with("yuv")
        || normalized.starts_with("yuvj")
        || normalized.starts_with("gray")
        || normalized.starts_with('y')
    {
        return Some(8);
    }
    None
}

pub fn detect_hdr(color_transfer: Option<&str>, color_primaries: Option<&str>) -> bool {
    let transfer = color_transfer.unwrap_or("").to_ascii_lowercase();
    let primaries = color_primaries.unwrap_or("").to_ascii_lowercase();
    transfer == "smpte2084" || transfer == "arib-std-b67" || primaries == "bt2020"
}

fn normalize_duration(
    raw: Option<f64>,
    format_name_lower: &str,
    ext_lower: &str,
    has_video: bool,
) -> Option<f64> {
    let raw = raw?;
    if !raw.is_finite() || raw < 0.0 {
        return None;
    }
    let ext_image = IMAGE_EXTENSIONS.contains(&ext_lower);
    let looks_like_image = IMAGE_FORMAT_HINTS.iter().any(|hint| format_name_lower.contains(hint))
        && (ext_image || !has_video || raw <= 0.05);
    if looks_like_image {
        return None;
    }
    if raw == 0.0 && ext_image {
        return None;
    }
    Some(raw)
}

fn language_from_tags(tags: Option<&serde_json::Value>) -> Option<String> {
    let tags = tags?;
    let lang = tags
        .get("language")
        .or_else(|| tags.get("LANGUAGE"))
        .and_then(|value| value.as_str())?;
    if lang.is_empty() {
        None
    } else {
        Some(lang.to_string())
    }
}

/// Convert raw `ffprobe -print_format json` output into a `MediaProbeSummary`.
/// Pure and deterministic, so it is fully unit-testable without ffprobe.
pub fn normalize_ffprobe_json(file_path: &str, size_bytes: u64, raw: &serde_json::Value) -> MediaProbeSummary {
    let path_obj = Path::new(file_path);
    let file_name = path_obj
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| file_path.to_string());
    let ext = path_obj
        .extension()
        .map(|ext| ext.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();

    let format = raw.get("format");
    let format_name = format
        .and_then(|f| f.get("format_name"))
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let format_name_lower = format_name.to_ascii_lowercase();

    let streams: Vec<serde_json::Value> = raw
        .get("streams")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut video_streams = Vec::new();
    let mut audio_streams = Vec::new();
    let mut subtitle_streams = Vec::new();
    let mut first_stream_duration: Option<f64> = None;

    for (position, stream) in streams.iter().enumerate() {
        let codec_type = stream.get("codec_type").and_then(|v| v.as_str()).unwrap_or("");
        let codec = stream
            .get("codec_name")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();
        let index = stream
            .get("index")
            .and_then(|v| v.as_i64())
            .unwrap_or(position as i64);
        let tags = stream.get("tags");

        let stream_duration = to_finite_number(stream.get("duration"));
        if first_stream_duration.is_none() {
            if let Some(duration) = stream_duration {
                if duration > 0.0 {
                    first_stream_duration = Some(duration);
                }
            }
        }

        match codec_type {
            "video" => {
                let pix_fmt = stream
                    .get("pix_fmt")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let fps = parse_frame_rate(stream.get("avg_frame_rate"))
                    .or_else(|| parse_frame_rate(stream.get("r_frame_rate")));
                let bits_raw = stream
                    .get("bits_per_raw_sample")
                    .or_else(|| stream.get("bits_per_sample"));
                let bit_depth = infer_bit_depth(pix_fmt.as_deref(), bits_raw);
                let is_hdr = detect_hdr(
                    stream.get("color_transfer").and_then(|v| v.as_str()),
                    stream.get("color_primaries").and_then(|v| v.as_str()),
                );
                video_streams.push(VideoStreamInfo {
                    index,
                    codec,
                    width: to_finite_number(stream.get("width")).unwrap_or(0.0) as i64,
                    height: to_finite_number(stream.get("height")).unwrap_or(0.0) as i64,
                    fps,
                    pix_fmt,
                    bit_depth,
                    is_hdr,
                });
            }
            "audio" => {
                audio_streams.push(AudioStreamInfo {
                    index,
                    codec,
                    channels: to_finite_number(stream.get("channels")).map(|v| v as i64),
                    sample_rate: to_finite_number(stream.get("sample_rate")).map(|v| v as i64),
                    language: language_from_tags(tags),
                });
            }
            "subtitle" => {
                let is_image_based = IMAGE_BASED_SUBTITLE_CODECS
                    .contains(&codec.to_ascii_lowercase().as_str());
                subtitle_streams.push(SubtitleStreamInfo {
                    index,
                    codec,
                    is_image_based,
                    language: language_from_tags(tags),
                });
            }
            _ => {}
        }
    }

    let format_duration = format.and_then(|f| to_finite_number(f.get("duration")));
    let candidate_duration = format_duration.or(first_stream_duration);
    let duration_sec = normalize_duration(
        candidate_duration,
        &format_name_lower,
        &ext,
        !video_streams.is_empty(),
    );

    let bit_rate = format
        .and_then(|f| to_finite_number(f.get("bit_rate")))
        .filter(|value| *value >= 0.0)
        .map(|value| value.round() as i64);

    MediaProbeSummary {
        path: file_path.to_string(),
        file_name,
        ext,
        size_bytes: size_bytes as i64,
        format_name,
        duration_sec,
        bit_rate,
        video_streams,
        audio_streams,
        subtitle_streams,
    }
}

/// Probe a media file with `ffprobe -v quiet -print_format json -show_format -show_streams`.
pub async fn probe_media(ffprobe_path: &str, file_path: &str) -> Result<MediaProbeSummary, String> {
    let metadata = tokio::fs::metadata(file_path)
        .await
        .map_err(|error| format!("cannot read file metadata for \"{file_path}\": {error}"))?;
    let size_bytes = metadata.len();

    let mut cmd = hidden_command(ffprobe_path);
    cmd.args([
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        file_path,
    ])
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::piped())
    .kill_on_drop(true);

    let output = tokio::time::timeout(Duration::from_millis(20_000), cmd.output())
        .await
        .map_err(|_| format!("ffprobe timed out for \"{file_path}\""))?
        .map_err(|error| format!("failed to run ffprobe: {error}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: serde_json::Value = serde_json::from_str(&stdout).map_err(|error| {
        format!("ffprobe returned invalid JSON for \"{file_path}\": {error}")
    })?;
    Ok(normalize_ffprobe_json(file_path, size_bytes, &parsed))
}

/* -------------------------------------------------------------------------- */
/* Hardware capability detection                                              */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncoderDescriptor {
    pub encoder: String,
    pub vendor: HardwareVendor,
    pub codec: HardwareCodec,
}

fn vendor_priority(vendor: &HardwareVendor) -> u8 {
    VENDOR_SUFFIXES
        .iter()
        .find(|(_, candidate, _)| candidate == vendor)
        .map(|(_, _, priority)| *priority)
        .unwrap_or(99)
}

fn parse_encoder_line(line: &str) -> Option<EncoderDescriptor> {
    // Example: " V....D h264_amf             AMD AMF H.264 Encoder (codec h264)"
    let trimmed = line.trim();
    let mut parts = trimmed.split_whitespace();
    let flags = parts.next()?;
    if flags.len() != 6 || !flags.chars().all(|c| c == 'V' || c == 'A' || c == 'S' || c == 'F' || c == 'X' || c == 'B' || c == 'D' || c == '.') {
        return None;
    }
    let name = parts.next()?;
    let description = parts.collect::<Vec<_>>().join(" ");
    let lower_desc = description.to_ascii_lowercase();

    let codec = if lower_desc.contains("(codec h264)") || name.starts_with("h264") {
        HardwareCodec::H264
    } else if lower_desc.contains("(codec hevc)") || name.starts_with("hevc") {
        HardwareCodec::Hevc
    } else if lower_desc.contains("(codec av1)") || name.starts_with("av1") {
        HardwareCodec::Av1
    } else {
        return None;
    };

    for (suffix, vendor, _) in VENDOR_SUFFIXES {
        if name.ends_with(suffix) {
            return Some(EncoderDescriptor {
                encoder: name.to_string(),
                vendor: vendor.clone(),
                codec,
            });
        }
    }
    None
}

/// Extract candidate hardware encoders (`*_amf`, `*_nvenc`, `*_qsv`,
/// `*_videotoolbox`, `*_vaapi`) from `ffmpeg -hide_banner -encoders` output.
pub fn extract_hardware_encoders(encoders_output: &str) -> Vec<EncoderDescriptor> {
    let mut found: Vec<EncoderDescriptor> = Vec::new();
    for line in encoders_output.lines() {
        if let Some(descriptor) = parse_encoder_line(line) {
            if !found.iter().any(|existing| existing.encoder == descriptor.encoder) {
                found.push(descriptor);
            }
        }
    }
    found.sort_by(|a, b| {
        let pa = vendor_priority(&a.vendor);
        let pb = vendor_priority(&b.vendor);
        if pa != pb {
            return pa.cmp(&pb);
        }
        let rank = |codec: &HardwareCodec| match codec {
            HardwareCodec::H264 => 0,
            HardwareCodec::Hevc => 1,
            HardwareCodec::Av1 => 2,
        };
        rank(&a.codec).cmp(&rank(&b.codec))
    });
    found
}

/// Smoke-probe a single hardware encoder with a real 1-frame `lavfi` encode.
pub async fn smoke_test_encoder(
    ffmpeg_path: &str,
    encoder: &str,
    timeout_ms: u64,
) -> (bool, u64, Option<String>) {
    let started = Instant::now();
    let args = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=256x256:d=0.1",
        "-frames:v",
        "1",
        "-c:v",
        encoder,
        "-f",
        "null",
        "-",
    ];
    match run_executable(ffmpeg_path, &args, timeout_ms).await {
        Ok(_) => (true, started.elapsed().as_millis() as u64, None),
        Err(error) => {
            let message: String = error.to_string().chars().take(500).collect();
            (false, started.elapsed().as_millis() as u64, Some(message))
        }
    }
}

/// Detect verified working hardware encoders on this host.
///
/// Candidate encoder names are filtered from `ffmpeg -hide_banner -encoders`
/// and each candidate runs a real 1-frame `lavfi` smoke encode.
pub async fn detect_hardware_capabilities(ffmpeg_path: &str, timeout_ms: u64) -> HardwareCapabilityReport {
    let encoders_output = match run_executable(ffmpeg_path, &["-hide_banner", "-encoders"], 10_000).await {
        Ok((stdout, stderr)) => format!("{stdout}\n{stderr}"),
        Err(_) => {
            return HardwareCapabilityReport::default();
        }
    };
    detect_from_encoders_output(ffmpeg_path, &encoders_output, timeout_ms).await
}

/// Same as [`detect_hardware_capabilities`], but accepts the already-captured
/// `-encoders` output (used by tests and by callers that cache the listing).
pub async fn detect_from_encoders_output(
    ffmpeg_path: &str,
    encoders_output: &str,
    timeout_ms: u64,
) -> HardwareCapabilityReport {
    let candidates = extract_hardware_encoders(encoders_output);
    let mut tested: Vec<HardwareEncoderInfo> = Vec::new();
    for candidate in candidates {
        let (ok, latency_ms, error) = smoke_test_encoder(ffmpeg_path, &candidate.encoder, timeout_ms).await;
        tested.push(HardwareEncoderInfo {
            encoder: candidate.encoder,
            vendor: candidate.vendor,
            codec: candidate.codec,
            available: ok,
            probe_latency_ms: Some(latency_ms),
            error: if ok { None } else { error },
        });
    }
    let working: Vec<HardwareEncoderInfo> = tested.iter().filter(|info| info.available).cloned().collect();
    let pick = |codec: HardwareCodec, fallback: &str| -> String {
        working
            .iter()
            .find(|info| info.codec == codec)
            .map(|info| info.encoder.clone())
            .unwrap_or_else(|| fallback.to_string())
    };
    let preferred_h264_encoder = pick(HardwareCodec::H264, "libx264");
    let preferred_hevc_encoder = pick(HardwareCodec::Hevc, "libx265");
    HardwareCapabilityReport {
        probed_at: chrono::Utc::now().to_rfc3339(),
        working_encoders: working,
        tested_encoders: tested,
        preferred_h264_encoder,
        preferred_hevc_encoder,
    }
}

/// Convenience wrapper returning a `HardwareCapabilityReport` with a shared
/// probe function type for dependency-injected hosts.
pub type HardwareProbeFn = Arc<dyn Fn(String, u64) -> std::pin::Pin<Box<dyn std::future::Future<Output = HardwareCapabilityReport> + Send>> + Send + Sync>;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_frame_rates() {
        assert_eq!(parse_frame_rate(Some(&json!("30000/1001"))), Some(29.97));
        assert_eq!(parse_frame_rate(Some(&json!("25/1"))), Some(25.0));
        assert_eq!(parse_frame_rate(Some(&json!("0/0"))), None);
        assert_eq!(parse_frame_rate(Some(&json!("N/A"))), None);
        assert_eq!(parse_frame_rate(Some(&json!("24"))), Some(24.0));
    }

    #[test]
    fn infers_bit_depth_for_common_pixel_formats() {
        assert_eq!(infer_bit_depth(Some("nv12"), None), Some(8));
        assert_eq!(infer_bit_depth(Some("yuv420p10le"), None), Some(10));
        assert_eq!(infer_bit_depth(Some("p010le"), None), Some(10));
        assert_eq!(infer_bit_depth(Some("yuv420p"), None), Some(8));
        assert_eq!(infer_bit_depth(Some("rgb48le"), None), Some(16));
        assert_eq!(
            infer_bit_depth(Some("yuv420p"), Some(&json!("12"))),
            Some(12)
        );
        assert_eq!(infer_bit_depth(None, None), None);
    }

    #[test]
    fn normalizes_hevc_hdr_10bit_probe_output() {
        let raw = json!({
            "format": {
                "format_name": "mov,mp4,m4a,3gp,3g2,mj2",
                "duration": "125.400000",
                "bit_rate": "6400000"
            },
            "streams": [
                {
                    "index": 0,
                    "codec_type": "video",
                    "codec_name": "hevc",
                    "width": 3840,
                    "height": 2160,
                    "avg_frame_rate": "60000/1001",
                    "pix_fmt": "yuv420p10le",
                    "color_transfer": "smpte2084",
                    "color_primaries": "bt2020"
                },
                {
                    "index": 1,
                    "codec_type": "audio",
                    "codec_name": "aac",
                    "channels": 2,
                    "sample_rate": "48000",
                    "tags": { "language": "eng" }
                },
                {
                    "index": 2,
                    "codec_type": "subtitle",
                    "codec_name": "hdmv_pgs_subtitle",
                    "tags": { "LANGUAGE": "fra" }
                }
            ]
        });
        let summary = normalize_ffprobe_json("C:\\media\\clip.mp4", 104_857_600, &raw);
        assert_eq!(summary.file_name, "clip.mp4");
        assert_eq!(summary.ext, "mp4");
        assert_eq!(summary.duration_sec, Some(125.4));
        assert_eq!(summary.bit_rate, Some(6_400_000));
        assert_eq!(summary.video_streams.len(), 1);
        let video = &summary.video_streams[0];
        assert_eq!(video.width, 3840);
        assert_eq!(video.height, 2160);
        assert_eq!(video.fps, Some(59.94));
        assert_eq!(video.bit_depth, Some(10));
        assert!(video.is_hdr);
        assert_eq!(summary.audio_streams[0].language.as_deref(), Some("eng"));
        assert!(summary.subtitle_streams[0].is_image_based);
        assert_eq!(summary.subtitle_streams[0].language.as_deref(), Some("fra"));
    }

    #[test]
    fn image_probe_has_null_duration() {
        let raw = json!({
            "format": { "format_name": "png_pipe", "duration": "0.040000", "size": "12345" },
            "streams": [
                { "index": 0, "codec_type": "video", "codec_name": "png", "width": 512, "height": 512, "pix_fmt": "rgba" }
            ]
        });
        let summary = normalize_ffprobe_json("/tmp/icon.png", 12345, &raw);
        assert_eq!(summary.duration_sec, None);
        assert_eq!(summary.video_streams[0].bit_depth, Some(8));
    }

    #[test]
    fn extracts_hardware_encoders_sorted_by_vendor_priority() {
        let listing = "\
Encoders:
 V....D h264_amf             AMD AMF H.264 Encoder (codec h264)
 V....D hevc_amf             AMD AMF HEVC Encoder (codec hevc)
 V....D h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)
 V....D hevc_qsv             HEVC (Intel Quick Sync Video acceleration) (codec hevc)
 V....D h264_vaapi           H.264/HEVC hardware encoding via VAAPI (codec h264)
 V..... libx264              libx264 H.264 / AVC (codec h264)
 A....D aac                  AAC (Advanced Audio Coding)
";
        let found = extract_hardware_encoders(listing);
        let names: Vec<&str> = found.iter().map(|d| d.encoder.as_str()).collect();
        assert_eq!(
            names,
            vec!["h264_amf", "hevc_amf", "h264_nvenc", "hevc_qsv", "h264_vaapi"]
        );
        assert_eq!(found[0].vendor, HardwareVendor::Amd);
        assert_eq!(found[0].codec, HardwareCodec::H264);
        assert_eq!(found[2].vendor, HardwareVendor::Nvidia);
        assert_eq!(found[3].vendor, HardwareVendor::Intel);
        assert_eq!(found[4].vendor, HardwareVendor::Vaapi);
    }
}
