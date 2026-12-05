import type {
  ChatterMode,
  EnrichMetaResponse,
  EnrichOptions,
  EnrichStage,
  EnrichmentProgressDetail,
  EnrichmentStageState,
  EnrichmentState,
  ExtractedMetaDefaults,
  LinkCueKind,
  LinkRelation,
  PanelOptionsFormState,
  PanelViewModel,
  SessionSnapshot,
  SinkSessionDetail,
} from './types';

export const ALL_ENRICH_STAGES: readonly EnrichStage[] = [
  'calendar',
  'glossary',
  'minutes',
  'link',
  'summarize',
];

export const RELINK_SUMMARIZE_STAGES: readonly EnrichStage[] = ['link', 'summarize'];

export const TEACH_REFRESH_STAGES: readonly EnrichStage[] = [
  'glossary',
  'minutes',
  'summarize',
];

export const DEFAULT_PRESETS: readonly string[] = [
  'auto',
  'standup',
  '1on1',
  'review',
  'interview',
];

export const CHATTER_OPTIONS: readonly ChatterMode[] = ['aside', 'omit', 'keep'];

const STAGE_LABELS: Record<string, string> = {
  calendar: 'Calendar',
  glossary: 'Glossary',
  minutes: 'Minutes',
  link: 'Link',
  summarize: 'Summarize',
};

const RELATION_LABELS: Record<LinkRelation, string> = {
  resolves_reference: 'Resolves',
  prior_decision: 'Prior decision',
  supersedes_prior: 'Supersedes',
  contradicts_prior: 'Contradicts',
  duplicate_issue: 'Duplicate',
  blocks: 'Blocks',
  background_spec: 'Spec',
};

const CUE_KIND_LABELS: Record<LinkCueKind, string> = {
  implicit_artifact: 'Implicit artifact',
  ungrounded_claim: 'Ungrounded claim',
  decision_continuity: 'Decision continuity',
  action_duplicate: 'Action duplicate',
  unclear_term: 'Unclear term',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

export function formatStageLabel(stage: string | null | undefined): string {
  if (!stage) return '';
  const key = stage.trim().toLowerCase();
  return STAGE_LABELS[key] ?? stage.trim();
}

export function formatRelationLabel(relation: LinkRelation): string {
  return RELATION_LABELS[relation] ?? relation;
}

export function formatCueKindLabel(kind: LinkCueKind): string {
  return CUE_KIND_LABELS[kind] ?? kind;
}

export function formatDurationMs(durationMs: number | null | undefined): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return '—';
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  const seconds = durationMs / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`;
  }
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${mins}m ${rem}s`;
}

export function isNeedsConfirmationState(
  enrichment: EnrichmentState | null | undefined,
): boolean {
  if (!enrichment) return false;
  return (
    enrichment.status === 'needs_confirmation' ||
    enrichment.errorCode === 'USER_EDITED_SUMMARY'
  );
}

export function getConfirmationKey(
  enrichment: EnrichmentState | null | undefined,
): string | null {
  if (!isNeedsConfirmationState(enrichment)) return null;
  const parts = [
    enrichment?.errorCode ?? 'USER_EDITED_SUMMARY',
    enrichment?.candidateSummarySha256 ?? '',
    enrichment?.updatedAt !== undefined && enrichment?.updatedAt !== null
      ? String(enrichment.updatedAt)
      : '',
  ];
  return parts.join('|');
}

function getStagesMap(
  enrichment: EnrichmentState | null | undefined,
): Record<string, EnrichmentStageState> | null {
  if (!enrichment || !isRecord(enrichment.stages)) {
    return null;
  }
  return enrichment.stages as Record<string, EnrichmentStageState>;
}

export function hasCompletedMinutes(
  session: SinkSessionDetail | null | undefined,
  hasMinutesFile: boolean,
): boolean {
  if (hasMinutesFile) return true;
  const enrichment = session?.enrichment;
  if (!enrichment) return false;
  if (enrichment.hasMinutes === true || enrichment.minutesReady === true) {
    return true;
  }
  const stages = getStagesMap(enrichment);
  const minutesStatus = stages?.minutes?.status;
  return (
    minutesStatus === 'completed' ||
    minutesStatus === 'done' ||
    minutesStatus === 'ok' ||
    minutesStatus === 'cached'
  );
}

function getProgressObject(
  enrichment: EnrichmentState | null | undefined,
): EnrichmentProgressDetail | null {
  if (!enrichment || !isRecord(enrichment.progress)) {
    return null;
  }
  return enrichment.progress as EnrichmentProgressDetail;
}

