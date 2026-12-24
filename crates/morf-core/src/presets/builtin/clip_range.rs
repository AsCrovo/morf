//! Lossless trim, range-removal, concat, and multi-range presets.

use crate::presets::multi_range::MULTI_RANGE_PRESET_ID;
use crate::schema::{PlanMode, PresetKind, PresetTemplate, PRESET_VERSION};

use super::{args, param_select, param_string};

pub fn lossless_trim() -> PresetTemplate {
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
    }
}

pub fn remove_time_range() -> PresetTemplate {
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
    }
}

pub fn lossless_concat() -> PresetTemplate {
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
    }
}

pub fn multi_time_range_concat() -> PresetTemplate {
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
    }
}
