//! Job queue: bounded concurrency (1..4), state machine, broadcast events,
//! pause / resume / cancel / retry / dispose, bounded auto-repair, and
//! dependency-aware scheduling for chained multi-step plans (upstream job
//! outputs referenced through `{{JOB_<id>_OUTPUT}}` / `{{CONCAT_LIST:...}}`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use tokio::sync::broadcast;
use tokio::sync::Notify;

use crate::guard::{
    cleanup_manifests, effective_dependencies, validate_and_resolve_job_with_upstreams,
    validate_job_spec, GuardOptions, GuardedJob, DEPENDENCY_FAILED_MESSAGE,
};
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

/// Outcome of a single executor invocation (either the real FFmpeg process or
/// an injected mock used by tests).
#[derive(Debug, Clone)]
pub struct ExecutorOutcome {
    pub exit_code: Option<i32>,
    pub canceled: bool,
    pub stderr: String,
}

/// Abstract job executor. The default implementation spawns the real FFmpeg
/// binary; tests can inject a mock to exercise dependency ordering, manifest
/// generation and cleanup without FFmpeg installed.
#[async_trait]
pub trait JobExecutor: Send + Sync {
    async fn execute(
        &self,
        ffmpeg_path: &str,
        resolved_argv: &[String],
        job_id: &str,
        queue: &JobQueue,
        cancel: CancelSignal,
        duration_sec: Option<f64>,
        kill_grace_ms: u64,
    ) -> ExecutorOutcome;
}

/// Default executor: real `ffmpeg` child process with progress + cancel.
pub struct FfmpegExecutor;

#[async_trait]
impl JobExecutor for FfmpegExecutor {
    async fn execute(
        &self,
        ffmpeg_path: &str,
        resolved_argv: &[String],
        job_id: &str,
        queue: &JobQueue,
        cancel: CancelSignal,
        duration_sec: Option<f64>,
        kill_grace_ms: u64,
    ) -> ExecutorOutcome {
        {
            if let Ok(mut guard) = queue.inner.lock() {
                guard.active_signals.insert(job_id.to_string(), cancel.clone());
            }
        }
        let queue_for_progress = queue.clone();
        let job_id_owned = job_id.to_string();
        let job_id_for_event = job_id.to_string();
        let queue_for_pid = queue.clone();
        let job_id_for_pid = job_id.to_string();
        let run_options = RunFfmpegOptions {
            duration_sec,
            cancel: Some(cancel),
            kill_grace_ms,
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
            ffmpeg_path,
            resolved_argv,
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

        if let Ok(mut guard) = queue.inner.lock() {
            guard.active_signals.remove(job_id);
            if let Some(record) = guard.jobs.get_mut(job_id) {
                record.pid = None;
                let start = result.stderr_tail.len().saturating_sub(200);
                record.stderr_tail = result.stderr_tail[start..].to_vec();
            }
        }

        ExecutorOutcome {
            exit_code: result.exit_code,
            canceled: result.canceled,
            stderr: result.stderr,
        }
    }
}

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
    /// Verification hook: confirms a produced output file is valid. Defaults to
    /// the real ffprobe-based `verify_output_media`; tests may inject a stub.
    pub verifier: Option<Arc<dyn OutputVerifier>>,
    /// Executor hook: defaults to the real FFmpeg process runner.
    pub executor: Option<Arc<dyn JobExecutor>>,
}

