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
//! - refuses to overwrite any input file (or any upstream job output)
//! - rejects filtergraphs paired with stream copy (`-c copy` cannot filter)
//!
//! Chained plans (multi-step jobs such as lossless range deletion) reference
//! upstream job outputs through `{{JOB_<id>_OUTPUT}}` and lossless concat
//! manifests through `{{CONCAT_LIST:<ref1>,<ref2>,...}}` where each `<ref>` is
//! either an upstream job id or `INPUT_<i>`.

use std::collections::{BTreeMap, HashSet};
use std::path::{Component, Path, PathBuf};

use crate::schema::{ConflictPolicy, JobSpec};

pub const OUTPUT_PLACEHOLDER: &str = "{{OUTPUT}}";
pub const JOB_OUTPUT_TOKEN_PREFIX: &str = "JOB_";
pub const JOB_OUTPUT_TOKEN_SUFFIX: &str = "_OUTPUT";
pub const CONCAT_LIST_TOKEN_PREFIX: &str = "CONCAT_LIST:";

/// Error message shown when a chained downstream job is skipped because an
/// upstream step failed.
pub const DEPENDENCY_FAILED_MESSAGE: &str = "前置步骤失败，已跳过后续拼接任务";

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
    /// Temporary FFmpeg concat demuxer manifests materialized for this job.
    /// The runner removes them once the job finishes (success, failure or
    /// cancellation).
    pub manifest_paths: Vec<PathBuf>,
}

/// Clean up temporary concat manifest files (best effort).
pub async fn cleanup_manifests(paths: &[PathBuf]) {
    for path in paths {
        let _ = tokio::fs::remove_file(path).await;
    }
}

/// Synchronous best-effort manifest cleanup for non-async paths.
fn cleanup_manifests_sync(paths: &[PathBuf]) {
    for path in paths {
        let _ = std::fs::remove_file(path);
    }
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
    for token in template_tokens_in(arg) {
        if matches!(classify_placeholder(token), PlaceholderKind::Unknown) {
            found.push(format!("{{{{{token}}}}}"));
        }
    }
    found
}

/// All raw `{{...}}` token bodies found in `arg`, in order of appearance.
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

fn is_valid_job_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn is_input_token(token: &str) -> bool {
    match token.strip_prefix("INPUT_") {
        Some(digits) => !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()),
        None => false,
    }
}

fn input_token_index(token: &str) -> Option<usize> {
    token.strip_prefix("INPUT_").and_then(|digits| {
        if !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()) {
            digits.parse::<usize>().ok()
        } else {
            None
        }
    })
}

