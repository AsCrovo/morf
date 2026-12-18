//! End-to-end tests for `download_ffmpeg_binaries` against a local async
//! `TcpListener` HTTP mock server. Covers progress events, SHA-256 verification
//! (match and mismatch), zip-slip rejection, cancellation, and cleanup.

use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use morf_core::env::{download_ffmpeg_binaries, DownloadFfmpegOptions, EnvError};
use morf_core::schema::{FfmpegDownloadProgress, FfmpegDownloadStage};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

/// Build an in-memory ZIP archive from `(name, bytes)` entries.
fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut cursor = std::io::Cursor::new(Vec::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in entries {
            writer.start_file(*name, options).expect("start_file");
            writer.write_all(data).expect("write zip entry");
        }
        writer.finish().expect("finish zip");
    }
    cursor.into_inner()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Serve `body` over a one-shot local HTTP/1.1 server with a Content-Length
/// header. Returns `(url, request_count)`.
async fn spawn_mock_server(body: Vec<u8>) -> (String, Arc<Mutex<usize>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock server");
    let addr = listener.local_addr().expect("local addr");
    let counter = Arc::new(Mutex::new(0usize));
    let counter_clone = counter.clone();
    let body = Arc::new(body);

    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let body = body.clone();
            let counter = counter_clone.clone();
            tokio::spawn(async move {
                let mut buffer = [0u8; 4096];
                // Read the request head (and ignore the body; GET only).
                let mut head = Vec::new();
                loop {
                    match socket.read(&mut buffer).await {
                        Ok(0) => break,
                        Ok(read) => {
                            head.extend_from_slice(&buffer[..read]);
                            if head.windows(4).any(|window| window == b"\r\n\r\n") {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                *counter.lock().unwrap() += 1;
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(header.as_bytes()).await;
                let _ = socket.write_all(&body).await;
                let _ = socket.flush().await;
                let _ = socket.shutdown().await;
            });
        }
    });

    (format!("http://{addr}/ffmpeg.zip"), counter)
}

fn temp_target(tag: &str) -> PathBuf {
    std::env::temp_dir().join(format!("morf-dl-{tag}-{}", uuid::Uuid::new_v4()))
}

fn collecting_progress() -> (Arc<Mutex<Vec<FfmpegDownloadProgress>>>, impl Fn(FfmpegDownloadProgress) + Send + Sync + 'static) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let events_clone = events.clone();
    (events, move |event: FfmpegDownloadProgress| {
        events_clone.lock().unwrap().push(event);
    })
}

#[tokio::test]
async fn downloads_verifies_sha256_and_extracts_with_progress() {
    let archive = build_zip(&[
        ("ffmpeg-7.1-full/bin/ffmpeg.exe", b"FAKE-FFMPEG-BINARY"),
        ("ffmpeg-7.1-full/bin/ffprobe.exe", b"FAKE-FFPROBE-BINARY"),
        ("ffmpeg-7.1-full/README.txt", b"docs"),
    ]);
    let expected = sha256_hex(&archive);
    let (url, requests) = spawn_mock_server(archive).await;
    let target = temp_target("ok");

    let (events, callback) = collecting_progress();
    let options = DownloadFfmpegOptions {
        url: Some(&url),
        expected_sha256: Some(&expected),
        on_progress: Some(Arc::new(callback)),
        verify_binaries: Some(Arc::new(|_dir: &std::path::Path| true)),
        ..DownloadFfmpegOptions::new(&target)
    };

    let result = download_ffmpeg_binaries(options).await.expect("download should succeed");
    assert!(result.ffmpeg.is_some());
    assert!(result.ffprobe.is_some());
    assert_eq!(*requests.lock().unwrap(), 1);

    // Extracted binaries are installed into the target dir with exact bytes.
    let ffmpeg_path = target.join("ffmpeg.exe");
    let ffprobe_path = target.join("ffprobe.exe");
    assert_eq!(std::fs::read(&ffmpeg_path).unwrap(), b"FAKE-FFMPEG-BINARY");
    assert_eq!(std::fs::read(&ffprobe_path).unwrap(), b"FAKE-FFPROBE-BINARY");

    // Progress stages appear in order: downloading -> verifying -> extracting -> done.
    let recorded = events.lock().unwrap().clone();
    let stages: Vec<FfmpegDownloadStage> = recorded.iter().map(|event| event.stage).collect();
    assert_eq!(stages.first(), Some(&FfmpegDownloadStage::Downloading));
    assert_eq!(stages.last(), Some(&FfmpegDownloadStage::Done));
    assert!(stages.contains(&FfmpegDownloadStage::Verifying));
    assert!(stages.contains(&FfmpegDownloadStage::Extracting));
    let last = recorded.last().unwrap();
    assert_eq!(last.percent, Some(100.0));
    assert!(last.received_bytes > 0);
    assert!(last.total_bytes.unwrap() > 0);
    assert!(!stages.contains(&FfmpegDownloadStage::Error));

    let _ = tokio::fs::remove_dir_all(&target).await;
}

#[tokio::test]
async fn sha256_mismatch_fails_and_cleans_up_temp_files() {
    let archive = build_zip(&[
        ("ffmpeg.exe", b"FAKE-FFMPEG"),
        ("ffprobe.exe", b"FAKE-FFPROBE"),
    ]);
    let (url, _requests) = spawn_mock_server(archive).await;
    let target = temp_target("mismatch");

    let (events, callback) = collecting_progress();
    let options = DownloadFfmpegOptions {
        url: Some(&url),
        expected_sha256: Some("0000000000000000000000000000000000000000000000000000000000000000"),
        on_progress: Some(Arc::new(callback)),
        verify_binaries: Some(Arc::new(|_dir: &std::path::Path| true)),
        ..DownloadFfmpegOptions::new(&target)
    };

    let error = download_ffmpeg_binaries(options).await.expect_err("checksum mismatch must fail");
    match error {
        EnvError::ChecksumMismatch { expected, actual } => {
            assert!(expected.starts_with("0000"));
            assert_ne!(actual, expected);
        }
        other => panic!("unexpected error: {other}"),
    }
    // Nothing was installed in the target dir.
    assert!(!target.join("ffmpeg.exe").exists());
    assert!(!target.join("ffprobe.exe").exists());
    // Error progress event was emitted.
    let recorded = events.lock().unwrap().clone();
    assert!(recorded.iter().any(|event| event.stage == FfmpegDownloadStage::Error));
    let _ = tokio::fs::remove_dir_all(&target).await;
}

#[tokio::test]
async fn rejects_zip_slip_entries_and_installs_nothing() {
    let archive = build_zip(&[
        ("ffmpeg.exe", b"FAKE-FFMPEG"),
        ("ffprobe.exe", b"FAKE-FFPROBE"),
        ("../../evil.exe", b"EVIL"),
    ]);
    let (url, _requests) = spawn_mock_server(archive).await;
    let target = temp_target("zipslip");

    let options = DownloadFfmpegOptions {
        url: Some(&url),
        verify_binaries: Some(Arc::new(|_dir: &std::path::Path| true)),
        ..DownloadFfmpegOptions::new(&target)
    };
    let error = download_ffmpeg_binaries(options).await.expect_err("zip-slip must be rejected");
    match error {
        EnvError::ZipSlip(message) => assert!(message.contains("..")),
        other => panic!("unexpected error: {other}"),
    }
    assert!(!target.join("ffmpeg.exe").exists());
    assert!(!target.join("ffprobe.exe").exists());
    let _ = tokio::fs::remove_dir_all(&target).await;
}

#[tokio::test]
async fn rejects_archive_missing_required_binaries() {
    let archive = build_zip(&[("ffmpeg.exe", b"FAKE-FFMPEG")]);
    let (url, _requests) = spawn_mock_server(archive).await;
    let target = temp_target("missing");

    let options = DownloadFfmpegOptions {
        url: Some(&url),
        verify_binaries: Some(Arc::new(|_dir: &std::path::Path| true)),
        ..DownloadFfmpegOptions::new(&target)
    };
    let error = download_ffmpeg_binaries(options).await.expect_err("missing ffprobe must fail");
    assert!(matches!(error, EnvError::MissingBinary(_)));
    assert!(!target.join("ffmpeg.exe").exists());
    let _ = tokio::fs::remove_dir_all(&target).await;
}

#[tokio::test]
async fn cancellation_aborts_and_emits_error_event() {
    let archive = build_zip(&[
        ("ffmpeg.exe", b"FAKE-FFMPEG"),
        ("ffprobe.exe", b"FAKE-FFPROBE"),
    ]);
    let (url, _requests) = spawn_mock_server(archive).await;
    let target = temp_target("cancel");

    let token = CancellationToken::new();
    token.cancel();
    let (events, callback) = collecting_progress();
    let options = DownloadFfmpegOptions {
        url: Some(&url),
        cancel: Some(token),
        on_progress: Some(Arc::new(callback)),
        verify_binaries: Some(Arc::new(|_dir: &std::path::Path| true)),
        ..DownloadFfmpegOptions::new(&target)
    };
    let error = download_ffmpeg_binaries(options).await.expect_err("canceled download must fail");
    assert!(matches!(error, EnvError::Canceled));
    assert!(!target.join("ffmpeg.exe").exists());
    let recorded = events.lock().unwrap().clone();
    assert!(recorded.iter().any(|event| event.stage == FfmpegDownloadStage::Error));
    let _ = tokio::fs::remove_dir_all(&target).await;
}

#[tokio::test]
async fn verification_failure_rolls_back_installed_binaries() {
    let archive = build_zip(&[
        ("ffmpeg.exe", b"FAKE-FFMPEG"),
        ("ffprobe.exe", b"FAKE-FFPROBE"),
    ]);
    let (url, _requests) = spawn_mock_server(archive).await;
    let target = temp_target("verify-fail");

    let options = DownloadFfmpegOptions {
        url: Some(&url),
        verify_binaries: Some(Arc::new(|_dir: &std::path::Path| false)),
        ..DownloadFfmpegOptions::new(&target)
    };
    let error = download_ffmpeg_binaries(options).await.expect_err("verification failure must fail");
    assert!(matches!(error, EnvError::VerificationFailed(_)));
    // Rollback removed the installed files.
    assert!(!target.join("ffmpeg.exe").exists());
    assert!(!target.join("ffprobe.exe").exists());
    let _ = tokio::fs::remove_dir_all(&target).await;
}
