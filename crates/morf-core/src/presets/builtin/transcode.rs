//! Video transcoding, hardware compression, and speed-adjustment presets.

use crate::schema::{PlanMode, PresetTemplate, PRESET_VERSION};

use super::{args, param_number, param_select, param_string};

pub fn editing_mp4_h264() -> PresetTemplate {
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
    }
}

pub fn hardware_accelerated_compression() -> PresetTemplate {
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
    }
}

pub fn sync_speed_adjust() -> PresetTemplate {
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
    }
}
