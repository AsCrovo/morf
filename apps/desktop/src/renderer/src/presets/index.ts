/**
 * Self-contained frontend preset subsystem barrel.
 * Consumers (`App`, `PromptConsole`, `PlanReviewCard`, `useMorfStore`, tests)
 * should import preset UI, helpers, and registry definitions from here.
 */
export { PRESET_CATEGORY_LABEL, renderPromptTemplate } from '../lib/format';
export {
  PresetEditorForm,
  defaultEditorDraft,
  editorDraftFromPreset,
  isEditorDraftValid,
  presetFromEditorDraft,
  type EditorDraft,
  type ParameterDraft,
  type PresetEditorFormProps,
} from './PresetEditorForm';
export { PresetsDrawer } from './PresetsDrawer';
export {
  SCENARIO_CHIPS,
  createEmptyCustomPresetDraft,
  createPresetDraftFromPlan,
  defaultPresetParams,
  formatPresetPrompt,
  getPresetUiSpec,
  getQuickMultiRangePreset,
  getQuickPromptPresets,
  isMultiRangePreset,
  isTimeRangePreset,
  isTimeRangeSyncTarget,
  presetNeedsDurations,
  type PresetEditorType,
  type PresetUiSpec,
  type ScenarioChip,
} from './registry';
export {
  TimeRangeBuilder,
  parseTimeToSegment,
  segmentFromRangeText,
  type TimeRangeBuilderProps,
  type TimeRangeFillParams,
  type TimeRangeOfflineParams,
} from './TimeRangeBuilder';
export {
  DEFAULT_TIME_RANGE_END_SECONDS,
  DEFAULT_TIME_RANGE_MODE,
  MAX_TIME_RANGE_SECONDS,
  MAX_TIME_RANGE_SEGMENTS,
  buildTimeRangePrompt,
  defaultTimeRangeSegment,
  nextTimeRangeSegment,
  parseTimeRangeModeParam,
  parseTimeRangesParam,
  segmentEndSeconds,
  segmentEndText,
  segmentFromSeconds,
  segmentRangeText,
  segmentStartSeconds,
  segmentStartText,
  serializeTimeRangesParam,
  timeRangeWarnings,
  validateTimeRangeSegments,
  validateTimeRangeState,
  type TimeRangeMode,
  type TimeRangeParam,
  type TimeRangeSegment,
  type TimeRangeValidationOptions,
  type TimeRangeValidationResult,
} from './time-range';
