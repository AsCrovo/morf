//! Safe atomic original-file replacement for verified single-source outputs.
//!
//! Flow for an eligible job (`replaceOriginal == true`, final non-intermediate
//! job operating on exactly one distinct original source file):
//! 1. FFmpeg writes to a staging file in the **same directory** as the
//!    original so the later rename/swap stays on one volume.
//! 2. Exit code 0 + ffprobe-based verification must pass.
//! 3. Only then: rename original → hidden backup in the same directory, move
//!    staging → final target, delete backup.
//!
//! Any failure, cancellation or verification failure removes the staging file
//! and leaves the original untouched. If the final move fails, the backup is
//! rolled back to the original path before failing with a clear error.

use std::path::{Path, PathBuf};

/// Backup/staging directory for the original file (same volume as source).
fn original_dir(original_path: &Path) -> PathBuf {
    original_path
        .parent()
        .map(|parent| parent.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."))
}

fn hidden_sibling(original_path: &Path, label: &str, suffix: &str) -> PathBuf {
    let dir = original_dir(original_path);
    let stem = original_path
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "output".to_string());
    let token = uuid::Uuid::new_v4().simple().to_string();
    dir.join(format!(".{stem}.morf-{label}-{token}{suffix}"))
}

fn target_extension(job_planned_ext: &str, original_path: &Path) -> String {
    let planned = job_planned_ext.trim().trim_start_matches('.');
    if !planned.is_empty() {
        return planned.to_string();
    }
    original_path
        .extension()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Staging file path in the original's directory, e.g.
/// `.<origStem>.morf-staging-<uuid>.<targetExt>`.
pub fn staging_path_for(original_path: &Path, planned_ext: &str) -> PathBuf {
    let target_ext = target_extension(planned_ext, original_path);
    let ext_suffix = if target_ext.is_empty() {
        String::new()
    } else {
        format!(".{target_ext}")
    };
    hidden_sibling(original_path, "staging", &ext_suffix)
}

/// Backup path in the original's directory, preserving the original extension.
pub fn backup_path_for(original_path: &Path) -> PathBuf {
    let orig_ext = original_path
        .extension()
        .map(|value| value.to_string_lossy().into_owned())
        .filter(|value| !value.is_empty())
        .map(|ext| format!(".{ext}"))
        .unwrap_or_default();
    hidden_sibling(original_path, "backup", &orig_ext)
}

/// Final destination once replacement succeeds:
/// - same extension (case-insensitive) → exact `original_path`
/// - different extension → `<origDir>/<origStem>.<targetExt>`
pub fn resolve_final_target(original_path: &Path, planned_ext: &str) -> PathBuf {
    let target_ext = target_extension(planned_ext, original_path);
    let orig_ext = original_path
        .extension()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    if target_ext.is_empty() || target_ext.eq_ignore_ascii_case(&orig_ext) {
        return original_path.to_path_buf();
    }
    let stem = original_path
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "output".to_string());
    original_dir(original_path).join(format!("{stem}.{target_ext}"))
}

/// Outcome of a successful swap: the final path that now holds the verified
/// output, plus an optional note when an existing different-extension target
/// had to be disambiguated to avoid data loss.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SwapOutcome {
    pub final_path: PathBuf,
    pub note: Option<String>,
}

/// Back up `original_path`, then move the verified `staging_path` into
/// `final_target`. On any failure the backup is restored and the staging file
/// is removed; the original is left untouched.
pub fn commit_replace(
    original_path: &Path,
    staging_path: &Path,
    final_target: &Path,
) -> Result<SwapOutcome, String> {
    let backup_path = backup_path_for(original_path);

    // 1. Move the original aside to a hidden sibling backup.
    std::fs::rename(original_path, &backup_path).map_err(|error| {
        let _ = std::fs::remove_file(staging_path);
        format!(
            "无法备份原文件 \"{}\": {error}。原文件保持不变。",
            original_path.display()
        )
    })?;

    // 1b. A different-extension target may already exist (e.g. replacing
    // `clip.mkv` with `clip.mp4` while a `clip.mp4` is already there). Preserve
    // it under a disambiguated name instead of silently overwriting user data.
    let mut final_destination = final_target.to_path_buf();
    let mut note: Option<String> = None;
    let target_is_original = crate::guard::canonical_for_compare(final_target)
        == crate::guard::canonical_for_compare(original_path);
    if !target_is_original && final_destination.exists() {
        let dir = final_destination
            .parent()
            .map(|parent| parent.to_path_buf())
            .unwrap_or_else(|| PathBuf::from("."));
        let stem = final_destination
            .file_stem()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_else(|| "output".to_string());
        let ext = final_destination
            .extension()
            .map(|value| value.to_string_lossy().into_owned());
        let mut chosen: Option<PathBuf> = None;
        for counter in 1..10_000u32 {
            let candidate_name = match &ext {
                Some(ext) => format!("{stem}_{counter}.{ext}"),
                None => format!("{stem}_{counter}"),
            };
            let candidate = dir.join(candidate_name);
            if !candidate.exists() {
                chosen = Some(candidate);
                break;
            }
        }
        match chosen {
            Some(candidate) => {
                note = Some(format!(
                    "目标文件 \"{}\" 已存在，新的替换结果已另存为 \"{}\"（原文件未丢失）。",
                    final_destination.display(),
                    candidate.display()
                ));
                final_destination = candidate;
            }
            None => {
                // Roll back the backup and fail cleanly.
                let _ = std::fs::rename(&backup_path, original_path);
                let _ = std::fs::remove_file(staging_path);
                return Err(format!(
                    "无法为替换结果找到可用的目标文件名（\"{}\"）。已回滚原文件。",
                    final_target.display()
                ));
            }
        }
    }

    // 2. Move the verified staging output into place.
    if let Err(error) = std::fs::rename(staging_path, &final_destination) {
        // Rollback: restore original from backup and drop the staging file.
        let restored = std::fs::rename(&backup_path, original_path);
        let _ = std::fs::remove_file(staging_path);
        return Err(match restored {
            Ok(()) => format!(
                "替换原文件失败（{}），已回滚恢复原文件。",
                error
            ),
            Err(rollback_error) => format!(
                "替换原文件失败（{}），且回滚失败（{}）；原文件备份保留在 \"{}\"。",
                error,
                rollback_error,
                backup_path.display()
            ),
        });
    }

    // 3. Remove the temporary backup now that the verified output is in place.
    let _ = std::fs::remove_file(&backup_path);

    Ok(SwapOutcome {
        final_path: final_destination,
        note,
    })
}

