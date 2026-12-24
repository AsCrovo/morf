//! Output file naming rules for final (non-intermediate) jobs.
//!
//! Implements [`OutputNamingMode`]:
//! - `preset-default`: keep the planned `outputFileName`
//! - `keep-original`: single-source jobs reuse `<inputStem>.<targetExt>`
//! - `custom-suffix`: single-source jobs become `<inputStem><suffix>.<targetExt>`,
//!   multi-file merges get `<suffix>` appended before the planned extension
//!
//! Intermediate jobs (`intermediate: true`) are NEVER renamed: their names feed
//! `{{JOB_<id>_OUTPUT}}` / `{{CONCAT_LIST:...}}` placeholders in downstream
//! chained jobs.
//!
//! When a resolved name collides with an input file while `replaceOriginal` is
//! false (same output dir as the source dir + same extension), the name is
//! disambiguated with a `_1`, `_2`, … suffix so FFmpeg never writes in place.

use std::path::Path;

use crate::schema::{JobSpec, OutputNamingMode, DEFAULT_OUTPUT_CUSTOM_SUFFIX};

/// Characters illegal in Windows filenames plus path separators.
const ILLEGAL_NAME_CHARS: &[char] = &['\\', '/', ':', '*', '?', '"', '<', '>', '|'];

/// Clean a user-supplied filename suffix:
/// - every illegal Windows filename character is replaced by `_`
/// - control characters are stripped
/// - leading/trailing whitespace and trailing dots/spaces are trimmed
///
/// Falls back to [`DEFAULT_OUTPUT_CUSTOM_SUFFIX`] when nothing usable remains.
pub fn sanitize_suffix(raw: &str) -> String {
    let replaced: String = raw
        .chars()
        .filter(|ch| !ch.is_control())
        .map(|ch| if ILLEGAL_NAME_CHARS.contains(&ch) { '_' } else { ch })
        .collect();
    // Trailing dots/spaces are illegal on Windows; leading spaces are trimmed
    // too so the suffix always attaches cleanly to the input stem.
    let trimmed = replaced
        .trim()
        .trim_end_matches(|ch: char| ch == '.' || ch == ' ')
        .trim_start();
    if trimmed.is_empty() {
        DEFAULT_OUTPUT_CUSTOM_SUFFIX.to_string()
    } else {
        trimmed.to_string()
    }
}

/// Whether a `(source_index, source_path)` list describes a single distinct
/// original source file.
pub fn is_single_source(sources: &[(usize, String)]) -> bool {
    let mut distinct: Vec<String> = Vec::new();
    for (_, path) in sources {
        let key = crate::guard::canonical_for_compare(Path::new(path));
        if !distinct.contains(&key) {
            distinct.push(key);
        }
    }
    distinct.len() == 1
}

fn file_stem_of(path: &str) -> Option<String> {
    Path::new(path)
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .filter(|stem| !stem.is_empty())
}

/// Resolve the desired output filename for `job` under the configured naming
/// mode, given its distinct original source files. Returns `None` when the
/// planned filename must be kept (or there is no usable rename information).
///
/// The returned name keeps the job's planned output extension: the planned
/// `outputExt` when present, otherwise the extension of `outputFileName`.
pub fn resolve_output_file_name(
    job: &JobSpec,
    sources: &[(usize, String)],
    mode: OutputNamingMode,
    custom_suffix: &str,
) -> Option<String> {
    if job.intermediate {
        return None;
    }
    match mode {
        OutputNamingMode::PresetDefault => None,
        OutputNamingMode::KeepOriginal => {
            if !is_single_source(sources) {
                return None;
            }
            let (_, source_path) = sources.first()?;
            let stem = file_stem_of(source_path)?;
            let ext = target_extension(job)?;
            Some(format!("{stem}.{ext}"))
        }
        OutputNamingMode::CustomSuffix => {
            let suffix = sanitize_suffix(custom_suffix);
            if is_single_source(sources) {
                let (_, source_path) = sources.first()?;
                let stem = file_stem_of(source_path)?;
                let ext = target_extension(job)?;
                return Some(format!("{stem}{suffix}.{ext}"));
            }
            append_suffix_to_planned(&job.output_file_name, &suffix)
        }
    }
}

