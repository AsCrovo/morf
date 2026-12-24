//! Shared parameter/argv builders and domain sub-modules for built-in presets.

pub mod audio_subtitle;
pub mod clip_range;
pub mod gif_image;
pub mod transcode;

use crate::schema::{PresetParameter, PresetParameterType};

pub(crate) fn param_string(key: &str, label: &str, default: &str) -> PresetParameter {
    PresetParameter {
        key: key.to_string(),
        label: label.to_string(),
        param_type: PresetParameterType::String,
        default_value: serde_json::Value::String(default.to_string()),
        options: None,
        min: None,
        max: None,
    }
}

pub(crate) fn param_number(
    key: &str,
    label: &str,
    default: f64,
    min: Option<f64>,
    max: Option<f64>,
) -> PresetParameter {
    let value = if default.fract() == 0.0 {
        serde_json::Value::Number(serde_json::Number::from(default as i64))
    } else {
        serde_json::json!(default)
    };
    PresetParameter {
        key: key.to_string(),
        label: label.to_string(),
        param_type: PresetParameterType::Number,
        default_value: value,
        options: None,
        min,
        max,
    }
}

pub(crate) fn param_select(key: &str, label: &str, default: &str, options: &[&str]) -> PresetParameter {
    PresetParameter {
        key: key.to_string(),
        label: label.to_string(),
        param_type: PresetParameterType::Select,
        default_value: serde_json::Value::String(default.to_string()),
        options: Some(options.iter().map(|s| s.to_string()).collect()),
        min: None,
        max: None,
    }
}

pub(crate) fn args(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| value.to_string()).collect()
}