/// Parse a `JOB_<id>_OUTPUT` token body into the upstream job id.
fn job_output_token_id(token: &str) -> Option<&str> {
    let rest = token.strip_prefix(JOB_OUTPUT_TOKEN_PREFIX)?;
    let id = rest.strip_suffix(JOB_OUTPUT_TOKEN_SUFFIX)?;
    if rest.len() <= JOB_OUTPUT_TOKEN_SUFFIX.len() || !is_valid_job_id(id) {
        return None;
    }
    Some(id)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PlaceholderKind {
    Output,
    Input(usize),
    JobOutput(String),
    /// `CONCAT_LIST:` refs, each either `INPUT_<i>` (kept verbatim with the
    /// leading `INPUT_` marker) or an upstream job id.
    ConcatList(Vec<String>),
    Unknown,
}

fn classify_placeholder(token: &str) -> PlaceholderKind {
    if token == "OUTPUT" {
        return PlaceholderKind::Output;
    }
    if let Some(index) = input_token_index(token) {
        return PlaceholderKind::Input(index);
    }
    if let Some(id) = job_output_token_id(token) {
        return PlaceholderKind::JobOutput(id.to_string());
    }
    if let Some(rest) = token.strip_prefix(CONCAT_LIST_TOKEN_PREFIX) {
        let refs: Vec<&str> = rest.split(',').map(str::trim).collect();
        if refs.is_empty() || refs.iter().any(|entry| entry.is_empty()) {
            return PlaceholderKind::Unknown;
        }
        let mut normalized = Vec::with_capacity(refs.len());
        for entry in refs {
            if is_input_token(entry) {
                normalized.push(entry.to_string());
            } else if is_valid_job_id(entry) {
                normalized.push(entry.to_string());
            } else {
                return PlaceholderKind::Unknown;
            }
        }
        return PlaceholderKind::ConcatList(normalized);
    }
    PlaceholderKind::Unknown
}

/// Every upstream job id referenced by `{{JOB_<id>_OUTPUT}}` or
/// `{{CONCAT_LIST:...}}` tokens in `argv` (order preserved, duplicates kept).
pub fn job_reference_ids(argv: &[String]) -> Vec<String> {
    let mut refs = Vec::new();
    for arg in argv {
        for token in template_tokens_in(arg) {
            match classify_placeholder(token) {
                PlaceholderKind::JobOutput(id) => refs.push(id),
                PlaceholderKind::ConcatList(entries) => {
                    for entry in entries {
                        if !is_input_token(&entry) {
                            refs.push(entry);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    refs
}

/// Effective upstream dependencies of a job: its explicit `depends_on` list
/// plus any job ids referenced implicitly through `{{JOB_<id>_OUTPUT}}` /
/// `{{CONCAT_LIST:...}}` placeholders, deduplicated in declaration order.
pub fn effective_dependencies(job: &JobSpec) -> Vec<String> {
    let mut deps: Vec<String> = Vec::new();
    for dep in &job.depends_on {
        if !deps.contains(dep) {
            deps.push(dep.clone());
        }
    }
    for dep in job_reference_ids(&job.argv) {
        if !deps.contains(&dep) {
            deps.push(dep);
        }
    }
    deps
}

/// Whether a job consumes upstream job outputs (either direct output
/// placeholders or concat-list references) rather than only original inputs.
pub fn job_uses_upstream_outputs(argv: &[String]) -> bool {
    !job_reference_ids(argv).is_empty()
        || argv.iter().any(|arg| {
            template_tokens_in(arg)
                .iter()
                .any(|token| matches!(classify_placeholder(token), PlaceholderKind::ConcatList(_)))
        })
}

/// Whether `argv` requests stream copy for some or all streams together with a
/// filtergraph. Stream copy cannot be combined with `-vf` / `-af` /
/// `-filter_complex`; lossless concatenation must use the concat demuxer.
fn detect_filter_with_stream_copy(argv: &[String]) -> Option<String> {
    let mut all_copy = false;
    let mut video_copy = false;
    let mut audio_copy = false;
    let mut filter_video: Option<String> = None;
    let mut filter_audio: Option<String> = None;
    let mut filter_complex: Option<String> = None;

    let mut index = 0usize;
    while index < argv.len() {
        let raw = argv[index].as_str();
        let lower = raw.to_ascii_lowercase();
        let (flag, attached): (&str, Option<&str>) = match lower.find('=') {
            Some(pos) => (&lower[..pos], Some(&raw[pos + 1..])),
            None => (lower.as_str(), None),
        };
        let next_value = |idx: usize| -> Option<String> {
            attached
                .map(|value| value.to_string())
                .or_else(|| argv.get(idx + 1).cloned())
        };
        let consumes_next = attached.is_none();

        match flag {
            "-c" | "-codec" => {
                if next_value(index).map(|v| v.eq_ignore_ascii_case("copy")).unwrap_or(false) {
                    all_copy = true;
                }
                if consumes_next {
                    index += 1;
                }
            }
            "-c:v" | "-codec:v" | "-vcodec" => {
                if next_value(index).map(|v| v.eq_ignore_ascii_case("copy")).unwrap_or(false) {
                    video_copy = true;
                }
                if consumes_next {
                    index += 1;
                }
            }
            "-c:a" | "-codec:a" | "-acodec" => {
                if next_value(index).map(|v| v.eq_ignore_ascii_case("copy")).unwrap_or(false) {
                    audio_copy = true;
                }
                if consumes_next {
                    index += 1;
                }
            }
            "-vf" | "-filter:v" | "-filter" => {
                if filter_video.is_none() {
                    filter_video = Some(raw.to_string());
                }
                if consumes_next {
                    index += 1;
                }
            }
            "-af" | "-filter:a" => {
                if filter_audio.is_none() {
                    filter_audio = Some(raw.to_string());
                }
                if consumes_next {
                    index += 1;
                }
            }
            "-filter_complex" | "-lavfi" | "-filter_complex_script" => {
                if filter_complex.is_none() {
                    filter_complex = Some(raw.to_string());
                }
                if consumes_next {
                    index += 1;
                }
            }
            _ => {
                // Handle stream-specifier copies such as "-c:v:0 copy".
                if flag.starts_with("-c:") || flag.starts_with("-codec:") {
                    let value = next_value(index);
                    if value.map(|v| v.eq_ignore_ascii_case("copy")).unwrap_or(false) {
                        if flag.contains(":v") {
                            video_copy = true;
                        } else if flag.contains(":a") {
                            audio_copy = true;
                        }
                    }
                    if consumes_next {
                        index += 1;
                    }
                } else if flag.starts_with("-vf=") || flag.starts_with("-filter:v=") {
                    filter_video = Some(raw.to_string());
                } else if flag.starts_with("-af=") || flag.starts_with("-filter:a=") {
                    filter_audio = Some(raw.to_string());
                }
            }
        }
        index += 1;
    }

    if filter_complex.is_some() && (all_copy || video_copy || audio_copy) {
        return Some(format!(
            "{} cannot be combined with stream copy (-c copy / -c:v copy / -c:a copy). \
Lossless concatenation must use the concat demuxer instead: \"-f concat -safe 0 -i {{{{CONCAT_LIST:...}}}} -c copy\". \
Otherwise remove \"-c copy\" so FFmpeg can re-encode the filtered output.",
            filter_complex.unwrap_or_default()
        ));
    }
    if filter_video.is_some() && (all_copy || video_copy) {
        return Some(format!(
            "{} cannot be combined with stream copy (-c copy / -c:v copy): filtergraphs require \
re-encoding the video stream. Remove \"-c copy\" / \"-c:v copy\" or use the concat demuxer for lossless joins.",
            filter_video.unwrap_or_default()
        ));
    }
    if filter_audio.is_some() && (all_copy || audio_copy) {
        return Some(format!(
            "{} cannot be combined with stream copy (-c copy / -c:a copy): audio filters require \
re-encoding the audio stream. Remove \"-c copy\" / \"-c:a copy\".",
            filter_audio.unwrap_or_default()
        ));
    }
    None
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

/// Rewrite every `{{JOB_<id>_OUTPUT}}` / `{{CONCAT_LIST:...}}` job reference
/// in a single argv argument using `rename`, leaving input placeholders and
/// literal text untouched.
fn rewrite_argv_job_refs(arg: &str, rename: &dyn Fn(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(arg.len());
    let mut cursor = 0;
    while let Some(found_start) = arg[cursor..].find("{{") {
        let start = cursor + found_start;
        out.push_str(&arg[cursor..start]);
        let rest = &arg[start + 2..];
        let Some(end_rel) = rest.find("}}") else {
            out.push_str("{{");
            cursor = start + 2;
            continue;
        };
        let token = &rest[..end_rel];
        let token_end = start + 2 + end_rel + 2;
        match classify_placeholder(token) {
            PlaceholderKind::JobOutput(id) => match rename(&id) {
                Some(next) => out.push_str(&format!("{{{{JOB_{next}_OUTPUT}}}}")),
                None => out.push_str(&arg[start..token_end]),
            },
            PlaceholderKind::ConcatList(entries) => {
                let rewritten: Vec<String> = entries
                    .iter()
                    .map(|entry| {
                        if is_input_token(entry) {
                            entry.clone()
                        } else {
                            rename(entry).unwrap_or_else(|| entry.clone())
                        }
                    })
                    .collect();
                out.push_str(&format!("{{{{CONCAT_LIST:{}}}}}", rewritten.join(",")));
            }
            _ => out.push_str(&arg[start..token_end]),
        }
        cursor = token_end;
    }
    out.push_str(&arg[cursor..]);
    out
}

/// Return a copy of `jobs` whose job ids (and cross-job references in
/// `depends_on`, `{{JOB_<id>_OUTPUT}}` and `{{CONCAT_LIST:...}}`) are prefixed
/// with `prefix`. Used by the host to scope chained-plan dependency ids per
/// enqueue batch so repeated runs never collide with finished/archived jobs.
pub fn scope_plan_job_ids(jobs: &[JobSpec], prefix: &str) -> Vec<JobSpec> {
    let ids: HashSet<&str> = jobs.iter().map(|job| job.id.as_str()).collect();
    let rename = |id: &str| -> Option<String> {
        if ids.contains(id) {
            Some(format!("{prefix}{id}"))
        } else {
            None
        }
    };
    jobs.iter()
        .map(|job| {
            let mut scoped = job.clone();
            scoped.id = format!("{prefix}{}", job.id);
            scoped.depends_on = job
                .depends_on
                .iter()
                .map(|dep| rename(dep).unwrap_or_else(|| dep.clone()))
                .collect();
            scoped.argv = job
                .argv
                .iter()
                .map(|arg| rewrite_argv_job_refs(arg, &rename))
                .collect();
            scoped
        })
        .collect()
}

/// Validate argument structure, placeholders, shell tokens and protocols for a
/// `JobSpec` without touching the filesystem.
///
/// Upstream `{{JOB_<id>_OUTPUT}}` / `{{CONCAT_LIST:...}}` placeholders are
/// structurally accepted here; whether the referenced job ids exist is checked
/// by [`validate_plan_jobs`] or, for materialized runs, by requiring them in
/// the `upstream_outputs` map passed to [`validate_and_resolve_job`].
pub fn validate_job_spec(
    job: &JobSpec,
    input_paths: &[String],
    options: &GuardOptions,
) -> Result<(), GuardError> {
    validate_job_structure(job, input_paths, options, 0)?;
    validate_filter_copy_combination(job)
}

fn validate_filter_copy_combination(job: &JobSpec) -> Result<(), GuardError> {
    if let Some(message) = detect_filter_with_stream_copy(&job.argv) {
        return Err(GuardError::new("FILTER_WITH_STREAM_COPY", message));
    }
    Ok(())
}

/// Validate `inputIndices` bounds/declaration and all input/upstream
/// placeholder references for a single job.
fn validate_input_references(job: &JobSpec, input_paths: &[String]) -> Result<(), GuardError> {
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
    let mut upstream_consumption_count = 0usize;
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
        for token in template_tokens_in(arg) {
            match classify_placeholder(token) {
                PlaceholderKind::ConcatList(entries) => {
                    upstream_consumption_count += 1;
                    for entry in entries {
                        if let Some(index) = input_token_index(&entry) {
                            if index >= input_paths.len() {
                                return Err(GuardError::new(
                                    "PLACEHOLDER_OUT_OF_BOUNDS",
                                    format!(
                                        "Concat reference INPUT_{index} references a non-existent input ({} file(s) provided).",
                                        input_paths.len()
                                    ),
                                ));
                            }
                        }
                    }
                }
                PlaceholderKind::JobOutput(_) => {
                    upstream_consumption_count += 1;
                }
                _ => {}
            }
        }
        if arg.contains("{{OUTPUT") && !arg.contains(OUTPUT_PLACEHOLDER) {
            return Err(GuardError::new(
                "BAD_OUTPUT_PLACEHOLDER",
                format!("Malformed output placeholder in argument: \"{arg}\"."),
            ));
        }
        output_placeholder_count += arg.matches(OUTPUT_PLACEHOLDER).count();
    }

    if job.input_indices.is_empty() && upstream_consumption_count == 0 && !job_uses_upstream_outputs(&job.argv) {
        return Err(GuardError::new(
            "NO_INPUTS",
            "Job must reference at least one input index, or consume upstream job outputs via {{JOB_<id>_OUTPUT}} / {{CONCAT_LIST:...}}.",
        ));
    }
    if input_placeholder_count == 0 && !job_uses_upstream_outputs(&job.argv) {
        return Err(GuardError::new(
            "NO_INPUT_PLACEHOLDER",
            "Job argv must contain at least one {{INPUT_n}}, {{JOB_<id>_OUTPUT}} or {{CONCAT_LIST:...}} placeholder.",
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
    Ok(())
}

/// Validate an entire execution plan (all jobs together) before enqueueing or
/// returning a generated plan:
/// - every job's `inputIndices` and `{{INPUT_i}}` / `INPUT_i` concat refs are
///   strictly within `0..input_paths.len()`
/// - every `dependsOn` entry, `{{JOB_<id>_OUTPUT}}` and `CONCAT_LIST` job ref
///   names an earlier valid job in the plan (unknown ids and cycles rejected)
/// - filtergraphs paired with `-c copy` are rejected
/// - the concat protocol stays blocked
pub fn validate_plan_jobs(
    jobs: &[JobSpec],
    input_paths: &[String],
    options: &GuardOptions,
) -> Result<(), GuardError> {
    if jobs.is_empty() {
        return Err(GuardError::new(
            "EMPTY_PLAN",
            "Execution plan must contain at least one job.",
        ));
    }

    let mut declared_by_pos: BTreeMap<String, usize> = BTreeMap::new();
    for (position, job) in jobs.iter().enumerate() {
        if job.id.trim().is_empty() {
            return Err(GuardError::new(
                "EMPTY_JOB_ID",
                format!("jobs.{position}.id must not be empty."),
            ));
        }
        if !is_valid_job_id(&job.id) {
            return Err(GuardError::new(
                "INVALID_JOB_ID",
                format!(
                    "jobs.{position}.id \"{}\" contains unsupported characters (use letters, digits, '_' or '-').",
                    job.id
                ),
            ));
        }
        if declared_by_pos.insert(job.id.clone(), position).is_some() {
            return Err(GuardError::new(
                "DUPLICATE_JOB_ID",
                format!("Plan contains duplicate job id \"{}\".", job.id),
            ));
        }
    }

    for (position, job) in jobs.iter().enumerate() {
        validate_job_structure(job, input_paths, options, position)?;
        validate_filter_copy_combination(job)?;

        // Every upstream reference must target a job declared earlier in the
        // plan (cycles and forward references are rejected).
        let earlier: HashSet<&str> = jobs[..position].iter().map(|entry| entry.id.as_str()).collect();
        let mut upstream_refs: Vec<String> = Vec::new();
        for token in job.argv.iter().flat_map(|arg| template_tokens_in(arg)) {
            match classify_placeholder(token) {
                PlaceholderKind::JobOutput(id) => upstream_refs.push(id),
                PlaceholderKind::ConcatList(entries) => {
                    for entry in entries {
                        if !is_input_token(&entry) {
                            upstream_refs.push(entry);
                        }
                    }
                }
                _ => {}
            }
        }
        for id in &upstream_refs {
            if !declared_by_pos.contains_key(id) {
                return Err(GuardError::new(
                    "UNKNOWN_JOB_PLACEHOLDER",
                    format!(
                        "jobs.{position} references unknown upstream job id \"{id}\" (via {{{{JOB_{id}_OUTPUT}}}} or {{{{CONCAT_LIST:...}}}})."
                    ),
                ));
            }
            if !earlier.contains(id.as_str()) {
                return Err(GuardError::new(
                    "DEPENDENCY_CYCLE",
                    format!(
                        "jobs.{position} (\"{}\") references upstream job \"{id}\" before it is declared; upstream jobs must appear earlier in the plan.",
                        job.id
                    ),
                ));
            }
        }
        for dep in &job.depends_on {
            if dep == &job.id {
                return Err(GuardError::new(
                    "DEPENDENCY_CYCLE",
                    format!(
                        "jobs.{position}.dependsOn references itself (\"{}\"); dependency cycles are not allowed.",
                        job.id
                    ),
                ));
            }
            if !declared_by_pos.contains_key(dep) {
                return Err(GuardError::new(
                    "UNKNOWN_DEPENDENCY",
                    format!("jobs.{position}.dependsOn references unknown job id \"{dep}\"."),
                ));
            }
            if !earlier.contains(dep.as_str()) {
                return Err(GuardError::new(
                    "DEPENDENCY_CYCLE",
                    format!(
                        "jobs.{position} (\"{}\") depends on \"{dep}\" which is declared later in the plan; dependency cycles or forward references are not allowed.",
                        job.id
                    ),
                ));
            }
        }
    }
    Ok(())
}

/// Structural checks shared by single-job and plan validation (argv[0],
/// shell tokens, protocols, input bounds, placeholder cardinality, output
/// name). Unknown `JOB_*` / `CONCAT_LIST` job ids are *not* resolved here.
fn validate_job_structure(
    job: &JobSpec,
    input_paths: &[String],
    options: &GuardOptions,
    position: usize,
) -> Result<(), GuardError> {
    if job.argv.is_empty() {
        return Err(GuardError::new(
            "EMPTY_ARGV",
            format!("jobs.{position}.argv must be a non-empty array."),
        ));
    }
    let first = &job.argv[0];
    if first.is_empty()
        || !first.starts_with('-')
        || is_shell_like_executable(first)
        || first == "ffmpeg"
        || first == "ffprobe"
    {
        return Err(GuardError::new(
            "EXECUTABLE_NOT_ALLOWED",
            format!(
                "jobs.{position}.argv[0] must be an FFmpeg option (e.g. \"-i\"), not an executable or path: \"{first}\"."
            ),
        ));
    }
    for (index, arg) in job.argv.iter().enumerate() {
        let previous = if index > 0 { Some(job.argv[index - 1].as_str()) } else { None };
        let lower_arg = arg.to_ascii_lowercase();
        let is_filter_value = previous
            .map(|prev| FILTER_VALUE_OPTIONS.contains(&prev.to_ascii_lowercase().as_str()))
            .unwrap_or(false)
            || FILTER_VALUE_OPTIONS
                .iter()
                .any(|option| lower_arg.starts_with(&format!("{option}=")));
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
                    format!("Argument #{index} contains forbidden shell token \"{label}\": \"{arg}\"."),
                ));
            }
        }
        if arg.contains('\r') || arg.contains('\n') {
            return Err(GuardError::new(
                "SHELL_TOKEN",
                format!("Argument #{index} contains a newline control character."),
            ));
        }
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
    validate_input_references(job, input_paths)?;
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

fn escape_concat_manifest_path(path: &str) -> String {
    // FFmpeg's concat demuxer parses `file '<path>'`; a literal single quote is
    // escaped by closing the quote, emitting an escaped quote, and reopening:
    // `'\''`. On Windows the demuxer treats `\` as an escape character, so
    // normalize separators to forward slashes first.
    let normalized = if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.to_string()
    };
    normalized.replace('\'', "'\\''")
}

/// Render the text content of an FFmpeg concat demuxer manifest.
pub fn render_concat_manifest(paths: &[String]) -> String {
    let mut out = String::new();
    for path in paths {
        out.push_str("file '");
        out.push_str(&escape_concat_manifest_path(path));
        out.push_str("'\n");
    }
    out
}

/// Substitute `{{INPUT_n}}`, `{{OUTPUT}}`, `{{JOB_<id>_OUTPUT}}` and
/// `{{CONCAT_LIST:...}}` placeholders. Concat lists are materialized as
/// temporary manifest files written next to the OS temp dir and recorded in
/// `manifest_paths` so the caller can clean them up.
fn substitute_placeholders(
    argv: &[String],
    input_paths: &[String],
    upstream_outputs: &BTreeMap<String, String>,
    output_path: &str,
    manifest_paths: &mut Vec<PathBuf>,
) -> Result<Vec<String>, GuardError> {
    let mut resolved = Vec::with_capacity(argv.len());
    for arg in argv {
        let mut out = String::with_capacity(arg.len());
        let mut cursor = 0;
        while let Some(found_start) = arg[cursor..].find("{{") {
            let start = cursor + found_start;
            out.push_str(&arg[cursor..start]);
            let rest = &arg[start + 2..];
            let Some(end_rel) = rest.find("}}") else {
                out.push_str("{{");
                cursor = start + 2;
                continue;
            };
            let token = &rest[..end_rel];
            let token_end = start + 2 + end_rel + 2;
            match classify_placeholder(token) {
                PlaceholderKind::Output => {
                    out.push_str(output_path);
                }
                PlaceholderKind::Input(index) => {
                    let replacement = input_paths.get(index).ok_or_else(|| {
                        GuardError::new(
                            "PLACEHOLDER_OUT_OF_BOUNDS",
                            format!("Input index {index} is out of bounds."),
                        )
                    })?;
                    out.push_str(replacement);
                }
                PlaceholderKind::JobOutput(id) => {
                    let replacement = upstream_outputs.get(&id).ok_or_else(|| {
                        GuardError::new(
                            "UNRESOLVED_PLACEHOLDER",
                            format!(
                                "Upstream output {{{{JOB_{id}_OUTPUT}}}} is not available yet (dependency did not produce an output)."
                            ),
                        )
                    })?;
                    out.push_str(replacement);
                }
                PlaceholderKind::ConcatList(entries) => {
                    let mut files: Vec<String> = Vec::with_capacity(entries.len());
                    for entry in entries {
                        if let Some(index) = input_token_index(&entry) {
                            let path = input_paths.get(index).ok_or_else(|| {
                                GuardError::new(
                                    "PLACEHOLDER_OUT_OF_BOUNDS",
                                    format!("Concat reference INPUT_{index} is out of bounds."),
                                )
                            })?;
                            files.push(path.clone());
                        } else {
                            let path = upstream_outputs.get(&entry).ok_or_else(|| {
                                GuardError::new(
                                    "UNRESOLVED_PLACEHOLDER",
                                    format!(
                                        "Concat reference \"{entry}\" is not available yet (dependency did not produce an output)."
                                    ),
                                )
                            })?;
                            files.push(path.clone());
                        }
                    }
                    let manifest_path = materialize_concat_manifest(&files)?;
                    manifest_paths.push(manifest_path.clone());
                    out.push_str(&manifest_path.to_string_lossy());
                }
                PlaceholderKind::Unknown => {
                    // Keep unknown tokens verbatim; validate_job_spec has
                    // already rejected them for real jobs.
                    out.push_str(&arg[start..token_end]);
                }
            }
            cursor = token_end;
        }
        out.push_str(&arg[cursor..]);
        resolved.push(out);
    }
    Ok(resolved)
}

fn materialize_concat_manifest(files: &[String]) -> Result<PathBuf, GuardError> {
    let dir = std::env::temp_dir().join("morf-concat");
    std::fs::create_dir_all(&dir).map_err(|error| {
        GuardError::new(
            "MANIFEST_WRITE_FAILED",
            format!("Failed to create concat manifest directory: {error}"),
        )
    })?;
    let file_name = format!("concat-{}.txt", uuid::Uuid::new_v4());
    let path = dir.join(file_name);
    let content = render_concat_manifest(files);
    std::fs::write(&path, content).map_err(|error| {
        GuardError::new(
            "MANIFEST_WRITE_FAILED",
            format!("Failed to write concat manifest: {error}"),
        )
    })?;
    Ok(resolve_absolute(&path))
}

/// Validate a `JobSpec` and resolve concrete input/output paths, applying the
/// conflict policy and ensuring no source input file is ever overwritten.
pub async fn validate_and_resolve_job(
    job: &JobSpec,
    input_paths: &[String],
    output_dir: &Path,
    options: &GuardOptions,
) -> Result<GuardedJob, GuardError> {
    validate_and_resolve_job_with_upstreams(job, input_paths, output_dir, options, &BTreeMap::new()).await
}

/// Like [`validate_and_resolve_job`] but resolves chained placeholders
/// (`{{JOB_<id>_OUTPUT}}`, `{{CONCAT_LIST:...}}`) against the already-finished
/// upstream job outputs. Used by the runner for multi-step plans.
pub async fn validate_and_resolve_job_with_upstreams(
    job: &JobSpec,
    input_paths: &[String],
    output_dir: &Path,
    options: &GuardOptions,
    upstream_outputs: &BTreeMap<String, String>,
) -> Result<GuardedJob, GuardError> {
    validate_job_spec(job, input_paths, options)?;
    // Upstream references must be resolvable at runtime.
    for id in job_reference_ids(&job.argv) {
        if !upstream_outputs.contains_key(&id) {
            return Err(GuardError::new(
                "UNRESOLVED_PLACEHOLDER",
                format!(
                    "Upstream job \"{id}\" has no resolved output path yet; chained jobs can only run after their dependencies succeeded."
                ),
            ));
        }
    }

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
    let canonical_upstream: Vec<String> = upstream_outputs
        .values()
        .map(|path| canonical_for_compare(Path::new(path)))
        .collect();
    let overwrites = |candidate: &Path| -> bool {
        let canonical = canonical_for_compare(candidate);
        canonical_inputs.contains(&canonical) || canonical_upstream.contains(&canonical)
    };
    if overwrites(&desired_output) {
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
        if overwrites(&output_path) {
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
    let mut manifest_paths: Vec<PathBuf> = Vec::new();
    let mut resolved_argv = if skipped {
        // Output already exists and policy is Skip: no FFmpeg will run, so do
        // not materialize concat manifests; substitute without upstreams and
        // fall back to the raw argv when chained placeholders are present.
        match substitute_placeholders(
            &job.argv,
            &resolved_inputs,
            &BTreeMap::new(),
            &output_path_text,
            &mut manifest_paths,
        ) {
            Ok(argv) => argv,
            Err(_) => {
                cleanup_manifests_sync(&manifest_paths);
                manifest_paths.clear();
                job.argv.clone()
            }
        }
    } else {
        substitute_placeholders(
            &job.argv,
            &resolved_inputs,
            upstream_outputs,
            &output_path_text,
            &mut manifest_paths,
        )?
    };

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
        manifest_paths,
    })
}

/// Convenience helper for `guarded.output_path` as a `Path`.
pub fn output_path_of(guarded: &GuardedJob) -> PathBuf {
    PathBuf::from(&guarded.output_path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::RiskLevel;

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
            depends_on: Vec::new(),
            intermediate: false,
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

    /* ---------------------------------------------------------------------- */
    /* Chained plan placeholders & validation                                 */
    /* ---------------------------------------------------------------------- */

    fn remove_range_chain_plan() -> Vec<JobSpec> {
        let mut seg0 = JobSpec::standalone(
            "seg_0",
            "截取第一段",
            vec![0],
            "DSOD-041_part1.mp4",
            "mp4",
            args(&[
                "-ss", "00:00:00", "-i", "{{INPUT_0}}", "-to", "01:09:00", "-c", "copy",
                "-avoid_negative_ts", "make_zero", "{{OUTPUT}}",
            ]),
            RiskLevel::Safe,
            "保留开头片段（无损流拷贝）",
        );
        seg0.intermediate = true;

        let mut seg1 = JobSpec::standalone(
            "seg_1",
            "截取第二段",
            vec![0],
            "DSOD-041_part2.mp4",
            "mp4",
            args(&[
                "-ss", "01:23:39", "-i", "{{INPUT_0}}", "-c", "copy",
                "-avoid_negative_ts", "make_zero", "{{OUTPUT}}",
            ]),
            RiskLevel::Safe,
            "保留片尾片段（无损流拷贝）",
        );
        seg1.intermediate = true;

        let concat = JobSpec {
            id: "concat".into(),
            title: "无损拼接保留片段".into(),
            input_indices: vec![],
            output_file_name: "DSOD-041_edited.mp4".into(),
            output_ext: "mp4".into(),
            argv: args(&[
                "-f", "concat", "-safe", "0", "-i", "{{CONCAT_LIST:seg_0,seg_1}}",
                "-c", "copy", "-movflags", "+faststart", "{{OUTPUT}}",
            ]),
            risk_level: RiskLevel::Safe,
            explanation: "用 concat 分离器无损拼接两个片段".into(),
            depends_on: vec!["seg_0".into(), "seg_1".into()],
            intermediate: false,
        };
        vec![seg0, seg1, concat]
    }

    #[test]
    fn chained_three_job_remove_range_plan_validates() {
        let options = GuardOptions::default();
        let inputs = vec!["C:\\media\\DSOD-041.mp4".to_string()];
        let jobs = remove_range_chain_plan();
        assert!(validate_plan_jobs(&jobs, &inputs, &options).is_ok());
        // Intermediate outputs containing "part" are never flagged as inputs.
        assert!(jobs[0].intermediate && jobs[1].intermediate && !jobs[2].intermediate);
        assert!(jobs[2].input_indices.is_empty());
    }

    #[test]
    fn plan_rejects_out_of_bounds_input_indices() {
        let options = GuardOptions::default();
        let inputs = vec!["C:\\media\\a.mp4".to_string()];
        let mut jobs = remove_range_chain_plan();
        jobs[0].input_indices = vec![1];
        jobs[0].argv = args(&[
            "-ss", "00:00:00", "-i", "{{INPUT_1}}", "-t", "00:01:00", "-c", "copy", "{{OUTPUT}}",
        ]);
        let err = validate_plan_jobs(&jobs, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "INPUT_INDEX_OUT_OF_BOUNDS");
    }

    #[test]
    fn plan_rejects_unknown_dependency_and_concat_ref() {
        let options = GuardOptions::default();
        let inputs = vec!["C:\\media\\a.mp4".to_string()];
        let mut jobs = remove_range_chain_plan();
        jobs[2].depends_on.push("ghost".into());
        let err = validate_plan_jobs(&jobs, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "UNKNOWN_DEPENDENCY");

        let mut jobs = remove_range_chain_plan();
        jobs[2].argv = args(&[
            "-f", "concat", "-safe", "0", "-i", "{{CONCAT_LIST:seg_0,ghost}}", "-c", "copy", "{{OUTPUT}}",
        ]);
        let err = validate_plan_jobs(&jobs, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "UNKNOWN_JOB_PLACEHOLDER");

        let mut jobs = remove_range_chain_plan();
        jobs[2].argv = args(&[
            "-i", "{{JOB_nope_OUTPUT}}", "-c", "copy", "{{OUTPUT}}",
        ]);
        let err = validate_plan_jobs(&jobs, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "UNKNOWN_JOB_PLACEHOLDER");
    }

    #[test]
    fn plan_rejects_dependency_cycles_and_forward_references() {
        let options = GuardOptions::default();
        let inputs = vec!["C:\\media\\a.mp4".to_string()];
        let mut jobs = remove_range_chain_plan();
        jobs[2].depends_on = vec!["concat".into()];
        let err = validate_plan_jobs(&jobs, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "DEPENDENCY_CYCLE");

        // Forward reference: seg_0 depends on a job declared later.
        let mut jobs = remove_range_chain_plan();
        jobs[0].depends_on = vec!["concat".into()];
        let err = validate_plan_jobs(&jobs, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "DEPENDENCY_CYCLE");
    }

    #[test]
    fn rejects_filtergraphs_paired_with_stream_copy() {
        let options = GuardOptions::default();
        let inputs = vec!["C:\\media\\a.mp4".to_string(), "C:\\media\\b.mp4".to_string()];

        let vf_copy = job(&[
            "-i", "{{INPUT_0}}", "-vf", "scale=1280:-2", "-c", "copy", "{{OUTPUT}}",
        ]);
        let err = validate_job_spec(&vf_copy, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "FILTER_WITH_STREAM_COPY");

        let complex_copy = job(&[
            "-i", "{{INPUT_0}}",
            "-i", "INPUT_1",
            "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
            "-map", "[v]",
            "-c", "copy",
            "{{OUTPUT}}",
        ]);
        let err = validate_job_spec(&complex_copy, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "FILTER_WITH_STREAM_COPY");

        let audio_copy = job(&[
            "-i", "{{INPUT_0}}", "-af", "atempo=1.5", "-c:a", "copy", "{{OUTPUT}}",
        ]);
        let err = validate_job_spec(&audio_copy, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "FILTER_WITH_STREAM_COPY");

        // -af with -c:v copy (audio re-encoded, video copied) is valid.
        let af_video_copy = job(&[
            "-i", "{{INPUT_0}}", "-af", "atempo=1.5", "-c:v", "copy", "{{OUTPUT}}",
        ]);
        assert!(validate_job_spec(&af_video_copy, &inputs, &options).is_ok());

        // Filter + re-encode is fine.
        let reencode = job(&[
            "-i", "{{INPUT_0}}", "-vf", "scale=1280:-2", "-c:v", "libx264", "{{OUTPUT}}",
        ]);
        assert!(validate_job_spec(&reencode, &inputs, &options).is_ok());

        // Stream copy without filters is fine.
        let plain_copy = job(&["-i", "{{INPUT_0}}", "-c", "copy", "{{OUTPUT}}"]);
        assert!(validate_job_spec(&plain_copy, &inputs, &options).is_ok());
    }

    #[test]
    fn empty_input_indices_allowed_only_with_upstream_placeholders() {
        let options = GuardOptions::default();
        let inputs = vec!["C:\\media\\a.mp4".to_string()];

        let mut concat = job(&[
            "-f", "concat", "-safe", "0", "-i", "{{CONCAT_LIST:INPUT_0,INPUT_1}}", "-c", "copy", "{{OUTPUT}}",
        ]);
        concat.input_indices = vec![];
        // INPUT_1 out of bounds is still reported.
        let err = validate_job_spec(&concat, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "PLACEHOLDER_OUT_OF_BOUNDS");

        // Valid concat list over available inputs.
        let two_inputs = vec!["C:\\media\\a.mp4".to_string(), "C:\\media\\b.mp4".to_string()];
        let mut ok_concat = job(&[
            "-f", "concat", "-safe", "0", "-i", "{{CONCAT_LIST:INPUT_0,INPUT_1}}", "-c", "copy", "{{OUTPUT}}",
        ]);
        ok_concat.input_indices = vec![];
        assert!(validate_job_spec(&ok_concat, &two_inputs, &options).is_ok());

        // Job output placeholder with empty inputIndices.
        let mut upstream_only = job(&["-i", "{{JOB_seg_0_OUTPUT}}", "-c", "copy", "{{OUTPUT}}"]);
        upstream_only.input_indices = vec![];
        assert!(validate_job_spec(&upstream_only, &inputs, &options).is_ok());

        // Empty inputIndices WITHOUT any upstream placeholder still rejected.
        let mut no_inputs = job(&["-c", "copy", "{{OUTPUT}}"]);
        no_inputs.input_indices = vec![];
        let err = validate_job_spec(&no_inputs, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "NO_INPUTS");
        assert!(err.message.contains("JOB_") || err.message.contains("CONCAT_LIST"));
    }

    #[test]
    fn concat_manifest_escapes_quotes_and_normalizes_windows_slashes() {
        let content = render_concat_manifest(&[
            "C:\\media\\it's a clip.mp4".to_string(),
            "D:\\media\\plain.mp4".to_string(),
        ]);
        let lines: Vec<&str> = content.lines().collect();
        assert_eq!(lines.len(), 2);
        if cfg!(windows) {
            assert_eq!(lines[0], "file 'C:/media/it'\\''s a clip.mp4'");
            assert_eq!(lines[1], "file 'D:/media/plain.mp4'");
        } else {
            assert_eq!(lines[0], "file 'C:\\media\\it'\\''s a clip.mp4'");
            assert_eq!(lines[1], "file 'D:\\media\\plain.mp4'");
        }
    }

    #[tokio::test]
    async fn resolves_chained_placeholders_and_writes_temp_manifest() {
        let dir = std::env::temp_dir().join(format!("morf-guard-chain-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let input = dir.join("source.mp4");
        tokio::fs::write(&input, b"data").await.unwrap();
        let input_paths = vec![input.to_string_lossy().into_owned()];
        let options = GuardOptions::default();
        let mut upstream = BTreeMap::new();
        upstream.insert("seg_0".to_string(), dir.join("part1.mp4").to_string_lossy().into_owned());
        upstream.insert("seg_1".to_string(), dir.join("part2.mp4").to_string_lossy().into_owned());

        let mut concat = JobSpec::standalone(
            "concat",
            "拼接",
            vec![],
            "edited.mp4",
            "mp4",
            args(&[
                "-f", "concat", "-safe", "0", "-i", "{{CONCAT_LIST:seg_0,seg_1}}",
                "-c", "copy", "{{OUTPUT}}",
            ]),
            RiskLevel::Safe,
            "",
        );
        concat.intermediate = false;

        let guarded = validate_and_resolve_job_with_upstreams(&concat, &input_paths, &dir, &options, &upstream)
            .await
            .unwrap();
        assert_eq!(guarded.manifest_paths.len(), 1);
        let manifest = &guarded.manifest_paths[0];
        let text = tokio::fs::read_to_string(manifest).await.unwrap();
        assert!(text.contains("part1.mp4"));
        assert!(text.contains("part2.mp4"));
        assert!(guarded.resolved_argv.iter().any(|arg| arg == &manifest.to_string_lossy().to_string()));
        assert!(!guarded.resolved_argv.iter().any(|arg| arg.contains("{{CONCAT_LIST")));

        // Direct JOB output placeholder resolves too.
        let mut follow_up = JobSpec::standalone(
            "encode",
            "转码",
            vec![],
            "final.mp4",
            "mp4",
            args(&["-i", "{{JOB_seg_0_OUTPUT}}", "-c", "copy", "{{OUTPUT}}"]),
            RiskLevel::Safe,
            "",
        );
        follow_up.intermediate = false;
        let guarded2 = validate_and_resolve_job_with_upstreams(&follow_up, &input_paths, &dir, &options, &upstream)
            .await
            .unwrap();
        assert!(guarded2.resolved_argv.contains(&upstream["seg_0"]));

        // Missing upstream entry is rejected.
        let err = validate_and_resolve_job_with_upstreams(&follow_up, &input_paths, &dir, &options, &BTreeMap::new())
            .await
            .unwrap_err();
        assert_eq!(err.code, "UNRESOLVED_PLACEHOLDER");

        // Refuses to overwrite an upstream output path.
        let mut clobber = follow_up.clone();
        clobber.output_file_name = "part1.mp4".into();
        let err = validate_and_resolve_job_with_upstreams(&clobber, &input_paths, &dir, &options, &upstream)
            .await
            .unwrap_err();
        assert_eq!(err.code, "OUTPUT_OVERWRITES_INPUT");

        cleanup_manifests(&guarded.manifest_paths).await;
        assert!(!manifest.exists());
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn scope_plan_job_ids_rewrites_ids_and_references() {
        let inputs = vec!["C:\\media\\a.mp4".to_string()];
        let jobs = remove_range_chain_plan();
        let scoped = scope_plan_job_ids(&jobs, "plan1-");
        assert_eq!(scoped[0].id, "plan1-seg_0");
        assert_eq!(scoped[1].id, "plan1-seg_1");
        assert_eq!(scoped[2].id, "plan1-concat");
        assert_eq!(
            scoped[2].depends_on,
            vec!["plan1-seg_0".to_string(), "plan1-seg_1".to_string()]
        );
        assert!(scoped[2]
            .argv
            .iter()
            .any(|arg| arg == "{{CONCAT_LIST:plan1-seg_0,plan1-seg_1}}"));
        assert!(validate_plan_jobs(&scoped, &inputs, &GuardOptions::default()).is_ok());

        // Direct JOB output placeholders are rewritten too; INPUT refs untouched.
        let follow_up = vec![
            JobSpec::standalone(
                "seg_0",
                "截取",
                vec![0],
                "part1.mp4",
                "mp4",
                args(&["-i", "{{INPUT_0}}", "-c", "copy", "{{OUTPUT}}"]),
                RiskLevel::Safe,
                "",
            ),
            JobSpec::standalone(
                "seg_1",
                "截取2",
                vec![0],
                "part2.mp4",
                "mp4",
                args(&["-i", "{{INPUT_0}}", "-c", "copy", "{{OUTPUT}}"]),
                RiskLevel::Safe,
                "",
            ),
            JobSpec {
                id: "encode".into(),
                title: "t".into(),
                input_indices: vec![0],
                output_file_name: "out.mp4".into(),
                output_ext: "mp4".into(),
                argv: args(&[
                    "-i", "{{JOB_seg_0_OUTPUT}}", "-i", "{{INPUT_0}}",
                    "-f", "concat", "-safe", "0", "-i", "{{CONCAT_LIST:INPUT_0,seg_1}}", "-c", "copy", "{{OUTPUT}}",
                ]),
                risk_level: RiskLevel::Safe,
                explanation: String::new(),
                depends_on: vec!["seg_0".into(), "seg_1".into()],
                intermediate: false,
            },
        ];
        let scoped = scope_plan_job_ids(&follow_up, "p9-");
        assert_eq!(scoped[2].id, "p9-encode");
        assert!(scoped[2].argv.contains(&"{{JOB_p9-seg_0_OUTPUT}}".to_string()));
        assert!(scoped[2].argv.contains(&"{{INPUT_0}}".to_string()));
        assert!(scoped[2].argv.contains(&"{{CONCAT_LIST:INPUT_0,p9-seg_1}}".to_string()));
        assert_eq!(scoped[2].depends_on, vec!["p9-seg_0".to_string(), "p9-seg_1".to_string()]);
    }

    #[test]
    fn plan_rejects_duplicate_job_ids_and_invalid_characters() {
        let options = GuardOptions::default();
        let inputs = vec!["C:\\media\\a.mp4".to_string()];
        let mut jobs = remove_range_chain_plan();
        jobs[1].id = "seg_0".into();
        let err = validate_plan_jobs(&jobs, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "DUPLICATE_JOB_ID");

        let mut jobs = remove_range_chain_plan();
        jobs[0].id = "seg 0/bad".into();
        let err = validate_plan_jobs(&jobs, &inputs, &options).unwrap_err();
        assert_eq!(err.code, "INVALID_JOB_ID");
    }
}