export function extractActiveStage(
  enrichment: EnrichmentState | null | undefined,
): string | null {
  if (!enrichment) return null;
  const progressObj = getProgressObject(enrichment);
  const direct =
    asNonEmptyString(enrichment.currentStage) ??
    asNonEmptyString(enrichment.stage) ??
    asNonEmptyString(progressObj?.stage);
  if (direct && direct.toLowerCase() !== 'done') return direct;

  const stages = getStagesMap(enrichment);
  if (stages) {
    for (const [stageName, state] of Object.entries(stages)) {
      if (state?.status === 'running') {
        return stageName;
      }
    }
  }
  return null;
}

export function extractActiveModel(
  enrichment: EnrichmentState | null | undefined,
  activeStage: string | null,
): string | null {
  if (!enrichment) return null;
  const progressObj = getProgressObject(enrichment);
  const stages = getStagesMap(enrichment);
  const stageEntry = activeStage && stages ? stages[activeStage] : null;

  return (
    asNonEmptyString(enrichment.activeModel) ??
    asNonEmptyString(enrichment.model) ??
    asNonEmptyString(progressObj?.activeModel) ??
    asNonEmptyString(progressObj?.model) ??
    asNonEmptyString(stageEntry?.model) ??
    (activeStage === 'minutes'
      ? asNonEmptyString(enrichment.models?.minutes)
      : activeStage === 'summarize'
        ? asNonEmptyString(enrichment.models?.summarize)
        : asNonEmptyString(enrichment.models?.summarize) ??
          asNonEmptyString(enrichment.models?.minutes)) ??
    asNonEmptyString(stages?.summarize?.model) ??
    asNonEmptyString(stages?.minutes?.model) ??
    null
  );
}

export function extractAcpActivity(
  enrichment: EnrichmentState | null | undefined,
  activeStage: string | null,
): string | null {
  if (!enrichment) return null;
  const progressObj = getProgressObject(enrichment);
  const stages = getStagesMap(enrichment);
  const stageEntry = activeStage && stages ? stages[activeStage] : null;

  const tool =
    asNonEmptyString(enrichment.acp?.toolName) ??
    asNonEmptyString(enrichment.acp?.tool) ??
    asNonEmptyString(enrichment.toolName) ??
    asNonEmptyString(enrichment.tool) ??
    asNonEmptyString(progressObj?.toolName) ??
    asNonEmptyString(progressObj?.tool) ??
    asNonEmptyString(stageEntry?.toolName) ??
    asNonEmptyString(stageEntry?.tool);

  const stepVal =
    enrichment.acp?.step ??
    enrichment.step ??
    progressObj?.step ??
    stageEntry?.step ??
    null;

  const message =
    asNonEmptyString(enrichment.acpStep) ??
    asNonEmptyString(enrichment.acp?.message) ??
    asNonEmptyString(progressObj?.message) ??
    asNonEmptyString(stageEntry?.detail) ??
    asNonEmptyString(stageEntry?.message) ??
    asNonEmptyString(enrichment.message) ??
    asNonEmptyString(enrichment.detail);

  const parts: string[] = [];
  if (tool) {
    parts.push(`tool: ${tool}`);
  }
  if (typeof stepVal === 'number' && Number.isFinite(stepVal) && stepVal > 0) {
    parts.push(`step ${stepVal}`);
  } else if (typeof stepVal === 'string' && stepVal.trim()) {
    parts.push(stepVal.trim());
  }

  if (parts.length > 0) {
    return parts.join(' · ');
  }
  if (message) {
    return message;
  }

  if (typeof enrichment.progress === 'number' && Number.isFinite(enrichment.progress)) {
    const pct =
      enrichment.progress > 0 && enrichment.progress <= 1
        ? Math.round(enrichment.progress * 100)
        : Math.round(enrichment.progress);
    if (pct > 0 && pct < 100) {
      return `${pct}%`;
    }
  }
  return null;
}

export function shouldPollSession(snapshot: SessionSnapshot, nowMs: number): boolean {
  if (
    snapshot.connection === 'offline' ||
    snapshot.connection === 'unauthorized' ||
    snapshot.connection === 'not_found'
  ) {
    return false;
  }
  if (snapshot.submitting) {
    return true;
  }
  if (snapshot.session?.hookRunning || snapshot.session?.pendingRerun) {
    return true;
  }
  const status = snapshot.session?.enrichment?.status;
  if (status === 'running' || status === 'queued') {
    return true;
  }
  if (snapshot.awaitingRunUntilMs > nowMs) {
    return true;
  }
  return false;
}

