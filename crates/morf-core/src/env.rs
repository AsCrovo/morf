//! Environment discovery: resolves `ffmpeg` / `ffprobe` from an explicit path,
//! a managed bin directory, or the system `PATH`, and streams managed FFmpeg
//! archives with SHA-256 verification and zip-slip-protected extraction.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use crate::schema::{
    BinaryDiscoveryResult, BinaryInfo, BinaryName, BinarySource, FfmpegDownloadProgress,
    FfmpegDownloadStage,
};

/// Official FFmpeg release essentials archive for Windows x64.
pub const DEFAULT_FFMPEG_DOWNLOAD_URL: &str =
    "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Build a `tokio::process::Command` with a hidden console window on Windows.
pub fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

#[derive(Debug, thiserror::Error)]
pub enum EnvError {
    #[error("invalid executable path: {0}")]
    InvalidPath(String),
    #[error("failed to run {program}: {source}")]
    Spawn {
        program: String,
        #[source]
        source: std::io::Error,
    },
    #[error("timed out running {0}")]
    Timeout(String),
    #[error("download failed: {0}")]
    Download(String),
    #[error("SHA-256 mismatch: expected {expected}, got {actual}")]
    ChecksumMismatch { expected: String, actual: String },
    #[error("archive error: {0}")]
    Archive(String),
    #[error("archive entry rejected (zip-slip): {0}")]
    ZipSlip(String),
    #[error("archive is missing required file(s): {0}")]
    MissingBinary(String),
    #[error("downloaded binaries failed verification: {0}")]
    VerificationFailed(String),
    #[error("download canceled")]
    Canceled,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/* -------------------------------------------------------------------------- */
/* Version parsing & discovery                                                */
/* -------------------------------------------------------------------------- */

/// Parse a version token from `ffmpeg -version` / `ffprobe -version` output.
pub fn parse_version_string(output: &str) -> Option<String> {
    for line in output.lines() {
        let lower = line.to_ascii_lowercase();
        if let Some(idx) = lower.find("version ") {
            let rest = &line[idx + "version ".len()..];
            if let Some(token) = rest.split_whitespace().next() {
                if !token.is_empty() {
                    return Some(token.to_string());
                }
            }
        }
    }
    None
}

/// Run an executable without a shell and with a hidden console window on
/// Windows. Returns `(stdout, stderr)` as lossy UTF-8 strings.
pub async fn run_executable(
    executable: &str,
    args: &[&str],
    timeout_ms: u64,
) -> Result<(String, String), EnvError> {
    let mut cmd = hidden_command(executable);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let output = tokio::time::timeout(Duration::from_millis(timeout_ms), cmd.output())
        .await
        .map_err(|_| EnvError::Timeout(executable.to_string()))?
        .map_err(|source| EnvError::Spawn {
            program: executable.to_string(),
            source,
        })?;

    Ok((
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    ))
}

async fn verify_binary(candidate: &Path) -> Option<String> {
    if !candidate.is_file() {
        return None;
    }
    let exe = candidate.to_string_lossy().into_owned();
    match run_executable(&exe, &["-version"], 8_000).await {
        Ok((stdout, stderr)) => parse_version_string(&format!("{stdout}\n{stderr}")),
        Err(_) => None,
    }
}

fn resolve_candidate_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

/// Locate the system binary on PATH (`where` on Windows, `which` elsewhere).
async fn find_on_path(name: BinaryName) -> Option<PathBuf> {
    #[cfg(windows)]
    let (tool, arg) = ("where.exe", name.executable_name());
    #[cfg(not(windows))]
    let (tool, arg) = ("which", name.base_name());

    let (stdout, _) = run_executable(tool, &[arg], 5_000).await.ok()?;
    let first = stdout
        .lines()
        .map(|line| line.trim())
        .find(|line| !line.is_empty())?;
    let path = PathBuf::from(first);
    if path.is_file() {
        Some(path)
    } else {
        None
    }
}

async fn resolve_one(
    name: BinaryName,
    explicit_path: Option<&str>,
    managed_bin_dir: Option<&Path>,
) -> Option<BinaryInfo> {
    // 1. Explicit user path
    if let Some(raw) = explicit_path.map(str::trim).filter(|s| !s.is_empty()) {
        let resolved = resolve_candidate_path(Path::new(raw));
        if let Some(version) = verify_binary(&resolved).await {
            return Some(BinaryInfo {
                name,
                path: resolved.to_string_lossy().into_owned(),
                version,
                source: BinarySource::Explicit,
            });
        }
        // An explicit path that fails verification falls through to managed /
        // PATH resolution rather than pretending it works.
    }

    // 2. Managed bin directory
    if let Some(dir) = managed_bin_dir {
        let mut candidates = vec![dir.join(name.executable_name())];
        if cfg!(windows) {
            candidates.push(dir.join(name.base_name()));
        } else {
            candidates.push(dir.join(format!("{}.exe", name.base_name())));
        }
        for candidate in candidates {
            if let Some(version) = verify_binary(&candidate).await {
                return Some(BinaryInfo {
                    name,
                    path: resolve_candidate_path(&candidate).to_string_lossy().into_owned(),
                    version,
                    source: BinarySource::Managed,
                });
            }
        }
    }

    // 3. System PATH
    if let Some(found) = find_on_path(name).await {
        if let Some(version) = verify_binary(&found).await {
            return Some(BinaryInfo {
                name,
                path: found.to_string_lossy().into_owned(),
                version,
                source: BinarySource::Path,
            });
        }
    }

    // Last resort: bare name lookup through the OS loader.
    let exe = name.executable_name();
    if let Ok((stdout, stderr)) = run_executable(exe, &["-version"], 8_000).await {
        if let Some(version) = parse_version_string(&format!("{stdout}\n{stderr}")) {
            return Some(BinaryInfo {
                name,
                path: exe.to_string(),
                version,
                source: BinarySource::Path,
            });
        }
    }

    None
}

/// Discover `ffmpeg` and `ffprobe` in priority order:
/// 1. explicit user path
/// 2. managed bin directory
/// 3. system PATH
pub async fn discover_binaries(
    explicit_ffmpeg: Option<&str>,
    explicit_ffprobe: Option<&str>,
    managed_bin_dir: Option<&Path>,
) -> BinaryDiscoveryResult {
    let (ffmpeg, ffprobe) = tokio::join!(
        resolve_one(BinaryName::Ffmpeg, explicit_ffmpeg, managed_bin_dir),
        resolve_one(BinaryName::Ffprobe, explicit_ffprobe, managed_bin_dir),
    );
    BinaryDiscoveryResult { ffmpeg, ffprobe }
}

/* -------------------------------------------------------------------------- */
/* Safe archive handling                                                      */
/* -------------------------------------------------------------------------- */

/// Normalize a ZIP entry name and reject anything that could escape the
/// extraction root: absolute paths, drive letters, null bytes, or `..`.
pub fn normalize_zip_entry_path(entry_name: &str) -> Result<String, EnvError> {
    if entry_name.contains('\0') {
        return Err(EnvError::ZipSlip(
            "archive contains an entry with a null byte".into(),
        ));
    }
    let unified = entry_name.replace('\\', "/");
    if unified.starts_with('/') {
        return Err(EnvError::ZipSlip(format!(
            "archive entry uses an absolute path: {entry_name}"
        )));
    }
    let bytes = unified.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(EnvError::ZipSlip(format!(
            "archive entry uses a drive-letter path: {entry_name}"
        )));
    }
    let segments: Vec<&str> = unified
        .split('/')
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect();
    if segments.iter().any(|segment| *segment == "..") {
        return Err(EnvError::ZipSlip(format!(
            "archive entry contains a path traversal segment: {entry_name}"
        )));
    }
    Ok(segments.join("/"))
}

