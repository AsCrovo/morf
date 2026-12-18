/* Schema & types */
export * from './schema/index.js';

/* Environment discovery */
export { discoverBinaries, runExecutable, parseVersionString } from './env/index.js';
export type {
  BinaryInfo,
  BinaryDiscoveryResult,
  DiscoverBinariesOptions,
  ExecOptions,
  ExecResult,
} from './env/index.js';
export {
  downloadFfmpegBinaries,
  normalizeZipEntryPath,
  FfmpegDownloadError,
  DEFAULT_FFMPEG_DOWNLOAD_URL,
} from './env/downloader.js';
export type {
  DownloadFfmpegOptions,
  FfmpegDownloadProgress,
  FfmpegDownloadStage,
} from './env/downloader.js';

/* Media probing */
export {
  probeMedia,
  normalizeFfprobeJson,
  parseFrameRate,
  inferBitDepth,
  detectHdr,
} from './probe/media.js';

/* Hardware capability detection */
export {
  detectHardwareCapabilities,
  extractHardwareEncoders,
} from './probe/hardware.js';
export type { DetectHardwareOptions } from './probe/hardware.js';

/* Safety guard */
export {
  validateJobSpec,
  validateAndResolveJob,
  resolveSafeOutputPath,
  GuardError,
  INPUT_PLACEHOLDER_REGEX,
  OUTPUT_PLACEHOLDER,
} from './guard/index.js';
export type { GuardOptions, GuardedJob } from './guard/index.js';

/* Planner & LLM providers */
export {
  generatePlan,
  extractJsonObject,
} from './planner/index.js';
export type { GeneratePlanInput } from './planner/index.js';
export {
  OpenAiCompatibleProvider,
  OllamaProvider,
  AnthropicProvider,
  GeminiProvider,
  createProvider,
} from './planner/providers.js';
export type {
  ChatMessage,
  GenerateStructuredRequest,
  LLMClient,
  ProviderRuntimeOptions,
} from './planner/providers.js';
export {
  PLANNER_SYSTEM_PROMPT,
  buildPlannerMessages,
  buildRepairMessages,
} from './planner/prompt.js';

/* Repair */
export { cleanStderr, proposeRepair } from './repair/index.js';
export type { ProposeRepairContext } from './repair/index.js';

/* Runner */
export {
  ProgressParser,
  parseBitrateToKbps,
  parseClockToSeconds,
} from './runner/progress.js';
export type { ProgressParserOptions, ProgressSample, ProgressPayload } from './runner/progress.js';
export { runFfmpegProcess, buildFinalArgv } from './runner/process.js';
export type { RunFfmpegOptions, RunFfmpegResult, FfmpegRunnerHandle } from './runner/process.js';
export { verifyOutputMedia } from './runner/verify.js';
export type { VerifyOutputResult } from './runner/verify.js';
export { JobQueue } from './runner/queue.js';
export type { JobQueueOptions, QueuedJobInput, QueueJobRecord } from './runner/queue.js';

/* Presets */
export {
  renderPreset,
  renderAndGuardPreset,
  exportPresetsJson,
  importPresetsJson,
} from './presets/index.js';
export { BUILTIN_PRESETS } from './presets/builtins.js';
