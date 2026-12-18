//! Job queue: bounded concurrency (1..4), state machine, broadcast events,
//! pause / resume / cancel / retry / dispose, and bounded auto-repair.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::broadcast;
use tokio::sync::Notify;

use crate::guard::{validate_and_resolve_job, GuardOptions, GuardedJob};
use crate::planner::LlmClient;
use crate::probe::{detect_hardware_capabilities, probe_media};
use crate::repair::{clean_stderr, propose_repair, ProposeRepairContext};
use crate::runner::process::{run_ffmpeg_process, CancelSignal, RunFfmpegOptions};
use crate::runner::verify::verify_output_media;
use crate::schema::{
    ConflictPolicy, HardwareCapabilityReport, JobSpec, MediaProbeSummary, QueueEvent,
    QueueJobRecord, QueueJobState, RiskLevel,
};

pub const DEFAULT_MAX_REPAIR_ATTEMPTS: u32 = 2;

#[derive(Clone)]
pub struct JobQueueOptions {
    pub ffmpeg_path: String,
    pub ffprobe_path: String,
    /// Concurrency 1..4, default 1.
    pub concurrency: u32,
    pub conflict_policy: Option<ConflictPolicy>,
    pub allow_network_protocols: bool,
    /// Optional repair client; enables automatic repair on failure.
    pub repair_client: Option<Arc<dyn LlmClient>>,
    /// Max repair attempts per job, default 2.
    pub max_repair_attempts: u32,
    /// Hardware capability report passed into repair context.
    pub hardware: Option<HardwareCapabilityReport>,
    /// Milliseconds to wait after 'q' before force-kill. Default 2000.
    pub kill_grace_ms: u64,
}

impl JobQueueOptions {
    pub fn new(ffmpeg_path: impl Into<String>, ffprobe_path: impl Into<String>) -> Self {
        Self {
            ffmpeg_path: ffmpeg_path.into(),
            ffprobe_path: ffprobe_path.into(),
            concurrency: 1,
            conflict_policy: None,
            allow_network_protocols: false,
            repair_client: None,
            max_repair_attempts: DEFAULT_MAX_REPAIR_ATTEMPTS,
            hardware: None,
            kill_grace_ms: 2_000,
        }
    }
}

#[derive(Debug, Clone)]
pub struct QueuedJobInput {
    pub job: JobSpec,
    pub input_paths: Vec<String>,
    pub output_dir: String,
    pub input_summaries: Vec<MediaProbeSummary>,
}

/// Outcome of a single FFmpeg execution attempt.
struct AttemptOutcome {
    exit_code: Option<i32>,
    canceled: bool,
    stderr: String,
}

#[derive(Clone)]
struct QueueInner {
    options: JobQueueOptions,
    records: Vec<String>,
    jobs: HashMap<String, QueueJobRecord>,
    cancel_requested: HashSet<String>,
    active_signals: HashMap<String, CancelSignal>,
}

/// Shared, cloneable job queue backed by an async-safe mutex and broadcast events.
#[derive(Clone)]
pub struct JobQueue {
    inner: Arc<Mutex<QueueInner>>,
    events: broadcast::Sender<QueueEvent>,
    notify: Arc<Notify>,
    paused: Arc<AtomicBool>,
    disposed: Arc<AtomicBool>,
    pump_running: Arc<AtomicBool>,
}