export function extractModelOptionsFromMeta(
  meta: EnrichMetaResponse | null | undefined,
  fallbackPreset = 'auto',
): ExtractedMetaDefaults {
  const cfg = isRecord(meta?.config) ? meta.config : null;
  const minutesCfg = isRecord(cfg?.minutes) ? cfg.minutes : null;
  const summarizeCfg = isRecord(cfg?.summarize) ? cfg.summarize : null;
  const providersCfg = isRecord(cfg?.providers) ? cfg.providers : null;

  const minutesDefault = asNonEmptyString(minutesCfg?.model) ?? 'local:default';
  const summarizeDefault = asNonEmptyString(summarizeCfg?.model) ?? 'local:default';
  const rawChatter = asNonEmptyString(minutesCfg?.chatter);
  const chatterDefault: ChatterMode =
    rawChatter === 'aside' || rawChatter === 'omit' || rawChatter === 'keep'
      ? rawChatter
      : 'aside';
  const presetDefault =
    asNonEmptyString(summarizeCfg?.preset) ??
    asNonEmptyString(fallbackPreset) ??
    'auto';

  const models: string[] = [];
  const addModel = (candidate: string | null | undefined) => {
    const cleaned = asNonEmptyString(candidate);
    if (cleaned && !models.includes(cleaned)) {
      models.push(cleaned);
    }
  };

  addModel(minutesDefault);
  addModel(summarizeDefault);

  if (Array.isArray(cfg?.models)) {
    for (const item of cfg.models) {
      if (typeof item === 'string') {
        addModel(item);
      }
    }
  }

  if (providersCfg) {
    const local = isRecord(providersCfg.local) ? providersCfg.local : null;
    if (local) {
      const def = asNonEmptyString(local.defaultModel) ?? 'default';
      addModel(def.includes(':') ? def : `local:${def}`);
      if (Array.isArray(local.models)) {
        for (const m of local.models) {
          if (typeof m === 'string' && m.trim()) {
            addModel(m.includes(':') ? m : `local:${m.trim()}`);
          }
        }
      }
    }

    const apple = isRecord(providersCfg.apple) ? providersCfg.apple : null;
    if (!apple || apple.enabled !== false) {
      addModel('apple:system');
    }

    for (const providerId of ['google', 'anthropic', 'openai']) {
      const spec = isRecord(providersCfg[providerId]) ? providersCfg[providerId] : null;
      if (!spec) continue;
      const def = asNonEmptyString(spec.defaultModel);
      if (def) {
        addModel(def.includes(':') ? def : `${providerId}:${def}`);
      }
      if (Array.isArray(spec.models)) {
        for (const m of spec.models) {
          if (typeof m === 'string' && m.trim()) {
            addModel(m.includes(':') ? m : `${providerId}:${m.trim()}`);
          }
        }
      }
    }

    const custom = isRecord(providersCfg.custom) ? providersCfg.custom : null;
    if (custom) {
      for (const [providerId, rawSpec] of Object.entries(custom)) {
        if (!isRecord(rawSpec)) continue;
        const def = asNonEmptyString(rawSpec.defaultModel);
        if (def) {
          addModel(def.includes(':') ? def : `${providerId}:${def}`);
        }
        if (Array.isArray(rawSpec.models)) {
          for (const m of rawSpec.models) {
            if (typeof m === 'string' && m.trim()) {
              addModel(m.includes(':') ? m : `${providerId}:${m.trim()}`);
            }
          }
        }
      }
    }
  } else {
    addModel('local:default');
    addModel('apple:system');
  }

  const presets: string[] = [...DEFAULT_PRESETS];
  if (isRecord(summarizeCfg?.presets)) {
    for (const key of Object.keys(summarizeCfg.presets)) {
      const trimmed = key.trim();
      if (trimmed && !presets.includes(trimmed)) {
        presets.push(trimmed);
      }
    }
  } else if (Array.isArray(summarizeCfg?.presets)) {
    for (const item of summarizeCfg.presets) {
      if (typeof item === 'string' && item.trim() && !presets.includes(item.trim())) {
        presets.push(item.trim());
      }
    }
  }

  return {
    minutesDefault,
    summarizeDefault,
    chatterDefault,
    presetDefault,
    models,
    presets,
  };
}

