export type EnrichStage = 'calendar' | 'glossary' | 'minutes' | 'link' | 'summarize';

export type ChatterMode = 'aside' | 'omit' | 'keep';

export type PresetId = 'auto' | 'standup' | '1on1' | 'review' | 'interview';

export interface MeetingEnrichSettings {
  sinkUrl: string;
  authToken: string;
  defaultPreset: string;
  showInReadingView: boolean;
  showInLivePreview: boolean;
}

export interface EnrichOptions {
  stages?: EnrichStage[];
  preset?: string;
  instructions?: string;
  minutesModel?: string;
  summarizeModel?: string;
  chatter?: ChatterMode;
  noLink?: boolean;
  allowOverwriteEdited?: boolean;
}

export interface EnrichmentStageState {
  status?: string;
  reason?: string | null;
  model?: string | null;
  startedAt?: string | number | null;
  completedAt?: string | number | null;
  updatedAt?: string | number | null;
  error?: string | null;
  detail?: string | null;
  message?: string | null;
  tool?: string | null;
  toolName?: string | null;
  step?: number | string | null;
  steps?: number | null;
  toolCalls?: number | null;
  cached?: boolean | null;
}

export interface EnrichmentAcpProgress {
  step?: number | string | null;
  tool?: string | null;
  toolName?: string | null;
  message?: string | null;
  status?: string | null;
  toolCalls?: number | null;
}

export interface EnrichmentProgressDetail {
  stage?: string | null;
  step?: number | string | null;
  current?: number | null;
  total?: number | null;
  tool?: string | null;
  toolName?: string | null;
  message?: string | null;
  model?: string | null;
  activeModel?: string | null;
}

export interface EnrichmentState {
  status?: string | null;
  stage?: string | null;
  currentStage?: string | null;
  detail?: string | null;
  message?: string | null;
  step?: number | string | null;
  tool?: string | null;
  toolName?: string | null;
  acpStep?: string | null;
  acp?: EnrichmentAcpProgress | null;
  progress?: number | EnrichmentProgressDetail | null;
  activeModel?: string | null;
  model?: string | null;
  models?: {
    minutes?: string | null;
    summarize?: string | null;
  } | null;
  stages?: Record<string, EnrichmentStageState> | string[] | null;
  errorCode?: string | null;
  error?: string | null;
  candidateSummaryPath?: string | null;
  candidateSummaryRelPath?: string | null;
  candidateSummary?: string | null;
  candidateSummarySha256?: string | null;
  lastGeneratedSummarySha256?: string | null;
  hasMinutes?: boolean | null;
  minutesReady?: boolean | null;
  updatedAt?: string | number | null;
  startedAt?: string | number | null;
  completedAt?: string | number | null;
}

export interface SinkSessionDetail {
  sessionId: string;
  meetingCode: string;
  title: string;
  status: string;
  startTime: number;
  syncedUpdatedAt: number;
  lastSeenAt: number | null;
  graceDeadlineAt: number | null;
  utteranceCount: number;
  titleHydrated: boolean;
  noteOpened: boolean;
  noteRelPath: string;
  transcriptRelPath: string;
  summaryRelPath: string;
  minutesRelPath: string;
  noteAbsPath?: string;
  transcriptMdAbsPath?: string;
  transcriptJsonAbsPath?: string;
  summaryAbsPath?: string;
  minutesAbsPath?: string;
  minutesJsonAbsPath?: string;
  linksJsonAbsPath?: string;
  hookRunning: boolean;
  pendingRerun: boolean;
  pendingRerunOptions: EnrichOptions | null;
  enrichment: EnrichmentState | null;
}

export interface HealthResponse {
  ok: boolean;
  version: string;
  vaultDir: string;
  activeSessions: number;
  totalSessions: number;
}

export interface SessionDetailResponse {
  ok: boolean;
  session: SinkSessionDetail;
}

export interface RunHookResponse {
  ok: boolean;
  triggered: boolean;
  queued: boolean;
  dryRun?: boolean;
  reason?: string;
  enrichOptions?: EnrichOptions | null;
}

export interface EnrichMetaResponse {
  ok: boolean;
  configExists: boolean;
  configPath: string;
  config: Record<string, unknown> | null;
  parseError?: string;
  vaultDir: string;
  artifactsDir: string;
  confusionPairsPath: string;
}

export interface ConfusionPairPayload {
  heard: string;
  canonical: string;
  note?: string;
}