impl JobQueue {
    pub fn new(options: JobQueueOptions) -> Self {
        let (events, _) = broadcast::channel(1024);
        let mut sanitized = options;
        sanitized.concurrency = sanitized.concurrency.clamp(1, 4);
        Self {
            inner: Arc::new(Mutex::new(QueueInner {
                options: sanitized,
                records: Vec::new(),
                jobs: HashMap::new(),
                cancel_requested: HashSet::new(),
                active_signals: HashMap::new(),
            })),
            events,
            notify: Arc::new(Notify::new()),
            paused: Arc::new(AtomicBool::new(false)),
            disposed: Arc::new(AtomicBool::new(false)),
            pump_running: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn concurrency(&self) -> u32 {
        self.inner.lock().map(|guard| guard.options.concurrency).unwrap_or(1)
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    pub fn is_disposed(&self) -> bool {
        self.disposed.load(Ordering::SeqCst)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<QueueEvent> {
        self.events.subscribe()
    }

    pub fn on_event(&self, event: &QueueEvent) {
        let _ = self.events.send(event.clone());
    }

    pub fn list(&self) -> Vec<QueueJobRecord> {
        let Ok(guard) = self.inner.lock() else {
            return Vec::new();
        };
        guard
            .records
            .iter()
            .filter_map(|id| guard.jobs.get(id).cloned())
            .collect()
    }

    pub fn get_job(&self, job_id: &str) -> Option<QueueJobRecord> {
        self.inner.lock().ok()?.jobs.get(job_id).cloned()
    }

    pub fn snapshot(&self) -> (Vec<QueueJobRecord>, bool, usize) {
        let jobs = self.list();
        let active = jobs.iter().filter(|job| job.state.is_active()).count();
        (jobs, self.is_paused(), active)
    }

    fn emit(&self, event: QueueEvent) {
        self.on_event(&event);
    }

    fn transition(&self, job_id: &str, next: QueueJobState) {
        let event = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            let Some(record) = guard.jobs.get_mut(job_id) else {
                return;
            };
            let previous = record.state;
            if previous == next {
                return;
            }
            record.state = next;
            QueueEvent::state(job_id, Some(previous), next)
        };
        self.emit(event);
    }

    fn guard_options_for(&self, guard: &QueueInner) -> GuardOptions {
        GuardOptions {
            conflict_policy: guard.options.conflict_policy,
            allow_network_protocols: guard.options.allow_network_protocols,
        }
    }

    /// Validate and enqueue a job. Emits a `queued` state event and wakes the
    /// queue pump. Returns the created record.
    pub fn enqueue(&self, input: QueuedJobInput) -> Result<QueueJobRecord, String> {
        if self.is_disposed() {
            return Err("JobQueue has been disposed.".to_string());
        }
        if input.job.id.trim().is_empty() {
            return Err("JobSpec must have a non-empty id.".to_string());
        }
        {
            let guard = self.inner.lock().map_err(|_| "queue lock poisoned".to_string())?;
            if guard.jobs.contains_key(&input.job.id) {
                return Err(format!("Job id \"{}\" is already enqueued.", input.job.id));
            }
            let options = self.guard_options_for(&guard);
            crate::guard::validate_job_spec(&input.job, &input.input_paths, &options)
                .map_err(|error| error.message)?;
        }

        let resolved_inputs: Vec<String> = input
            .input_paths
            .iter()
            .map(|path| crate::guard::resolve_absolute(Path::new(path)).to_string_lossy().into_owned())
            .collect();
        let resolved_output_dir = crate::guard::resolve_absolute(Path::new(&input.output_dir))
            .to_string_lossy()
            .into_owned();
        let record = QueueJobRecord::new(
            input.job,
            resolved_inputs,
            resolved_output_dir,
            input.input_summaries,
        );
        let job_id = record.id.clone();
        {
            let mut guard = self.inner.lock().map_err(|_| "queue lock poisoned".to_string())?;
            guard.jobs.insert(job_id.clone(), record.clone());
            guard.records.push(job_id.clone());
        }
        self.emit(QueueEvent::state(&job_id, None, QueueJobState::Queued));
        self.notify.notify_waiters();
        Ok(record)
    }

    pub fn pause(&self) {
        self.paused.store(true, Ordering::SeqCst);
    }

    pub fn resume(&self) {
        self.paused.store(false, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn cancel_job(&self, job_id: &str) {
        let signal = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            let Some(state) = guard.jobs.get(job_id).map(|record| record.state) else {
                return;
            };
            if state == QueueJobState::Queued {
                guard.cancel_requested.insert(job_id.to_string());
                drop(guard);
                self.transition(job_id, QueueJobState::Canceled);
                self.emit(QueueEvent::progress_message(
                    job_id,
                    "Job canceled before start.",
                ));
                return;
            }
            if matches!(
                state,
                QueueJobState::Running | QueueJobState::Verifying | QueueJobState::Repairing
            ) {
                guard.cancel_requested.insert(job_id.to_string());
                guard.active_signals.get(job_id).cloned()
            } else {
                None
            }
        };
        if let Some(signal) = signal {
            signal.cancel();
        }
    }

    pub fn cancel_all(&self) {
        let ids: Vec<String> = {
            let Ok(guard) = self.inner.lock() else {
                return;
            };
            guard.records.clone()
        };
        for id in ids {
            let should_cancel = self
                .get_job(&id)
                .map(|record| record.state.is_active())
                .unwrap_or(false);
            if should_cancel {
                self.cancel_job(&id);
            }
        }
    }

    pub fn retry_job(&self, job_id: &str) -> Result<(), String> {
        if self.is_disposed() {
            return Err("JobQueue has been disposed.".to_string());
        }
        {
            let mut guard = self.inner.lock().map_err(|_| "queue lock poisoned".to_string())?;
            let Some(record) = guard.jobs.get_mut(job_id) else {
                return Err(format!("Unknown job id \"{job_id}\"."));
            };
            if record.state != QueueJobState::Failed && record.state != QueueJobState::Canceled {
                return Err(format!(
                    "Job \"{job_id}\" cannot be retried from state \"{:?}\".",
                    record.state
                ));
            }
            guard.cancel_requested.remove(job_id);
            if let Some(record) = guard.jobs.get_mut(job_id) {
                record.error = None;
                record.verification = None;
                record.repair_attempts = 0;
                record.progress = None;
                record.skipped = false;
            }
        }
        self.transition(job_id, QueueJobState::Queued);
        self.notify.notify_waiters();
        Ok(())
    }

    pub fn dispose(&self) {
        if self.disposed.swap(true, Ordering::SeqCst) {
            return;
        }
        let signals: Vec<CancelSignal> = self
            .inner
            .lock()
            .map(|guard| guard.active_signals.values().cloned().collect())
            .unwrap_or_default();
        for signal in signals {
            signal.cancel();
        }
        self.cancel_all();
        self.notify.notify_waiters();
    }

    /// Background pump loop. Runs until `dispose` is called; starts queued jobs
    /// respecting the configured concurrency limit and pause flag.
    ///
    /// The Tauri host spawns this on `tauri::async_runtime`.
    pub async fn run_pump(self) {
        if self
            .pump_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        loop {
            if self.is_disposed() {
                break;
            }
            while !self.is_paused() && !self.is_disposed() {
                let Some(job_id) = self.next_queued_job() else {
                    break;
                };
                if !self.try_mark_running(&job_id) {
                    continue;
                }
                let queue = self.clone();
                let id = job_id.clone();
                tokio::spawn(async move {
                    queue.run_job(&id).await;
                    queue.notify.notify_waiters();
                });
            }
            tokio::select! {
                _ = self.notify.notified() => {},
                _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {},
            }
        }
    }

    fn next_queued_job(&self) -> Option<String> {
        let guard = self.inner.lock().ok()?;
        let active_now = guard
            .jobs
            .values()
            .filter(|record| matches!(record.state, QueueJobState::Running | QueueJobState::Verifying | QueueJobState::Repairing))
            .count() as u32;
        if active_now >= guard.options.concurrency {
            return None;
        }
        guard
            .records
            .iter()
            .find(|id| {
                guard
                    .jobs
                    .get(*id)
                    .map(|record| record.state == QueueJobState::Queued && !guard.cancel_requested.contains(*id))
                    .unwrap_or(false)
            })
            .cloned()
    }

    fn try_mark_running(&self, job_id: &str) -> bool {
        let okay = {
            let Ok(mut guard) = self.inner.lock() else {
                return false;
            };
            if guard.cancel_requested.contains(job_id) {
                false
            } else {
                match guard.jobs.get_mut(job_id) {
                    Some(record) if record.state == QueueJobState::Queued => {
                        record.attempts += 1;
                        true
                    }
                    _ => false,
                }
            }
        };
        if okay {
            self.transition(job_id, QueueJobState::Running);
        }
        okay
    }

    async fn run_job(&self, job_id: &str) {
        let (record, options) = {
            let Ok(guard) = self.inner.lock() else {
                return;
            };
            let Some(record) = guard.jobs.get(job_id).cloned() else {
                return;
            };
            (record, guard.options.clone())
        };
        if self.is_cancel_requested(job_id) {
            self.transition(job_id, QueueJobState::Canceled);
            return;
        }

        let guard_options = GuardOptions {
            conflict_policy: options.conflict_policy,
            allow_network_protocols: options.allow_network_protocols,
        };
        let guarded = match validate_and_resolve_job(
            &record.job,
            &record.input_paths,
            Path::new(&record.output_dir),
            &guard_options,
        )
        .await
        {
            Ok(guarded) => guarded,
            Err(error) => {
                if self.is_cancel_requested(job_id) {
                    self.transition(job_id, QueueJobState::Canceled);
                    return;
                }
                self.fail(job_id, error.message);
                return;
            }
        };

        {
            if let Ok(mut guard) = self.inner.lock() {
                if let Some(entry) = guard.jobs.get_mut(job_id) {
                    entry.output_path = Some(guarded.output_path.clone());
                    if guarded.skipped {
                        entry.skipped = true;
                        entry.error = None;
                    }
                }
            }
        }
        if guarded.skipped {
            self.emit(QueueEvent::log_message(
                job_id,
                format!("Skipped: output already exists at {}", guarded.output_path),
            ));
            self.transition(job_id, QueueJobState::Succeeded);
            return;
        }

        let input_duration = self.resolve_duration(&guarded, &options).await;
        self.emit(QueueEvent::log(job_id, guarded.resolved_argv.clone()));

        let mut current_argv = guarded.resolved_argv.clone();
        let max_repair_attempts = options.max_repair_attempts.min(5);

        for attempt_index in 0..=max_repair_attempts {
            if self.is_cancel_requested(job_id) {
                self.transition(job_id, QueueJobState::Canceled);
                return;
            }

            let outcome = self.execute_once(job_id, &options, &current_argv, input_duration).await;
            if outcome.canceled || self.is_cancel_requested(job_id) {
                self.transition(job_id, QueueJobState::Canceled);
                return;
            }

            let last_stderr: String = if outcome.exit_code == Some(0) {
                self.transition(job_id, QueueJobState::Verifying);
                let verification =
                    verify_output_media(&options.ffprobe_path, &guarded.output_path).await;
                if self.is_cancel_requested(job_id) {
                    self.transition(job_id, QueueJobState::Canceled);
                    return;
                }
                if verification.valid {
                    if let Some(summary) = verification.summary.clone() {
                        if let Ok(mut guard) = self.inner.lock() {
                            if let Some(entry) = guard.jobs.get_mut(job_id) {
                                entry.verification = Some(summary.clone());
                                entry.error = None;
                            }
                        }
                        self.emit(QueueEvent::verification(job_id, summary));
                        self.transition(job_id, QueueJobState::Succeeded);
                        return;
                    }
                }
                let reason = verification
                    .reason
                    .clone()
                    .unwrap_or_else(|| "Output verification failed.".to_string());
                self.set_error(job_id, &reason);
                format!("{}\n{}", outcome.stderr, reason)
            } else {
                let summary = clean_stderr(&outcome.stderr, 10);
                let message = if summary.is_empty() {
                    format!("ffmpeg exited with code {:?}", outcome.exit_code)
                } else {
                    summary
                };
                self.set_error(job_id, &message);
                outcome.stderr.clone()
            };

            if let Some(message) = self.get_error(job_id) {
                self.emit(QueueEvent::error(job_id, message));
            }

            if attempt_index >= max_repair_attempts || options.repair_client.is_none() {
                self.transition(job_id, QueueJobState::Failed);
                return;
            }

            let repair_attempt = {
                let Ok(mut guard) = self.inner.lock() else {
                    return;
                };
                match guard.jobs.get_mut(job_id) {
                    Some(entry) => {
                        entry.repair_attempts += 1;
                        entry.repair_attempts
                    }
                    None => return,
                }
            };
            self.transition(job_id, QueueJobState::Repairing);
            let error_text = self
                .get_error(job_id)
                .unwrap_or_else(|| "ffmpeg failed".to_string());
            self.emit(QueueEvent::repair(
                job_id,
                repair_attempt,
                format!("Repair attempt {repair_attempt}: {error_text}"),
            ));

            let repair_stderr = last_stderr;
            let fixed_argv = match self
                .build_repair_argv(
                    &record,
                    &guarded,
                    &current_argv,
                    &repair_stderr,
                    &options,
                    &guard_options,
                )
                .await
            {
                Ok(argv) => argv,
                Err(error) => {
                    self.fail(job_id, format!("Repair failed: {error}"));
                    return;
                }
            };

            if self.is_cancel_requested(job_id) {
                self.transition(job_id, QueueJobState::Canceled);
                return;
            }
            current_argv = fixed_argv;
            self.transition(job_id, QueueJobState::Running);
            self.emit(QueueEvent::log(job_id, current_argv.clone()));
        }

        self.transition(job_id, QueueJobState::Failed);
    }

    fn is_cancel_requested(&self, job_id: &str) -> bool {
        self.inner
            .lock()
            .map(|guard| guard.cancel_requested.contains(job_id))
            .unwrap_or(false)
    }

    fn set_error(&self, job_id: &str, message: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(entry) = guard.jobs.get_mut(job_id) {
                entry.error = Some(message.to_string());
            }
        }
    }

    fn get_error(&self, job_id: &str) -> Option<String> {
        self.inner
            .lock()
            .ok()
            .and_then(|guard| guard.jobs.get(job_id).and_then(|entry| entry.error.clone()))
    }

    fn fail(&self, job_id: &str, message: impl Into<String>) {
        let message = message.into();
        self.set_error(job_id, &message);
        self.emit(QueueEvent::error(job_id, message));
        self.transition(job_id, QueueJobState::Failed);
    }

    async fn resolve_duration(&self, guarded: &GuardedJob, options: &JobQueueOptions) -> Option<f64> {
        let first_index = *guarded.job.input_indices.first()?;
        if let Ok(guard) = self.inner.lock() {
            if let Some(record) = guard.jobs.get(&guarded.job.id) {
                if let Some(summary) = record.input_summaries.get(first_index) {
                    if let Some(duration) = summary.duration_sec {
                        return Some(duration);
                    }
                }
            }
        }
        let input_path = guarded.input_paths.get(first_index)?;
        probe_media(&options.ffprobe_path, input_path)
            .await
            .ok()
            .and_then(|summary| summary.duration_sec)
    }

    async fn execute_once(
        &self,
        job_id: &str,
        options: &JobQueueOptions,
        argv: &[String],
        duration_sec: Option<f64>,
    ) -> AttemptOutcome {
        let signal = CancelSignal::new();
        {
            if let Ok(mut guard) = self.inner.lock() {
                guard.active_signals.insert(job_id.to_string(), signal.clone());
            }
        }
        let queue_for_progress = self.clone();
        let job_id_owned = job_id.to_string();
        let job_id_for_event = job_id.to_string();
        let queue_for_pid = self.clone();
        let job_id_for_pid = job_id.to_string();
        let run_options = RunFfmpegOptions {
            duration_sec,
            cancel: Some(signal.clone()),
            kill_grace_ms: options.kill_grace_ms,
            on_progress: Some(Arc::new(move |sample| {
                if let Ok(mut guard) = queue_for_progress.inner.lock() {
                    if let Some(record) = guard.jobs.get_mut(&job_id_owned) {
                        record.progress = Some(sample.clone());
                    }
                }
                queue_for_progress.emit(QueueEvent::progress(job_id_for_event.clone(), sample));
            })),
            ..Default::default()
        };

        let result = run_ffmpeg_process(
            &options.ffmpeg_path,
            argv,
            run_options,
            Some(Box::new(move |pid| {
                if let Ok(mut guard) = queue_for_pid.inner.lock() {
                    if let Some(record) = guard.jobs.get_mut(&job_id_for_pid) {
                        record.pid = pid;
                    }
                }
            })),
        )
        .await;

        if let Ok(mut guard) = self.inner.lock() {
            guard.active_signals.remove(job_id);
            if let Some(record) = guard.jobs.get_mut(job_id) {
                record.pid = None;
                let start = result.stderr_tail.len().saturating_sub(200);
                record.stderr_tail = result.stderr_tail[start..].to_vec();
            }
        }

        AttemptOutcome {
            exit_code: result.exit_code,
            canceled: result.canceled,
            stderr: result.stderr,
        }
    }

    async fn build_repair_argv(
        &self,
        record: &QueueJobRecord,
        guarded: &GuardedJob,
        failing_argv: &[String],
        raw_stderr: &str,
        options: &JobQueueOptions,
        guard_options: &GuardOptions,
    ) -> Result<Vec<String>, String> {
        let client = options
            .repair_client
            .as_ref()
            .ok_or_else(|| "No repair client configured.".to_string())?;
        let mut inputs: Vec<MediaProbeSummary> = Vec::new();
        for input_path in &guarded.input_paths {
            if let Ok(summary) = probe_media(&options.ffprobe_path, input_path).await {
                inputs.push(summary);
            }
        }
        let hardware = options
            .hardware
            .clone()
            .unwrap_or_else(HardwareCapabilityReport::software_only);
        let context = ProposeRepairContext {
            job: &record.job,
            resolved_argv: failing_argv,
            raw_stderr,
            inputs: &inputs,
            hardware: &hardware,
        };
        let proposal = propose_repair(client.as_ref(), &context, &guarded.input_paths, guard_options).await?;

        let repaired_job = JobSpec {
            argv: proposal.fixed_argv,
            output_file_name: Path::new(&guarded.output_path)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| record.job.output_file_name.clone()),
            ..record.job.clone()
        };
        let overwrite_options = GuardOptions {
            conflict_policy: Some(ConflictPolicy::Overwrite),
            allow_network_protocols: guard_options.allow_network_protocols,
        };
        let output_dir = Path::new(&guarded.output_path)
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| Path::new(&record.output_dir).to_path_buf());
        let temporary = validate_and_resolve_job(&repaired_job, &guarded.input_paths, &output_dir, &overwrite_options)
            .await
            .map_err(|error| error.message)?;
        // Keep the original resolved output path stable across repairs.
        let resolved = temporary
            .resolved_argv
            .into_iter()
            .map(|arg| {
                if arg == temporary.output_path {
                    guarded.output_path.clone()
                } else {
                    arg
                }
            })
            .collect();
        Ok(resolved)
    }

    /// Manual repair proposal for a failed job (does not re-run the job).
    pub async fn propose_manual_repair(
        &self,
        job_id: &str,
        client: Arc<dyn LlmClient>,
        hardware: Option<HardwareCapabilityReport>,
    ) -> Result<crate::schema::RepairProposal, String> {
        let (record, options) = {
            let guard = self.inner.lock().map_err(|_| "queue lock poisoned".to_string())?;
            let record = guard
                .jobs
                .get(job_id)
                .cloned()
                .ok_or_else(|| format!("Unknown job id \"{job_id}\"."))?;
            (record, guard.options.clone())
        };
        let mut inputs: Vec<MediaProbeSummary> = Vec::new();
        for input_path in &record.input_paths {
            if let Ok(summary) = probe_media(&options.ffprobe_path, input_path).await {
                inputs.push(summary);
            }
        }
        let guard_options = GuardOptions {
            conflict_policy: Some(ConflictPolicy::Overwrite),
            allow_network_protocols: options.allow_network_protocols,
        };
        let mut resolved_argv = record.job.argv.clone();
        if let Ok(guarded) = validate_and_resolve_job(
            &record.job,
            &record.input_paths,
            Path::new(&record.output_dir),
            &guard_options,
        )
        .await
        {
            resolved_argv = guarded.resolved_argv;
        }
        let raw_stderr = if record.stderr_tail.is_empty() {
            record.error.clone().unwrap_or_default()
        } else {
            record.stderr_tail.join("\n")
        };
        let effective_hardware = hardware
            .or_else(|| options.hardware.clone())
            .unwrap_or_else(HardwareCapabilityReport::software_only);
        let context = ProposeRepairContext {
            job: &record.job,
            resolved_argv: &resolved_argv,
            raw_stderr: &raw_stderr,
            inputs: &inputs,
            hardware: &effective_hardware,
        };
        propose_repair(client.as_ref(), &context, &record.input_paths, &guard_options).await
    }

    /// Remove all finished jobs from the queue. Returns an error when any job is
    /// still active.
    pub fn clear_finished(&self) -> Result<(), String> {
        {
            let mut guard = self.inner.lock().map_err(|_| "queue lock poisoned".to_string())?;
            if guard.jobs.values().any(|record| record.state.is_active()) {
                return Err("Cannot clear the queue while jobs are still active.".to_string());
            }
            guard.jobs.clear();
            guard.records.clear();
            guard.cancel_requested.clear();
        }
        self.notify.notify_waiters();
        Ok(())
    }
}

/// Seed a queue with a hardware report by probing `ffmpeg_path` once.
pub async fn probe_hardware_for_queue(ffmpeg_path: &str, timeout_ms: u64) -> HardwareCapabilityReport {
    detect_hardware_capabilities(ffmpeg_path, timeout_ms).await
}

/// Helper to create a trivial software-only JobSpec (used in tests / simple hosts).
pub fn software_job(id: &str, input_index: usize, output_file_name: &str) -> JobSpec {
    JobSpec {
        id: id.to_string(),
        title: format!("Remux {output_file_name}"),
        input_indices: vec![input_index],
        output_file_name: output_file_name.to_string(),
        output_ext: Path::new(output_file_name)
            .extension()
            .map(|ext| ext.to_string_lossy().into_owned())
            .unwrap_or_else(|| "mp4".to_string()),
        argv: vec![
            "-i".to_string(),
            format!("{{{{INPUT_{input_index}}}}}"),
            "-c".to_string(),
            "copy".to_string(),
            "{{OUTPUT}}".to_string(),
        ],
        risk_level: RiskLevel::Safe,
        explanation: "Stream copy remux.".to_string(),
    }
}
