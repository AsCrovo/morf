//! Safety guard: validates every `JobSpec` before it reaches FFmpeg and resolves
//! concrete input/output paths with conflict handling.
//!
//! Security rules:
//! - argv[0] must be an FFmpeg option, never an executable name or path
//! - blocks shell chaining tokens (`&&`, `||`, backticks, `$(`, standalone
//!   `|`/`>`/`>>`/`;`) while allowing legitimate `;` inside `-vf`/`-af`/
//!   `-filter_complex` filtergraph values
//! - blocks network/concat protocols unless explicitly allowed
//! - prevents `..` traversal escaping `output_dir`
//! - refuses to overwrite any input file

use std::path::{Component, Path, PathBuf};

use crate::schema::{ConflictPolicy, JobSpec};

pub const OUTPUT_PLACEHOLDER: &str = "{{OUTPUT}}";

#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
#[error("[{code}] {message}")]
pub struct GuardError {
    pub code: String,
    pub message: String,
}

impl GuardError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct GuardOptions {
    pub conflict_policy: Option<ConflictPolicy>,
    pub allow_network_protocols: bool,
}

#[derive(Debug, Clone)]
pub struct GuardedJob {
    pub job: JobSpec,
    pub input_paths: Vec<String>,
    pub output_path: String,
    pub resolved_argv: Vec<String>,
    pub skipped: bool,
    pub conflict_policy: ConflictPolicy,
}

const BLOCKED_EXECUTABLES: &[&str] = &[
    "ffmpeg",
    "ffmpeg.exe",
    "ffprobe",
    "ffprobe.exe",
    "ffplay",
    "ffplay.exe",
    "cmd",
    "cmd.exe",
    "powershell",
    "powershell.exe",
    "pwsh",
    "pwsh.exe",
    "sh",
    "bash",
    "zsh",
    "dash",
    "fish",
    "wscript",
    "wscript.exe",
    "cscript",
    "cscript.exe",
    "python",
    "python.exe",
    "node",
    "node.exe",
];

const BLOCKED_PROTOCOLS: &[&str] = &[
    "http://",
    "https://",
    "rtsp://",
    "rtmp://",
    "tcp://",
    "udp://",
    "sftp://",
    "ftp://",
    "srt://",
    "concat:",
    "subfile:",
];

/// Options whose values are FFmpeg filter graphs. They legitimately contain
/// `;` to separate filter chains and are still passed with no shell.
const FILTER_VALUE_OPTIONS: &[&str] = &["-vf", "-af", "-filter_complex", "-lavfi", "-filter"];

/// Unambiguous shell chaining tokens rejected anywhere in any argument.
const HARD_CHAIN_TOKENS: &[(&str, &str)] = &[
    ("&&", "&&"),
    ("||", "||"),
    ("`", "backtick"),
    ("$(", "$("),
];

const STANDALONE_BLOCKED_ARGS: &[&str] = &[";", "|", ">", ">>", "<", "&", "&&", "||", "$(", "`"];

fn is_shell_like_executable(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let base = lower.rsplit(['/', '\\']).next().unwrap_or(&lower);
    if BLOCKED_EXECUTABLES.contains(&base) {
        return true;
    }
    base.ends_with(".exe")
        || base.ends_with(".bat")
        || base.ends_with(".cmd")
        || base.ends_with(".com")
        || base.ends_with(".ps1")
        || base.ends_with(".sh")
}

/// Case-insensitive canonical form on Windows for path equality checks.
pub fn canonical_for_compare(path: &Path) -> String {
    let resolved = normalize_lexically(path);
    let text = resolved.to_string_lossy().into_owned();
    if cfg!(windows) {
        text.to_ascii_lowercase()
    } else {
        text
    }
}