async fn sha256_of_file(path: &Path) -> Result<String, EnvError> {
    use tokio::io::AsyncReadExt;
    let mut file = tokio::fs::File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).await?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn destination_with_suffix(destination: &Path, suffix: &str) -> PathBuf {
    let mut os = destination.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

/// Progress callback type for FFmpeg downloads.
pub type DownloadProgressCallback = Arc<dyn Fn(FfmpegDownloadProgress) + Send + Sync>;

/// Options for [`download_ffmpeg_binaries`].
pub struct DownloadFfmpegOptions<'a> {
    /// Destination folder for the managed `ffmpeg` / `ffprobe` binaries.
    pub target_dir: &'a Path,
    /// Archive download URL (defaults to the Windows x64 essentials build).
    pub url: Option<&'a str>,
    /// Optional hex SHA-256 of the archive; verified before extracting.
    pub expected_sha256: Option<&'a str>,
    /// Optional cancellation token. Temp files are always cleaned up.
    pub cancel: Option<CancellationToken>,
    /// Optional progress callback covering download, verify, extract, done, error.
    pub on_progress: Option<DownloadProgressCallback>,
    /// Optional pre-built HTTP client (tests / custom TLS settings).
    pub client: Option<reqwest::Client>,
    /// Test seam replacing the final `-version` binary verification.
    pub verify_binaries: Option<Arc<dyn Fn(&Path) -> bool + Send + Sync>>,
}