fn target_extension(job: &JobSpec) -> Option<String> {
    let planned_ext = job.output_ext.trim().trim_start_matches('.');
    if !planned_ext.is_empty() {
        return Some(planned_ext.to_string());
    }
    Path::new(&job.output_file_name)
        .extension()
        .map(|ext| ext.to_string_lossy().into_owned())
        .filter(|ext| !ext.is_empty())
}

/// Append `suffix` before the extension of a planned filename, avoiding a
/// duplicated suffix when the name already ends with it.
fn append_suffix_to_planned(planned: &str, suffix: &str) -> Option<String> {
    let trimmed = planned.trim();
    if trimmed.is_empty() {
        return None;
    }
    if suffix.is_empty() {
        return Some(trimmed.to_string());
    }
    let path = Path::new(trimmed);
    let ext = path
        .extension()
        .map(|value| value.to_string_lossy().into_owned());
    let stem = path
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| trimmed.to_string());
    if stem.to_lowercase().ends_with(suffix.to_lowercase().as_str()) {
        return Some(match ext {
            Some(ext) => format!("{stem}.{ext}"),
            None => stem,
        });
    }
    Some(match ext {
        Some(ext) => format!("{stem}{suffix}.{ext}"),
        None => format!("{stem}{suffix}"),
    })
}

/// Disambiguate a desired file name against a set of forbidden canonical
/// paths (the job's input files and upstream outputs). Returns the unchanged
/// name when it does not collide.
///
/// Used when the resolved name would otherwise equal an input path while
/// `replaceOriginal` is false: the guard refuses `outputPath == inputPath`, so
/// we pick `stem_1.ext`, `stem_2.ext`, … instead of failing the job.
pub fn disambiguate_against(
    desired_file_name: &str,
    desired_dir: &Path,
    forbidden_canonical: &[String],
) -> String {
    let desired_path = desired_dir.join(desired_file_name);
    let canonical = crate::guard::canonical_for_compare(&desired_path);
    if !forbidden_canonical.iter().any(|entry| entry == &canonical) {
        return desired_file_name.to_string();
    }
    let path = Path::new(desired_file_name);
    let stem = path
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| desired_file_name.to_string());
    let ext = path
        .extension()
        .map(|value| value.to_string_lossy().into_owned());
    for counter in 1..10_000u32 {
        let candidate = match &ext {
            Some(ext) => format!("{stem}_{counter}.{ext}"),
            None => format!("{stem}_{counter}"),
        };
        let candidate_path = desired_dir.join(&candidate);
        let candidate_canonical = crate::guard::canonical_for_compare(&candidate_path);
        if !forbidden_canonical.iter().any(|entry| entry == &candidate_canonical) {
            return candidate;
        }
    }
    // Practically unreachable (10k collisions); fall back to the original name
    // and let the guard report a clear error rather than looping forever.
    desired_file_name.to_string()
}

/// Collect the original input indices referenced by a job, directly
/// (`inputIndices`, `{{INPUT_n}}`) and through `{{CONCAT_LIST:INPUT_n}}`.
pub fn job_input_indices(job: &JobSpec) -> Vec<usize> {
    let mut indices: Vec<usize> = Vec::new();
    for &index in &job.input_indices {
        if !indices.contains(&index) {
            indices.push(index);
        }
    }
    for arg in &job.argv {
        for index in input_placeholders_in(arg) {
            if !indices.contains(&index) {
                indices.push(index);
            }
        }
        for index in concat_list_inputs_in(arg) {
            if !indices.contains(&index) {
                indices.push(index);
            }
        }
    }
    indices
}

fn input_placeholders_in(arg: &str) -> Vec<usize> {
    let mut found = Vec::new();
    for token in template_tokens_in(arg) {
        if let Some(index) = token
            .strip_prefix("INPUT_")
            .and_then(|digits| digits.parse::<usize>().ok())
        {
            found.push(index);
        }
    }
    found
}

