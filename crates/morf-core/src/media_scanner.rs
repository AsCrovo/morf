//! Recursive media directory scanner with a depth cap and deduplicated paths.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// Maximum recursion depth below a dropped folder.
pub const MAX_SCAN_DEPTH: usize = 5;

/// Supported media extension whitelist (lowercase, without leading dot).
pub const SUPPORTED_MEDIA_EXTENSIONS: &[&str] = &[
    // video
    "mp4", "mkv", "mov", "avi", "webm", "flv", "ts", "m4v",
    // audio
    "mp3", "wav", "flac", "aac", "m4a", "ogg", "opus",
    // image
    "png", "jpg", "jpeg", "webp", "avif", "gif", "bmp", "tiff",
];

pub fn is_supported_media_file(file_path: &Path) -> bool {
    file_path
        .extension()
        .map(|ext| {
            let lower = ext.to_string_lossy().to_ascii_lowercase();
            SUPPORTED_MEDIA_EXTENSIONS.contains(&lower.as_str())
        })
        .unwrap_or(false)
}

/// Normalize for dedupe: absolute path, case-insensitive comparison on Windows.
fn dedupe_key(path: &Path) -> String {
    let text = path.to_string_lossy().into_owned();
    if cfg!(windows) {
        text.to_ascii_lowercase()
    } else {
        text
    }
}

#[derive(Debug, Clone)]
pub struct ExpandMediaPathsResult {
    pub file_paths: Vec<String>,
    /// Input paths that do not exist (kept for diagnostics).
    pub missing_paths: Vec<String>,
}

async fn walk_directory(
    dir: &Path,
    depth: usize,
    max_depth: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<String>,
) {
    let mut entries = match tokio::fs::read_dir(dir).await {
        Ok(entries) => entries,
        Err(_) => return,
    };
    let mut names: Vec<(String, PathBuf)> = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().into_owned();
        names.push((name, entry.path()));
    }
    // Deterministic ordering regardless of filesystem enumeration order.
    names.sort_by(|a, b| a.0.cmp(&b.0));

    for (_, full_path) in names {
        let metadata = match tokio::fs::metadata(&full_path).await {
            Ok(metadata) => metadata,
            Err(_) => {
                // Symlink to missing target — skip silently.
                continue;
            }
        };
        if metadata.is_dir() {
            if depth < max_depth {
                continue_with_dir(full_path, depth + 1, max_depth, seen, out).await;
            }
            continue;
        }
        if !metadata.is_file() {
            continue;
        }
        if !is_supported_media_file(&full_path) {
            continue;
        }
        let resolved = crate::guard::resolve_absolute(&full_path);
        let key = dedupe_key(&resolved);
        if seen.insert(key) {
            out.push(resolved.to_string_lossy().into_owned());
        }
    }
}

async fn continue_with_dir(
    dir: PathBuf,
    depth: usize,
    max_depth: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<String>,
) {
    // Boxed recursion is unnecessary here because the async fn is already boxed
    // by the compiler via `Box::pin` at the call boundary.
    let future = walk_directory(&dir, depth, max_depth, seen, out);
    Box::pin(future).await;
}

/// Expand a mixed list of file and folder paths into a deduplicated list of
/// supported media files. Folders are walked recursively up to `max_depth`.
pub async fn expand_media_paths(
    input_paths: &[String],
    max_depth: Option<usize>,
) -> ExpandMediaPathsResult {
    let depth_limit = max_depth.unwrap_or(MAX_SCAN_DEPTH).min(64);
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    let mut missing: Vec<String> = Vec::new();

    for raw_path in input_paths {
        if raw_path.trim().is_empty() {
            continue;
        }
        let resolved = PathBuf::from(raw_path);
        let resolved = if resolved.is_absolute() {
            crate::guard::resolve_absolute(&resolved)
        } else {
            std::env::current_dir()
                .map(|cwd| crate::guard::resolve_absolute(&cwd.join(&resolved)))
                .unwrap_or(resolved)
        };
        let metadata = match tokio::fs::metadata(&resolved).await {
            Ok(metadata) => metadata,
            Err(_) => {
                missing.push(raw_path.clone());
                continue;
            }
        };
        if metadata.is_dir() {
            walk_directory(&resolved, 0, depth_limit, &mut seen, &mut out).await;
            continue;
        }
        if !metadata.is_file() {
            continue;
        }
        if !is_supported_media_file(&resolved) {
            continue;
        }
        let key = dedupe_key(&resolved);
        if seen.insert(key) {
            out.push(resolved.to_string_lossy().into_owned());
        }
    }

    ExpandMediaPathsResult {
        file_paths: out,
        missing_paths: missing,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn mkdir(path: &Path) {
        tokio::fs::create_dir_all(path).await.unwrap();
    }

    async fn touch(path: &Path) {
        tokio::fs::write(path, b"x").await.unwrap();
    }

    #[tokio::test]
    async fn scans_recursively_up_to_max_depth_and_dedupes() {
        let root = std::env::temp_dir().join(format!("morf-scan-{}", uuid::Uuid::new_v4()));
        let d0 = root.join("d0");
        let d1 = d0.join("d1");
        let d2 = d1.join("d2");
        let d3 = d2.join("d3");
        let d4 = d3.join("d4");
        let d5 = d4.join("d5");
        for dir in [&d0, &d1, &d2, &d3, &d4, &d5] {
            mkdir(dir).await;
        }
        touch(&root.join("top.mp4")).await;
        touch(&root.join("notes.txt")).await;
        touch(&d2.join("deep.mkv")).await;
        touch(&d4.join("limit.mp4")).await;
        touch(&d5.join("too-deep.mp4")).await;
        touch(&d1.join("image.png")).await;
        let d6 = d5.join("d6");
        mkdir(&d6).await;
        touch(&d6.join("beyond.mp4")).await;

        let inputs = vec![
            root.to_string_lossy().into_owned(),
            root.join("top.mp4").to_string_lossy().into_owned(),
            root.join("TOP.mp4").to_string_lossy().into_owned(),
            root.join("missing.mp4").to_string_lossy().into_owned(),
        ];
        let result = expand_media_paths(&inputs, None).await;
        let names: Vec<String> = result
            .file_paths
            .iter()
            .map(|path| Path::new(path).file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert!(names.contains(&"top.mp4".to_string()));
        assert!(names.contains(&"deep.mkv".to_string()));
        assert!(names.contains(&"image.png".to_string()));
        // max_depth == 5 visits the root (depth 0) plus 5 nested folders
        // (d0..d4); files inside d4 are included, files inside d5 are not.
        assert!(names.contains(&"limit.mp4".to_string()));
        assert!(!names.contains(&"too-deep.mp4".to_string()));
        assert!(!names.contains(&"beyond.mp4".to_string()));
        assert!(!names.contains(&"notes.txt".to_string()));
        // dedupe: top.mp4 appears once even though explicitly listed twice
        assert_eq!(names.iter().filter(|n| *n == "top.mp4").count(), 1);
        assert_eq!(result.missing_paths.len(), 1);

        let _ = tokio::fs::remove_dir_all(&root).await;
    }

    #[test]
    fn whitelist_filters_extensions_case_insensitively() {
        assert!(is_supported_media_file(Path::new("C:\\a\\b.MP4")));
        assert!(is_supported_media_file(Path::new("/a/b.flac")));
        assert!(is_supported_media_file(Path::new("/a/b.webp")));
        assert!(!is_supported_media_file(Path::new("/a/b.txt")));
        assert!(!is_supported_media_file(Path::new("/a/b")));
    }
}
