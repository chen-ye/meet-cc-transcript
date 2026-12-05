import type { EditorView } from '@codemirror/view';
import { MarkdownView, Plugin, TFile } from 'obsidian';

import { extractMeetingIdentity } from './anchor';
import { createObsidianSinkClient, type MeetSinkClient } from './api';
import {
  createLivePreviewExtension,
  refreshMeetingPanelEffect,
} from './live-preview';
import {
  LinkTraceModal,
  RevisionConfirmationModal,
  TeachTermModal,
} from './modals';
import { showNotice } from './notice';
import { flushOpenNoteBuffers } from './panel';
import { registerMeetingReadingView } from './reading-view';
import {
  DEFAULT_SETTINGS,
  MeetingEnrichSettingTab,
  normalizeSettings,
  type MeetingEnrichSettingsHost,
} from './settings';
import {
  ALL_ENRICH_STAGES,
  RELINK_SUMMARIZE_STAGES,
  buildActionEnrichOptions,
  hasCompletedMinutes,
} from './state';
import { MeetingSessionStore } from './store';
import type {
  EnrichStage,
  MeetingEnrichSettings,
  MeetingFrontmatterIdentity,
} from './types';

interface EditorWithCodeMirror {
  cm?: EditorView;
}

interface ActiveMeetingContext {
  file: TFile;
  identity: MeetingFrontmatterIdentity;
}

