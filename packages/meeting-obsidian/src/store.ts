import type { MeetSinkClient } from './api-core';
import { resolveMinutesRelPath } from './paths';
import {
  extractModelOptionsFromMeta,
  getConfirmationKey,
  isNeedsConfirmationState,
  shouldPollSession,
} from './state';
import type {
  ApiResult,
  ConfusionPairPayload,
  ConfusionPairResponse,
  EnrichMetaResponse,
  EnrichOptions,
  ExtractedMetaDefaults,
  MeetingEnrichSettings,
  MeetingFrontmatterIdentity,
  PanelOptionsFormState,
  RunHookResponse,
  SessionSnapshot,
} from './types';

export const POLL_INTERVAL_MS = 1200;
const RUN_START_GRACE_MS = 6000;

export type SessionListener = (snapshot: SessionSnapshot) => void;
export type MetaListener = (meta: EnrichMetaResponse | null, defaults: ExtractedMetaDefaults) => void;

export interface SessionStoreDeps {
  client: MeetSinkClient;
  getSettings: () => MeetingEnrichSettings;
  hasVaultFile: (relPath: string) => Promise<boolean>;
  now?: () => number;
  onNeedsConfirmation?: (sessionId: string, snapshot: SessionSnapshot) => void;
}

interface SessionRuntime {
  snapshot: SessionSnapshot;
  listeners: Set<SessionListener>;
  pollTimer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<SessionSnapshot> | null;
  identity: MeetingFrontmatterIdentity | null;
  notePath: string | null;
  formState: PanelOptionsFormState | null;
  optionsExpanded: boolean;
}

function createInitialSnapshot(sessionId: string): SessionSnapshot {
  return {
    sessionId,
    connection: 'loading',
    session: null,
    errorMessage: null,
    submitting: false,
    lastActionLabel: null,
    lastUpdatedAt: 0,
    awaitingRunUntilMs: 0,
    awaitingConfirmationCheck: false,
    seenConfirmationKey: null,
    hasMinutesFile: false,
  };
}

export class MeetingSessionStore {
  private readonly deps: SessionStoreDeps;
  private readonly sessions = new Map<string, SessionRuntime>();
  private readonly metaListeners = new Set<MetaListener>();
  private meta: EnrichMetaResponse | null = null;
  private metaLoaded = false;
  private metaInFlight: Promise<EnrichMetaResponse | null> | null = null;
  private disposed = false;

