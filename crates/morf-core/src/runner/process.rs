//! FFmpeg process runner: zero shell, hidden console window on Windows,
//! injected `-progress pipe:1`, graceful `q` quit with force-kill fallback, and
//! bounded stderr capture.

use std::collections::VecDeque;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

use crate::env::hidden_command;
use crate::schema::ProgressSample;
use crate::runner::progress::ProgressParser;

pub type ProgressCallback = Arc<dyn Fn(ProgressSample) + Send + Sync>;
pub type StderrLineCallback = Arc<dyn Fn(&str) + Send + Sync>;

/// Cooperative cancellation handle used by processes and downloads.
#[derive(Debug, Clone, Default)]
pub struct CancelSignal {
    flag: Arc<AtomicBool>,
    token: CancellationToken,
}

impl CancelSignal {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_token(token: CancellationToken) -> Self {
        Self {
            flag: Arc::new(AtomicBool::new(token.is_cancelled())),
            token,
        }
    }

    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.token.cancel();
    }

    pub fn is_canceled(&self) -> bool {
        self.flag.load(Ordering::SeqCst) || self.token.is_cancelled()
    }

    pub fn token(&self) -> &CancellationToken {
        &self.token
    }

    pub async fn cancelled(&self) {
        if self.is_canceled() {
            return;
        }
        tokio::select! {
            _ = self.token.cancelled() => {},
            _ = async {
                // Poll the AtomicBool fallback at a short interval so callers
                // that only flip the flag still cancel promptly.
                loop {
                    if self.flag.load(Ordering::SeqCst) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            } => {},
        }
    }
}

#[derive(Clone)]
pub struct RunFfmpegOptions {
    /// Media duration in seconds for progress percentage; `None` => indeterminate.
    pub duration_sec: Option<f64>,
    pub on_progress: Option<ProgressCallback>,
    pub on_stderr_line: Option<StderrLineCallback>,
    pub cancel: Option<CancelSignal>,
    /// Milliseconds to wait after sending `q` before force-killing. Default 2000.
    pub kill_grace_ms: u64,
    /// Maximum stderr lines retained in the result tail. Default 2000.
    pub max_stderr_lines: usize,
}