impl<'a> DownloadFfmpegOptions<'a> {
    pub fn new(target_dir: &'a Path) -> Self {
        Self {
            target_dir,
            url: None,
            expected_sha256: None,
            cancel: None,
            on_progress: None,
            client: None,
            verify_binaries: None,
        }
    }
}

fn emit(progress: &Option<DownloadProgressCallback>, event: FfmpegDownloadProgress) {
    if let Some(callback) = progress {
        callback(event);
    }
}

/// Download an FFmpeg archive, optionally verify its SHA-256, safely extract
/// `ffmpeg` + `ffprobe` (zip-slip protected), atomically install them into
/// `target_dir`, verify `-version`, and clean all temporary files in every path.
pub async fn download_ffmpeg_binaries(
    options: DownloadFfmpegOptions<'_>,
) -> Result<BinaryDiscoveryResult, EnvError> {
    let target_dir = options.target_dir;
    let download_url = options
        .url
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_FFMPEG_DOWNLOAD_URL);
    let expected_sha256 = options
        .expected_sha256
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_ascii_lowercase());
    let cancel = options.cancel.clone().unwrap_or_default();
    let on_progress = options.on_progress.clone();
    let verify_override = options.verify_binaries.clone();

    let client = options.client.clone().unwrap_or_else(|| {
        reqwest::Client::builder()
            .user_agent(format!("morf-desktop/{}", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(30))
            .timeout(Duration::from_secs(600))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    });

    if cancel.is_cancelled() {
        emit(
            &on_progress,
            FfmpegDownloadProgress {
                stage: FfmpegDownloadStage::Error,
                percent: None,
                received_bytes: 0,
                total_bytes: None,
                message: "FFmpeg download was canceled.".into(),
            },
        );
        return Err(EnvError::Canceled);
    }

    let nonce = uuid::Uuid::new_v4();
    let staging_root = std::env::temp_dir().join(format!("morf-ffmpeg-{nonce}"));
    tokio::fs::create_dir_all(&staging_root).await?;
    let archive_path = staging_root.join("ffmpeg-archive.zip");
    let extract_dir = staging_root.join("extract");
    let ffmpeg_name = BinaryName::Ffmpeg.executable_name().to_string();
    let ffprobe_name = BinaryName::Ffprobe.executable_name().to_string();
    let mut installed_any = false;

    let outcome: Result<BinaryDiscoveryResult, EnvError> = async {
        emit(
            &on_progress,
            FfmpegDownloadProgress {
                stage: FfmpegDownloadStage::Downloading,
                percent: Some(0.0),
                received_bytes: 0,
                total_bytes: None,
                message: "Connecting to download source…".into(),
            },
        );

        let response = client
            .get(download_url)
            .send()
            .await
            .map_err(|error| EnvError::Download(format!("download failed: {error}")))?;
        if !response.status().is_success() {
            return Err(EnvError::Download(format!(
                "download failed: server returned HTTP {}",
                response.status()
            )));
        }
        let total_bytes = response.content_length().filter(|len| *len > 0);
        let mut stream = response.bytes_stream();
        let mut file = tokio::fs::File::create(&archive_path).await?;
        let mut received: u64 = 0;
        let mut last_percent: Option<u64> = None;

        loop {
            let next = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(EnvError::Canceled),
                chunk = stream.next() => chunk,
            };
            let chunk = match next {
                Some(Ok(bytes)) => bytes,
                Some(Err(error)) => {
                    return Err(EnvError::Download(format!(
                        "download stream interrupted: {error}"
                    )));
                }
                None => break,
            };
            file.write_all(&chunk).await?;
            received += chunk.len() as u64;
            let percent = total_bytes
                .map(|total| ((received as f64 / total as f64) * 100.0).min(100.0).round() as u64);
            if percent != last_percent {
                last_percent = percent;
                let message = match percent {
                    Some(p) => format!("Downloading FFmpeg ({p}%)…"),
                    None => format!(
                        "Downloading FFmpeg ({:.1} MB)…",
                        received as f64 / 1024.0 / 1024.0
                    ),
                };
                emit(
                    &on_progress,
                    FfmpegDownloadProgress {
                        stage: FfmpegDownloadStage::Downloading,
                        percent: percent.map(|p| p as f64),
                        received_bytes: received,
                        total_bytes,
                        message,
                    },
                );
            }
        }
        file.flush().await?;
        drop(file);

        if cancel.is_cancelled() {
            return Err(EnvError::Canceled);
        }
        emit(
            &on_progress,
            FfmpegDownloadProgress {
                stage: FfmpegDownloadStage::Downloading,
                percent: total_bytes.map(|_| 100.0),
                received_bytes: received,
                total_bytes,
                message: "Download complete, preparing to verify…".into(),
            },
        );

        if let Some(expected) = expected_sha256.as_deref() {
            emit(
                &on_progress,
                FfmpegDownloadProgress {
                    stage: FfmpegDownloadStage::Verifying,
                    percent: None,
                    received_bytes: received,
                    total_bytes,
                    message: "Verifying SHA-256…".into(),
                },
            );
            let actual = sha256_of_file(&archive_path).await?;
            if actual != expected {
                return Err(EnvError::ChecksumMismatch {
                    expected: expected.to_string(),
                    actual,
                });
            }
            emit(
                &on_progress,
                FfmpegDownloadProgress {
                    stage: FfmpegDownloadStage::Verifying,
                    percent: Some(100.0),
                    received_bytes: received,
                    total_bytes,
                    message: "SHA-256 verified.".into(),
                },
            );
        }

        if cancel.is_cancelled() {
            return Err(EnvError::Canceled);
        }
        emit(
            &on_progress,
            FfmpegDownloadProgress {
                stage: FfmpegDownloadStage::Extracting,
                percent: Some(0.0),
                received_bytes: received,
                total_bytes,
                message: "Extracting ffmpeg and ffprobe…".into(),
            },
        );

        // Validate every entry name before touching the filesystem so zip-slip
        // archives are rejected deterministically.
        let archive_bytes = tokio::fs::read(&archive_path).await?;
        let wanted_ffmpeg = ffmpeg_name.clone();
        let wanted_ffprobe = ffprobe_name.clone();
        let (ffmpeg_bytes, ffprobe_bytes) =
            tokio::task::spawn_blocking(move || -> Result<(Vec<u8>, Vec<u8>), EnvError> {
                let cursor = std::io::Cursor::new(archive_bytes);
                let mut archive = zip::ZipArchive::new(cursor)
                    .map_err(|error| EnvError::Archive(format!("cannot parse ZIP archive: {error}")))?;
                let mut candidates: Vec<(String, usize)> = Vec::new();
                for index in 0..archive.len() {
                    let entry = archive.by_index(index).map_err(|error| {
                        EnvError::Archive(format!("cannot read ZIP entry: {error}"))
                    })?;
                    let name = entry.name().to_string();
                    let normalized = normalize_zip_entry_path(&name)?;
                    if entry.is_dir() {
                        continue;
                    }
                    candidates.push((normalized, index));
                }
                let mut find_entry = |wanted: &str| -> Result<Vec<u8>, EnvError> {
                    let mut matches: Vec<&(String, usize)> = candidates
                        .iter()
                        .filter(|(normalized, _)| {
                            normalized
                                .rsplit('/')
                                .next()
                                .map(|base| base.eq_ignore_ascii_case(wanted))
                                .unwrap_or(false)
                        })
                        .collect();
                    matches.sort_by_key(|(normalized, _)| normalized.matches('/').count());
                    let Some((_, index)) = matches.first().copied() else {
                        return Err(EnvError::MissingBinary(wanted.to_string()));
                    };
                    let mut entry = archive.by_index(*index).map_err(|error| {
                        EnvError::Archive(format!("cannot read ZIP entry: {error}"))
                    })?;
                    let mut buffer = Vec::with_capacity(entry.size() as usize);
                    std::io::Read::read_to_end(&mut entry, &mut buffer).map_err(|error| {
                        EnvError::Archive(format!("cannot extract ZIP entry: {error}"))
                    })?;
                    Ok(buffer)
                };
                let ffmpeg = find_entry(&wanted_ffmpeg)?;
                let ffprobe = find_entry(&wanted_ffprobe)?;
                Ok((ffmpeg, ffprobe))
            })
            .await
            .map_err(|error| EnvError::Archive(format!("extraction task failed: {error}")))??;

        tokio::fs::create_dir_all(&extract_dir).await?;
        tokio::fs::create_dir_all(target_dir).await?;

        let mut staged: Vec<(PathBuf, PathBuf)> = Vec::new();
        for (name, bytes) in [
            (ffmpeg_name.as_str(), ffmpeg_bytes),
            (ffprobe_name.as_str(), ffprobe_bytes),
        ] {
            let staged_path = extract_dir.join(name);
            tokio::fs::write(&staged_path, &bytes).await?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = tokio::fs::set_permissions(
                    &staged_path,
                    std::fs::Permissions::from_mode(0o755),
                )
                .await;
            }
            staged.push((staged_path, target_dir.join(name)));
        }

        // Atomic install: stage in temp, then rename/copy into the managed dir.
        for (staged_path, destination) in &staged {
            if tokio::fs::rename(staged_path, destination).await.is_err() {
                let temp_dest = destination_with_suffix(destination, ".morf-tmp");
                tokio::fs::copy(staged_path, &temp_dest).await?;
                tokio::fs::rename(&temp_dest, destination).await?;
            }
            installed_any = true;
        }

        emit(
            &on_progress,
            FfmpegDownloadProgress {
                stage: FfmpegDownloadStage::Extracting,
                percent: Some(100.0),
                received_bytes: received,
                total_bytes,
                message: "Extraction complete, verifying executables…".into(),
            },
        );

        let verified = match verify_override.as_ref() {
            Some(check) => check(target_dir),
            None => {
                let binaries = discover_binaries(None, None, Some(target_dir)).await;
                binaries.ffmpeg.is_some() && binaries.ffprobe.is_some()
            }
        };
        if !verified {
            return Err(EnvError::VerificationFailed(format!(
                "extracted binaries failed to run: {ffmpeg_name}, {ffprobe_name}"
            )));
        }

        emit(
            &on_progress,
            FfmpegDownloadProgress {
                stage: FfmpegDownloadStage::Done,
                percent: Some(100.0),
                received_bytes: received,
                total_bytes,
                message: "Managed FFmpeg is ready.".into(),
            },
        );

        match verify_override.as_ref() {
            Some(_) => Ok(BinaryDiscoveryResult {
                ffmpeg: Some(BinaryInfo {
                    name: BinaryName::Ffmpeg,
                    path: target_dir.join(&ffmpeg_name).to_string_lossy().into_owned(),
                    version: "test".into(),
                    source: BinarySource::Managed,
                }),
                ffprobe: Some(BinaryInfo {
                    name: BinaryName::Ffprobe,
                    path: target_dir.join(&ffprobe_name).to_string_lossy().into_owned(),
                    version: "test".into(),
                    source: BinarySource::Managed,
                }),
            }),
            None => Ok(discover_binaries(None, None, Some(target_dir)).await),
        }
    }
    .await;

    if outcome.is_err() {
        if installed_any {
            for name in [&ffmpeg_name, &ffprobe_name] {
                let _ = tokio::fs::remove_file(target_dir.join(name)).await;
            }
        }
        let message = match &outcome {
            Err(EnvError::Canceled) => "FFmpeg download was canceled.".to_string(),
            Err(other) => other.to_string(),
            Ok(_) => String::new(),
        };
        emit(
            &on_progress,
            FfmpegDownloadProgress {
                stage: FfmpegDownloadStage::Error,
                percent: None,
                received_bytes: 0,
                total_bytes: None,
                message,
            },
        );
    }

    let _ = tokio::fs::remove_dir_all(&staging_root).await;
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ffmpeg_version_lines() {
        let out =
            "ffmpeg version 7.1-essentials_build-www.gyan.dev Copyright (c) 2000-2024\nbuilt with gcc";
        assert_eq!(
            parse_version_string(out).as_deref(),
            Some("7.1-essentials_build-www.gyan.dev")
        );
        assert_eq!(parse_version_string("nothing here"), None);
    }

    #[test]
    fn normalize_zip_entry_rejects_traversal_and_absolute_paths() {
        assert!(normalize_zip_entry_path("../evil.exe").is_err());
        assert!(normalize_zip_entry_path("a/../../evil.exe").is_err());
        assert!(normalize_zip_entry_path("C:/windows/evil.exe").is_err());
        assert!(normalize_zip_entry_path("/etc/passwd").is_err());
        assert!(normalize_zip_entry_path("ok/ffmpeg.exe").is_ok());
        assert_eq!(
            normalize_zip_entry_path("ffmpeg-7.1/bin/ffmpeg.exe").unwrap(),
            "ffmpeg-7.1/bin/ffmpeg.exe"
        );
    }
}