  constructor(deps: SessionStoreDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private getOrCreateRuntime(sessionId: string): SessionRuntime {
    let runtime = this.sessions.get(sessionId);
    if (!runtime) {
      runtime = {
        snapshot: createInitialSnapshot(sessionId),
        listeners: new Set(),
        pollTimer: null,
        inFlight: null,
        identity: null,
        notePath: null,
        formState: null,
        optionsExpanded: false,
      };
      this.sessions.set(sessionId, runtime);
    }
    return runtime;
  }

  private setSnapshot(runtime: SessionRuntime, next: SessionSnapshot): void {
    runtime.snapshot = next;
    for (const listener of runtime.listeners) {
      listener(next);
    }
  }

  private clearPollTimer(runtime: SessionRuntime): void {
    if (runtime.pollTimer !== null) {
      clearTimeout(runtime.pollTimer);
      runtime.pollTimer = null;
    }
  }

  private syncPolling(runtime: SessionRuntime): void {
    this.clearPollTimer(runtime);
    if (this.disposed || runtime.listeners.size === 0) {
      return;
    }
    if (!shouldPollSession(runtime.snapshot, this.now())) {
      return;
    }
    runtime.pollTimer = setTimeout(() => {
      runtime.pollTimer = null;
      if (this.disposed || runtime.listeners.size === 0) {
        return;
      }
      void this.refreshSession(runtime.snapshot.sessionId);
    }, POLL_INTERVAL_MS);
  }

  public getSnapshot(sessionId: string): SessionSnapshot {
    return this.getOrCreateRuntime(sessionId).snapshot;
  }

  public getMeta(): EnrichMetaResponse | null {
    return this.meta;
  }

  public getMetaDefaults(): ExtractedMetaDefaults {
    return extractModelOptionsFromMeta(
      this.meta,
      this.deps.getSettings().defaultPreset || 'auto',
    );
  }

  public getFormState(sessionId: string): PanelOptionsFormState {
    const runtime = this.getOrCreateRuntime(sessionId);
    if (!runtime.formState) {
      const settingsPreset = this.deps.getSettings().defaultPreset.trim();
      runtime.formState = {
        preset: settingsPreset,
        instructions: '',
        minutesModel: '',
        summarizeModel: '',
        chatter: '',
      };
    }
    return { ...runtime.formState };
  }

  public updateFormState(sessionId: string, patch: Partial<PanelOptionsFormState>): PanelOptionsFormState {
    const runtime = this.getOrCreateRuntime(sessionId);
    const current = this.getFormState(sessionId);
    runtime.formState = { ...current, ...patch };
    return { ...runtime.formState };
  }

  public resetFormState(sessionId: string): PanelOptionsFormState {
    const runtime = this.getOrCreateRuntime(sessionId);
    runtime.formState = {
      preset: this.deps.getSettings().defaultPreset.trim(),
      instructions: '',
      minutesModel: '',
      summarizeModel: '',
      chatter: '',
    };
    return { ...runtime.formState };
  }

  public isOptionsExpanded(sessionId: string): boolean {
    return this.getOrCreateRuntime(sessionId).optionsExpanded;
  }

  public setOptionsExpanded(sessionId: string, expanded: boolean): void {
    this.getOrCreateRuntime(sessionId).optionsExpanded = expanded;
  }

  public subscribeMeta(listener: MetaListener): () => void {
    this.metaListeners.add(listener);
    listener(this.meta, this.getMetaDefaults());
    if (!this.metaLoaded && !this.metaInFlight) {
      void this.refreshMeta();
    }
    return () => {
      this.metaListeners.delete(listener);
    };
  }

  public subscribe(
    sessionId: string,
    listener: SessionListener,
    context?: { identity?: MeetingFrontmatterIdentity | null; notePath?: string | null },
  ): () => void {
    const runtime = this.getOrCreateRuntime(sessionId);
    if (context?.identity !== undefined) {
      runtime.identity = context.identity;
    }
    if (context?.notePath !== undefined) {
      runtime.notePath = context.notePath;
    }

    runtime.listeners.add(listener);
    listener(runtime.snapshot);

    if (!this.metaLoaded && !this.metaInFlight) {
      void this.refreshMeta();
    }
    void this.refreshSession(sessionId);

    return () => {
      runtime.listeners.delete(listener);
      if (runtime.listeners.size === 0) {
        this.clearPollTimer(runtime);
      }
    };
  }

  public async refreshMeta(force = false): Promise<EnrichMetaResponse | null> {
    if (this.disposed) return this.meta;
    if (!force && this.metaInFlight) {
      return this.metaInFlight;
    }

    const requestPromise = (async () => {
      const result = await this.deps.client.getMeta();
      if (this.disposed) return this.meta;
      if (result.ok) {
        this.meta = result.data;
        this.metaLoaded = true;
      } else if (!result.offline) {
        this.metaLoaded = true;
      }
      const defaults = this.getMetaDefaults();
      for (const listener of this.metaListeners) {
        listener(this.meta, defaults);
      }
      return this.meta;
    })();

    this.metaInFlight = requestPromise;
    try {
      return await requestPromise;
    } finally {
      if (this.metaInFlight === requestPromise) {
        this.metaInFlight = null;
      }
    }
  }

  public async refreshSession(
    sessionId: string,
    context?: { identity?: MeetingFrontmatterIdentity | null; notePath?: string | null },
  ): Promise<SessionSnapshot> {
    const runtime = this.getOrCreateRuntime(sessionId);
    if (context?.identity !== undefined) {
      runtime.identity = context.identity;
    }
    if (context?.notePath !== undefined) {
      runtime.notePath = context.notePath;
    }
    if (this.disposed) {
      return runtime.snapshot;
    }
    if (runtime.inFlight) {
      return runtime.inFlight;
    }

    const requestPromise = (async () => {
      const prev = runtime.snapshot;
      const result = await this.deps.client.getSession(sessionId);
      if (this.disposed) return runtime.snapshot;

      const minutesPath = resolveMinutesRelPath({
        sessionId,
        session: result.ok ? result.data.session : prev.session,
        identity: runtime.identity,
        notePath: runtime.notePath,
      });

      let hasMinutesFile = prev.hasMinutesFile;
      try {
        hasMinutesFile = await this.deps.hasVaultFile(minutesPath);
      } catch {
        // Non-fatal fallback if vault adapter is unavailable
      }

      const nowMs = this.now();
      let next: SessionSnapshot;

      if (result.ok) {
        const session = result.data.session;
        const enrichment = session.enrichment;
        const needsConfirm = isNeedsConfirmationState(enrichment);
        const confirmKey = getConfirmationKey(enrichment);
        const isStillRunning = Boolean(
          session.hookRunning ||
            session.pendingRerun ||
            enrichment?.status === 'running' ||
            enrichment?.status === 'queued',
        );

        let awaitingRunUntilMs = prev.awaitingRunUntilMs;
        if (isStillRunning) {
          // Observed running state; stop extending artificial start grace once it finishes
          awaitingRunUntilMs = 0;
        } else if (needsConfirm || enrichment?.status === 'error' || enrichment?.status === 'failed') {
          awaitingRunUntilMs = 0;
        }

        const shouldAutoNotify = Boolean(
          !isStillRunning &&
            needsConfirm &&
            confirmKey &&
            prev.awaitingConfirmationCheck &&
            prev.seenConfirmationKey !== confirmKey,
        );

        next = {
          ...prev,
          connection: 'online',
          session,
          errorMessage: null,
          lastUpdatedAt: nowMs,
          awaitingRunUntilMs,
          awaitingConfirmationCheck: isStillRunning
            ? prev.awaitingConfirmationCheck
            : shouldAutoNotify
              ? false
              : awaitingRunUntilMs > nowMs
                ? prev.awaitingConfirmationCheck
                : false,
          seenConfirmationKey: shouldAutoNotify ? confirmKey : prev.seenConfirmationKey,
          hasMinutesFile,
        };

        this.setSnapshot(runtime, next);

        if (!this.metaLoaded && !this.metaInFlight) {
          void this.refreshMeta();
        }

        if (shouldAutoNotify && this.deps.onNeedsConfirmation) {
          this.deps.onNeedsConfirmation(sessionId, next);
        }
      } else if (result.offline) {
        next = {
          ...prev,
          connection: 'offline',
          errorMessage: result.error,
          lastUpdatedAt: nowMs,
          awaitingRunUntilMs: 0,
          hasMinutesFile,
        };
        this.setSnapshot(runtime, next);
      } else if (result.unauthorized) {
        next = {
          ...prev,
          connection: 'unauthorized',
          errorMessage: result.error,
          lastUpdatedAt: nowMs,
          awaitingRunUntilMs: 0,
          hasMinutesFile,
        };
        this.setSnapshot(runtime, next);
      } else if (result.notFound) {
        next = {
          ...prev,
          connection: 'not_found',
          session: null,
          errorMessage: result.error,
          lastUpdatedAt: nowMs,
          awaitingRunUntilMs: 0,
          hasMinutesFile,
        };
        this.setSnapshot(runtime, next);
      } else {
        next = {
          ...prev,
          connection: 'error',
          errorMessage: result.error,
          lastUpdatedAt: nowMs,
          awaitingRunUntilMs: 0,
          hasMinutesFile,
        };
        this.setSnapshot(runtime, next);
      }

      this.syncPolling(runtime);
      return next;
    })();

    runtime.inFlight = requestPromise;
    try {
      return await requestPromise;
    } finally {
      if (runtime.inFlight === requestPromise) {
        runtime.inFlight = null;
      }
    }
  }

  public async triggerRunHook(
    sessionId: string,
    enrichOptions: EnrichOptions | null,
    actionLabel: string,
  ): Promise<ApiResult<RunHookResponse>> {
    const runtime = this.getOrCreateRuntime(sessionId);
    const prev = runtime.snapshot;
    this.setSnapshot(runtime, {
      ...prev,
      submitting: true,
      lastActionLabel: actionLabel,
      errorMessage: null,
    });

    const result = await this.deps.client.runHook(sessionId, { enrichOptions });
    if (this.disposed) {
      return result;
    }

    const nowMs = this.now();
    if (result.ok) {
      const triggeredOrQueued = Boolean(result.data.triggered || result.data.queued);
      const next: SessionSnapshot = {
        ...runtime.snapshot,
        connection: 'online',
        submitting: false,
        lastActionLabel: actionLabel,
        awaitingRunUntilMs: triggeredOrQueued ? nowMs + RUN_START_GRACE_MS : 0,
        awaitingConfirmationCheck: triggeredOrQueued,
        seenConfirmationKey: runtime.snapshot.seenConfirmationKey,
        errorMessage:
          !triggeredOrQueued && result.data.reason === 'no_command_configured'
            ? 'No enrichment hook command configured in meet-sink (onSessionEndCommand).'
            : null,
      };
      this.setSnapshot(runtime, next);
      if (triggeredOrQueued) {
        void this.refreshSession(sessionId);
      }
    } else {
      const next: SessionSnapshot = {
        ...runtime.snapshot,
        connection: result.offline
          ? 'offline'
          : result.unauthorized
            ? 'unauthorized'
            : result.notFound
              ? 'not_found'
              : runtime.snapshot.connection === 'online'
                ? 'online'
                : 'error',
        submitting: false,
        awaitingRunUntilMs: 0,
        awaitingConfirmationCheck: false,
        errorMessage: result.error,
      };
      this.setSnapshot(runtime, next);
    }

    this.syncPolling(runtime);
    return result;
  }

  public async addConfusionPair(
    payload: ConfusionPairPayload,
  ): Promise<ApiResult<ConfusionPairResponse>> {
    return this.deps.client.addConfusionPair(payload);
  }

  public markConfirmationSeen(sessionId: string, key: string | null): void {
    const runtime = this.sessions.get(sessionId);
    if (!runtime || !key) return;
    if (runtime.snapshot.seenConfirmationKey === key) return;
    this.setSnapshot(runtime, {
      ...runtime.snapshot,
      seenConfirmationKey: key,
      awaitingConfirmationCheck: false,
    });
  }

  public handleSettingsChanged(): void {
    this.metaLoaded = false;
    void this.refreshMeta(true);
    for (const [sessionId, runtime] of this.sessions.entries()) {
      if (runtime.listeners.size > 0) {
        void this.refreshSession(sessionId);
      }
    }
  }

  public dispose(): void {
    this.disposed = true;
    for (const runtime of this.sessions.values()) {
      this.clearPollTimer(runtime);
      runtime.listeners.clear();
    }
    this.sessions.clear();
    this.metaListeners.clear();
  }
}
