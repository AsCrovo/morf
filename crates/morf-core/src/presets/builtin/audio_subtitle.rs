//! Audio extraction and subtitle extraction / burn-in presets.

use crate::schema::{PlanMode, PresetTemplate, PRESET_VERSION};

use super::{args, param_number, param_select, param_string};

pub fn extract_audio() -> PresetTemplate {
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
    }
}

pub fn extract_subtitles_srt() -> PresetTemplate {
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
    }
}

pub fn burn_external_subtitles() -> PresetTemplate {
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
    }
}