export function buildActionEnrichOptions(
  stages: readonly EnrichStage[] | null,
  form: PanelOptionsFormState,
  overrides: { allowOverwriteEdited?: boolean; noLink?: boolean } = {},
): EnrichOptions {
  const options: EnrichOptions = {};
  if (stages && stages.length > 0) {
    options.stages = [...stages];
  }
  if (form.preset.trim()) {
    options.preset = form.preset.trim();
  }
  if (form.instructions.trim()) {
    options.instructions = form.instructions.trim();
  }
  if (form.minutesModel.trim()) {
    options.minutesModel = form.minutesModel.trim();
  }
  if (form.summarizeModel.trim()) {
    options.summarizeModel = form.summarizeModel.trim();
  }
  if (form.chatter) {
    options.chatter = form.chatter;
  }
  if (overrides.noLink === true) {
    options.noLink = true;
  }
  if (overrides.allowOverwriteEdited === true) {
    options.allowOverwriteEdited = true;
  }
  return options;
}

export function derivePanelViewModel(
  snapshot: SessionSnapshot,
  sinkUrl: string,
): PanelViewModel {
  const session = snapshot.session;
  const enrichment = session?.enrichment ?? null;
  const hasMinutes = hasCompletedMinutes(session, snapshot.hasMinutesFile);
  const primaryActionLabel = hasMinutes ? 'Re-summarize (Fast)' : 'Summarize';
  const primaryActionStages: EnrichStage[] | null = hasMinutes ? ['summarize'] : null;

  const activeStage = extractActiveStage(enrichment);
  const activeModel = extractActiveModel(enrichment, activeStage);
  const acpActivity = extractAcpActivity(enrichment, activeStage);
  const needsConfirmation = isNeedsConfirmationState(enrichment);
  const confirmationKey = getConfirmationKey(enrichment);

  if (snapshot.connection === 'offline') {
    return {
      tone: 'offline',
      statusLabel: 'Sink offline',
      statusDetail: sinkUrl,
      activeModel: null,
      activeStage: null,
      acpActivity: null,
      isRunning: false,
      isQueued: false,
      isOffline: true,
      isActionDisabled: true,
      needsConfirmation: false,
      confirmationKey: null,
      errorMessage: snapshot.errorMessage,
      hasMinutes,
      primaryActionLabel,
      primaryActionStages,
    };
  }

  if (snapshot.connection === 'unauthorized') {
    return {
      tone: 'warning',
      statusLabel: 'Auth required',
      statusDetail: 'Check bearer token in settings',
      activeModel: null,
      activeStage: null,
      acpActivity: null,
      isRunning: false,
      isQueued: false,
      isOffline: false,
      isActionDisabled: true,
      needsConfirmation: false,
      confirmationKey: null,
      errorMessage: snapshot.errorMessage,
      hasMinutes,
      primaryActionLabel,
      primaryActionStages,
    };
  }

  if (snapshot.connection === 'not_found') {
    return {
      tone: 'neutral',
      statusLabel: 'Not in sink',
      statusDetail: 'Session record unavailable',
      activeModel: null,
      activeStage: null,
      acpActivity: null,
      isRunning: false,
      isQueued: false,
      isOffline: false,
      isActionDisabled: true,
      needsConfirmation: false,
      confirmationKey: null,
      errorMessage: null,
      hasMinutes,
      primaryActionLabel,
      primaryActionStages,
    };
  }

  if (snapshot.connection === 'loading' && !session) {
    return {
      tone: 'neutral',
      statusLabel: 'Connecting…',
      statusDetail: null,
      activeModel: null,
      activeStage: null,
      acpActivity: null,
      isRunning: false,
      isQueued: false,
      isOffline: false,
      isActionDisabled: true,
      needsConfirmation: false,
      confirmationKey: null,
      errorMessage: null,
      hasMinutes,
      primaryActionLabel,
      primaryActionStages,
    };
  }

  if (snapshot.connection === 'error' && !session) {
    return {
      tone: 'error',
      statusLabel: 'Sync error',
      statusDetail: snapshot.errorMessage,
      activeModel: null,
      activeStage: null,
      acpActivity: null,
      isRunning: false,
      isQueued: false,
      isOffline: false,
      isActionDisabled: true,
      needsConfirmation: false,
      confirmationKey: null,
      errorMessage: snapshot.errorMessage,
      hasMinutes,
      primaryActionLabel,
      primaryActionStages,
    };
  }

  const isRunning = Boolean(
    snapshot.submitting ||
      session?.hookRunning ||
      enrichment?.status === 'running' ||
      enrichment?.status === 'queued',
  );
  const isQueued = Boolean(session?.pendingRerun || enrichment?.status === 'queued');

  if (isRunning) {
    const stageText = activeStage ? formatStageLabel(activeStage) : '';
    const statusLabel = snapshot.submitting
      ? snapshot.lastActionLabel || 'Starting…'
      : isQueued && !session?.hookRunning
        ? 'Queued'
        : stageText
          ? `Running · ${stageText}`
          : 'Running…';

    const detailParts: string[] = [];
    if (acpActivity) detailParts.push(acpActivity);
    if (session?.pendingRerun) detailParts.push('re-run queued');

    return {
      tone: 'running',
      statusLabel,
      statusDetail: detailParts.length > 0 ? detailParts.join(' · ') : null,
      activeModel,
      activeStage,
      acpActivity,
      isRunning: true,
      isQueued,
      isOffline: false,
      isActionDisabled: snapshot.submitting,
      needsConfirmation: false,
      confirmationKey: null,
      errorMessage: null,
      hasMinutes,
      primaryActionLabel,
      primaryActionStages,
    };
  }

  if (needsConfirmation) {
    return {
      tone: 'warning',
      statusLabel: 'Edit conflict',
      statusDetail: 'Manual summary preserved',
      activeModel,
      activeStage,
      acpActivity: null,
      isRunning: false,
      isQueued: false,
      isOffline: false,
      isActionDisabled: false,
      needsConfirmation: true,
      confirmationKey,
      errorMessage:
        asNonEmptyString(enrichment?.message) ??
        asNonEmptyString(enrichment?.error) ??
        null,
      hasMinutes,
      primaryActionLabel,
      primaryActionStages,
    };
  }

  if (enrichment?.status === 'error' || enrichment?.status === 'failed') {
    const errText =
      asNonEmptyString(enrichment.error) ??
      asNonEmptyString(enrichment.message) ??
      'Enrichment failed';
    return {
      tone: 'error',
      statusLabel: 'Failed',
      statusDetail: errText,
      activeModel,
      activeStage,
      acpActivity: null,
      isRunning: false,
      isQueued: false,
      isOffline: false,
      isActionDisabled: false,
      needsConfirmation: false,
      confirmationKey: null,
      errorMessage: errText,
      hasMinutes,
      primaryActionLabel,
      primaryActionStages,
    };
  }

  const summarizeStage = getStagesMap(enrichment)?.summarize;
  if (
    enrichment?.status === 'skipped' ||
    (enrichment?.status === 'done' && summarizeStage?.status === 'skipped')
  ) {
    const rawDetail =
      asNonEmptyString(summarizeStage?.message) ??
      asNonEmptyString(summarizeStage?.detail) ??
      asNonEmptyString(summarizeStage?.reason) ??
      asNonEmptyString(enrichment?.message) ??
      asNonEmptyString(enrichment?.detail);
    return {
      tone: 'neutral',
      statusLabel: 'Skipped',
      statusDetail:
        rawDetail && rawDetail !== 'Enrichment complete.'
          ? rawDetail
          : 'Insufficient transcript content',
      activeModel,
      activeStage,
      acpActivity: null,
      isRunning: false,
      isQueued: false,
      isOffline: false,
      isActionDisabled: false,
      needsConfirmation: false,
      confirmationKey: null,
      errorMessage: null,
      hasMinutes,
      primaryActionLabel,
      primaryActionStages,
    };
  }

  if (
    enrichment?.status === 'completed' ||
    enrichment?.status === 'done' ||
    enrichment?.status === 'ok'
  ) {
    return {
      tone: 'success',
      statusLabel: 'Enriched',
      statusDetail: null,
      activeModel,
      activeStage,
      acpActivity: null,
      isRunning: false,
      isQueued: false,
      isOffline: false,
      isActionDisabled: false,
      needsConfirmation: false,
      confirmationKey: null,
      errorMessage: null,
      hasMinutes,
      primaryActionLabel,
      primaryActionStages,
    };
  }

  const liveLabel =
    session?.status === 'live'
      ? 'Call live'
      : session?.status === 'grace'
        ? 'Ending soon'
        : 'Ready';

  return {
    tone: 'neutral',
    statusLabel: liveLabel,
    statusDetail: null,
    activeModel,
    activeStage,
    acpActivity: null,
    isRunning: false,
    isQueued: false,
    isOffline: false,
    isActionDisabled: false,
    needsConfirmation: false,
    confirmationKey: null,
    errorMessage: null,
    hasMinutes,
    primaryActionLabel,
    primaryActionStages,
  };
}