/// Abstract output verification (real `ffprobe` by default).
#[async_trait]
pub trait OutputVerifier: Send + Sync {
    async fn verify(&self, ffprobe_path: &str, output_path: &str) -> crate::runner::verify::VerifyOutputResult;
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
            verifier: None,
            executor: None,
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
    /// Resolved absolute output paths of jobs that reached `Succeeded`.
    succeeded_outputs: BTreeMap<String, String>,
    /// Jobs that were skipped because an upstream dependency failed or was
    /// canceled, with the message to record.
    failed_due_to_dependency: HashSet<String>,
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
                succeeded_outputs: BTreeMap::new(),
                failed_due_to_dependency: HashSet::new(),
            })),
            events,
            notify: Arc::new(Notify::new()),
            paused: Arc::new(AtomicBool::new(false)),
            disposed: Arc::new(AtomicBool::new(false)),
            pump_running: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Replace the executor hook (tests inject a mock).
    pub fn set_executor(&self, executor: Arc<dyn JobExecutor>) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.options.executor = Some(executor);
        }
    }

    /// Replace the verifier hook (tests inject a stub).
    pub fn set_verifier(&self, verifier: Arc<dyn OutputVerifier>) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.options.verifier = Some(verifier);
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
            validate_job_spec(&input.job, &input.input_paths, &options)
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
                // Downstream dependents of a canceled job fail immediately with
                // the dependency-failure message instead of lingering Queued.
                self.reconcile_dependencies();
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
            guard.failed_due_to_dependency.remove(job_id);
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
    /// respecting the configured concurrency limit, pause flag and dependency
    /// ordering (`depends_on`).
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
                // Propagate any upstream failures before picking work so a
                // dependent job whose upstream already failed is skipped
                // instead of waiting forever.
                self.reconcile_dependencies();
                let Some(job_id) = self.next_runnable_job() else {
                    break;
                };
                if !self.try_mark_running(&job_id) {
                    continue;
                }
                let queue = self.clone();
                let id = job_id.clone();
                tokio::spawn(async move {
                    queue.run_job(&id).await;
                    queue.reconcile_dependencies();
                    queue.notify.notify_waiters();
                });
            }
            tokio::select! {
                _ = self.notify.notified() => {},
                _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {},
            }
        }
    }

    /// Find the next queued job whose dependencies have ALL reached
    /// `Succeeded`, honouring the configured concurrency limit. Returns `None`
    /// when no job is currently runnable.
    fn next_runnable_job(&self) -> Option<String> {
        let guard = self.inner.lock().ok()?;
        let active_now = guard
            .jobs
            .values()
            .filter(|record| {
                matches!(
                    record.state,
                    QueueJobState::Running | QueueJobState::Verifying | QueueJobState::Repairing
                )
            })
            .count() as u32;
        if active_now >= guard.options.concurrency {
            return None;
        }
        guard
            .records
            .iter()
            .find(|id| {
                let Some(record) = guard.jobs.get(*id) else {
                    return false;
                };
                if record.state != QueueJobState::Queued {
                    return false;
                }
                effective_dependencies(&record.job).iter().all(|dep| {
                    guard
                        .jobs
                        .get(dep)
                        .map(|upstream| {
                            upstream.state == QueueJobState::Succeeded
                                && !guard.failed_due_to_dependency.contains(dep)
                        })
                        .unwrap_or(false)
                })
            })
            .cloned()
    }

    /// For every dependent job still `Queued`, skip it when any upstream
    /// dependency is `Failed` or `Canceled` (transitively: a job whose upstream
    /// was skipped for the same reason is also skipped). Runs on the pump and
    /// after each job completes.
    fn reconcile_dependencies(&self) {
        loop {
            let to_fail: Vec<(String, String)> = {
                let Ok(guard) = self.inner.lock() else {
                    return;
                };
                let mut out = Vec::new();
                for id in &guard.records {
                    let Some(record) = guard.jobs.get(id) else {
                        continue;
                    };
                    if record.state != QueueJobState::Queued || guard.cancel_requested.contains(id) {
                        continue;
                    }
                    let deps = effective_dependencies(&record.job);
                    if deps.is_empty() {
                        continue;
                    }
                    let upstream_failed = deps.iter().any(|dep| {
                        guard
                            .jobs
                            .get(dep)
                            .map(|upstream| {
                                matches!(
                                    upstream.state,
                                    QueueJobState::Failed | QueueJobState::Canceled
                                )
                            })
                            // A dependency not yet enqueued (out-of-order
                            // enqueue) simply blocks this job rather than
                            // failing it prematurely.
                            .unwrap_or(false)
                    });
                    if upstream_failed {
                        out.push((id.clone(), DEPENDENCY_FAILED_MESSAGE.to_string()));
                    }
                }
                out
            };
            if to_fail.is_empty() {
                return;
            }
            for (job_id, message) in to_fail {
                {
                    if let Ok(mut guard) = self.inner.lock() {
                        guard.failed_due_to_dependency.insert(job_id.clone());
                    }
                }
                self.set_error(&job_id, &message);
                self.emit(QueueEvent::error(&job_id, message));
                self.transition(&job_id, QueueJobState::Failed);
            }
        }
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
        let (record, options, upstream_outputs) = {
            let Ok(guard) = self.inner.lock() else {
                return;
            };
            let Some(record) = guard.jobs.get(job_id).cloned() else {
                return;
            };
            let upstream: BTreeMap<String, String> = effective_dependencies(&record.job)
                .into_iter()
                .filter_map(|dep| {
                    guard
                        .succeeded_outputs
                        .get(&dep)
                        .map(|path| (dep.clone(), path.clone()))
                })
                .collect();
            (record, guard.options.clone(), upstream)
        };
        if self.is_cancel_requested(job_id) {
            self.transition(job_id, QueueJobState::Canceled);
            return;
        }

        let guard_options = GuardOptions {
            conflict_policy: options.conflict_policy,
            allow_network_protocols: options.allow_network_protocols,
        };
        let guarded = match validate_and_resolve_job_with_upstreams(
            &record.job,
            &record.input_paths,
            Path::new(&record.output_dir),
            &guard_options,
            &upstream_outputs,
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
            // Succeeded via skip: record the output for downstream placeholders
            // but never delete a pre-existing file as an "intermediate".
            self.record_output_and_cleanup(job_id, &guarded.output_path, false);
            self.transition(job_id, QueueJobState::Succeeded);
            return;
        }

        let input_duration = self.resolve_duration(&guarded, &options).await;
        self.emit(QueueEvent::log(job_id, guarded.resolved_argv.clone()));

        let mut current_argv = guarded.resolved_argv.clone();
        let mut all_manifests: Vec<std::path::PathBuf> = guarded.manifest_paths.clone();
        let max_repair_attempts = options.max_repair_attempts.min(5);
        let mut finished = false;

        for attempt_index in 0..=max_repair_attempts {
            if self.is_cancel_requested(job_id) {
                self.transition(job_id, QueueJobState::Canceled);
                finished = true;
                break;
            }

            let outcome = self.execute_once(job_id, &options, &current_argv, input_duration).await;
            if outcome.canceled || self.is_cancel_requested(job_id) {
                self.transition(job_id, QueueJobState::Canceled);
                finished = true;
                break;
            }

            let last_stderr: String = if outcome.exit_code == Some(0) {
                self.transition(job_id, QueueJobState::Verifying);
                let verification = match &options.verifier {
                    Some(verifier) => verifier.verify(&options.ffprobe_path, &guarded.output_path).await,
                    None => verify_output_media(&options.ffprobe_path, &guarded.output_path).await,
                };
                if self.is_cancel_requested(job_id) {
                    self.transition(job_id, QueueJobState::Canceled);
                    finished = true;
                    break;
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
                        self.record_output_and_cleanup(job_id, &guarded.output_path, true);
                        self.transition(job_id, QueueJobState::Succeeded);
                        finished = true;
                        break;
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
                finished = true;
                break;
            }

            let repair_attempt = {
                let Ok(mut guard) = self.inner.lock() else {
                    finished = true;
                    break;
                };
                match guard.jobs.get_mut(job_id) {
                    Some(entry) => {
                        entry.repair_attempts += 1;
                        entry.repair_attempts
                    }
                    None => {
                        finished = true;
                        break;
                    }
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
            let (fixed_argv, repair_manifests) = match self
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
                Ok(result) => result,
                Err(error) => {
                    self.fail(job_id, format!("Repair failed: {error}"));
                    finished = true;
                    break;
                }
            };

            if self.is_cancel_requested(job_id) {
                cleanup_manifests(&repair_manifests).await;
                self.transition(job_id, QueueJobState::Canceled);
                finished = true;
                break;
            }
            all_manifests.extend(repair_manifests);
            current_argv = fixed_argv;
            self.transition(job_id, QueueJobState::Running);
            self.emit(QueueEvent::log(job_id, current_argv.clone()));
        }

        // Remove every temporary concat manifest immediately, whatever the
        // outcome (success, failure or cancellation).
        cleanup_manifests(&all_manifests).await;
        cleanup_manifests(&guarded.manifest_paths).await;

        if !finished {
            self.transition(job_id, QueueJobState::Failed);
        }
    }

    /// Record a succeeded job's output for downstream placeholders, and clean
    /// up temporary intermediate segment files once every downstream consumer
    /// succeeded. Must be called BEFORE transitioning the job to `Succeeded`
    /// (the pump only schedules dependents after `Succeeded`).
    ///
    /// `allow_cleanup` is false for outputs that were skipped (pre-existing
    /// files) so user data is never deleted.
    fn record_output_and_cleanup(&self, job_id: &str, output_path: &str, allow_cleanup: bool) {
        let intermediates_to_clean: Vec<String> = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard
                .succeeded_outputs
                .insert(job_id.to_string(), output_path.to_string());
            if !allow_cleanup {
                return;
            }
            // Note: `job_id` is the job that just passed verification but has
            // not yet been transitioned to `Succeeded`; treat it as succeeded
            // when checking whether every consumer of an intermediate is done.
            let is_done = |consumer: &QueueJobRecord| -> bool {
                consumer.id == job_id || consumer.state == QueueJobState::Succeeded
            };
            let mut cleanup = Vec::new();
            for id in &guard.records {
                let Some(record) = guard.jobs.get(id) else {
                    continue;
                };
                if !record.job.intermediate {
                    continue;
                }
                if record.state != QueueJobState::Succeeded && id != job_id {
                    continue;
                }
                let consumers: Vec<&QueueJobRecord> = guard
                    .records
                    .iter()
                    .filter_map(|other| guard.jobs.get(other))
                    .filter(|other| effective_dependencies(&other.job).iter().any(|dep| dep == id))
                    .collect();
                if consumers.is_empty() {
                    continue;
                }
                if consumers.iter().all(|consumer| is_done(*consumer)) {
                    if let Some(path) = guard.succeeded_outputs.get(id).cloned() {
                        cleanup.push(path);
                    }
                }
            }
            cleanup
        };
        // Delete files best-effort outside the lock.
        for path in intermediates_to_clean {
            let _ = std::fs::remove_file(&path);
        }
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
        self.reconcile_dependencies();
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
        let outcome = match &options.executor {
            Some(executor) => {
                executor
                    .execute(
                        &options.ffmpeg_path,
                        argv,
                        job_id,
                        self,
                        signal.clone(),
                        duration_sec,
                        options.kill_grace_ms,
                    )
                    .await
            }
            None => {
                FfmpegExecutor
                    .execute(
                        &options.ffmpeg_path,
                        argv,
                        job_id,
                        self,
                        signal.clone(),
                        duration_sec,
                        options.kill_grace_ms,
                    )
                    .await
            }
        };
        AttemptOutcome {
            exit_code: outcome.exit_code,
            canceled: outcome.canceled,
            stderr: outcome.stderr,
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
    ) -> Result<(Vec<String>, Vec<std::path::PathBuf>), String> {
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
        let upstream: BTreeMap<String, String> = effective_dependencies(&record.job)
            .into_iter()
            .filter_map(|dep| {
                self.inner
                    .lock()
                    .ok()
                    .and_then(|guard| guard.succeeded_outputs.get(&dep).cloned())
                    .map(|path| (dep.clone(), path))
            })
            .collect();
        let temporary = validate_and_resolve_job_with_upstreams(
            &repaired_job,
            &guarded.input_paths,
            &output_dir,
            &overwrite_options,
            &upstream,
        )
        .await
        .map_err(|error| error.message)?;
        let repair_manifests = temporary.manifest_paths.clone();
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
        Ok((resolved, repair_manifests))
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
        let upstream: BTreeMap<String, String> = effective_dependencies(&record.job)
            .into_iter()
            .filter_map(|dep| {
                self.inner
                    .lock()
                    .ok()
                    .and_then(|guard| guard.succeeded_outputs.get(&dep).cloned())
                    .map(|path| (dep.clone(), path))
            })
            .collect();
        if let Ok(guarded) = validate_and_resolve_job_with_upstreams(
            &record.job,
            &record.input_paths,
            Path::new(&record.output_dir),
            &guard_options,
            &upstream,
        )
        .await
        {
            resolved_argv = guarded.resolved_argv;
            cleanup_manifests(&guarded.manifest_paths).await;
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
            guard.succeeded_outputs.clear();
            guard.failed_due_to_dependency.clear();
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
    JobSpec::standalone(
        id,
        format!("Remux {output_file_name}"),
        vec![input_index],
        output_file_name,
        Path::new(output_file_name)
            .extension()
            .map(|ext| ext.to_string_lossy().into_owned())
            .unwrap_or_else(|| "mp4".to_string()),
        vec![
            "-i".to_string(),
            format!("{{{{INPUT_{input_index}}}}}"),
            "-c".to_string(),
            "copy".to_string(),
            "{{OUTPUT}}".to_string(),
        ],
        RiskLevel::Safe,
        "Stream copy remux.".to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::verify::VerifyOutputResult;
    use crate::schema::{PlanMode, VerificationSummary};
    use std::time::Duration;

    #[derive(Debug, Clone)]
    struct ExecLog {
        job_id: String,
        argv: Vec<String>,
        manifest_path: Option<String>,
        manifest_content: Option<String>,
    }

    /// Mock executor: records argv + manifest content, optionally fails chosen
    /// jobs, and writes a non-empty file at the resolved output path.
    struct MockExecutor {
        log: Mutex<Vec<ExecLog>>,
        failing: HashSet<String>,
        delay_ms: u64,
    }

    struct MockVerifier;

    #[async_trait]
    impl OutputVerifier for MockVerifier {
        async fn verify(&self, _ffprobe_path: &str, output_path: &str) -> VerifyOutputResult {
            let exists = tokio::fs::metadata(output_path)
                .await
                .map(|m| m.is_file() && m.len() > 0)
                .unwrap_or(false);
            let summary = VerificationSummary {
                output_path: output_path.to_string(),
                size_bytes: if exists { 128 } else { 0 },
                duration_sec: Some(10.0),
                video_streams: if exists { 1 } else { 0 },
                audio_streams: if exists { 1 } else { 0 },
                subtitle_streams: 0,
                valid: exists,
            };
            VerifyOutputResult {
                valid: exists,
                summary: Some(summary),
                probe: None,
                reason: if exists { None } else { Some("Output file does not exist.".into()) },
            }
        }
    }

    #[async_trait]
    impl JobExecutor for MockExecutor {
        async fn execute(
            &self,
            _ffmpeg_path: &str,
            resolved_argv: &[String],
            job_id: &str,
            _queue: &JobQueue,
            _cancel: CancelSignal,
            _duration_sec: Option<f64>,
            _kill_grace_ms: u64,
        ) -> ExecutorOutcome {
            if self.delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(self.delay_ms)).await;
            }
            // Inspect the concat manifest if this is a concat-demuxer job.
            let mut manifest_path = None;
            let mut manifest_content = None;
            for window in resolved_argv.windows(2) {
                if window[0] == "-i" && resolved_argv.contains(&"concat".to_string()) {
                    let candidate = &window[1];
                    if candidate.ends_with(".txt") && Path::new(candidate).exists() {
                        manifest_path = Some(candidate.clone());
                        manifest_content = tokio::fs::read_to_string(candidate).await.ok();
                    }
                }
            }
            self.log.lock().unwrap().push(ExecLog {
                job_id: job_id.to_string(),
                argv: resolved_argv.to_vec(),
                manifest_path,
                manifest_content,
            });
            if self.failing.contains(job_id) {
                return ExecutorOutcome {
                    exit_code: Some(1),
                    canceled: false,
                    stderr: format!("mock failure for {job_id}"),
                };
            }
            // Write a non-empty output file at the last non-flag argument.
            let output_path = resolved_argv
                .iter()
                .rev()
                .find(|arg| !arg.starts_with('-'))
                .cloned()
                .unwrap_or_default();
            if !output_path.is_empty() {
                if let Some(parent) = Path::new(&output_path).parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::write(&output_path, b"mock-output-bytes");
            }
            ExecutorOutcome {
                exit_code: Some(0),
                canceled: false,
                stderr: String::new(),
            }
        }
    }

    fn remove_range_jobs() -> Vec<JobSpec> {
        let mut seg0 = JobSpec::standalone(
            "seg_0",
            "截取保留片段 1",
            vec![0],
            "DSOD-041_part1.mp4",
            "mp4",
            vec![
                "-ss", "00:00:00", "-i", "{{INPUT_0}}", "-to", "01:09:00", "-c", "copy",
                "-avoid_negative_ts", "make_zero", "{{OUTPUT}}",
            ]
            .into_iter()
            .map(String::from)
            .collect(),
            RiskLevel::Safe,
            "保留开头片段",
        );
        seg0.intermediate = true;
        let mut seg1 = JobSpec::standalone(
            "seg_1",
            "截取保留片段 2",
            vec![0],
            "DSOD-041_part2.mp4",
            "mp4",
            vec![
                "-ss", "01:23:39", "-i", "{{INPUT_0}}", "-c", "copy",
                "-avoid_negative_ts", "make_zero", "{{OUTPUT}}",
            ]
            .into_iter()
            .map(String::from)
            .collect(),
            RiskLevel::Safe,
            "保留片尾片段",
        );
        seg1.intermediate = true;
        let concat = JobSpec {
            id: "concat".into(),
            title: "无损拼接保留片段".into(),
            input_indices: vec![],
            output_file_name: "DSOD-041_edited.mp4".into(),
            output_ext: "mp4".into(),
            argv: vec![
                "-f", "concat", "-safe", "0", "-i", "{{CONCAT_LIST:seg_0,seg_1}}",
                "-c", "copy", "-movflags", "+faststart", "{{OUTPUT}}",
            ]
            .into_iter()
            .map(String::from)
            .collect(),
            risk_level: RiskLevel::Safe,
            explanation: "无损拼接".into(),
            depends_on: vec!["seg_0".into(), "seg_1".into()],
            intermediate: false,
        };
        vec![seg0, seg1, concat]
    }

    async fn wait_until_terminal(queue: &JobQueue, timeout_ms: u64) {
        let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            let jobs = queue.list();
            if !jobs.is_empty() && jobs.iter().all(|job| !job.state.is_active()) {
                return;
            }
            if std::time::Instant::now() > deadline {
                panic!("queue did not settle: {:?}", jobs.iter().map(|j| (j.id.clone(), j.state)).collect::<Vec<_>>());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    fn temp_workdir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("morf-queue-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn enqueue_plan(queue: &JobQueue, jobs: Vec<JobSpec>, input: &str, output_dir: &str) {
        for job in jobs {
            queue
                .enqueue(QueuedJobInput {
                    job,
                    input_paths: vec![input.to_string()],
                    output_dir: output_dir.to_string(),
                    input_summaries: Vec::new(),
                })
                .unwrap();
        }
    }

    #[tokio::test]
    async fn chained_plan_respects_dependency_order_and_cleans_intermediates_and_manifest() {
        let dir = temp_workdir("chain");
        let input = dir.join("DSOD-041.mp4");
        std::fs::write(&input, b"source").unwrap();
        let out_dir = dir.join("out");
        std::fs::create_dir_all(&out_dir).unwrap();

        let mut options = JobQueueOptions::new("ffmpeg", "ffprobe");
        options.concurrency = 4; // dependents must still wait for ALL upstreams
        let executor = Arc::new(MockExecutor {
            log: Mutex::new(Vec::new()),
            failing: HashSet::new(),
            delay_ms: 15,
        });
        options.executor = Some(executor.clone());
        options.verifier = Some(Arc::new(MockVerifier));
        let queue = JobQueue::new(options);
        let pump_queue = queue.clone();
        tokio::spawn(async move { pump_queue.run_pump().await });

        enqueue_plan(
            &queue,
            remove_range_jobs(),
            &input.to_string_lossy(),
            &out_dir.to_string_lossy(),
        );
        queue.notify.notify_waiters();
        wait_until_terminal(&queue, 10_000).await;

        let seg0 = queue.get_job("seg_0").unwrap();
        let seg1 = queue.get_job("seg_1").unwrap();
        let concat = queue.get_job("concat").unwrap();
        assert_eq!(seg0.state, QueueJobState::Succeeded, "{:?}", seg0.error);
        assert_eq!(seg1.state, QueueJobState::Succeeded, "{:?}", seg1.error);
        assert_eq!(concat.state, QueueJobState::Succeeded, "{:?}", concat.error);

        // Concat ran last and received a real manifest listing both segments.
        let log = executor.log.lock().unwrap().clone();
        assert_eq!(log.len(), 3);
        assert_eq!(log[2].job_id, "concat");
        let manifest_path = log[2].manifest_path.clone().expect("concat manifest path");
        let manifest_content = log[2].manifest_content.clone().expect("manifest content read while running");
        let part1 = out_dir.join("DSOD-041_part1.mp4");
        let part2 = out_dir.join("DSOD-041_part2.mp4");
        assert!(manifest_content.contains(&part1.to_string_lossy().to_string().replace('\\', "/")));
        assert!(manifest_content.contains(&part2.to_string_lossy().to_string().replace('\\', "/")));
        assert_eq!(manifest_content.lines().count(), 2);
        assert!(log[2].argv.contains(&manifest_path));

        // Final output survives; intermediates and manifest are cleaned up.
        assert!(out_dir.join("DSOD-041_edited.mp4").exists());
        assert!(!part1.exists(), "intermediate part1 should be auto-deleted");
        assert!(!part2.exists(), "intermediate part2 should be auto-deleted");
        assert!(!Path::new(&manifest_path).exists(), "concat manifest should be removed");

        queue.dispose();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn downstream_fails_with_message_when_upstream_fails() {
        let dir = temp_workdir("failprop");
        let input = dir.join("src.mp4");
        std::fs::write(&input, b"source").unwrap();
        let out_dir = dir.join("out");
        std::fs::create_dir_all(&out_dir).unwrap();

        let mut options = JobQueueOptions::new("ffmpeg", "ffprobe");
        options.concurrency = 2;
        let executor = Arc::new(MockExecutor {
            log: Mutex::new(Vec::new()),
            failing: HashSet::from(["seg_1".to_string()]),
            delay_ms: 5,
        });
        options.executor = Some(executor.clone());
        options.verifier = Some(Arc::new(MockVerifier));
        let queue = JobQueue::new(options);
        let pump_queue = queue.clone();
        tokio::spawn(async move { pump_queue.run_pump().await });

        enqueue_plan(
            &queue,
            remove_range_jobs(),
            &input.to_string_lossy(),
            &out_dir.to_string_lossy(),
        );
        queue.notify.notify_waiters();
        wait_until_terminal(&queue, 10_000).await;

        assert_eq!(queue.get_job("seg_0").unwrap().state, QueueJobState::Succeeded);
        assert_eq!(queue.get_job("seg_1").unwrap().state, QueueJobState::Failed);
        let concat = queue.get_job("concat").unwrap();
        assert_eq!(concat.state, QueueJobState::Failed);
        assert_eq!(concat.error.as_deref(), Some(DEPENDENCY_FAILED_MESSAGE));
        // The failed concat never ran FFmpeg.
        let log = executor.log.lock().unwrap().clone();
        assert!(log.iter().all(|entry| entry.job_id != "concat"));
        // Succeeded intermediate seg_0 is NOT deleted because its consumer failed.
        assert!(out_dir.join("DSOD-041_part1.mp4").exists());

        queue.dispose();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn canceling_queued_upstream_propagates_failure_to_dependents() {
        let dir = temp_workdir("cancelprop");
        let input = dir.join("src.mp4");
        std::fs::write(&input, b"source").unwrap();
        let out_dir = dir.join("out");
        std::fs::create_dir_all(&out_dir).unwrap();

        let mut options = JobQueueOptions::new("ffmpeg", "ffprobe");
        options.executor = Some(Arc::new(MockExecutor {
            log: Mutex::new(Vec::new()),
            failing: HashSet::new(),
            delay_ms: 0,
        }));
        options.verifier = Some(Arc::new(MockVerifier));
        let queue = JobQueue::new(options);
        queue.pause(); // keep everything Queued until we cancel

        enqueue_plan(
            &queue,
            remove_range_jobs(),
            &input.to_string_lossy(),
            &out_dir.to_string_lossy(),
        );
        queue.cancel_job("seg_1");
        assert_eq!(queue.get_job("seg_1").unwrap().state, QueueJobState::Canceled);
        let concat = queue.get_job("concat").unwrap();
        assert_eq!(concat.state, QueueJobState::Failed);
        assert_eq!(concat.error.as_deref(), Some(DEPENDENCY_FAILED_MESSAGE));
        assert_eq!(queue.get_job("seg_0").unwrap().state, QueueJobState::Queued);
        queue.dispose();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn job_output_placeholder_resolves_to_upstream_output_path() {
        let dir = temp_workdir("jobout");
        let input = dir.join("src.mp4");
        std::fs::write(&input, b"source").unwrap();
        let out_dir = dir.join("out");
        std::fs::create_dir_all(&out_dir).unwrap();

        let mut seg = JobSpec::standalone(
            "seg_0",
            "截取",
            vec![0],
            "part1.mp4",
            "mp4",
            vec!["-i", "{{INPUT_0}}", "-c", "copy", "{{OUTPUT}}"]
                .into_iter()
                .map(String::from)
                .collect(),
            RiskLevel::Safe,
            "",
        );
        seg.intermediate = true;
        let follow_up = JobSpec {
            id: "encode".into(),
            title: "转码".into(),
            input_indices: vec![],
            output_file_name: "final.mp4".into(),
            output_ext: "mp4".into(),
            argv: vec!["-i", "{{JOB_seg_0_OUTPUT}}", "-c", "copy", "{{OUTPUT}}"]
                .into_iter()
                .map(String::from)
                .collect(),
            risk_level: RiskLevel::Safe,
            explanation: String::new(),
            depends_on: vec!["seg_0".into()],
            intermediate: false,
        };

        let mut options = JobQueueOptions::new("ffmpeg", "ffprobe");
        options.concurrency = 2;
        let executor = Arc::new(MockExecutor {
            log: Mutex::new(Vec::new()),
            failing: HashSet::new(),
            delay_ms: 5,
        });
        options.executor = Some(executor.clone());
        options.verifier = Some(Arc::new(MockVerifier));
        let queue = JobQueue::new(options);
        let pump_queue = queue.clone();
        tokio::spawn(async move { pump_queue.run_pump().await });

        enqueue_plan(&queue, vec![seg, follow_up], &input.to_string_lossy(), &out_dir.to_string_lossy());
        queue.notify.notify_waiters();
        wait_until_terminal(&queue, 10_000).await;

        assert_eq!(queue.get_job("encode").unwrap().state, QueueJobState::Succeeded);
        let log = executor.log.lock().unwrap().clone();
        let encode_log = log.iter().find(|entry| entry.job_id == "encode").unwrap();
        assert!(encode_log.argv.contains(&out_dir.join("part1.mp4").to_string_lossy().to_string()));
        assert!(!encode_log.argv.iter().any(|arg| arg.contains("{{JOB_")));
        // part1 is intermediate with a succeeded consumer -> cleaned up.
        assert!(!out_dir.join("part1.mp4").exists());
        assert!(out_dir.join("final.mp4").exists());

        queue.dispose();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concat_manifest_is_removed_even_when_concat_fails() {
        let dir = temp_workdir("manifestfail");
        let input = dir.join("src.mp4");
        std::fs::write(&input, b"source").unwrap();
        let out_dir = dir.join("out");
        std::fs::create_dir_all(&out_dir).unwrap();

        let mut options = JobQueueOptions::new("ffmpeg", "ffprobe");
        options.concurrency = 2;
        let executor = Arc::new(MockExecutor {
            log: Mutex::new(Vec::new()),
            failing: HashSet::from(["concat".to_string()]),
            delay_ms: 5,
        });
        options.executor = Some(executor.clone());
        options.verifier = Some(Arc::new(MockVerifier));
        let queue = JobQueue::new(options);
        let pump_queue = queue.clone();
        tokio::spawn(async move { pump_queue.run_pump().await });

        enqueue_plan(
            &queue,
            remove_range_jobs(),
            &input.to_string_lossy(),
            &out_dir.to_string_lossy(),
        );
        queue.notify.notify_waiters();
        wait_until_terminal(&queue, 10_000).await;

        assert_eq!(queue.get_job("concat").unwrap().state, QueueJobState::Failed);
        let log = executor.log.lock().unwrap().clone();
        let concat_log = log.iter().find(|entry| entry.job_id == "concat").unwrap();
        let manifest_path = concat_log.manifest_path.clone().unwrap();
        assert!(!Path::new(&manifest_path).exists(), "manifest must be removed after failure");

        queue.dispose();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn plan_mode_enum_is_serializable() {
        assert_eq!(serde_json::to_string(&PlanMode::MergeAll).unwrap(), "\"merge_all\"");
    }
}