/// Normalize `.` and `..` lexically without touching the filesystem.
fn normalize_lexically(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    let mut out = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn resolve_absolute(path: &Path) -> PathBuf {
    if path.is_absolute() {
        normalize_lexically(path)
    } else {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        // Preserve symlinks by using canonicalize when the path exists, but
        // fall back to lexical normalization for not-yet-created output paths.
        match std::fs::canonicalize(&cwd) {
            Ok(canonical_cwd) => normalize_lexically(&canonical_cwd.join(path)),
            Err(_) => normalize_lexically(&cwd.join(path)),
        }
    }
}

/// Extract every `{{INPUT_n}}` index from a single argument.
fn input_placeholders_in(arg: &str) -> Vec<usize> {
    let mut found = Vec::new();
    let mut cursor = 0;
    while let Some(found_start) = arg[cursor..].find("{{INPUT_") {
        let start = cursor + found_start;
        let rest = &arg[start + "{{INPUT_".len()..];
        if let Some(end_rel) = rest.find("}}") {
            let digits = &rest[..end_rel];
            if !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()) {
                if let Ok(index) = digits.parse::<usize>() {
                    found.push(index);
                }
            }
            cursor = start + "{{INPUT_".len() + end_rel + 2;
        } else {
            break;
        }
    }
    found
}

/// Anonymous `{{NAME}}` placeholder tokens (excluding `INPUT_n` / `OUTPUT`).
fn unknown_placeholders_in(arg: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut cursor = 0;
    while let Some(found_start) = arg[cursor..].find("{{") {
        let start = cursor + found_start;
        let rest = &arg[start + 2..];
        if let Some(end_rel) = rest.find("}}") {
            let token = &rest[..end_rel];
            let valid_chars = !token.is_empty()
                && token
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_');
            if valid_chars && token != "OUTPUT" && !is_input_token(token) {
                found.push(format!("{{{{{token}}}}}"));
            }
            cursor = start + 2 + end_rel + 2;
        } else {
            break;
        }
    }
    found
}

fn is_input_token(token: &str) -> bool {
    match token.strip_prefix("INPUT_") {
        Some(digits) => !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()),
        None => false,
    }
}

fn contains_blocked_protocol(arg: &str) -> Option<&'static str> {
    let lower = arg.to_ascii_lowercase();
    for &protocol in BLOCKED_PROTOCOLS {
        if lower.starts_with(protocol)
            || lower.contains(&format!("={protocol}"))
            || lower.contains(&format!(":{protocol}"))
            || lower.contains(&format!("'{protocol}"))
            || lower.contains(&format!("\"{protocol}"))
            || (protocol.ends_with("://") && lower.contains(protocol))
        {
            return Some(protocol);
        }
    }
    None
}

