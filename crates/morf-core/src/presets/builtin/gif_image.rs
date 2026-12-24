//! High-quality palette GIF and batch image conversion presets.

use crate::schema::{PlanMode, PresetTemplate, PRESET_VERSION};

use super::{args, param_number, param_select, param_string};

pub fn palette_gif() -> PresetTemplate {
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
    }
}

pub fn batch_image_convert() -> PresetTemplate {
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
    }
}
