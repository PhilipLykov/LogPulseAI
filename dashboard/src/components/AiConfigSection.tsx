import { useEffect, useState, useCallback, useRef } from 'react';
import { NumericInput } from './NumericInput';
import { ModelProfilePicker, ModelSuggestions, ReasoningHint } from './ModelProfiles';
import { formatEuDateTime } from '../utils/dateTime';
import {
  type AiConfigResponse, type ModelProfile, fetchAiConfig, updateAiConfig, resumeAiProvider, applyModelProfile,
  type AiPromptsResponse, fetchAiPrompts, updateAiPrompts,
  type AckConfigResponse, fetchAckConfig, updateAckConfig,
  type TokenOptimizationConfig, type TokenOptResponse,
  fetchTokenOptConfig, updateTokenOptConfig, invalidateScoreCache,
  type MetaAnalysisConfig, type MetaAnalysisConfigResponse,
  fetchMetaAnalysisConfig, updateMetaAnalysisConfig,
  type CriterionGuidelinesResponse,
  fetchCriterionGuidelines, updateCriterionGuidelines,
  type PipelineConfig, type PipelineConfigResponse, type VectorIndexDiagnostics,
  ApiResponseError, captureSession, fetchPipelineConfig, updatePipelineConfig,
  type TaskModelConfig, type TaskModelConfigResponse,
  fetchTaskModelConfig, updateTaskModelConfig,
} from '../api';

interface AiConfigSectionProps {
  canManage: boolean;
  onAuthError: () => void;
}

const PROMPT_LABELS = { scoring: 'Scoring', meta: 'Meta-analysis', rag: 'Ask Question' };
type PromptType = keyof typeof PROMPT_LABELS;
type Drafts = Record<string, { value: string }>;

const PIPE_FIELDS = {
  pipeline_min_interval_minutes: 'Active interval', pipeline_max_interval_minutes: 'Idle interval',
  window_minutes: 'Analysis window', scoring_chunk_size: 'Scoring chunk size',
  effective_score_meta_weight: 'Meta-analysis weight', effective_score_mode: 'Effective score mode',
  multiline_reassembly: 'Multiline reassembly', normalize_sql_statements: 'SQL normalization',
  max_future_drift_seconds: 'Maximum clock drift', max_event_message_length: 'Maximum message length',
} satisfies Partial<Record<keyof PipelineConfig, string>>;
type PipeField = keyof typeof PIPE_FIELDS;
const pipeFields = Object.keys(PIPE_FIELDS) as PipeField[];

function pipelineValues(config: PipelineConfig): PipelineConfig {
  return { ...config, effective_score_mode: config.effective_score_mode === 'guarded' ? 'guarded' : 'blend' };
}

function pipelineDiff(saved: PipelineConfig, draft: PipelineConfig): Partial<PipelineConfig> {
  return Object.fromEntries(pipeFields.filter(k => draft[k] !== undefined && draft[k] !== saved[k])
    .map(k => [k, draft[k]]));
}

function healthPause(health: AiConfigResponse['provider_health']) {
  return health?.state === 'paused' ? { reason: health.reason, until: health.pause_until } : null;
}

function pipelinePause(pipe: PipelineConfigResponse, ai: AiConfigResponse) {
  const pause = pipe.queue?.diagnostics?.provider_pause;
  // An explicit null means there is no active pause. A legacy health record can outlive its cooldown.
  return pause === undefined ? healthPause(ai.provider_health) : pause;
}

// Diagnostics are a point-in-time read. Only display known states and causes,
// never a worker exception or an invalid timestamp echoed by the date formatter.
function VectorIndexStatus({ index, observedAt }: { index: VectorIndexDiagnostics; observedAt?: string }) {
  const { state, failures, reason } = index;
  if (state === 'disabled') return null;
  const failing = state === 'stalled' || state === 'retrying';
  const healthy = state === 'idle' || state === 'indexing';
  const label = failing || healthy || state === 'starting' ? state : 'status unknown';
  const cause = reason === 'encoding' ? 'text encoding' : reason === 'timeout' ? 'timeout'
    : reason === 'database' ? 'database' : '';
  const time = (value: string | null | undefined) =>
    typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value) : null;
  const since = time(index.since);
  const observed = time(observedAt);
  const minutes = since && observed ? Math.floor((observed.getTime() - since.getTime()) / 60_000) : 0;
  const recovered = healthy && time(index.recovered_at);
  const lastSuccess = (failing || healthy) && time(index.last_success_at);
  return (
    <p className="form-hint vector-index-status" role="status">
      <strong className={state === 'stalled' ? 'queue-failed' : undefined}>Vector search index · {label}</strong>
      {(failing || state === 'starting') && since && <> since {formatEuDateTime(since)}
        {minutes > 0 && <> ({minutes} min at snapshot)</>}</>}
      {failing && Number.isSafeInteger(failures) && failures > 0 &&
        <> · {failures.toLocaleString()} {failures === 1 ? 'failure' : 'failures'}</>}
      {failing && cause && <> · {cause}</>}
      {recovered && <> · Recovered at {formatEuDateTime(recovered)}</>}
      {lastSuccess && (!recovered || lastSuccess.getTime() > recovered.getTime()) &&
        <> · Last success at {formatEuDateTime(lastSuccess)}</>}.
      {state === 'stalled' && <> Vector search is unavailable. Ask AI falls back to standard search.
        The analysis queue and Telegram run independently.</>}
    </p>
  );
}

const CRITERION_LABELS: Record<string, string> = {
  it_security: 'IT Security',
  performance_degradation: 'Performance Degradation',
  failure_prediction: 'Failure Prediction',
  anomaly: 'Anomaly / Unusual Patterns',
  compliance_audit: 'Compliance / Audit',
  operational_risk: 'Operational Risk',
};

const DEFAULT_REASONING_OPTIONS = [
  { value: 'auto', label: 'Provider default', hint: 'Omit the parameter; the model uses its own default.' },
  { value: 'none', label: 'None', hint: 'No extra reasoning on supported models.' },
  { value: 'minimal', label: 'Minimal', hint: 'Very little reasoning. Original GPT-5 family.' },
  { value: 'low', label: 'Low', hint: 'Light reasoning. Lower cost and latency.' },
  { value: 'medium', label: 'Medium', hint: 'Balanced quality and cost. Typical default on reasoning models.' },
  { value: 'high', label: 'High', hint: 'Deeper reasoning. Higher token use and latency.' },
  { value: 'xhigh', label: 'Extra high', hint: 'Very deep reasoning. Not supported on every model.' },
  { value: 'max', label: 'Maximum', hint: 'Highest effort the provider allows for the model.' },
];

const EMPTY_TASK_MODEL: TaskModelConfig = {
  scoring_model: '',
  meta_model: '',
  rag_model: '',
  scoring_reasoning_effort: '',
  meta_reasoning_effort: '',
  rag_reasoning_effort: '',
};