/// Validate argument structure, placeholders, shell tokens and protocols for a
/// `JobSpec` without touching the filesystem.
pub fn validate_job_spec(
    job: &JobSpec,
    input_paths: &[String],
    options: &GuardOptions,
) -> Result<(), GuardError> {
    if job.argv.is_empty() {
        return Err(GuardError::new(
            "EMPTY_ARGV",
            "Job argv must be a non-empty array.",
        ));
    }

    let first = &job.argv[0];
    if first.is_empty() {
        return Err(GuardError::new("EMPTY_ARGV0", "argv[0] must not be empty."));
    }
    if !first.starts_with('-') || is_shell_like_executable(first) || first == "ffmpeg" || first == "ffprobe" {
        return Err(GuardError::new(
            "EXECUTABLE_NOT_ALLOWED",
            format!(
                "argv[0] must be an FFmpeg option (e.g. \"-i\"), not an executable or path: \"{first}\"."
            ),
        ));
    }

    // Security scan across all args.
    for (index, arg) in job.argv.iter().enumerate() {
        let previous = if index > 0 { Some(job.argv[index - 1].as_str()) } else { None };
        let lower_arg = arg.to_ascii_lowercase();
        let is_filter_value = previous
            .map(|prev| FILTER_VALUE_OPTIONS.contains(&prev.to_ascii_lowercase().as_str()))
            .unwrap_or(false)
            || FILTER_VALUE_OPTIONS.iter().any(|option| lower_arg.starts_with(&format!("{option}=")));
        let is_option = arg.starts_with('-');

        let trimmed = arg.trim();
        if STANDALONE_BLOCKED_ARGS.contains(&trimmed) && !is_filter_value {
            return Err(GuardError::new(
                "SHELL_TOKEN",
                format!("Argument #{index} is a forbidden shell separator: \"{arg}\"."),
            ));
        }

        for &(token, label) in HARD_CHAIN_TOKENS {
            if arg.contains(token) {
                return Err(GuardError::new(
                    "SHELL_TOKEN",
                    format!(
                        "Argument #{index} contains forbidden shell token \"{label}\": \"{arg}\"."
                    ),
                ));
            }
        }
        if arg.contains('\r') || arg.contains('\n') {
            return Err(GuardError::new(
                "SHELL_TOKEN",
                format!("Argument #{index} contains a newline control character."),
            ));
        }

        // Filter graphs legitimately use `;` to separate chains, so `;` is
        // only rejected outside filter-value arguments. Pipes and redirections
        // are never legitimate in FFmpeg arguments.
        if !is_filter_value && !is_option {
            if arg.contains(';') {
                return Err(GuardError::new(
                    "SHELL_TOKEN",
                    format!("Argument #{index} contains a shell command separator \";\": \"{arg}\"."),
                ));
            }
            if arg.contains('|') || arg.contains('<') || arg.contains('>') {
                return Err(GuardError::new(
                    "SHELL_TOKEN",
                    format!("Argument #{index} contains a shell pipe/redirection: \"{arg}\"."),
                ));
            }
        }
    }

    if !options.allow_network_protocols {
        for arg in &job.argv {
            if let Some(protocol) = contains_blocked_protocol(arg) {
                return Err(GuardError::new(
                    "BLOCKED_PROTOCOL",
                    format!(
                        "Network or concat protocol \"{protocol}\" is not allowed unless explicitly enabled: \"{arg}\"."
                    ),
                ));
            }
        }
    }

    if job.input_indices.is_empty() {
        return Err(GuardError::new(
            "NO_INPUTS",
            "Job must reference at least one input index.",
        ));
    }
    let mut declared: Vec<usize> = Vec::new();
    for &index in &job.input_indices {
        if index >= input_paths.len() {
            return Err(GuardError::new(
                "INPUT_INDEX_OUT_OF_BOUNDS",
                format!(
                    "Input index {index} is out of bounds for {} provided file(s).",
                    input_paths.len()
                ),
            ));
        }
        if declared.contains(&index) {
            return Err(GuardError::new(
                "DUPLICATE_INPUT_INDEX",
                format!("Input index {index} is referenced more than once."),
            ));
        }
        declared.push(index);
    }

    let mut input_placeholder_count = 0usize;
    let mut output_placeholder_count = 0usize;
    for arg in &job.argv {
        for index in input_placeholders_in(arg) {
            if index >= input_paths.len() {
                return Err(GuardError::new(
                    "PLACEHOLDER_OUT_OF_BOUNDS",
                    format!(
                        "Placeholder {{{{INPUT_{index}}}}} references a non-existent input ({} file(s) provided).",
                        input_paths.len()
                    ),
                ));
            }
            if !declared.contains(&index) {
                return Err(GuardError::new(
                    "PLACEHOLDER_NOT_DECLARED",
                    format!("Placeholder {{{{INPUT_{index}}}}} is not declared in job.inputIndices."),
                ));
            }
            input_placeholder_count += 1;
        }
        if arg.contains("{{OUTPUT") && !arg.contains(OUTPUT_PLACEHOLDER) {
            return Err(GuardError::new(
                "BAD_OUTPUT_PLACEHOLDER",
                format!("Malformed output placeholder in argument: \"{arg}\"."),
            ));
        }
        output_placeholder_count += arg.matches(OUTPUT_PLACEHOLDER).count();
    }

    if input_placeholder_count == 0 {
        return Err(GuardError::new(
            "NO_INPUT_PLACEHOLDER",
            "Job argv must contain at least one {{INPUT_n}} placeholder.",
        ));
    }
    if output_placeholder_count != 1 {
        return Err(GuardError::new(
            "OUTPUT_PLACEHOLDER_COUNT",
            format!(
                "Job argv must contain exactly one {{OUTPUT}} placeholder (found {output_placeholder_count})."
            ),
        ));
    }

    for arg in &job.argv {
        for token in unknown_placeholders_in(arg) {
            return Err(GuardError::new(
                "UNRESOLVED_PLACEHOLDER",
                format!("Unresolved placeholder {token} in job argv."),
            ));
        }
    }

    if job.output_file_name.trim().is_empty() {
        return Err(GuardError::new(
            "EMPTY_OUTPUT_NAME",
            "outputFileName must not be empty.",
        ));
    }

    Ok(())
}