fn concat_list_inputs_in(arg: &str) -> Vec<usize> {
    let mut found = Vec::new();
    for token in template_tokens_in(arg) {
        if let Some(rest) = token.strip_prefix("CONCAT_LIST:") {
            for entry in rest.split(',') {
                if let Some(index) = entry
                    .trim()
                    .strip_prefix("INPUT_")
                    .and_then(|digits| digits.parse::<usize>().ok())
                {
                    found.push(index);
                }
            }
        }
    }
    found
}

fn template_tokens_in(arg: &str) -> Vec<&str> {
    let mut found = Vec::new();
    let mut cursor = 0;
    while let Some(found_start) = arg[cursor..].find("{{") {
        let start = cursor + found_start;
        let rest = &arg[start + 2..];
        if let Some(end_rel) = rest.find("}}") {
            found.push(&rest[..end_rel]);
            cursor = start + 2 + end_rel + 2;
        } else {
            break;
        }
    }
    found
}

/// Compute the original media-pool input indices each job in `jobs` derives
/// from, transitively across `dependsOn` / `{{JOB_*}}` / `{{CONCAT_LIST:...}}`
/// references. Used to decide single-source eligibility for naming and
/// original-file replacement on chained plans (e.g. remove-range + concat).
pub fn plan_source_indices(jobs: &[JobSpec]) -> std::collections::HashMap<String, Vec<usize>> {
    let mut resolved: std::collections::HashMap<String, Vec<usize>> =
        std::collections::HashMap::new();
    for job in jobs {
        let mut indices = job_input_indices(job);
        for dep in crate::guard::effective_dependencies(job) {
            if let Some(upstream) = resolved.get(&dep) {
                for &index in upstream {
                    if !indices.contains(&index) {
                        indices.push(index);
                    }
                }
            }
        }
        resolved.insert(job.id.clone(), indices);
    }
    resolved
}