export default class MeetingEnrichPlugin
  extends Plugin
  implements MeetingEnrichSettingsHost
{
  public settings: MeetingEnrichSettings = { ...DEFAULT_SETTINGS };
  public client!: MeetSinkClient;
  public store!: MeetingSessionStore;

  override async onload(): Promise<void> {
    await this.loadSettings();

    this.client = createObsidianSinkClient(() => ({
      sinkUrl: this.settings.sinkUrl,
      authToken: this.settings.authToken,
    }));

    this.store = new MeetingSessionStore({
      client: this.client,
      getSettings: () => this.settings,
      hasVaultFile: (relPath) => this.app.vault.adapter.exists(relPath),
      onNeedsConfirmation: (sessionId) => {
        const active = this.getActiveMeetingContext();
        if (!active || active.identity.sessionId !== sessionId) {
          return;
        }
        new RevisionConfirmationModal({
          app: this.app,
          store: this.store,
          sessionId,
          identity: active.identity,
          notePath: active.file.path,
        }).open();
      },
    });

    this.addSettingTab(new MeetingEnrichSettingTab(this.app, this));

    this.registerEditorExtension(
      createLivePreviewExtension({
        app: this.app,
        store: this.store,
        getSettings: () => this.settings,
      }),
    );

    registerMeetingReadingView({
      app: this.app,
      plugin: this,
      store: this.store,
      getSettings: () => this.settings,
    });

    this.registerEvent(
      this.app.metadataCache.on('changed', (file) => {
        this.refreshOpenEditors(file.path);
        this.refreshMissingReadingViews(file.path);
      }),
    );

    this.registerEvent(
      this.app.vault.on('rename', (file) => {
        if (file instanceof TFile) {
          this.refreshOpenEditors(file.path);
          this.refreshMissingReadingViews(file.path);
        }
      }),
    );

    this.registerEvent(
      this.app.workspace.on('active-leaf-change', () => {
        this.refreshOpenEditors();
      }),
    );

    this.registerCommands();
  }

  override onunload(): void {
    this.store?.dispose();
  }

  public async loadSettings(): Promise<void> {
    const raw = await this.loadData();
    this.settings = normalizeSettings(raw);
  }

  public async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.store?.handleSettingsChanged();
    this.refreshOpenEditors();
    this.rerenderReadingViews();
  }

  private getActiveMeetingContext(): ActiveMeetingContext | null {
    const file = this.app.workspace.getActiveFile();
    if (!(file instanceof TFile)) {
      return null;
    }
    const cache = this.app.metadataCache.getFileCache(file);
    const identity = extractMeetingIdentity(cache?.frontmatter);
    if (!identity) {
      return null;
    }
    return { file, identity };
  }

  private refreshOpenEditors(targetFilePath?: string): void {
    const leaves = this.app.workspace.getLeavesOfType('markdown');
    for (const leaf of leaves) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) continue;
      if (targetFilePath && view.file?.path !== targetFilePath) continue;
      const cm = (view.editor as unknown as EditorWithCodeMirror)?.cm;
      if (cm) {
        cm.dispatch({ effects: refreshMeetingPanelEffect.of(undefined) });
      }
    }
  }

  private rerenderReadingViews(): void {
    const leaves = this.app.workspace.getLeavesOfType('markdown');
    for (const leaf of leaves) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.getMode() === 'preview') {
        view.previewMode.rerender(true);
      }
    }
  }

  private refreshMissingReadingViews(targetFilePath?: string): void {
    if (!this.settings.showInReadingView) {
      return;
    }
    const leaves = this.app.workspace.getLeavesOfType('markdown');
    for (const leaf of leaves) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || view.getMode() !== 'preview') {
        continue;
      }
      if (targetFilePath && view.file?.path !== targetFilePath) {
        continue;
      }
      const previewContainer = view.previewMode.containerEl ?? view.containerEl;
      if (!previewContainer.querySelector('.meet-enrich-host')) {
        view.previewMode.rerender(true);
      }
    }
  }

  private async runCommandStages(
    ctx: ActiveMeetingContext,
    stages: readonly EnrichStage[] | null,
    label: string,
  ): Promise<void> {
    await flushOpenNoteBuffers(this.app, ctx.file.path);
    const sessionId = ctx.identity.sessionId;
    const formState = this.store.getFormState(sessionId);
    const enrichOptions = buildActionEnrichOptions(stages, formState);

    const result = await this.store.triggerRunHook(sessionId, enrichOptions, label);
    if (!result.ok) {
      showNotice(`Meeting Enrich: ${result.error}`);
      return;
    }
    if (result.data.queued) {
      showNotice(`Meeting Enrich: queued ${label.toLowerCase()}.`);
    } else if (result.data.triggered) {
      showNotice(`Meeting Enrich: started ${label.toLowerCase()}.`);
    } else {
      showNotice(
        `Meeting Enrich: hook did not run (${result.data.reason ?? 'no command configured'}).`,
      );
    }
  }

  private registerCommands(): void {
    this.addCommand({
      id: 'summarize-current-meeting',
      name: 'Summarize current meeting',
      checkCallback: (checking) => {
        const ctx = this.getActiveMeetingContext();
        if (!ctx) return false;
        if (!checking) {
          void (async () => {
            const snapshot = await this.store.refreshSession(ctx.identity.sessionId, {
              identity: ctx.identity,
              notePath: ctx.file.path,
            });
            const fast = hasCompletedMinutes(snapshot.session, snapshot.hasMinutesFile);
            await this.runCommandStages(
              ctx,
              fast ? ['summarize'] : null,
              fast ? 'Re-summarize (Fast)' : 'Summarize',
            );
          })();
        }
        return true;
      },
    });

    this.addCommand({
      id: 'relink-and-summarize',
      name: 'Re-link & summarize',
      checkCallback: (checking) => {
        const ctx = this.getActiveMeetingContext();
        if (!ctx) return false;
        if (!checking) {
          void this.runCommandStages(ctx, RELINK_SUMMARIZE_STAGES, 'Re-link + Summarize');
        }
        return true;
      },
    });

    this.addCommand({
      id: 'rebuild-minutes-and-summary',
      name: 'Rebuild minutes + summary',
      checkCallback: (checking) => {
        const ctx = this.getActiveMeetingContext();
        if (!ctx) return false;
        if (!checking) {
          void this.runCommandStages(ctx, ALL_ENRICH_STAGES, 'Rebuild All');
        }
        return true;
      },
    });

    this.addCommand({
      id: 'teach-glossary-term',
      name: 'Teach glossary term',
      checkCallback: (checking) => {
        const ctx = this.getActiveMeetingContext();
        if (!ctx) return false;
        if (!checking) {
          new TeachTermModal({
            app: this.app,
            store: this.store,
            sessionId: ctx.identity.sessionId,
          }).open();
        }
        return true;
      },
    });

    this.addCommand({
      id: 'inspect-link-trace',
      name: 'Inspect link trace',
      checkCallback: (checking) => {
        const ctx = this.getActiveMeetingContext();
        if (!ctx) return false;
        if (!checking) {
          new LinkTraceModal({
            app: this.app,
            store: this.store,
            sessionId: ctx.identity.sessionId,
            identity: ctx.identity,
            notePath: ctx.file.path,
          }).open();
        }
        return true;
      },
    });
  }
}