/// Resolve `output_file_name` inside `output_dir`, rejecting any traversal that
/// escapes the directory.
pub fn resolve_safe_output_path(output_dir: &Path, output_file_name: &str) -> Result<PathBuf, GuardError> {
    let normalized_dir = resolve_absolute(output_dir);

    // Reject absolute output names and any parent-directory segments outright.
    let name_path = Path::new(output_file_name);
    if name_path.is_absolute() {
        return Err(GuardError::new(
            "PATH_TRAVERSAL",
            format!(
                "outputFileName \"{output_file_name}\" must be a relative file name inside \"{}\".",
                normalized_dir.display()
            ),
        ));
    }
    for component in name_path.components() {
        if matches!(component, Component::ParentDir | Component::RootDir | Component::Prefix(_)) {
            return Err(GuardError::new(
                "PATH_TRAVERSAL",
                format!(
                    "outputFileName \"{output_file_name}\" escapes the output directory \"{}\".",
                    normalized_dir.display()
                ),
            ));
        }
    }

    let candidate = normalize_lexically(&normalized_dir.join(name_path));
    let relative = candidate
        .strip_prefix(&normalized_dir)
        .map_err(|_| {
            GuardError::new(
                "PATH_TRAVERSAL",
                format!(
                    "outputFileName \"{output_file_name}\" escapes the output directory \"{}\".",
                    normalized_dir.display()
                ),
            )
        })?
        .to_path_buf();
    if relative.as_os_str().is_empty()
        || relative
            .components()
            .any(|component| matches!(component, Component::ParentDir | Component::RootDir | Component::Prefix(_)))
    {
        return Err(GuardError::new(
            "PATH_TRAVERSAL",
            format!(
                "outputFileName \"{output_file_name}\" escapes the output directory \"{}\".",
                normalized_dir.display()
            ),
        ));
    }
    Ok(candidate)
}

fn pick_non_conflicting_path(desired: &Path) -> Result<PathBuf, GuardError> {
    if !desired.exists() {
        return Ok(desired.to_path_buf());
    }
    let dir = desired.parent().unwrap_or_else(|| Path::new("."));
    let stem = desired.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = desired.extension().map(|e| e.to_string_lossy().into_owned());
    for counter in 1..10_000 {
        let name = match &ext {
            Some(ext) => format!("{stem} ({counter}).{ext}"),
            None => format!("{stem} ({counter})"),
        };
        let candidate = dir.join(name);
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err(GuardError::new(
        "CONFLICT_EXHAUSTED",
        format!("Could not find a free filename for \"{}\".", desired.display()),
    ))
}

fn substitute_placeholders(argv: &[String], input_paths: &[String], output_path: &str) -> Result<Vec<String>, GuardError> {
    let mut resolved = Vec::with_capacity(argv.len());
    for arg in argv {
        let mut out = arg.clone();
        if out.contains("{{INPUT_") {
            let mut rebuilt = String::new();
            let mut cursor = 0;
            while let Some(found_start) = out[cursor..].find("{{INPUT_") {
                let start = cursor + found_start;
                rebuilt.push_str(&out[cursor..start]);
                let rest = &out[start + "{{INPUT_".len()..];
                if let Some(end_rel) = rest.find("}}") {
                    let digits = &rest[..end_rel];
                    if !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()) {
                        let index: usize = digits.parse().map_err(|_| {
                            GuardError::new("PLACEHOLDER_OUT_OF_BOUNDS", "Invalid input placeholder index.")
                        })?;
                        let replacement = input_paths.get(index).ok_or_else(|| {
                            GuardError::new(
                                "PLACEHOLDER_OUT_OF_BOUNDS",
                                format!("Input index {index} is out of bounds."),
                            )
                        })?;
                        rebuilt.push_str(replacement);
                        cursor = start + "{{INPUT_".len() + end_rel + 2;
                        continue;
                    }
                }
                // Not a valid placeholder: keep literal text and continue.
                rebuilt.push_str(&out[start..start + "{{INPUT_".len()]);
                cursor = start + "{{INPUT_".len();
            }
            rebuilt.push_str(&out[cursor..]);
            out = rebuilt;
        }
        out = out.replace(OUTPUT_PLACEHOLDER, output_path);
        resolved.push(out);
    }
    Ok(resolved)
}