impl Default for RunFfmpegOptions {
    fn default() -> Self {
        Self {
            duration_sec: None,
            on_progress: None,
            on_stderr_line: None,
            cancel: None,
            kill_grace_ms: 2_000,
            max_stderr_lines: 2_000,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RunFfmpegResult {
    pub exit_code: Option<i32>,
    pub canceled: bool,
    pub stderr_tail: Vec<String>,
    pub stderr: String,
    pub elapsed_ms: u64,
    pub last_progress: Option<ProgressSample>,
    pub spawn_error: Option<String>,
}

const INJECTED_FLAGS: &[&str] = &["-hide_banner", "-nostats", "-progress", "pipe:1"];

/// Add `-hide_banner -nostats -progress pipe:1` unless equivalent flags are
/// already present. Never mutates the caller's slice.
pub fn build_final_argv(resolved_argv: &[String]) -> Vec<String> {
    let has_progress = resolved_argv.iter().any(|arg| arg == "-progress");
    let has_hide_banner = resolved_argv.iter().any(|arg| arg == "-hide_banner");
    let has_no_stats = resolved_argv.iter().any(|arg| arg == "-nostats");
    let mut argv: Vec<String> = Vec::with_capacity(resolved_argv.len() + INJECTED_FLAGS.len());
    if !has_hide_banner {
        argv.push("-hide_banner".to_string());
    }
    if !has_no_stats {
        argv.push("-nostats".to_string());
    }
    if !has_progress {
        argv.push("-progress".to_string());
        argv.push("pipe:1".to_string());
    }
    argv.extend_from_slice(resolved_argv);
    argv
}

/// Force-kill a process tree. On Windows uses `taskkill /PID <pid> /T /F` so
/// grandchildren never survive; elsewhere sends SIGKILL to the process group.
async fn force_kill_process_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut cmd = hidden_command("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = tokio::time::timeout(Duration::from_millis(3_000), cmd.status()).await;
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-9", &format!("-{pid}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
        let _ = Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
}

/// Callback invoked with the spawned child's PID right after the process starts
/// (used by the queue to expose `QueueJobRecord.pid`).
pub type SpawnedCallback = Box<dyn FnOnce(Option<u32>) + Send>;

/// Run ffmpeg with zero shell, injected progress reporting, bounded stderr
/// capture, and cancellation support (graceful `q`, then force-kill tree).
pub async fn run_ffmpeg_process(
    ffmpeg_path: &str,
    resolved_argv: &[String],
    options: RunFfmpegOptions,
    on_spawned: Option<SpawnedCallback>,
) -> RunFfmpegResult {
    let started = Instant::now();
    let final_argv = build_final_argv(resolved_argv);
    let cancel = options.cancel.clone().unwrap_or_default();

    let mut cmd = hidden_command(ffmpeg_path);
    cmd.args(&final_argv)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            if let Some(callback) = on_spawned {
                callback(None);
            }
            return RunFfmpegResult {
                exit_code: None,
                canceled: false,
                stderr_tail: vec![format!("Failed to spawn {ffmpeg_path}: {error}")],
                stderr: format!("Failed to spawn {ffmpeg_path}: {error}"),
                elapsed_ms: started.elapsed().as_millis() as u64,
                last_progress: None,
                spawn_error: Some(error.to_string()),
            };
        }
    };

    let pid = child.id();
    if let Some(callback) = on_spawned {
        callback(pid);
    }
    let mut stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let max_stderr_lines = options.max_stderr_lines.max(1);

    // Progress reader task.
    let progress_callback = options.on_progress.clone();
    let progress_task = tokio::spawn(async move {
        let mut last_progress: Option<ProgressSample> = None;
        let Some(mut stdout) = stdout else {
            return last_progress;
        };
        let mut parser = ProgressParser::new(options.duration_sec);
        let mut buffer = [0u8; 8192];
        loop {
            match stdout.read(&mut buffer).await {
                Ok(0) => break,
                Ok(read) => {
                    let chunk = String::from_utf8_lossy(&buffer[..read]);
                    for sample in parser.feed(&chunk) {
                        last_progress = Some(sample.clone());
                        if let Some(callback) = &progress_callback {
                            callback(sample);
                        }
                    }
                }
                Err(_) => break,
            }
        }
        parser.finish();
        last_progress
    });

    // Stderr reader task with a bounded ring buffer.
    let stderr_callback = options.on_stderr_line.clone();
    let stderr_task = tokio::spawn(async move {
        let mut ring: VecDeque<String> = VecDeque::new();
        let Some(mut stderr) = stderr else {
            return Vec::new();
        };
        let mut buffer = [0u8; 8192];
        let mut pending = String::new();
        let push_line = |line: &str, ring: &mut VecDeque<String>| {
            if line.is_empty() {
                return;
            }
            ring.push_back(line.to_string());
            while ring.len() > max_stderr_lines {
                ring.pop_front();
            }
            if let Some(callback) = &stderr_callback {
                callback(line);
            }
        };
        loop {
            match stderr.read(&mut buffer).await {
                Ok(0) => break,
                Ok(read) => {
                    pending.push_str(&String::from_utf8_lossy(&buffer[..read]));
                    while let Some(index) = pending.find('\n') {
                        let mut line = pending[..index].to_string();
                        pending.drain(..=index);
                        if line.ends_with('\r') {
                            line.pop();
                        }
                        push_line(&line, &mut ring);
                    }
                }
                Err(_) => break,
            }
        }
        if !pending.trim().is_empty() {
            let trimmed = pending.trim_end_matches('\r').to_string();
            push_line(&trimmed, &mut ring);
        }
        ring.into_iter().collect::<Vec<String>>()
    });

    enum WaitOutcome {
        Exited(std::io::Result<std::process::ExitStatus>),
        Cancelled,
    }

    let wait_outcome = tokio::select! {
        biased;
        result = child.wait() => WaitOutcome::Exited(result),
        _ = cancel.cancelled() => WaitOutcome::Cancelled,
    };

    let mut canceled = false;
    let status = match wait_outcome {
        WaitOutcome::Exited(result) => result,
        WaitOutcome::Cancelled => {
            canceled = true;
            // Graceful quit: ffmpeg accepts 'q' on stdin with default -stdin.
            if let Some(mut pipe) = stdin.take() {
                let _ = pipe.write_all(b"q\n").await;
                let _ = pipe.flush().await;
                let _ = pipe.shutdown().await;
            }
            match tokio::time::timeout(Duration::from_millis(options.kill_grace_ms), child.wait()).await {
                Ok(result) => result,
                Err(_) => {
                    if let Some(pid) = pid {
                        force_kill_process_tree(pid).await;
                    }
                    child.wait().await
                }
            }
        }
    };

    let last_progress = progress_task.await.unwrap_or(None);
    let stderr_tail = stderr_task.await.unwrap_or_default();
    let stderr_text = stderr_tail.join("\n");

    RunFfmpegResult {
        exit_code: status.ok().and_then(|s| s.code()),
        canceled,
        stderr_tail,
        stderr: stderr_text,
        elapsed_ms: started.elapsed().as_millis() as u64,
        last_progress,
        spawn_error: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn injects_progress_flags_without_mutating_input() {
        let argv: Vec<String> = vec!["-i", "in.mp4", "-c", "copy", "out.mp4"]
            .into_iter()
            .map(String::from)
            .collect();
        let final_argv = build_final_argv(&argv);
        assert_eq!(final_argv[0], "-hide_banner");
        assert_eq!(final_argv[1], "-nostats");
        assert_eq!(final_argv[2], "-progress");
        assert_eq!(final_argv[3], "pipe:1");
        assert_eq!(final_argv.len(), argv.len() + 4);
        assert_eq!(argv[0], "-i");
    }

    #[test]
    fn does_not_duplicate_existing_flags() {
        let argv: Vec<String> = vec!["-hide_banner", "-nostats", "-progress", "pipe:1", "-i", "x"]
            .into_iter()
            .map(String::from)
            .collect();
        let final_argv = build_final_argv(&argv);
        assert_eq!(final_argv, argv);
    }

    #[test]
    fn cancel_signal_flips_flag_and_token() {
        let signal = CancelSignal::new();
        assert!(!signal.is_canceled());
        signal.cancel();
        assert!(signal.is_canceled());
        assert!(signal.token().is_cancelled());
    }
}