/// Remove a staging file if present (best effort).
pub fn cleanup_staging(staging_path: &Path) {
    if staging_path.exists() {
        let _ = std::fs::remove_file(staging_path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("morf-atomic-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn staging_and_backup_are_hidden_siblings_with_expected_extensions() {
        let dir = temp_dir("paths");
        let orig = dir.join("clip.mkv");
        let staging = staging_path_for(&orig, "mp4");
        assert_eq!(staging.parent(), Some(dir.as_path()));
        let name = staging.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with(".clip.morf-staging-"), "{name}");
        assert!(name.ends_with(".mp4"), "{name}");

        let backup = backup_path_for(&orig);
        let backup_name = backup.file_name().unwrap().to_string_lossy().into_owned();
        assert!(backup_name.starts_with(".clip.morf-backup-"), "{backup_name}");
        assert!(backup_name.ends_with(".mkv"), "{backup_name}");
        assert_eq!(backup.parent(), Some(dir.as_path()));

        // Resolution of the final target.
        assert_eq!(resolve_final_target(&orig, "mkv"), orig);
        assert_eq!(resolve_final_target(&orig, "MKV"), orig);
        assert_eq!(resolve_final_target(&orig, "mp4"), dir.join("clip.mp4"));
        assert_eq!(resolve_final_target(&orig, ".mp4"), dir.join("clip.mp4"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn same_extension_replace_swaps_original_and_removes_backup() {
        let dir = temp_dir("same-ext");
        let orig = dir.join("clip.mp4");
        std::fs::write(&orig, b"original-bytes").unwrap();
        let staging = staging_path_for(&orig, "mp4");
        std::fs::write(&staging, b"verified-output").unwrap();

        let outcome = commit_replace(&orig, &staging, &resolve_final_target(&orig, "mp4")).unwrap();
        assert_eq!(outcome.final_path, orig);
        assert!(outcome.note.is_none());
        assert_eq!(std::fs::read(&orig).unwrap(), b"verified-output");
        assert!(!staging.exists());
        // No hidden backup left behind.
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains("morf-backup") || name.contains("morf-staging"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cross_extension_replace_moves_verified_output_next_to_original() {
        let dir = temp_dir("cross-ext");
        let orig = dir.join("clip.mkv");
        std::fs::write(&orig, b"original-mkv").unwrap();
        let staging = staging_path_for(&orig, "mp4");
        std::fs::write(&staging, b"verified-mp4").unwrap();
        let target = resolve_final_target(&orig, "mp4");
        let outcome = commit_replace(&orig, &staging, &target).unwrap();
        assert_eq!(outcome.final_path, dir.join("clip.mp4"));
        assert_eq!(std::fs::read(dir.join("clip.mp4")).unwrap(), b"verified-mp4");
        // The old container is replaced (its backup is deleted after success).
        assert!(!orig.exists(), "original .mkv should be replaced by .mp4");
        assert!(!staging.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cross_extension_existing_target_is_preserved_with_disambiguated_name() {
        let dir = temp_dir("cross-ext-existing");
        let orig = dir.join("clip.mkv");
        std::fs::write(&orig, b"original-mkv").unwrap();
        let existing_target = dir.join("clip.mp4");
        std::fs::write(&existing_target, b"pre-existing-mp4").unwrap();
        let staging = staging_path_for(&orig, "mp4");
        std::fs::write(&staging, b"verified-new-mp4").unwrap();

        let outcome = commit_replace(&orig, &staging, &resolve_final_target(&orig, "mp4")).unwrap();
        assert_eq!(outcome.final_path, dir.join("clip_1.mp4"));
        assert!(outcome.note.is_some());
        assert_eq!(std::fs::read(&existing_target).unwrap(), b"pre-existing-mp4");
        assert_eq!(std::fs::read(dir.join("clip_1.mp4")).unwrap(), b"verified-new-mp4");
        assert!(!orig.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_staging_fails_and_restores_original() {
        let dir = temp_dir("rollback");
        let orig = dir.join("clip.mp4");
        std::fs::write(&orig, b"original-bytes").unwrap();
        let staging = staging_path_for(&orig, "mp4");
        // Deliberately do NOT create the staging file → rename fails.
        let err = commit_replace(&orig, &staging, &resolve_final_target(&orig, "mp4")).unwrap_err();
        assert!(err.contains("回滚"), "{err}");
        // Original restored intact.
        assert_eq!(std::fs::read(&orig).unwrap(), b"original-bytes");
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains("morf-backup") || name.contains("morf-staging"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