/// Validate a `JobSpec` and resolve concrete input/output paths, applying the
/// conflict policy and ensuring no source input file is ever overwritten.
pub async fn validate_and_resolve_job(
    job: &JobSpec,
    input_paths: &[String],
    output_dir: &Path,
    options: &GuardOptions,
) -> Result<GuardedJob, GuardError> {
    validate_job_spec(job, input_paths, options)?;

    let conflict_policy = options.conflict_policy.unwrap_or(ConflictPolicy::Rename);
    let resolved_inputs: Vec<String> = input_paths
        .iter()
        .map(|path| resolve_absolute(Path::new(path)).to_string_lossy().into_owned())
        .collect();
    let resolved_output_dir = resolve_absolute(output_dir);
    tokio::fs::create_dir_all(&resolved_output_dir)
        .await
        .map_err(|error| {
            GuardError::new(
                "OUTPUT_DIR_FAILED",
                format!("Failed to create output directory: {error}"),
            )
        })?;

    let desired_output = resolve_safe_output_path(&resolved_output_dir, &job.output_file_name)?;

    let canonical_inputs: Vec<String> = resolved_inputs
        .iter()
        .map(|path| canonical_for_compare(Path::new(path)))
        .collect();
    if canonical_inputs.contains(&canonical_for_compare(&desired_output)) {
        return Err(GuardError::new(
            "OUTPUT_OVERWRITES_INPUT",
            format!(
                "Refusing to write output \"{}\" because it is one of the input files.",
                desired_output.display()
            ),
        ));
    }

    let mut output_path = desired_output.clone();
    let mut skipped = false;
    let exists = desired_output.exists();

    if exists && conflict_policy == ConflictPolicy::Rename {
        output_path = pick_non_conflicting_path(&desired_output)?;
        if canonical_inputs.contains(&canonical_for_compare(&output_path)) {
            return Err(GuardError::new(
                "OUTPUT_OVERWRITES_INPUT",
                format!(
                    "Resolved output \"{}\" collides with an input file.",
                    output_path.display()
                ),
            ));
        }
    } else if exists && conflict_policy == ConflictPolicy::Skip {
        skipped = true;
    }

    let output_path_text = output_path.to_string_lossy().into_owned();
    let mut resolved_argv = substitute_placeholders(&job.argv, &resolved_inputs, &output_path_text)?;

    if conflict_policy == ConflictPolicy::Overwrite && !skipped {
        resolved_argv.retain(|arg| arg != "-n");
        if !resolved_argv.iter().any(|arg| arg == "-y") {
            resolved_argv.insert(0, "-y".to_string());
        }
    }

    Ok(GuardedJob {
        job: job.clone(),
        input_paths: resolved_inputs,
        output_path: output_path_text,
        resolved_argv,
        skipped,
        conflict_policy,
    })
}