/** Mirrors backend isReasoningModel so the hint tracks the typed model name. */
function modelLooksLikeReasoning(model: string): boolean {
  const name = model.trim().toLowerCase().replace(/^.*\//, '');
  if (!name) return false;
  if (/(^|[-.])chat($|[-.])/.test(name) && name.startsWith('gpt-5')) return false;
  if (name.startsWith('gpt-5') || name.startsWith('gpt-6')) return true;
  return /^o[1-4]($|[-.])/.test(name);
}

/**
 * AI Configuration panel — lets the admin set the OpenAI-compatible model,
 * base URL, API key, and custom system prompts at runtime
 * (stored in the DB, no restart needed).
 */
export function AiConfigSection({ onAuthError, canManage }: AiConfigSectionProps) {
  const [applyingProfile, setApplyingProfile] = useState(false);
  const [config, setConfig] = useState<AiConfigResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  // Form fields — model / connection
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showKeyField, setShowKeyField] = useState(false);
  const [reasoningEffort, setReasoningEffort] = useState('auto');

  // Prompt state
  const [promptsData, setPromptsData] = useState<AiPromptsResponse | null>(null);
  const [promptEdits, setPromptEdits] = useState<Drafts>({});
  const savedPrompt = (name: PromptType) =>
    promptsData?.[`${name}_system_prompt`] ?? promptsData?.[`default_${name}_system_prompt`] ?? '';
  const promptText = (name: PromptType) => promptEdits[name]?.value ?? savedPrompt(name);
  const editPrompt = (name: PromptType, value: string) => {
    setPromptEdits(prev => {
      const next = { ...prev };
      if (!savingPrompts && value === savedPrompt(name)) delete next[name];
      else next[name] = { value };
      return next;
    });
  };
  const [showScoringPrompt, setShowScoringPrompt] = useState(false);
  const [showMetaPrompt, setShowMetaPrompt] = useState(false);
  const [showRagPrompt, setShowRagPrompt] = useState(false);
  const [savingPrompts, setSavingPrompts] = useState(false);
  const [promptSuccess, setPromptSuccess] = useState('');
  const [promptError, setPromptError] = useState('');

  // Ack config state
  const [ackConfig, setAckConfig] = useState<AckConfigResponse | null>(null);
  const [ackMode, setAckMode] = useState<'skip' | 'context_only'>('context_only');
  const [ackPrompt, setAckPrompt] = useState('');
  const [showAckConfig, setShowAckConfig] = useState(false);
  const [savingAck, setSavingAck] = useState(false);
  const [ackSuccess, setAckSuccess] = useState('');
  const [ackError, setAckError] = useState('');

  // Token optimization state
  const [tokenOpt, setTokenOpt] = useState<TokenOptResponse | null>(null);
  const [tokCfg, setTokCfg] = useState<TokenOptimizationConfig | null>(null);
  const [showTokenOpt, setShowTokenOpt] = useState(false);
  const [savingTok, setSavingTok] = useState(false);
  const [tokSuccess, setTokSuccess] = useState('');
  const [tokError, setTokError] = useState('');
  const [invalidating, setInvalidating] = useState(false);
  const [resuming, setResuming] = useState(false);

  // Meta-analysis tuning state
  const [metaAnalysis, setMetaAnalysis] = useState<MetaAnalysisConfigResponse | null>(null);
  const [metaCfg, setMetaCfg] = useState<MetaAnalysisConfig | null>(null);
  const [showMetaAnalysis, setShowMetaAnalysis] = useState(false);
  const [savingMeta, setSavingMeta] = useState(false);
  const [metaSuccess, setMetaSuccess] = useState('');
  const [metaError, setMetaError] = useState('');

  // Pipeline config state
  const [pipelineCfgResp, setPipelineCfgResp] = useState<PipelineConfigResponse | null>(null);
  const [pipeCfg, setPipeCfg] = useState<PipelineConfig | null>(null);
  const [showPipeline, setShowPipeline] = useState(false);
  const [savingPipe, setSavingPipe] = useState(false);
  const [pipeSuccess, setPipeSuccess] = useState('');
  const [pipeError, setPipeError] = useState('');
  const [refreshingQueue, setRefreshingQueue] = useState(false);
  const [pipeConflicts, setPipeConflicts] = useState<PipeField[]>([]);
  const [queueStale, setQueueStale] = useState(false);
  const [pause, setPause] = useState<ReturnType<typeof healthPause>>(null);
  const pipelineRequest = useRef(0);
  const [sessionCurrent] = useState(() => captureSession());
  const queue = queueStale || !sessionCurrent() ? undefined : pipelineCfgResp?.queue;
  const diagnostics = queue?.diagnostics;
  const pg = diagnostics?.postgres;
  const progress = diagnostics?.progress;
  const retries = diagnostics?.scoring_retries;
  const forcedMode = pipelineCfgResp?.forced_mode;
  const invalidWeight = !!pipeCfg && (!Number.isFinite(pipeCfg.effective_score_meta_weight) ||
    pipeCfg.effective_score_meta_weight <= 0.5 || pipeCfg.effective_score_meta_weight > 1);
  const invalidSchedule = !!pipeCfg && pipeCfg.pipeline_max_interval_minutes < pipeCfg.pipeline_min_interval_minutes;

  // Per-task model config state
  const [taskModelResp, setTaskModelResp] = useState<TaskModelConfigResponse | null>(null);
  const [taskModelCfg, setTaskModelCfg] = useState<TaskModelConfig>(EMPTY_TASK_MODEL);
  const [showTaskModel, setShowTaskModel] = useState(true);
  const [savingTaskModel, setSavingTaskModel] = useState(false);
  const [taskModelSuccess, setTaskModelSuccess] = useState('');
  const [taskModelError, setTaskModelError] = useState('');

  // Criterion guidelines state
  const [guidelinesData, setGuidelinesData] = useState<CriterionGuidelinesResponse | null>(null);
  // Only local drafts override the saved values returned for all six criteria.
  const [guideEdits, setGuideEdits] = useState<Drafts>({});
  const [showGuidelines, setShowGuidelines] = useState(false);
  const [expandedCriterion, setExpandedCriterion] = useState<string | null>(null);
  const [savingGuide, setSavingGuide] = useState(false);
  const [guideSuccess, setGuideSuccess] = useState('');
  const [guideError, setGuideError] = useState('');
  const [showPromptPreview, setShowPromptPreview] = useState(false);

  const load = useCallback(async () => {
    const request = ++pipelineRequest.current;
    try {
      setLoading(true);
      setError('');
      const [data, prompts, ack, tok, meta, guides, pipe, taskModel] = await Promise.all([
        fetchAiConfig(),
        fetchAiPrompts(),
        fetchAckConfig(),
        fetchTokenOptConfig(),
        fetchMetaAnalysisConfig(),
        fetchCriterionGuidelines(),
        fetchPipelineConfig(),
        fetchTaskModelConfig(),
      ]);
      if (pipelineRequest.current !== request || !sessionCurrent()) return;
      setConfig(data);
      setModel(data.model);
      setBaseUrl(data.base_url);
      setReasoningEffort(data.reasoning_effort ?? 'auto');
      setApiKey('');
      setShowKeyField(false);
      setPromptsData(prompts);
      setPromptEdits({});
      setAckConfig(ack);
      setAckMode(ack.mode);
      setAckPrompt(ack.prompt);
      setTokenOpt(tok);
      setTokCfg(tok.config);
      setMetaAnalysis(meta);
      setMetaCfg(meta.config);
      const saved = pipelineValues(pipe.config);
      setPipelineCfgResp({ ...pipe, config: saved });
      setPipeCfg(saved);
      setPipeConflicts([]);
      setPause(pipelinePause(pipe, data));
      setQueueStale(false);
      setPipeError('');
      setPipeSuccess('');
      setTaskModelResp(taskModel);
      setTaskModelCfg({
        scoring_model: taskModel.config.scoring_model ?? '',
        meta_model: taskModel.config.meta_model ?? '',
        rag_model: taskModel.config.rag_model ?? '',
        scoring_reasoning_effort: taskModel.config.scoring_reasoning_effort ?? '',
        meta_reasoning_effort: taskModel.config.meta_reasoning_effort ?? '',
        rag_reasoning_effort: taskModel.config.rag_reasoning_effort ?? '',
      });
      setGuidelinesData(guides);
      setGuideEdits({});
    } catch (err: unknown) {
      if (pipelineRequest.current !== request || !sessionCurrent()) return;
      setQueueStale(true);
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Authentication')) { onAuthError(); return; }
      setError('Could not load AI settings. Check the connection and your permissions.');
    } finally {
      if (pipelineRequest.current === request) setLoading(false);
    }
  }, [onAuthError, sessionCurrent]);

  useEffect(() => {
    const requests = pipelineRequest;
    void load();
    return () => { requests.current++; };
  }, [load]);

  const applyingOrSaving = applyingProfile || saving || savingTaskModel || resuming || refreshingQueue || savingPipe;
  const canEditModels = canManage && !applyingOrSaving;
  const canSavePipeline = canEditModels && !queueStale && !pipeConflicts.length;

  const applyProfile = async (profile: ModelProfile) => {
    if (!canEditModels || !config || !taskModelResp) return;
    const savedTasks = taskModelResp.config;
    const modelEdits = model !== config.model || reasoningEffort !== (config.reasoning_effort ?? 'auto') ||
      (Object.keys(EMPTY_TASK_MODEL) as (keyof TaskModelConfig)[]).some(
        key => (taskModelCfg[key] ?? '') !== (savedTasks[key] ?? ''),
      );
    const prompt = [
      `Apply “${profile.label}”?`,
      'This replaces the saved default and per-task models and resets reasoning to Auto.',
      modelEdits && 'Your unsaved model and reasoning edits will be discarded.',
      'The saved provider and API key will stay unchanged.',
      (baseUrl !== config.base_url || apiKey) && 'Your unsaved connection settings will stay in the form and will not be sent.',
    ].filter(Boolean).join('\n\n');
    if (!window.confirm(prompt)) return;

    setApplyingProfile(true);
    setError('');
    setSuccess('');
    setTaskModelError('');
    setTaskModelSuccess('');
    let applied = false;
    try {
      const result = await applyModelProfile(profile.id);
      if (!result?.ok) throw new Error('Invalid profile response');
      applied = true;
      // Reflect the confirmed change even if the subsequent read fails.
      const fallbackTasks = {
        ...EMPTY_TASK_MODEL,
        scoring_model: profile.scoring_model === profile.model ? '' : profile.scoring_model,
        meta_model: profile.meta_model === profile.model ? '' : profile.meta_model,
        rag_model: profile.rag_model === profile.model ? '' : profile.rag_model,
      };
      setConfig({ ...config, model: profile.model, reasoning_effort: 'auto' });
      setTaskModelResp({ ...taskModelResp, config: fallbackTasks });
      setModel(profile.model);
      setReasoningEffort('auto');
      setTaskModelCfg(fallbackTasks);

      // Refresh only the affected sections. Preserve provider/key drafts and unrelated settings.
      const [global, tasks] = await Promise.all([fetchAiConfig(), fetchTaskModelConfig()]);
      setConfig(global);
      if (global.provider_health) setPause(healthPause(global.provider_health));
      setModel(global.model);
      setReasoningEffort(global.reasoning_effort ?? 'auto');
      setTaskModelResp(tasks);
      setTaskModelCfg({ ...EMPTY_TASK_MODEL, ...tasks.config });
      setSuccess(`Applied “${profile.label}”. Your provider and API key are unchanged.`);
    } catch (err) {
      if (err instanceof Error && err.message.includes('Authentication')) { onAuthError(); return; }
      // Never echo upstream errors. Provider response bodies can contain credentials.
      const reason = err instanceof Error ? err.message : '';
      if (applied) {
        setError('The profile was applied, but the saved settings could not be refreshed. Reload before editing models.');
      } else if (reason.startsWith('Provider did not list ')) {
        setError('Your provider does not list all models in this profile. Choose another profile or enter models manually.');
      } else if (reason.startsWith('AI settings changed during verification')) {
        setError('Another update changed the AI settings. Reload your settings before applying this profile.');
      } else {
        setError('Could not confirm the profile change. Check the provider’s model catalog and your saved connection settings.');
      }
    } finally {
      setApplyingProfile(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditModels) return;
    setError('');
    setSuccess('');
    setSaving(true);

    try {
      const payload: Record<string, string> = {};
      if (model !== config?.model) payload.model = model;
      if (baseUrl !== config?.base_url) payload.base_url = baseUrl;
      if (reasoningEffort !== (config?.reasoning_effort ?? 'auto')) payload.reasoning_effort = reasoningEffort;
      if (showKeyField && apiKey.trim() !== '') payload.api_key = apiKey.trim();

      const prevTask = taskModelResp?.config;
      const taskReasoningChanged = !!prevTask && (
        (prevTask.scoring_reasoning_effort ?? '') !== (taskModelCfg.scoring_reasoning_effort ?? '')
        || (prevTask.meta_reasoning_effort ?? '') !== (taskModelCfg.meta_reasoning_effort ?? '')
        || (prevTask.rag_reasoning_effort ?? '') !== (taskModelCfg.rag_reasoning_effort ?? '')
      );

      if (Object.keys(payload).length === 0 && !taskReasoningChanged) {
        setSuccess('No changes to save.');
        setSaving(false);
        return;
      }

      if (Object.keys(payload).length > 0) {
        const updated = await updateAiConfig(payload);
        setConfig(previous => ({ ...previous, ...updated }));
        if (updated.provider_health) setPause(healthPause(updated.provider_health));
        setApiKey('');
        setShowKeyField(false);
      }

      if (taskReasoningChanged) {
        const updatedTask = await updateTaskModelConfig({
          scoring_reasoning_effort: taskModelCfg.scoring_reasoning_effort ?? '',
          meta_reasoning_effort: taskModelCfg.meta_reasoning_effort ?? '',
          rag_reasoning_effort: taskModelCfg.rag_reasoning_effort ?? '',
        });
        setTaskModelResp(updatedTask);
        // Saving the reasoning section must not clear unsubmitted task model names.
        setTaskModelCfg(previous => ({
          ...previous,
          scoring_reasoning_effort: updatedTask.config.scoring_reasoning_effort ?? '',
          meta_reasoning_effort: updatedTask.config.meta_reasoning_effort ?? '',
          rag_reasoning_effort: updatedTask.config.rag_reasoning_effort ?? '',
        }));
      }

      setSuccess('AI configuration saved successfully. Changes take effect on the next pipeline run.');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Authentication')) { onAuthError(); return; }
      setError('Could not confirm the saved AI settings. Check the configuration and try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async () => {
    if (!window.confirm('Clear the API key stored in the database? The system will fall back to the environment variable if set.')) return;
    setError('');
    setSuccess('');
    setSaving(true);
    try {
      const updated = await updateAiConfig({ api_key: '' });
      setConfig(previous => ({ ...previous, ...updated }));
      if (updated.provider_health) setPause(healthPause(updated.provider_health));
      setApiKey('');
      setShowKeyField(false);
      setSuccess('Database API key cleared. Using environment variable if available.');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Authentication')) { onAuthError(); return; }
      setError('Could not confirm the saved AI settings. Check the configuration and try again.');
    } finally {
      setSaving(false);
    }
  };

  // A single operation owns the pipeline snapshot, its version, and provider state.
  // Keep unsaved fields across reads and never retry a rejected write implicitly.
  const syncPipeline = async (action: 'refresh' | 'resume' | 'save' | 'reset') => {
    if (applyingOrSaving || (action !== 'refresh' && !canManage)) return;
    if (!sessionCurrent()) {
      setQueueStale(true);
      setPipeError('Session changed. Reload settings before continuing.');
      return;
    }
    const writing = action === 'save' || action === 'reset';
    if (writing && (!canSavePipeline || !pipeCfg || !pipelineCfgResp)) return;
    if (action === 'reset' && !window.confirm('Reset pipeline settings to defaults and discard unsaved pipeline edits?')) return;
    const request = ++pipelineRequest.current;
    const active = () => request === pipelineRequest.current && sessionCurrent();
    const markBusy = writing ? setSavingPipe : action === 'resume' ? setResuming : setRefreshingQueue;
    markBusy(true);
    setPipeError('');
    setPipeSuccess('');
    if (action === 'resume') { setSuccess(''); setError(''); }
    let saved = false;
    let rejected = false;
    let reading = false;
    try {
      const base = pipelineCfgResp?.config;
      const edits = base && pipeCfg ? pipelineDiff(base, pipeCfg) : {};
      if (writing && pipelineCfgResp && base) {
        const patch = action === 'reset' ? pipelineDiff(base, pipelineCfgResp.defaults) : edits;
        if (!Object.keys(patch).length) {
          if (action === 'reset') setPipeCfg(base);
          setPipeSuccess(action === 'reset' ? 'Saved settings already match the defaults.' : 'No pipeline changes to save.');
          return;
        }
        try {
          const updated = await updatePipelineConfig({ ...patch, config_version: pipelineCfgResp.config_version });
          if (!active()) return;
          saved = true;
          const committed = pipelineValues(updated.config);
          setPipeCfg(committed);
          setPipelineCfgResp({ ...pipelineCfgResp, ...updated, config: committed });
        } catch (err) {
          if (!active()) return;
          if (!(err instanceof ApiResponseError && err.status === 409)) throw err;
          rejected = true;
        }
      }

      reading = true;
      const latest = await fetchPipelineConfig();
      if (!active()) return;
      const originalVersion = pipelineCfgResp?.config_version;
      if (originalVersion && (!latest.config_version || (rejected && latest.config_version === originalVersion))) {
        throw new Error('Current pipeline version unavailable.');
      }
      const latestPause = latest.queue?.diagnostics?.provider_pause;
      const currentPause = latestPause === undefined ? healthPause((await fetchAiConfig()).provider_health) : latestPause;
      if (!active()) return;
      const config = pipelineValues(latest.config);
      const draft = saved ? config : { ...config, ...edits };
      const conflicts = pipeFields.filter(k => draft[k] !== config[k] &&
        (base?.[k] !== config[k] || pipeConflicts.includes(k)));
      setPipelineCfgResp({ ...latest, config });
      setPipeCfg(draft);
      setPipeConflicts(conflicts);
      setPause(currentPause);
      setQueueStale(false);
      reading = false;
      if (rejected) setPipeError('Settings changed elsewhere. Your request was not saved. Review your edits before saving again.');
      if (saved) setPipeSuccess(action === 'reset' ? 'Settings reset to defaults.' : 'Pipeline settings saved. Takes effect on the next cycle.');

      if (action === 'resume') {
        if (!currentPause || currentPause.reason !== pause?.reason || currentPause.until !== pause?.until) {
          if (currentPause) setError('The provider pause changed. Review the latest status before resuming.');
          else setSuccess('No active provider pause. No resume request was sent.');
          return;
        }
        const result = await resumeAiProvider();
        if (!active()) return;
        const remaining = healthPause(result.provider_health);
        setPause(remaining);
        if (remaining) {
          setError('The provider is still paused. Review the latest status before resuming.');
          return;
        }
        const reopened = (result.events_reopened ?? 0) + (result.es_events_reopened ?? 0);
        setSuccess('AI provider pause cleared.' + (result.cleared_templates || reopened || result.windows_reopened
          ? ` Cleared ${result.cleared_templates} cached template scores and reopened ${reopened} events and ${result.windows_reopened ?? 0} windows.`
          : ''));
      }
    } catch (err) {
      if (!active()) return;
      setQueueStale(true);
      if (err instanceof ApiResponseError && err.status === 401) { onAuthError(); return; }
      if (err instanceof ApiResponseError && err.status === 403) {
        setPipeError('Access denied. Check your permissions and refresh the queue.');
        return;
      }
      if (reading) {
        const outcome = saved ? 'Settings saved. ' : rejected ? 'Settings changed elsewhere. Your edits were kept. ' : '';
        setPipeError(outcome + 'Could not refresh the queue and settings. Refresh the queue before saving.');
      } else if (writing) {
        setPipeError('Could not confirm the save. Refresh the queue to check the settings.');
      }
      if (action === 'resume') setError('Could not confirm the provider status. Refresh the queue before resuming.');
    } finally {
      if (request === pipelineRequest.current) markBusy(false);
    }
  };

  const submitPrompt = async (name: PromptType, reset: boolean) => {
    if (savingPrompts || !promptsData) return;
    const label = PROMPT_LABELS[name];
    if (reset && !window.confirm(`Reset the ${label} prompt to the built-in default?`)) return;
    const value = promptText(name);
    const useDefault = reset || !value.trim() || value.trim() === promptsData[`default_${name}_system_prompt`].trim();
    setSavingPrompts(true);
    setPromptError('');
    setPromptSuccess('');
    try {
      const updated = await updateAiPrompts({ [`${name}_system_prompt`]: useDefault ? null : value });
      setPromptsData(updated);
      setPromptEdits(latest => {
        // Preserve any new draft, even if the user typed back the same text.
        if (latest[name] !== promptEdits[name]) return latest;
        const next = { ...latest };
        delete next[name];
        return next;
      });
      setPromptSuccess(`${label} prompt ${useDefault ? 'reset to default' : 'saved'}.`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Authentication')) { onAuthError(); return; }
      setPromptError(msg);
    } finally {
      setSavingPrompts(false);
    }
  };

  const submitGuidelines = async (action: 'save' | 'reset', criterion?: string) => {
    if (savingGuide || !guidelinesData) return;
    const reset = action === 'reset';
    const label = criterion && (CRITERION_LABELS[criterion] ?? criterion);
    if (reset && !window.confirm(label
      ? `Reset "${label}" guideline to the built-in default?`
      : 'Reset ALL criterion guidelines to built-in defaults?')) return;

    const payload: Record<string, string | null> = {};
    for (const [slug, info] of Object.entries(guidelinesData.guidelines)) {
      if (criterion && slug !== criterion) continue;
      const value = guideEdits[slug]?.value ?? info.current;
      payload[slug] = reset || value.trim() === info.default_value.trim() ? null : value;
    }
    setSavingGuide(true);
    setGuideError('');
    setGuideSuccess('');
    try {
      const updated = await updateCriterionGuidelines(payload);
      setGuidelinesData(updated);
      setGuideEdits(latest => {
        const next = { ...latest };
        for (const [slug, draft] of Object.entries(latest)) {
          // Compare draft objects, not just text. While Reset is in flight a
          // user can type a new draft that ends up identical to the old one.
          const submitted = Object.hasOwn(payload, slug) && draft === guideEdits[slug];
          if (submitted || draft.value === updated.guidelines[slug]?.current) delete next[slug];
        }
        return next;
      });
      setGuideSuccess(label
        ? `${label} guideline ${reset ? 'reset to default' : 'saved'}.`
        : reset ? 'All guidelines reset to defaults.' : 'All criterion guidelines saved.');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Authentication')) { onAuthError(); return; }
      setGuideError(msg);
    } finally {
      setSavingGuide(false);
    }
  };

  const reasoningOptions = config?.reasoning_effort_options ?? DEFAULT_REASONING_OPTIONS;
  const selectedReasoningHint =
    reasoningOptions.find((opt) => opt.value === reasoningEffort)?.hint ?? '';

  if (loading) {
    return (
      <div className="ai-config-section">
        <div className="settings-loading"><div className="spinner" /> Loading AI configuration…</div>
      </div>
    );
  }

  return (
    <div className="ai-config-section">
      <div className="ai-config-header">
        <h3>AI Model Configuration</h3>
        <p className="ai-config-desc">
          Configure the OpenAI-compatible LLM used for event scoring and meta-analysis.
          Changes take effect on the next pipeline cycle (no restart required).
        </p>
      </div>

      {pause && !queueStale && (
        <div className="ai-provider-health paused" role="status">
          <strong>
            {pause.reason === 'quota'
              ? 'AI analysis paused: provider credits or quota exhausted'
              : pause.reason === 'auth'
                ? 'AI analysis paused: API key rejected'
                : 'AI analysis paused'}
          </strong>
          <p>Events stay unscored until the provider accepts requests again.</p>
          {pause.until && (
            <p>Automatic retry eligible from {formatEuDateTime(pause.until)} (local time).</p>
          )}
          <p>Resume after fixing the provider issue. New scoring requests may incur AI charges.</p>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => { void syncPipeline('resume'); }}
            disabled={!canEditModels}
          >
            {resuming ? 'Resuming…' : 'Resume now'}
          </button>
        </div>
      )}

      {error && (
        <div className="error-msg" role="alert">
          {error}
          <button className="error-dismiss" onClick={() => setError('')} aria-label="Dismiss error">&times;</button>
        </div>
      )}
      {success && (
        <div className="success-msg" role="status">
          {success}
          <button className="error-dismiss" onClick={() => setSuccess('')} aria-label="Dismiss">&times;</button>
        </div>
      )}

      {config && taskModelResp && (
        <ModelProfilePicker
          saved={config}
          tasks={taskModelResp.config}
          canManage={canManage}
          busy={applyingOrSaving}
          applying={applyingProfile}
          onApply={applyProfile}
        />
      )}

      <fieldset className="model-controls" disabled={!canEditModels}>
      <form className="ai-config-form" onSubmit={handleSave}>
        {/* Model */}
        <div className="form-group">
          <label htmlFor="ai-model">Model</label>
          <input
            id="ai-model"
            type="text"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            list="ai-model-suggestions"
            placeholder="e.g. gpt-6-luna"
            required
            autoComplete="off"
          />
          <span className="form-hint">
            Choose a suggestion or enter any model ID supported by your provider, such as gpt-6-luna or gpt-6.1-terra.
          </span>
          <ModelSuggestions pricing={config?.model_pricing} />
        </div>

        {/* Reasoning level */}
        <div className="form-group">
          <label htmlFor="ai-reasoning-effort">Reasoning level</label>
          <select
            id="ai-reasoning-effort"
            value={reasoningEffort}
            onChange={(e) => setReasoningEffort(e.target.value)}
          >
            {reasoningOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <span className="form-hint">
            {selectedReasoningHint} Higher levels use more tokens and take longer.
            {' '}This is sent only to GPT-5, GPT-6, and o-series reasoning models.
            {modelLooksLikeReasoning(model)
              ? ' Available levels depend on the model and provider.'
              : ' This model name is not recognised as a reasoning model, so the setting is stored and omitted from requests.'}
            {' '}Per-task levels below override this for scoring, meta-analysis, or Ask AI.
          </span>
          <ReasoningHint model={model} effort={reasoningEffort} />
        </div>

        <fieldset className="tok-opt-group">
          <legend>Reasoning level per task</legend>
          <span className="form-hint">
            Leave as &quot;Use global reasoning level&quot; to inherit the setting above.
            Saved with Save Configuration.
          </span>
          <div className="form-group">
            <label htmlFor="task-reasoning-scoring">Scoring reasoning</label>
            <select
              id="task-reasoning-scoring"
              value={taskModelCfg.scoring_reasoning_effort ?? ''}
              onChange={(e) => setTaskModelCfg({ ...taskModelCfg, scoring_reasoning_effort: e.target.value })}
            >
              <option value="">Use global reasoning level</option>
              {reasoningOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            <span className="form-hint">Applies to per-event scoring calls.</span>
            <ReasoningHint model={taskModelCfg.scoring_model.trim() || model} effort={taskModelCfg.scoring_reasoning_effort || reasoningEffort} />
          </div>
          <div className="form-group">
            <label htmlFor="task-reasoning-meta">Meta-analysis reasoning</label>
            <select
              id="task-reasoning-meta"
              value={taskModelCfg.meta_reasoning_effort ?? ''}
              onChange={(e) => setTaskModelCfg({ ...taskModelCfg, meta_reasoning_effort: e.target.value })}
            >
              <option value="">Use global reasoning level</option>
              {reasoningOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            <span className="form-hint">Applies to window summaries and findings.</span>
            <ReasoningHint model={taskModelCfg.meta_model.trim() || model} effort={taskModelCfg.meta_reasoning_effort || reasoningEffort} />
          </div>
          <div className="form-group">
            <label htmlFor="task-reasoning-rag">Ask AI reasoning</label>
            <select
              id="task-reasoning-rag"
              value={taskModelCfg.rag_reasoning_effort ?? ''}
              onChange={(e) => setTaskModelCfg({ ...taskModelCfg, rag_reasoning_effort: e.target.value })}
            >
              <option value="">Use global reasoning level</option>
              {reasoningOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            <span className="form-hint">Applies to the Ask AI answers.</span>
            <ReasoningHint model={taskModelCfg.rag_model.trim() || model} effort={taskModelCfg.rag_reasoning_effort || reasoningEffort} />
          </div>
        </fieldset>

        {/* Base URL */}
        <div className="form-group">
          <label htmlFor="ai-base-url">API Base URL</label>
          <input
            id="ai-base-url"
            type="url"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://api.openai.com/v1"
            required
            autoComplete="off"
          />
          <span className="form-hint">
            OpenAI-compatible API endpoint. Change this for Azure OpenAI, local models, or proxies.
          </span>
        </div>

        {/* API Key */}
        <div className="form-group">
          <label>API Key</label>
          <div className="ai-key-status">
            {config?.api_key_set ? (
              <>
                <span className="ai-key-badge set">Key configured</span>
                <code className="ai-key-hint">{config.api_key_hint}</code>
                <span className="ai-key-source">
                  Source: <strong>{config.api_key_source}</strong>
                </span>
              </>
            ) : (
              <span className="ai-key-badge not-set">No API key configured</span>
            )}
          </div>

          {!showKeyField ? (
            <div className="ai-key-actions">
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={() => setShowKeyField(true)}
              >
                {config?.api_key_set ? 'Change API Key' : 'Set API Key'}
              </button>
              {config?.api_key_source === 'database' && (
                <button
                  type="button"
                  className="btn btn-sm btn-danger-outline"
                  onClick={handleClearKey}
                  disabled={saving}
                >
                  Clear DB Key
                </button>
              )}
            </div>
          ) : (
            <div className="ai-key-input-group">
              <input
                id="ai-api-key"
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="sk-..."
                autoComplete="new-password"
              />
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={() => { setShowKeyField(false); setApiKey(''); }}
              >
                Cancel
              </button>
            </div>
          )}
          <span className="form-hint">
            A key saved here replaces the database value. The page displays only a masked hint for saved keys.
          </span>
        </div>

        <div className="ai-config-actions">
          <button type="submit" className="btn" disabled={saving}>
            {saving ? 'Saving…' : 'Save Configuration'}
          </button>
          <button type="button" className="btn btn-outline" onClick={() => {
            if (window.confirm('Discard all unsaved edits on this settings page and reload the saved values?')) void load();
          }} disabled={saving || savingGuide || savingPrompts}>
            Reset
          </button>
        </div>
      </form>
      </fieldset>

      {/* ── System Prompts ─────────────────────────────────── */}
      <div className="ai-prompts-section">
        <h3>LLM System Prompts</h3>
        <p className="ai-config-desc">
          Customize the instructions sent to the LLM for event scoring and meta-analysis.
          New AI requests can include system and matching source descriptions from Settings.
          Editing these descriptions does not rescore past events or override local rules.
          Leave empty or click "Reset to Default" to use the built-in prompt.
        </p>

        {promptError && (
          <div className="error-msg" role="alert">
            {promptError}
            <button className="error-dismiss" onClick={() => setPromptError('')} aria-label="Dismiss error">&times;</button>
          </div>
        )}
        {promptSuccess && (
          <div className="success-msg" role="status">
            {promptSuccess}
            <button className="error-dismiss" onClick={() => setPromptSuccess('')} aria-label="Dismiss">&times;</button>
          </div>
        )}

        {/* Scoring Prompt */}
        <div className="prompt-block">
          <button
            type="button"
            className="prompt-toggle"
            onClick={() => setShowScoringPrompt((v) => !v)}
          >
            <span className={`prompt-chevron${showScoringPrompt ? ' open' : ''}`}>&#9654;</span>
            Scoring System Prompt
            {promptsData?.scoring_is_custom && <span className="prompt-custom-badge">custom</span>}
            {promptText('scoring') !== savedPrompt('scoring') && <span className="prompt-custom-badge">unsaved</span>}
          </button>

          {showScoringPrompt && (
            <div className="prompt-editor">
              <textarea
                className="prompt-textarea"
                value={promptText('scoring')}
                onChange={(e) => editPrompt('scoring', e.currentTarget.value)}
                rows={12}
                spellCheck={false}
              />
              <div className="prompt-editor-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={savingPrompts}
                  onClick={() => void submitPrompt('scoring', false)}
                >
                  {savingPrompts ? 'Saving…' : 'Save Scoring Prompt'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={savingPrompts}
                  onClick={() => void submitPrompt('scoring', true)}
                >
                  Reset to Default
                </button>
              </div>
              <span className="form-hint">
                This prompt is sent as the <code>system</code> message to the LLM when scoring individual events.
                The user message will include the system specification, log sources, and events.
              </span>
            </div>
          )}
        </div>

        {/* Meta-Analysis Prompt */}
        <div className="prompt-block">
          <button
            type="button"
            className="prompt-toggle"
            onClick={() => setShowMetaPrompt((v) => !v)}
          >
            <span className={`prompt-chevron${showMetaPrompt ? ' open' : ''}`}>&#9654;</span>
            Meta-Analysis System Prompt
            {promptsData?.meta_is_custom && <span className="prompt-custom-badge">custom</span>}
            {promptText('meta') !== savedPrompt('meta') && <span className="prompt-custom-badge">unsaved</span>}
          </button>

          {showMetaPrompt && (
            <div className="prompt-editor">
              <textarea
                className="prompt-textarea"
                value={promptText('meta')}
                onChange={(e) => editPrompt('meta', e.currentTarget.value)}
                rows={16}
                spellCheck={false}
              />
              <div className="prompt-editor-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={savingPrompts}
                  onClick={() => void submitPrompt('meta', false)}
                >
                  {savingPrompts ? 'Saving…' : 'Save Meta Prompt'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={savingPrompts}
                  onClick={() => void submitPrompt('meta', true)}
                >
                  Reset to Default
                </button>
              </div>
              <span className="form-hint">
                This prompt is sent as the <code>system</code> message during meta-analysis (window-level).
                The user message includes the system specification, previous context, open findings, and current window events.
              </span>
            </div>
          )}
        </div>

        {/* RAG / Ask Question Prompt */}
        <div className="prompt-block">
          <button
            type="button"
            className="prompt-toggle"
            onClick={() => setShowRagPrompt((v) => !v)}
          >
            <span className={`prompt-chevron${showRagPrompt ? ' open' : ''}`}>&#9654;</span>
            Ask Question (RAG) System Prompt
            {promptsData?.rag_is_custom && <span className="prompt-custom-badge">custom</span>}
            {promptText('rag') !== savedPrompt('rag') && <span className="prompt-custom-badge">unsaved</span>}
          </button>

          {showRagPrompt && (
            <div className="prompt-editor">
              <textarea
                className="prompt-textarea"
                value={promptText('rag')}
                onChange={(e) => editPrompt('rag', e.currentTarget.value)}
                rows={6}
                spellCheck={false}
              />
              <div className="prompt-editor-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={savingPrompts}
                  onClick={() => void submitPrompt('rag', false)}
                >
                  {savingPrompts ? 'Saving…' : 'Save RAG Prompt'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={savingPrompts}
                  onClick={() => void submitPrompt('rag', true)}
                >
                  Reset to Default
                </button>
              </div>
              <span className="form-hint">
                This prompt is sent as the <code>system</code> message when a user asks a natural-language question
                via the Ask Question feature. The user message includes context from recent meta-analysis results.
              </span>
            </div>
          )}
        </div>
      </div>

      {/* ── Per-Criterion Scoring Guidelines ──────────── */}
      <div className="ai-prompts-section">
        <h3>Criterion Scoring Guidelines</h3>
        <p className="ai-config-desc">
          These instructions guide AI scoring on six criteria. Saved changes apply to new analysis.
          Existing event scores stay unchanged.
        </p>

        {promptsData?.scoring_is_custom && (
          <p className="ai-config-desc">
            <strong>Guidelines are inactive.</strong> A custom Scoring System Prompt is in use.
            Reset that prompt to its default to activate the saved guidelines.
          </p>
        )}

        {guideError && (
          <div className="error-msg" role="alert">
            {guideError}
            <button className="error-dismiss" onClick={() => setGuideError('')} aria-label="Dismiss">&times;</button>
          </div>
        )}
        {guideSuccess && (
          <div className="success-msg" role="status">
            {guideSuccess}
            <button className="error-dismiss" onClick={() => setGuideSuccess('')} aria-label="Dismiss">&times;</button>
          </div>
        )}

        <div className="prompt-block">
          <button
            type="button"
            className="prompt-toggle"
            onClick={() => setShowGuidelines((v) => !v)}
          >
            <span className={`prompt-chevron${showGuidelines ? ' open' : ''}`}>&#9654;</span>
            Scoring Guidelines per Criterion
            {guidelinesData && Object.values(guidelinesData.guidelines).some((g) => g.is_custom) && (
              <span className="prompt-custom-badge">custom</span>
            )}
          </button>

          {showGuidelines && guidelinesData && (
            <div className="prompt-editor tok-opt-editor">
              <span className="form-hint" style={{ marginBottom: 12, display: 'block' }}>
                The preview combines all six saved guidelines. Unsaved drafts stay in the editor.
              </span>

              {Object.entries(guidelinesData.guidelines).map(([slug, info]) => {
                const draft = guideEdits[slug];
                const isExpanded = expandedCriterion === slug;
                return (
                  <fieldset key={slug} className="tok-opt-group">
                    <legend
                      style={{ cursor: 'pointer', userSelect: 'none' }}
                      onClick={() => setExpandedCriterion(isExpanded ? null : slug)}
                    >
                      <span className={`prompt-chevron${isExpanded ? ' open' : ''}`} style={{ fontSize: '0.7em', marginRight: 6 }}>&#9654;</span>
                      {CRITERION_LABELS[slug] ?? slug}
                      {info.is_custom && <span className="prompt-custom-badge" style={{ marginLeft: 8 }}>custom</span>}
                      {draft && draft.value !== info.current && (
                        <span className="prompt-custom-badge" style={{ marginLeft: 8 }}>unsaved</span>
                      )}
                    </legend>

                    {isExpanded && (
                      <div style={{ marginTop: 8 }}>
                        <textarea
                          className="prompt-textarea"
                          value={draft?.value ?? info.current}
                          onChange={(e) => {
                            const value = e.currentTarget.value;
                            setGuideEdits(prev => {
                              const next = { ...prev };
                              if (!savingGuide && value === info.current) delete next[slug];
                              else next[slug] = { value };
                              return next;
                            });
                          }}
                          rows={14}
                          spellCheck={false}
                        />
                        <div className="prompt-editor-actions" style={{ marginTop: 6 }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={savingGuide}
                            onClick={() => void submitGuidelines('save', slug)}
                          >
                            {savingGuide ? 'Saving…' : 'Save'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline"
                            disabled={savingGuide}
                            onClick={() => void submitGuidelines('reset', slug)}
                          >
                            Reset to Default
                          </button>
                        </div>
                      </div>
                    )}
                  </fieldset>
                );
              })}

              {/* Save All / Reset All */}
              <div className="prompt-editor-actions" style={{ marginTop: 8, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={savingGuide}
                  onClick={() => void submitGuidelines('save')}
                >
                  {savingGuide ? 'Saving…' : 'Save All Guidelines'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={savingGuide}
                  onClick={() => void submitGuidelines('reset')}
                >
                  Reset All to Defaults
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => setShowPromptPreview((v) => !v)}
                >
                  {showPromptPreview ? 'Hide' : 'Preview'} Assembled Prompt
                </button>
              </div>

              {showPromptPreview && guidelinesData && (
                <div className="criterion-prompt-preview">
                  <h4 style={{ margin: '12px 0 6px' }}>Assembled Scoring Prompt (sent to LLM)</h4>
                  <pre className="criterion-prompt-preview-text">
                    {guidelinesData.assembled_prompt_preview}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ── Token Optimization Configuration ────────────── */}
      <div className="ai-prompts-section">
        <h3>Token Optimization</h3>
        <p className="ai-config-desc">
          Reduce LLM token usage and API costs without compromising analysis quality.
          Changes take effect on the next pipeline cycle.
        </p>

        {tokError && (
          <div className="error-msg" role="alert">
            {tokError}
            <button className="error-dismiss" onClick={() => setTokError('')} aria-label="Dismiss">&times;</button>
          </div>
        )}
        {tokSuccess && (
          <div className="success-msg" role="status">
            {tokSuccess}
            <button className="error-dismiss" onClick={() => setTokSuccess('')} aria-label="Dismiss">&times;</button>
          </div>
        )}

        <div className="prompt-block">
          <button
            type="button"
            className="prompt-toggle"
            onClick={() => setShowTokenOpt((v) => !v)}
          >
            <span className={`prompt-chevron${showTokenOpt ? ' open' : ''}`}>&#9654;</span>
            Optimization Settings
            {tokenOpt?.cache_stats && tokenOpt.cache_stats.cached_templates > 0 && (
              <span className="prompt-custom-badge">{tokenOpt.cache_stats.cached_templates} cached</span>
            )}
          </button>

          {showTokenOpt && tokCfg && (
            <div className="prompt-editor tok-opt-editor">
              {/* ── Score Cache ── */}
              <fieldset className="tok-opt-group">
                <legend>Score Cache by Template</legend>
                <span className="form-hint">
                  Reuse LLM scores for recently-scored message templates instead of re-scoring them.
                  This is the single biggest optimisation — typically saves 50–80% of scoring API calls.
                </span>
                <div className="tok-opt-row">
                  <label className="tok-opt-toggle">
                    <input
                      type="checkbox"
                      checked={tokCfg.score_cache_enabled}
                      onChange={(e) => setTokCfg({ ...tokCfg, score_cache_enabled: e.target.checked })}
                    />
                    Enable score caching
                  </label>
                </div>
                {tokCfg.score_cache_enabled && (
                  <div className="tok-opt-row">
                    <label>Cache TTL (minutes)</label>
                    <NumericInput
                      min={1} max={10080} step={1}
                      value={tokCfg.score_cache_ttl_minutes}
                      onChange={(v) => setTokCfg({ ...tokCfg, score_cache_ttl_minutes: v })}
                      style={{ width: 90 }}
                    />
                    <span className="form-hint">How long (min) to reuse cached scores before re-scoring.</span>
                  </div>
                )}
              </fieldset>

              {/* ── Severity Filter ── */}
              <fieldset className="tok-opt-group">
                <legend>Severity Pre-Filter</legend>
                <span className="form-hint">
                  Automatically score events at 0 for selected severity levels without calling the LLM.
                  Useful for noisy systems that produce many debug/info events.
                </span>
                <div className="tok-opt-row">
                  <label className="tok-opt-toggle">
                    <input
                      type="checkbox"
                      checked={tokCfg.severity_filter_enabled}
                      onChange={(e) => setTokCfg({ ...tokCfg, severity_filter_enabled: e.target.checked })}
                    />
                    Enable severity filter
                  </label>
                </div>
                {tokCfg.severity_filter_enabled && (
                  <div className="tok-opt-row">
                    <label>Skip severity levels</label>
                    <div className="tok-opt-checkboxes">
                      {['debug', 'info', 'notice', 'warning'].map((sev) => (
                        <label key={sev} className="tok-opt-toggle">
                          <input
                            type="checkbox"
                            checked={tokCfg.severity_skip_levels.includes(sev)}
                            onChange={(e) => {
                              const levels = e.target.checked
                                ? [...tokCfg.severity_skip_levels, sev]
                                : tokCfg.severity_skip_levels.filter((s) => s !== sev);
                              setTokCfg({ ...tokCfg, severity_skip_levels: levels });
                            }}
                          />
                          {sev}
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </fieldset>

              {/* ── Message Truncation ── */}
              <fieldset className="tok-opt-group">
                <legend>Message Truncation</legend>
                <span className="form-hint">
                  Limit the length of each event message sent to the LLM. Long stack traces and data dumps
                  waste tokens — the first few hundred characters usually contain the diagnostic information.
                </span>
                <div className="tok-opt-row">
                  <label>Max message length (chars)</label>
                  <NumericInput
                    min={50} max={10000} step={50}
                    value={tokCfg.message_max_length}
                    onChange={(v) => setTokCfg({ ...tokCfg, message_max_length: v })}
                    style={{ width: 90 }}
                  />
                </div>
              </fieldset>

              {/* ── Batch Size ── */}
              <fieldset className="tok-opt-group">
                <legend>Scoring Batch Size</legend>
                <span className="form-hint">
                  Number of message templates sent per LLM API call. Larger batches reduce overhead
                  (the system prompt is repeated with every call) but increase latency per call.
                </span>
                <div className="tok-opt-row">
                  <label>Templates per batch</label>
                  <NumericInput
                    min={1} max={100} step={1}
                    value={tokCfg.scoring_batch_size}
                    onChange={(v) => setTokCfg({ ...tokCfg, scoring_batch_size: v })}
                    style={{ width: 90 }}
                  />
                </div>
              </fieldset>

              {/* ── Low-Score Auto-Skip ── */}
              <fieldset className="tok-opt-group">
                <legend>Low-Score Auto-Skip (Learned Noise Filter)</legend>
                <span className="form-hint">
                  Templates that have been consistently scored near-zero over multiple pipeline runs
                  are automatically scored at 0 without calling the LLM. This is a "learned noise filter" —
                  the LLM teaches the system what is noise, reducing costs over time.
                </span>
                <div className="tok-opt-row">
                  <label className="tok-opt-toggle">
                    <input
                      type="checkbox"
                      checked={tokCfg.low_score_auto_skip_enabled}
                      onChange={(e) => setTokCfg({ ...tokCfg, low_score_auto_skip_enabled: e.target.checked })}
                    />
                    Enable low-score auto-skip
                  </label>
                </div>
                {tokCfg.low_score_auto_skip_enabled && (
                  <>
                    <div className="tok-opt-row">
                      <label>Score threshold</label>
                      <NumericInput
                        min={0} max={1} step={0.01}
                        value={tokCfg.low_score_threshold}
                        onChange={(v) => setTokCfg({ ...tokCfg, low_score_threshold: v })}
                        style={{ width: 90 }}
                      />
                      <span className="form-hint">Templates with avg max score below this are auto-skipped.</span>
                    </div>
                    <div className="tok-opt-row">
                      <label>Min scorings before skip</label>
                      <NumericInput
                        min={1} max={100} step={1}
                        value={tokCfg.low_score_min_scorings}
                        onChange={(v) => setTokCfg({ ...tokCfg, low_score_min_scorings: v })}
                        style={{ width: 90 }}
                      />
                      <span className="form-hint">Template must be scored at least this many times before auto-skip activates.</span>
                    </div>
                  </>
                )}
              </fieldset>

              {/* ── Meta-Analysis ── */}
              <fieldset className="tok-opt-group">
                <legend>Meta-Analysis Optimization</legend>
                <span className="form-hint">
                  Limit examples in the AI prompt. Scores and event counts use the full eligible window.
                </span>
                <div className="tok-opt-row">
                  <label>Max examples per window</label>
                  <NumericInput
                    min={10} max={2000} step={10}
                    value={tokCfg.meta_max_events}
                    onChange={(v) => setTokCfg({ ...tokCfg, meta_max_events: v })}
                    style={{ width: 90 }}
                  />
                </div>
                <div className="tok-opt-row">
                  <label className="tok-opt-toggle">
                    <input
                      type="checkbox"
                      checked={tokCfg.meta_prioritize_high_scores}
                      onChange={(e) => setTokCfg({ ...tokCfg, meta_prioritize_high_scores: e.target.checked })}
                    />
                    List higher-scoring examples first in the prompt
                  </label>
                </div>
                <div className="tok-opt-row">
                  <label className="tok-opt-toggle">
                    <input
                      type="checkbox"
                      checked={tokCfg.skip_zero_score_meta ?? true}
                      onChange={(e) => setTokCfg({ ...tokCfg, skip_zero_score_meta: e.target.checked })}
                    />
                    Skip meta-analysis when all events scored 0 (O1)
                  </label>
                  <span className="form-hint">
                    When every event in a window is routine (score 0), skip the LLM call entirely and write synthetic zero scores. Saves the most tokens for quiet systems.
                  </span>
                </div>
                <div className="tok-opt-row">
                  <label className="tok-opt-toggle">
                    <input
                      type="checkbox"
                      checked={tokCfg.filter_zero_score_meta_events ?? true}
                      onChange={(e) => setTokCfg({ ...tokCfg, filter_zero_score_meta_events: e.target.checked })}
                    />
                    Filter zero-score events from meta-analysis prompt (O2)
                  </label>
                  <span className="form-hint">
                    With more than five examples and at least one positive unacknowledged score, include only those positive, unacknowledged examples.
                  </span>
                </div>
              </fieldset>

              {/* ── Actions ── */}
              <div className="prompt-editor-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={savingTok}
                  onClick={async () => {
                    setSavingTok(true);
                    setTokError('');
                    setTokSuccess('');
                    try {
                      const updated = await updateTokenOptConfig(tokCfg);
                      setTokenOpt(updated);
                      setTokCfg(updated.config);
                      setTokSuccess('Token optimization settings saved. Takes effect on next pipeline run.');
                    } catch (err: unknown) {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (msg.includes('Authentication')) { onAuthError(); return; }
                      setTokError(msg);
                    } finally {
                      setSavingTok(false);
                    }
                  }}
                >
                  {savingTok ? 'Saving...' : 'Save Settings'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={savingTok || invalidating}
                  onClick={async () => {
                    if (!window.confirm('Invalidate all cached template scores? Templates will be re-scored by the LLM on the next pipeline run.')) return;
                    setInvalidating(true);
                    setTokError('');
                    setTokSuccess('');
                    try {
                      const res = await invalidateScoreCache();
                      setTokSuccess(`Score cache cleared: ${res.cleared} templates invalidated.`);
                      // Refresh stats
                      const updated = await fetchTokenOptConfig();
                      setTokenOpt(updated);
                    } catch (err: unknown) {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (msg.includes('Authentication')) { onAuthError(); return; }
                      setTokError(msg);
                    } finally {
                      setInvalidating(false);
                    }
                  }}
                >
                  {invalidating ? 'Clearing...' : 'Invalidate Score Cache'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={savingTok}
                  onClick={async () => {
                    if (!window.confirm('Reset all token optimization settings to defaults?')) return;
                    setSavingTok(true);
                    setTokError('');
                    setTokSuccess('');
                    try {
                      const updated = await updateTokenOptConfig(tokenOpt?.defaults ?? {});
                      setTokenOpt(updated);
                      setTokCfg(updated.config);
                      setTokSuccess('Settings reset to defaults.');
                    } catch (err: unknown) {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (msg.includes('Authentication')) { onAuthError(); return; }
                      setTokError(msg);
                    } finally {
                      setSavingTok(false);
                    }
                  }}
                >
                  Reset to Defaults
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ── Meta-Analysis Tuning ─────────────────────────── */}
      <div className="ai-prompts-section">
        <h3>Meta-Analysis Tuning</h3>
        <p className="ai-config-desc">
          Configure how findings are grouped and which previous findings the AI receives.
          Missing observations and repeated occurrences alone do not close or downgrade findings.
        </p>

        {metaError && (
          <div className="error-msg" role="alert">
            {metaError}
            <button className="error-dismiss" onClick={() => setMetaError('')} aria-label="Dismiss">&times;</button>
          </div>
        )}
        {metaSuccess && (
          <div className="success-msg" role="status">
            {metaSuccess}
            <button className="error-dismiss" onClick={() => setMetaSuccess('')} aria-label="Dismiss">&times;</button>
          </div>
        )}

        <div className="prompt-block">
          <button
            type="button"
            className="prompt-toggle"
            onClick={() => setShowMetaAnalysis((v) => !v)}
          >
            <span className={`prompt-chevron${showMetaAnalysis ? ' open' : ''}`}>&#9654;</span>
            Finding Quality Settings
            {metaAnalysis?.stats && (
              <span className="prompt-custom-badge">
                {metaAnalysis.stats.total_open_findings} open findings
              </span>
            )}
          </button>

          {showMetaAnalysis && metaCfg && (
            <div className="prompt-editor tok-opt-editor">

              {/* Stats banner */}
              {metaAnalysis?.stats && metaAnalysis.stats.total_open_findings > 0 && (
                <div className="meta-stats-banner">
                  <span>Open: <strong>{metaAnalysis.stats.total_open_findings}</strong></span>
                  <span>Avg occurrences: <strong>{metaAnalysis.stats.avg_occurrence_count}</strong></span>
                  <span>Max occurrences: <strong>{metaAnalysis.stats.max_occurrence_count}</strong></span>
                  <span>Avg misses: <strong>{metaAnalysis.stats.avg_consecutive_misses}</strong></span>
                </div>
              )}

              {/* ── Finding Deduplication ── */}
              <fieldset className="tok-opt-group">
                <legend>Finding Deduplication</legend>
                <span className="form-hint">
                  Uses TF-IDF cosine similarity and Jaccard similarity to detect duplicate findings
                  after the LLM returns them. Duplicates update existing findings instead of creating new ones.
                </span>
                <div className="tok-opt-row">
                  <label className="tok-opt-toggle">
                    <input
                      type="checkbox"
                      checked={metaCfg.finding_dedup_enabled}
                      onChange={(e) => setMetaCfg({ ...metaCfg, finding_dedup_enabled: e.target.checked })}
                    />
                    Enable finding deduplication
                  </label>
                </div>
                {metaCfg.finding_dedup_enabled && (
                  <div className="tok-opt-row">
                    <label>Similarity threshold</label>
                    <NumericInput
                      min={0.1} max={1.0} step={0.05}
                      value={metaCfg.finding_dedup_threshold}
                      onChange={(v) => setMetaCfg({ ...metaCfg, finding_dedup_threshold: v })}
                      style={{ width: 90 }}
                    />
                    <span className="form-hint">
                      Findings with similarity above this threshold are considered duplicates (0.5 = relaxed, 0.8 = strict).
                    </span>
                  </div>
                )}
                <div className="tok-opt-row">
                  <label>Max new findings per window</label>
                  <NumericInput
                    min={1} max={50} step={1}
                    value={metaCfg.max_new_findings_per_window}
                    onChange={(v) => setMetaCfg({ ...metaCfg, max_new_findings_per_window: v })}
                    style={{ width: 90 }}
                  />
                  <span className="form-hint">
                    Hard cap on new findings created per analysis window (safety net).
                  </span>
                </div>
              </fieldset>

              <fieldset className="tok-opt-group">
                <legend>Open findings in context</legend>
                <span className="form-hint">
                  Limit the number of findings included in each analysis. Findings beyond this limit stay open.
                </span>
                <div className="tok-opt-row">
                  <label>Max findings in context</label>
                  <NumericInput
                    min={5} max={200} step={1}
                    value={metaCfg.max_open_findings_per_system}
                    onChange={(v) => setMetaCfg({ ...metaCfg, max_open_findings_per_system: v })}
                    style={{ width: 90 }}
                  />
                </div>
              </fieldset>

              {/* ── LLM Context Size ── */}
              <fieldset className="tok-opt-group">
                <legend>LLM Context Tuning</legend>
                <span className="form-hint">
                  Control how much historical context is included in the LLM meta-analysis prompt.
                  More context provides better analysis but uses more tokens.
                </span>
                <div className="tok-opt-row">
                  <label>Previous window summaries (context size)</label>
                  <NumericInput
                    min={1} max={20} step={1}
                    value={metaCfg.context_window_size ?? 5}
                    onChange={(v) => setMetaCfg({ ...metaCfg, context_window_size: v })}
                    style={{ width: 90 }}
                  />
                  <span className="form-hint">
                    Number of previous analysis window summaries included as LLM context. Default: 5.
                  </span>
                </div>
                <div className="tok-opt-row">
                  <label>Recurring lookback (days)</label>
                  <NumericInput
                    min={1} max={90} step={1}
                    value={metaCfg.recurring_lookback_days ?? 14}
                    onChange={(v) => setMetaCfg({ ...metaCfg, recurring_lookback_days: v })}
                    style={{ width: 90 }}
                  />
                  <span className="form-hint">
                    How far back (days) to check for recently resolved findings when detecting recurring issues. Default: 14.
                  </span>
                </div>
              </fieldset>

              {/* ── Actions ── */}
              <div className="prompt-editor-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={savingMeta}
                  onClick={async () => {
                    setSavingMeta(true);
                    setMetaError('');
                    setMetaSuccess('');
                    try {
                      const updated = await updateMetaAnalysisConfig(metaCfg);
                      setMetaCfg(updated.config);
                      setMetaSuccess('Meta-analysis settings saved. Takes effect on next pipeline run.');
                      // Refresh stats
                      const full = await fetchMetaAnalysisConfig();
                      setMetaAnalysis(full);
                    } catch (err: unknown) {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (msg.includes('Authentication')) { onAuthError(); return; }
                      setMetaError(msg);
                    } finally {
                      setSavingMeta(false);
                    }
                  }}
                >
                  {savingMeta ? 'Saving...' : 'Save Settings'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={savingMeta}
                  onClick={async () => {
                    if (!window.confirm('Reset all meta-analysis settings to defaults?')) return;
                    setSavingMeta(true);
                    setMetaError('');
                    setMetaSuccess('');
                    try {
                      const updated = await updateMetaAnalysisConfig(metaAnalysis?.defaults ?? {});
                      setMetaCfg(updated.config);
                      setMetaSuccess('Settings reset to defaults.');
                      const full = await fetchMetaAnalysisConfig();
                      setMetaAnalysis(full);
                    } catch (err: unknown) {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (msg.includes('Authentication')) { onAuthError(); return; }
                      setMetaError(msg);
                    } finally {
                      setSavingMeta(false);
                    }
                  }}
                >
                  Reset to Defaults
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ── Pipeline Settings ───────────────────────────── */}
      <div className="ai-prompts-section">
        <h3>Pipeline Settings</h3>
        <p className="ai-config-desc">
          Control the AI analysis pipeline scheduling, window size, and scoring parameters.
          Changes take effect on the next pipeline cycle.
        </p>

        <div className="analysis-queue">
          <div className="queue-title">
            <h4>Window analysis queue</h4>
            <button
              type="button"
              className="btn btn-sm btn-outline"
              disabled={applyingOrSaving}
              onClick={() => { void syncPipeline('refresh'); }}
            >
              {refreshingQueue ? 'Refreshing…' : 'Refresh queue'}
            </button>
          </div>
          {queue ? (
            <>
              <dl className="queue-counts" aria-live="polite">
                <div><dt>Ready</dt><dd>{queue.ready.toLocaleString()}</dd></div>
                <div><dt>Deferred</dt><dd>{queue.deferred.toLocaleString()}</dd></div>
                <div><dt>Leased</dt><dd>{queue.leased.toLocaleString()}</dd></div>
                <div><dt>Legacy held</dt><dd>{queue.legacy_held.toLocaleString()}</dd></div>
                <div><dt>Failed</dt><dd className={queue.failed ? 'queue-failed' : undefined}>{queue.failed.toLocaleString()}</dd></div>
              </dl>
              <p className="form-hint">
                {queue.oldest_window_end
                  ? 'Oldest active window ended ' + formatEuDateTime(queue.oldest_window_end) + ' (local time).'
                  : 'No active windows in the queue.'}
                {(queue.legacy_held > 0 || queue.failed > 0) && ' Legacy and failed jobs are on hold.'}
              </p>
              {diagnostics?.observed_at && (
                <p className="form-hint">Snapshot taken {formatEuDateTime(diagnostics.observed_at)}. Times are local.</p>
              )}
              {diagnostics?.vector_index && <VectorIndexStatus
                index={diagnostics.vector_index} observedAt={diagnostics.observed_at} />}
              {pause && <p className="form-hint"><strong>AI provider paused.</strong>{' '}
                {pause.until && <>Next retry eligible from {formatEuDateTime(pause.until)}.</>}</p>}
              {pg && pg.input !== 'not_applicable' ? (
                <p className="form-hint">
                  <strong>PostgreSQL event scoring · last hour</strong>{' '}
                  {pg.oldest_pending_event_at ? <>
                    Oldest unscored event at {formatEuDateTime(pg.oldest_pending_event_at)}
                    {pg.oldest_pending_event_age_seconds != null && <> ({pg.oldest_pending_event_age_seconds.toLocaleString()}s old at snapshot)</>}.
                    {' '}Events can await scoring before their window closes.
                  </> : pg.input === 'no_events_in_period' ? 'No events in this period.' : 'No unacknowledged events awaiting scores in this period.'}
                  {pg.latest_event_at && <> Latest event at {formatEuDateTime(pg.latest_event_at)}.</>}
                </p>
              ) : !pg && <p className="form-hint">Event scoring diagnostics unavailable.</p>}
              {progress && (progress.last_template_score_at || progress.last_meta_at) && (
                <p className="form-hint">
                  <strong>Across systems</strong>{' '}
                  {progress.last_template_score_at && <>Last template score at {formatEuDateTime(progress.last_template_score_at)}. </>}
                  {progress.last_meta_at && <>Last meta-analysis saved at {formatEuDateTime(progress.last_meta_at)}
                    {progress.last_meta_window_end && <> for the window ending {formatEuDateTime(progress.last_meta_window_end)}</>}.</>}
                </p>
              )}
              {retries && retries.templates > 0 && retries.next_at && (
                <p className="form-hint" role="status">
                  <strong>Event scoring delayed.</strong>{' '}
                  {retries.templates.toLocaleString()} {retries.templates === 1 ? 'template' : 'templates'} across{' '}
                  {retries.systems.toLocaleString()} {retries.systems === 1 ? 'system' : 'systems'} on this worker.
                  {' '}Next retry eligible at {formatEuDateTime(retries.next_at)} (local time).
                  {' '}The provider reported token use for an unusable response. Affected events remain pending.
                </p>
              )}
            </>
          ) : <p className="form-hint">Queue status unavailable.</p>}
        </div>

        {pipeError && (
          <div className="error-msg" role="alert">
            {pipeError}
            <button className="error-dismiss" onClick={() => setPipeError('')} aria-label="Dismiss">&times;</button>
          </div>
        )}
        {pipeSuccess && (
          <div className="success-msg" role="status">
            {pipeSuccess}
            <button className="error-dismiss" onClick={() => setPipeSuccess('')} aria-label="Dismiss">&times;</button>
          </div>
        )}

        {pipeConflicts.length > 0 && pipelineCfgResp && pipeCfg && (
          <div className="error-msg" role="alert">
            <strong>These settings changed while you were editing.</strong>
            <ul>{pipeConflicts.map(k => <li key={k}>
              {PIPE_FIELDS[k]} · saved {String(pipelineCfgResp.config[k])} · your edit {String(pipeCfg[k])}
            </li>)}</ul>
            <button type="button" className="btn btn-sm btn-outline" disabled={applyingOrSaving} onClick={() => {
              const values = Object.fromEntries(pipeConflicts.map(k => [k, pipelineCfgResp.config[k]]));
              setPipeCfg({ ...pipeCfg, ...values });
              setPipeConflicts([]);
            }}>Use saved values</button>{' '}
            <button type="button" className="btn btn-sm btn-outline" disabled={applyingOrSaving}
              onClick={() => setPipeConflicts([])}>Keep my edits</button>
          </div>
        )}
        <div className="prompt-block">
          <button
            type="button"
            className="prompt-toggle"
            onClick={() => setShowPipeline((v) => !v)}
          >
            <span className={`prompt-chevron${showPipeline ? ' open' : ''}`}>&#9654;</span>
            Pipeline Configuration
          </button>

          {showPipeline && pipeCfg && (
            <div className="prompt-editor tok-opt-editor">
              <fieldset className="tok-opt-group" disabled={!canEditModels}>
                <legend>Scheduling</legend>
                <span className="form-hint">
                  These intervals apply when the queue is clear. Ready windows and new events can trigger
                  earlier passes. A provider pause or retry delay can extend the wait.
                </span>
                <div className="tok-opt-row">
                  <label>Min interval (active)</label>
                  <NumericInput
                    min={1} max={60} step={1}
                    value={pipeCfg.pipeline_min_interval_minutes}
                    onChange={(v) => setPipeCfg({ ...pipeCfg, pipeline_min_interval_minutes: v })}
                    style={{ width: 90 }}
                  />
                  <span className="form-hint">
                    After activity, the regular interval returns to this value. The default is 15 minutes.
                  </span>
                </div>
                <div className="tok-opt-row">
                  <label>Max interval (idle)</label>
                  <NumericInput
                    min={5} max={1440} step={1}
                    value={pipeCfg.pipeline_max_interval_minutes}
                    onChange={(v) => setPipeCfg({ ...pipeCfg, pipeline_max_interval_minutes: v })}
                    style={{ width: 90 }}
                  />
                  <span className="form-hint">
                    Idle cycles double the interval up to this limit. The default is 120 minutes.
                  </span>
                </div>
                <div className="tok-opt-row">
                  <label>Analysis window (minutes)</label>
                  <NumericInput
                    min={1} max={60} step={1}
                    value={pipeCfg.window_minutes}
                    onChange={(v) => setPipeCfg({ ...pipeCfg, window_minutes: v })}
                    style={{ width: 90 }}
                  />
                  <span className="form-hint">
                    Each window covers this many minutes of events, independently of the scheduler. The default is 5 minutes.
                  </span>
                </div>
              </fieldset>

              <fieldset className="tok-opt-group" disabled={!canEditModels}>
                <legend>Scoring &amp; Weights</legend>
                <div className="tok-opt-row">
                  <label>Scoring chunk size</label>
                  <NumericInput
                    min={500} max={100000} step={500}
                    value={pipeCfg.scoring_chunk_size ?? pipeCfg.scoring_limit_per_run ?? 5000}
                    onChange={(v) => setPipeCfg({ ...pipeCfg, scoring_chunk_size: v })}
                    style={{ width: 90 }}
                  />
                  <span className="form-hint">
                    Events fetched per system in one scheduled pass. Remaining events wait for the next pass. The default is 5,000 per system.
                  </span>
                </div>
                <div className="tok-opt-row">
                  <label htmlFor="score-mode">Effective score mode</label>
                  <select
                    id="score-mode"
                    value={forcedMode ?? pipeCfg.effective_score_mode}
                    disabled={!!forcedMode}
                    onChange={(e) => setPipeCfg({ ...pipeCfg, effective_score_mode: e.target.value === 'guarded' ? 'guarded' : 'blend' })}
                  >
                    <option value="blend">Blend (default)</option>
                    <option value="guarded">Guarded</option>
                  </select>
                  <span className="form-hint">
                    Blend combines the window assessment with the highest event score for each criterion.
                    Guarded can raise IT Security or Operational Risk to 80% when the window assessment
                    supports a very high event score. Confirmed Cisco port security violations in PostgreSQL
                    can also raise IT Security.
                  </span>
                </div>
                {forcedMode && (
                  <p className="form-hint">
                    <code>LOGPULSE_SCORE_MODE</code> forces <strong>{forcedMode}</strong>. The saved mode
                    ({pipeCfg.effective_score_mode}) applies when the environment override is removed.
                  </p>
                )}
                <div className="tok-opt-row">
                  <label>Meta-analysis weight (effective score)</label>
                  <NumericInput
                    min={0.5} max={1} step={0.01}
                    value={pipeCfg.effective_score_meta_weight}
                    onChange={(v) => setPipeCfg({ ...pipeCfg, effective_score_meta_weight: v })}
                    style={{ width: 90 }}
                  />
                  <span className="form-hint">
                    Enter a weight above 0.5 and up to 1. At the default of 0.7, the window contributes 70% and the highest event contributes 30% before any guard applies.
                  </span>
                </div>
                <div className="tok-opt-row">
                  <label className="tok-opt-toggle">
                    <input
                      type="checkbox"
                      checked={pipeCfg.normalize_sql_statements === true}
                      onChange={(e) => setPipeCfg({ ...pipeCfg, normalize_sql_statements: e.target.checked })}
                    />
                    Normalize SQL statements
                  </label>
                  <span className="form-hint">
                    Collapse SQL clauses (WHERE, ORDER BY, LIMIT, etc.) in PostgreSQL STATEMENT lines so that the same query against the same table groups regardless of clause variations. Default: disabled.
                  </span>
                </div>
              </fieldset>

              <fieldset className="tok-opt-group" disabled={!canEditModels}>
                <legend>Ingestion</legend>
                <div className="tok-opt-row">
                  <label className="tok-opt-toggle">
                    <input
                      type="checkbox"
                      checked={pipeCfg.multiline_reassembly !== false}
                      onChange={(e) => setPipeCfg({ ...pipeCfg, multiline_reassembly: e.target.checked })}
                    />
                    Multiline syslog reassembly
                  </label>
                  <span className="form-hint">
                    Automatically merge multiline syslog messages (e.g. PostgreSQL continuation lines) into a single event during ingestion. Default: enabled.
                  </span>
                </div>
                <div className="tok-opt-row">
                  <label>Max future drift (seconds)</label>
                  <NumericInput
                    min={0} max={86400} step={60}
                    value={pipeCfg.max_future_drift_seconds ?? 300}
                    onChange={(v) => setPipeCfg({ ...pipeCfg, max_future_drift_seconds: v })}
                    style={{ width: 110 }}
                  />
                  <span className="form-hint">
                    Events with timestamps further into the future than this are clamped to the current time. Prevents clock-skew and timezone errors from polluting data. Set to 0 to disable. Default: 300 (5 min).
                  </span>
                </div>
                <div className="tok-opt-row">
                  <label>Max event message length</label>
                  <NumericInput
                    min={256} max={65536} step={256}
                    value={pipeCfg.max_event_message_length ?? 8192}
                    onChange={(v) => setPipeCfg({ ...pipeCfg, max_event_message_length: v })}
                    style={{ width: 110 }}
                  />
                  <span className="form-hint">
                    Characters (256–65536). Messages longer than this are truncated during ingestion. Default: 8192.
                  </span>
                </div>
              </fieldset>

              {invalidWeight && <p className="error-msg" role="alert">Meta-analysis weight must be above 0.5 and at most 1.</p>}
              {invalidSchedule && <p className="error-msg" role="alert">The idle interval must be at least the active interval.</p>}
              <div className="prompt-editor-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!canSavePipeline || invalidWeight || invalidSchedule}
                  onClick={() => { void syncPipeline('save'); }}
                >
                  {savingPipe ? 'Saving...' : 'Save Settings'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={!canSavePipeline || !pipelineCfgResp?.defaults}
                  onClick={() => { void syncPipeline('reset'); }}
                >
                  Reset to Defaults
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ── Per-Task Model Configuration (O3) ────────────── */}
      <div className="ai-prompts-section">
        <h3>Per-Task Model Overrides</h3>
        <p className="ai-config-desc">
          Optionally use a different model for scoring, meta-analysis, and Ask AI.
          Leave a field empty to inherit the global model configured above.
          Reasoning levels for each task are in the form at the top of this page.
        </p>

        {taskModelError && (
          <div className="error-msg" role="alert">
            {taskModelError}
            <button className="error-dismiss" onClick={() => setTaskModelError('')} aria-label="Dismiss">&times;</button>
          </div>
        )}
        {taskModelSuccess && (
          <div className="success-msg" role="status">
            {taskModelSuccess}
            <button className="error-dismiss" onClick={() => setTaskModelSuccess('')} aria-label="Dismiss">&times;</button>
          </div>
        )}

        <div className="prompt-block">
          <button
            type="button"
            className="prompt-toggle"
            onClick={() => setShowTaskModel((v) => !v)}
          >
            <span className={`prompt-chevron${showTaskModel ? ' open' : ''}`}>&#9654;</span>
            Task Model Settings
          </button>

          {showTaskModel && (
            <fieldset className="prompt-editor tok-opt-editor model-controls" disabled={!canEditModels}>
              <fieldset className="tok-opt-group">
                <legend>Model per Task</legend>
                <span className="form-hint">
                  Choose a suggestion or enter a provider model ID. For example, use <code>gpt-6-luna</code> for scoring
                  and <code>gpt-6.2-sol</code> for Ask AI.
                  Leave empty to use the global model.
                </span>
                <div className="tok-opt-row">
                  <label htmlFor="profile-scoring-model">Scoring model</label>
                  <input
                    type="text"
                    className="form-input"
                    id="profile-scoring-model"
                    value={taskModelCfg.scoring_model}
                    onChange={(e) => setTaskModelCfg({ ...taskModelCfg, scoring_model: e.target.value })}
                    list="ai-model-suggestions"
                    placeholder="(use global model)"
                    style={{ width: 220 }}
                  />
                  <span className="form-hint">Model for per-event scoring LLM calls.</span>
                </div>
                <div className="tok-opt-row">
                  <label htmlFor="profile-meta-model">Meta-analysis model</label>
                  <input
                    type="text"
                    className="form-input"
                    id="profile-meta-model"
                    value={taskModelCfg.meta_model}
                    onChange={(e) => setTaskModelCfg({ ...taskModelCfg, meta_model: e.target.value })}
                    list="ai-model-suggestions"
                    placeholder="(use global model)"
                    style={{ width: 220 }}
                  />
                  <span className="form-hint">Model for meta-analysis / summary LLM calls.</span>
                </div>
                <div className="tok-opt-row">
                  <label htmlFor="profile-rag-model">Ask AI (RAG) model</label>
                  <input
                    type="text"
                    className="form-input"
                    id="profile-rag-model"
                    value={taskModelCfg.rag_model}
                    onChange={(e) => setTaskModelCfg({ ...taskModelCfg, rag_model: e.target.value })}
                    list="ai-model-suggestions"
                    placeholder="(use global model)"
                    style={{ width: 220 }}
                  />
                  <span className="form-hint">Model for Ask AI answers, such as gpt-6.2-sol.</span>
                </div>
              </fieldset>

              <div className="prompt-editor-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={savingTaskModel}
                  onClick={async () => {
                    setSavingTaskModel(true);
                    setTaskModelError('');
                    setTaskModelSuccess('');
                    try {
                      const updated = await updateTaskModelConfig(taskModelCfg);
                      setTaskModelResp(updated);
                      setTaskModelCfg(updated.config);
                      setTaskModelSuccess('Per-task model settings saved. Takes effect on next pipeline run.');
                    } catch (err: unknown) {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (msg.includes('Authentication')) { onAuthError(); return; }
                      setTaskModelError('Could not update task models. Check your model IDs and reasoning levels.');
                    } finally {
                      setSavingTaskModel(false);
                    }
                  }}
                >
                  {savingTaskModel ? 'Saving...' : 'Save Settings'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={savingTaskModel}
                  onClick={async () => {
                    if (!window.confirm('Clear all per-task model and reasoning overrides? All tasks will use the global settings.')) return;
                    setSavingTaskModel(true);
                    setTaskModelError('');
                    setTaskModelSuccess('');
                    try {
                      const updated = await updateTaskModelConfig({
                        scoring_model: '',
                        meta_model: '',
                        rag_model: '',
                        scoring_reasoning_effort: '',
                        meta_reasoning_effort: '',
                        rag_reasoning_effort: '',
                      });
                      setTaskModelResp(updated);
                      setTaskModelCfg(updated.config);
                      setTaskModelSuccess('Per-task overrides cleared. Using global model and reasoning level for all tasks.');
                    } catch (err: unknown) {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (msg.includes('Authentication')) { onAuthError(); return; }
                      setTaskModelError('Could not update task models. Check your model IDs and reasoning levels.');
                    } finally {
                      setSavingTaskModel(false);
                    }
                  }}
                >
                  Clear All Overrides
                </button>
              </div>
            </fieldset>
          )}
        </div>
      </div>

      {/* ── Event Acknowledgement Configuration ─────────── */}
      <div className="ai-prompts-section">
        <h3>Event Acknowledgement Behaviour</h3>
        <p className="ai-config-desc">
          Configure how the LLM handles events that have been acknowledged by a user.
          Acknowledged events are always excluded from per-event scoring.
          The setting below controls how they appear in <strong>meta-analysis</strong>.
        </p>

        {ackError && (
          <div className="error-msg" role="alert">
            {ackError}
            <button className="error-dismiss" onClick={() => setAckError('')} aria-label="Dismiss">&times;</button>
          </div>
        )}
        {ackSuccess && (
          <div className="success-msg" role="status">
            {ackSuccess}
            <button className="error-dismiss" onClick={() => setAckSuccess('')} aria-label="Dismiss">&times;</button>
          </div>
        )}

        <div className="prompt-block">
          <button
            type="button"
            className="prompt-toggle"
            onClick={() => setShowAckConfig((v) => !v)}
          >
            <span className={`prompt-chevron${showAckConfig ? ' open' : ''}`}>&#9654;</span>
            Acknowledgement Settings
          </button>

          {showAckConfig && (
            <div className="prompt-editor">
              <div className="form-group" style={{ marginBottom: 16 }}>
                <label htmlFor="ack-mode">Meta-analysis mode for acknowledged events</label>
                <select
                  id="ack-mode"
                  value={ackMode}
                  onChange={(e) => setAckMode(e.target.value as 'skip' | 'context_only')}
                  style={{ maxWidth: 320 }}
                >
                  <option value="context_only">Context only (include with ack prompt)</option>
                  <option value="skip">Skip entirely (exclude from meta-analysis)</option>
                </select>
                <span className="form-hint">
                  <strong>Context only</strong>: Acknowledged events are sent to the LLM with a special note (see prompt below),
                  so the LLM can use them for pattern recognition but won't raise new findings.
                  <br />
                  <strong>Skip</strong>: Acknowledged events are completely excluded from meta-analysis.
                </span>
              </div>

              {ackMode === 'context_only' && (
                <div className="form-group" style={{ marginBottom: 16 }}>
                  <label htmlFor="ack-prompt">Ack prompt (prepended to acknowledged events)</label>
                  <textarea
                    id="ack-prompt"
                    className="prompt-textarea"
                    value={ackPrompt}
                    onChange={(e) => setAckPrompt(e.target.value)}
                    rows={3}
                    spellCheck={false}
                  />
                  <span className="form-hint">
                    This text is prepended to each acknowledged event in the LLM context
                    (as <code>[ACK] event message — {'<'}your prompt{'>'}</code>).
                  </span>
                </div>
              )}

              <div className="prompt-editor-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={savingAck}
                  onClick={async () => {
                    setSavingAck(true);
                    setAckError('');
                    setAckSuccess('');
                    try {
                      const payload: { mode?: 'skip' | 'context_only'; prompt?: string } = {};
                      if (ackMode !== ackConfig?.mode) payload.mode = ackMode;
                      if (ackPrompt !== ackConfig?.prompt) payload.prompt = ackPrompt;
                      if (!Object.keys(payload).length) {
                        setAckSuccess('No changes to save.');
                        setSavingAck(false);
                        return;
                      }
                      const updated = await updateAckConfig(payload);
                      setAckConfig(updated);
                      setAckMode(updated.mode);
                      setAckPrompt(updated.prompt);
                      setAckSuccess('Acknowledgement settings saved.');
                    } catch (err: unknown) {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (msg.includes('Authentication')) { onAuthError(); return; }
                      setAckError(msg);
                    } finally {
                      setSavingAck(false);
                    }
                  }}
                >
                  {savingAck ? 'Saving...' : 'Save Settings'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={savingAck}
                  onClick={async () => {
                    if (!window.confirm('Reset acknowledgement settings to defaults?')) return;
                    setSavingAck(true);
                    setAckError('');
                    setAckSuccess('');
                    try {
                      const updated = await updateAckConfig({ mode: 'context_only', prompt: '' });
                      setAckConfig(updated);
                      setAckMode(updated.mode);
                      setAckPrompt(updated.prompt);
                      setAckSuccess('Settings reset to defaults.');
                    } catch (err: unknown) {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (msg.includes('Authentication')) { onAuthError(); return; }
                      setAckError(msg);
                    } finally {
                      setSavingAck(false);
                    }
                  }}
                >
                  Reset to Default
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