/// Resolve the effective output filename for a job, applying the configured
/// naming mode, single/multi-source rules, and same-directory collision safety
/// against `forbidden_canonical` (original input files + upstream outputs).
///
/// Returns the job unchanged when no rename applies.
pub fn apply_output_naming(
    job: &JobSpec,
    sources: &[(usize, String)],
    output_dir: &Path,
    mode: OutputNamingMode,
    custom_suffix: &str,
    replace_original_eligible: bool,
    forbidden_canonical: &[String],
) -> JobSpec {
    let mut next = job.clone();
    let Some(desired) = resolve_output_file_name(job, sources, mode, custom_suffix) else {
        return next;
    };
    let resolved_name = if replace_original_eligible {
        desired
    } else {
        disambiguate_against(&desired, output_dir, forbidden_canonical)
    };
    next.output_file_name = resolved_name.clone();
    let path = Path::new(&resolved_name);
    if let Some(ext) = path
        .extension()
        .map(|value| value.to_string_lossy().into_owned())
        .filter(|value| !value.is_empty())
    {
        next.output_ext = ext;
    }
    next
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{ConflictPolicy, ExecutionMode, OutputDirMode, ThemeMode, AppConfig};

    fn test_config(naming: OutputNamingMode, suffix: &str) -> AppConfig {
        AppConfig {
            providers: Vec::new(),
            active_provider_id: "p".into(),
            output_dir_mode: OutputDirMode::SameDirSubfolder,
            output_subfolder: "morf-output".into(),
            custom_output_dir: String::new(),
            conflict_policy: ConflictPolicy::Rename,
            concurrency: 1,
            execution_mode: ExecutionMode::Confirm,
            auto_repair: false,
            max_repair_attempts: 0,
            use_hardware_accel: false,
            theme: ThemeMode::Dark,
            ffmpeg_path: String::new(),
            ffprobe_path: String::new(),
            output_naming_mode: naming,
            output_custom_suffix: suffix.into(),
            auto_clear_completed: false,
            auto_clear_media_pool_on_complete: false,
            replace_original: false,
        }
    }

    fn single_source_job(name: &str, ext: &str) -> JobSpec {
        JobSpec::standalone(
            "j1",
            "t",
            vec![0],
            name,
            ext,
            vec!["-i".into(), "{{INPUT_0}}".into(), "{{OUTPUT}}".into()],
            crate::schema::RiskLevel::Safe,
            "",
        )
    }

    fn sources(paths: &[&str]) -> Vec<(usize, String)> {
        paths
            .iter()
            .enumerate()
            .map(|(index, path)| (index, path.to_string()))
            .collect()
    }

    fn resolve(job: &JobSpec, src: &[(usize, String)], config: &AppConfig) -> Option<String> {
        resolve_output_file_name(job, src, config.output_naming_mode, &config.output_custom_suffix)
    }

    #[test]
    fn sanitizes_illegal_windows_characters_and_trailing_dots() {
        assert_eq!(sanitize_suffix("_morf"), "_morf");
        assert_eq!(sanitize_suffix(" a\\b/c:d*e?f\"g<h>i|j "), "a_b_c_d_e_f_g_h_i_j");
        assert_eq!(sanitize_suffix("_trimmed...   "), "_trimmed");
        assert_eq!(sanitize_suffix("   "), "_morf");
        assert_eq!(sanitize_suffix("..."), "_morf");
        assert_eq!(sanitize_suffix(""), "_morf");
    }

    #[test]
    fn preset_default_keeps_planned_name() {
        let job = single_source_job("clip_editing.mp4", "mp4");
        let config = test_config(OutputNamingMode::PresetDefault, "_morf");
        assert_eq!(resolve(&job, &sources(&["C:\\media\\clip.mov"]), &config), None);
    }

    #[test]
    fn keep_original_uses_input_stem_and_planned_ext_for_single_source() {
        let job = single_source_job("clip_editing.mkv", "mp4");
        let config = test_config(OutputNamingMode::KeepOriginal, "_morf");
        assert_eq!(
            resolve(&job, &sources(&["C:\\media\\clip.mov"]), &config).as_deref(),
            Some("clip.mp4")
        );
    }

    #[test]
    fn keep_original_keeps_planned_name_for_multi_file_merge() {
        let job = single_source_job("a_merged_subbed.mp4", "mp4");
        let config = test_config(OutputNamingMode::KeepOriginal, "_morf");
        assert_eq!(
            resolve(
                &job,
                &sources(&["C:\\media\\a.mp4", "C:\\media\\subs.srt"]),
                &config
            ),
            None
        );
    }

    #[test]
    fn custom_suffix_applies_to_single_source_with_sanitized_suffix() {
        let job = single_source_job("clip_edited.mp4", "mp4");
        let config = test_config(OutputNamingMode::CustomSuffix, "_out/a:b");
        assert_eq!(
            resolve(&job, &sources(&["C:\\media\\clip.mov"]), &config).as_deref(),
            Some("clip_out_a_b.mp4")
        );
    }

    #[test]
    fn custom_suffix_appends_to_planned_name_for_multi_file_merge_without_duplicate() {
        let job = single_source_job("a_merged_subbed.mp4", "mp4");
        let config = test_config(OutputNamingMode::CustomSuffix, "_final");
        assert_eq!(
            resolve(
                &job,
                &sources(&["C:\\media\\a.mp4", "C:\\media\\subs.srt"]),
                &config
            )
            .as_deref(),
            Some("a_merged_subbed_final.mp4")
        );
        let already = single_source_job("a_merged_final.mp4", "mp4");
        assert_eq!(
            resolve(
                &already,
                &sources(&["C:\\media\\a.mp4", "C:\\media\\subs.srt"]),
                &config
            )
            .as_deref(),
            Some("a_merged_final.mp4")
        );
    }

    #[test]
    fn intermediate_jobs_are_never_renamed() {
        let mut job = single_source_job("clip_part1.mp4", "mp4");
        job.intermediate = true;
        for mode in [OutputNamingMode::KeepOriginal, OutputNamingMode::CustomSuffix] {
            let config = test_config(mode, "_morf");
            assert_eq!(resolve(&job, &sources(&["C:\\media\\clip.mp4"]), &config), None);
        }
    }

    #[test]
    fn chained_final_job_on_one_original_source_is_renamed() {
        let job = single_source_job("DSOD-041_edited.mp4", "mp4");
        let config = test_config(OutputNamingMode::KeepOriginal, "_morf");
        assert_eq!(
            resolve(&job, &sources(&["C:\\media\\DSOD-041.mp4"]), &config).as_deref(),
            Some("DSOD-041.mp4")
        );
    }

    #[test]
    fn disambiguates_same_directory_collision_with_input() {
        let dir = Path::new("C:\\media");
        let forbidden = vec![crate::guard::canonical_for_compare(&dir.join("clip.mp4"))];
        assert_eq!(disambiguate_against("clip.mp4", dir, &forbidden), "clip_1.mp4");
        assert_eq!(disambiguate_against("other.mp4", dir, &forbidden), "other.mp4");
    }

    #[test]
    fn apply_output_naming_disambiguates_same_dir_without_replace_original() {
        let dir = Path::new("C:\\media");
        let job = single_source_job("clip_trimmed.mp4", "mp4");
        let src = sources(&["C:\\media\\clip.mp4"]);
        let forbidden = vec![crate::guard::canonical_for_compare(&dir.join("clip.mp4"))];
        let with_safety = apply_output_naming(
            &job,
            &src,
            dir,
            OutputNamingMode::KeepOriginal,
            "_morf",
            false,
            &forbidden,
        );
        assert_eq!(with_safety.output_file_name, "clip_1.mp4");
        // With replaceOriginal eligibility the collision is intentional.
        let with_replace = apply_output_naming(
            &job,
            &src,
            dir,
            OutputNamingMode::KeepOriginal,
            "_morf",
            true,
            &forbidden,
        );
        assert_eq!(with_replace.output_file_name, "clip.mp4");
    }

    #[test]
    fn plan_source_indices_resolves_chained_root_sources_transitively() {
        let mut seg0 = JobSpec::standalone(
            "seg_0",
            "s0",
            vec![0],
            "clip_part1.mp4",
            "mp4",
            vec!["-i".into(), "{{INPUT_0}}".into(), "{{OUTPUT}}".into()],
            crate::schema::RiskLevel::Safe,
            "",
        );
        seg0.intermediate = true;
        let mut seg1 = seg0.clone();
        seg1.id = "seg_1".into();
        seg1.output_file_name = "clip_part2.mp4".into();
        let concat = JobSpec {
            id: "concat".into(),
            title: "concat".into(),
            input_indices: vec![],
            output_file_name: "clip_edited.mp4".into(),
            output_ext: "mp4".into(),
            argv: vec![
                "-f".into(),
                "concat".into(),
                "-i".into(),
                "{{CONCAT_LIST:seg_0,seg_1}}".into(),
                "{{OUTPUT}}".into(),
            ],
            risk_level: crate::schema::RiskLevel::Safe,
            explanation: String::new(),
            depends_on: vec!["seg_0".into(), "seg_1".into()],
            intermediate: false,
        };
        let map = plan_source_indices(&[seg0, seg1, concat]);
        assert_eq!(map.get("seg_0"), Some(&vec![0]));
        assert_eq!(map.get("seg_1"), Some(&vec![0]));
        assert_eq!(map.get("concat"), Some(&vec![0]));

        let multi = JobSpec::standalone(
            "merge",
            "m",
            vec![],
            "merged.mp4",
            "mp4",
            vec![
                "-f".into(),
                "concat".into(),
                "-i".into(),
                "{{CONCAT_LIST:INPUT_0,INPUT_1}}".into(),
                "{{OUTPUT}}".into(),
            ],
            crate::schema::RiskLevel::Safe,
            "",
        );
        let map = plan_source_indices(&[multi]);
        assert_eq!(map.get("merge"), Some(&vec![0, 1]));
    }
}