/// Convenience helper for `guarded.output_path` as a `Path`.
pub fn output_path_of(guarded: &GuardedJob) -> PathBuf {
    PathBuf::from(&guarded.output_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(argv: &[&str]) -> JobSpec {
        JobSpec {
            id: "j".into(),
            title: "t".into(),
            input_indices: vec![0],
            output_file_name: "out.mp4".into(),
            output_ext: "mp4".into(),
            argv: argv.iter().map(|s| s.to_string()).collect(),
            risk_level: crate::schema::RiskLevel::Safe,
            explanation: String::new(),
        }
    }

    fn inputs() -> Vec<String> {
        vec!["C:\\media\\in.mp4".to_string()]
    }

    #[test]
    fn rejects_executable_in_argv0() {
        let options = GuardOptions::default();
        let err = validate_job_spec(&job(&["ffmpeg", "-i", "{{INPUT_0}}", "{{OUTPUT}}"]), &inputs(), &options)
            .unwrap_err();
        assert_eq!(err.code, "EXECUTABLE_NOT_ALLOWED");
        let err = validate_job_spec(&job(&["cmd.exe", "/c", "dir"]), &inputs(), &options).unwrap_err();
        assert_eq!(err.code, "EXECUTABLE_NOT_ALLOWED");
        let err = validate_job_spec(&job(&["C:\\tools\\ffmpeg.exe", "-i", "x"]), &inputs(), &options).unwrap_err();
        assert_eq!(err.code, "EXECUTABLE_NOT_ALLOWED");
    }

    #[test]
    fn allows_semicolon_only_inside_filtergraph_values() {
        let options = GuardOptions::default();
        // Legitimate palettegen filtergraph using `;` inside -vf
        let ok = job(&[
            "-i",
            "{{INPUT_0}}",
            "-vf",
            "split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse",
            "{{OUTPUT}}",
        ]);
        assert!(validate_job_spec(&ok, &inputs(), &options).is_ok());

        // `-vf=...` attached form also allowed
        let attached = job(&[
            "-i",
            "{{INPUT_0}}",
            "-vf=split[a][b];[a]palettegen[p];[b][p]paletteuse",
            "{{OUTPUT}}",
        ]);
        assert!(validate_job_spec(&attached, &inputs(), &options).is_ok());

        // `;` in a normal value is rejected
        let bad = job(&["-i", "{{INPUT_0}}", "-metadata", "title=a;whoami", "{{OUTPUT}}"]);
        let err = validate_job_spec(&bad, &inputs(), &options).unwrap_err();
        assert_eq!(err.code, "SHELL_TOKEN");
    }

    #[test]
    fn blocks_shell_chaining_tokens_including_in_filter_values() {
        let options = GuardOptions::default();
        for token in ["&&", "||", "`id`", "$(whoami)"] {
            let bad = job(&[
                "-i",
                "{{INPUT_0}}",
                "-vf",
                &format!("scale=iw/2:ih/2{token}"),
                "{{OUTPUT}}",
            ]);
            let err = validate_job_spec(&bad, &inputs(), &options).unwrap_err();
            assert_eq!(err.code, "SHELL_TOKEN", "token {token} should be rejected");
        }
        for standalone in ["|", ">", ">>", ";", "&"] {
            let bad = job(&["-i", "{{INPUT_0}}", standalone, "{{OUTPUT}}"]);
            let err = validate_job_spec(&bad, &inputs(), &options).unwrap_err();
            assert_eq!(err.code, "SHELL_TOKEN");
        }
    }

    #[test]
    fn blocks_network_and_concat_protocols_unless_allowed() {
        let options = GuardOptions::default();
        let in_job = job(&["-i", "{{INPUT_0}}", "-i", "http://example.com/a.mp4", "{{OUTPUT}}"]);
        let err = validate_job_spec(&in_job, &inputs(), &options).unwrap_err();
        assert_eq!(err.code, "BLOCKED_PROTOCOL");

        let concat = job(&["-i", "concat:{{INPUT_0}}", "{{OUTPUT}}"]);
        let err = validate_job_spec(&concat, &inputs(), &options).unwrap_err();
        assert_eq!(err.code, "BLOCKED_PROTOCOL");

        let allowed = GuardOptions {
            conflict_policy: None,
            allow_network_protocols: true,
        };
        assert!(validate_job_spec(&in_job, &inputs(), &allowed).is_ok());
    }

    #[test]
    fn validates_placeholders_and_input_indices() {
        let options = GuardOptions::default();
        let missing_output = job(&["-i", "{{INPUT_0}}", "-c", "copy"]);
        assert_eq!(
            validate_job_spec(&missing_output, &inputs(), &options).unwrap_err().code,
            "OUTPUT_PLACEHOLDER_COUNT"
        );
        let double_output = job(&["-i", "{{INPUT_0}}", "{{OUTPUT}}", "{{OUTPUT}}"]);
        assert_eq!(
            validate_job_spec(&double_output, &inputs(), &options).unwrap_err().code,
            "OUTPUT_PLACEHOLDER_COUNT"
        );
        let undeclared = job(&["-i", "{{INPUT_1}}", "{{OUTPUT}}"]);
        let err = validate_job_spec(&undeclared, &vec!["a".into(), "b".into()], &options).unwrap_err();
        assert_eq!(err.code, "PLACEHOLDER_NOT_DECLARED");
        let out_of_bounds = job(&["-i", "{{INPUT_5}}", "{{OUTPUT}}"]);
        assert_eq!(
            validate_job_spec(&out_of_bounds, &inputs(), &options).unwrap_err().code,
            "PLACEHOLDER_OUT_OF_BOUNDS"
        );
        let mut bad_index = job(&["-i", "{{INPUT_0}}", "{{OUTPUT}}"]);
        bad_index.input_indices = vec![3];
        assert_eq!(
            validate_job_spec(&bad_index, &inputs(), &options).unwrap_err().code,
            "INPUT_INDEX_OUT_OF_BOUNDS"
        );
        let unresolved = job(&["-i", "{{INPUT_0}}", "-crf", "{{crf}}", "{{OUTPUT}}"]);
        assert_eq!(
            validate_job_spec(&unresolved, &inputs(), &options).unwrap_err().code,
            "UNRESOLVED_PLACEHOLDER"
        );
    }

    #[test]
    fn rejects_output_path_traversal() {
        assert!(resolve_safe_output_path(Path::new("C:\\out"), "../evil.mp4").is_err());
        assert!(resolve_safe_output_path(Path::new("C:\\out"), "sub/../../evil.mp4").is_err());
        assert!(resolve_safe_output_path(Path::new("C:\\out"), "C:\\Windows\\evil.mp4").is_err());
        assert!(resolve_safe_output_path(Path::new("C:\\out"), "ok.mp4").is_ok());
        assert!(resolve_safe_output_path(Path::new("C:\\out"), "sub/ok.mp4").is_ok());
    }

    #[tokio::test]
    async fn resolves_placeholders_and_refuses_to_overwrite_input() {
        let dir = std::env::temp_dir().join(format!("morf-guard-test-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let input_path = dir.join("clip.mp4");
        tokio::fs::write(&input_path, b"data").await.unwrap();

        let options = GuardOptions::default();
        let mut same_name = job(&["-i", "{{INPUT_0}}", "{{OUTPUT}}"]);
        same_name.output_file_name = "clip.mp4".into();
        let err = validate_and_resolve_job(&same_name, &[input_path.to_string_lossy().into()], &dir, &options)
            .await
            .unwrap_err();
        assert_eq!(err.code, "OUTPUT_OVERWRITES_INPUT");

        let ok_job = job(&["-i", "{{INPUT_0}}", "-c", "copy", "{{OUTPUT}}"]);
        let guarded = validate_and_resolve_job(&ok_job, &[input_path.to_string_lossy().into()], &dir, &options)
            .await
            .unwrap();
        assert!(!guarded.skipped);
        assert!(guarded.resolved_argv.contains(&guarded.output_path));
        assert_eq!(guarded.resolved_argv[1], input_path.to_string_lossy());

        // Conflict policy rename produces "out (1).mp4".
        tokio::fs::write(dir.join("out.mp4"), b"existing").await.unwrap();
        let guarded = validate_and_resolve_job(&ok_job, &[input_path.to_string_lossy().into()], &dir, &options)
            .await
            .unwrap();
        assert!(guarded.output_path.ends_with("out (1).mp4"), "{}", guarded.output_path);

        // Conflict policy skip marks skipped.
        let skip_options = GuardOptions {
            conflict_policy: Some(ConflictPolicy::Skip),
            allow_network_protocols: false,
        };
        let skipped = validate_and_resolve_job(&ok_job, &[input_path.to_string_lossy().into()], &dir, &skip_options)
            .await
            .unwrap();
        assert!(skipped.skipped);

        // Overwrite prepends -y and drops -n.
        tokio::fs::write(dir.join("out.mp4"), b"existing").await.unwrap();
        let overwrite_options = GuardOptions {
            conflict_policy: Some(ConflictPolicy::Overwrite),
            allow_network_protocols: false,
        };
        let mut with_n = job(&["-n", "-i", "{{INPUT_0}}", "-c", "copy", "{{OUTPUT}}"]);
        with_n.output_file_name = "out.mp4".into();
        let overwritten = validate_and_resolve_job(&with_n, &[input_path.to_string_lossy().into()], &dir, &overwrite_options)
            .await
            .unwrap();
        assert_eq!(overwritten.resolved_argv[0], "-y");
        assert!(!overwritten.resolved_argv.contains(&"-n".to_string()));

        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
}