export interface ConfusionPairEntry {
  heard: string;
  canonical: string;
  note?: string;
  updatedAt: string;
}

export interface ConfusionPairResponse {
  ok: boolean;
  path: string;
  pair: ConfusionPairEntry;
  totalPairs: number;
}

export type LinkCueKind =
  | 'implicit_artifact'
  | 'ungrounded_claim'
  | 'decision_continuity'
  | 'action_duplicate'
  | 'unclear_term';

export type LinkRelation =
  | 'resolves_reference'
  | 'prior_decision'
  | 'supersedes_prior'
  | 'contradicts_prior'
  | 'duplicate_issue'
  | 'blocks'
  | 'background_spec';

export interface LinkCue {
  id: string;
  kind: LinkCueKind;
  text: string;
  utteranceIds: string[];
}

export interface VerifiedLinkTarget {
  source: string;
  id: string;
  title: string;
  url: string | null;
  status: string | null;
  updatedAt: string | null;
}

export interface VerifiedLink {
  cueId: string | null;
  relation: LinkRelation;
  target: VerifiedLinkTarget;
  evidenceQuote: string;
  rationale: string;
  utteranceIds: string[];
}

export interface PossibleRelatedTarget {
  source: string;
  id: string;
  title: string;
  url: string | null;
}

export interface PossibleRelatedLink {
  target: PossibleRelatedTarget;
  rationale: string;
}

export interface LinksTrace {
  steps: number;
  toolCalls: number;
  rejectedCount: number;
  durationMs: number;
}

export interface LinksV1 {
  schemaVersion: 'links.v1';
  sessionId: string;
  agent: string;
  cues: LinkCue[];
  verified: VerifiedLink[];
  possibleRelated: PossibleRelatedLink[];
  trace: LinksTrace;
}

export interface RequestUrlDescriptor {
  url: string;
  method?: string;
  contentType?: string;
  body?: string;
  headers?: Record<string, string>;
  throw?: boolean;
}

export interface RequestUrlLikeResponse {
  status: number;
  headers?: Record<string, string>;
  json?: unknown;
  text?: string;
}

export type RequestUrlTransport = (
  request: RequestUrlDescriptor,
) => Promise<RequestUrlLikeResponse>;

export interface SinkClientConfig {
  sinkUrl: string;
  authToken: string;
}

export type ApiResult<T> =
  | {
      ok: true;
      status: number;
      data: T;
    }
  | {
      ok: false;
      offline: boolean;
      status: number;
      error: string;
      unauthorized?: boolean;
      notFound?: boolean;
    };

export interface SummaryHeadingAnchor {
  lineNumber: number;
  from: number;
  to: number;
  text: string;
}

export interface MeetingFrontmatterIdentity {
  sessionId: string;
  title: string | null;
  summaryTarget: string | null;
  minutesTarget: string | null;
  transcriptTarget: string | null;
}

export type SessionConnectionState =
  | 'loading'
  | 'online'
  | 'offline'
  | 'unauthorized'
  | 'not_found'
  | 'error';

export interface SessionSnapshot {
  sessionId: string;
  connection: SessionConnectionState;
  session: SinkSessionDetail | null;
  errorMessage: string | null;
  submitting: boolean;
  lastActionLabel: string | null;
  lastUpdatedAt: number;
  awaitingRunUntilMs: number;
  awaitingConfirmationCheck: boolean;
  seenConfirmationKey: string | null;
  hasMinutesFile: boolean;
}

export interface PanelOptionsFormState {
  preset: string;
  instructions: string;
  minutesModel: string;
  summarizeModel: string;
  chatter: ChatterMode | '';
}

export interface ExtractedMetaDefaults {
  minutesDefault: string;
  summarizeDefault: string;
  chatterDefault: ChatterMode;
  presetDefault: string;
  models: string[];
  presets: string[];
}

export type StatusPillTone =
  | 'neutral'
  | 'running'
  | 'success'
  | 'warning'
  | 'error'
  | 'offline';

export interface PanelViewModel {
  tone: StatusPillTone;
  statusLabel: string;
  statusDetail: string | null;
  activeModel: string | null;
  activeStage: string | null;
  acpActivity: string | null;
  isRunning: boolean;
  isQueued: boolean;
  isOffline: boolean;
  isActionDisabled: boolean;
  needsConfirmation: boolean;
  confirmationKey: string | null;
  errorMessage: string | null;
  hasMinutes: boolean;
  primaryActionLabel: string;
  primaryActionStages: EnrichStage[] | null;
}
