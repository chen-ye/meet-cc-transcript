import {
  App,
  Component,
  FileSystemAdapter,
  MarkdownRenderer,
  Modal,
  setIcon,
} from 'obsidian';

import { validateConfusionPairInput } from './api-core';
import { showNotice } from './notice';
import {
  resolveCandidateSummaryRelPath,
  resolveLinksJsonRelPath,
  resolveSummaryRelPath,
  unwrapLinkText,
} from './paths';
import {
  RELINK_SUMMARIZE_STAGES,
  TEACH_REFRESH_STAGES,
  buildActionEnrichOptions,
  formatCueKindLabel,
  formatDurationMs,
  formatRelationLabel,
  getConfirmationKey,
} from './state';
import type { MeetingSessionStore } from './store';
import type {
  EnrichOptions,
  LinkCue,
  LinksV1,
  MeetingFrontmatterIdentity,
  PossibleRelatedLink,
  VerifiedLink,
} from './types';

function getVaultBasePath(app: App): string | null {
  const adapter = app.vault.adapter;
  if (adapter instanceof FileSystemAdapter) {
    return adapter.getBasePath();
  }
  return null;
}

function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

export interface TeachTermModalOptions {
  app: App;
  store: MeetingSessionStore;
  sessionId: string;
  initialHeard?: string;
}

export class TeachTermModal extends Modal {
  private readonly store: MeetingSessionStore;
  private readonly sessionId: string;
  private readonly initialHeard: string;
  private submitting = false;

  constructor(options: TeachTermModalOptions) {
    super(options.app);
    this.store = options.store;
    this.sessionId = options.sessionId;
    this.initialHeard = options.initialHeard ?? '';
  }

  override onOpen(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass('meet-enrich-modal');
    contentEl.empty();

    contentEl.createEl('h2', {
      text: 'Teach Glossary Term',
      cls: 'meet-enrich-modal-title',
    });
    contentEl.createEl('p', {
      text: 'Map a recurring transcript mishearing to its canonical term so glossary matching and future summaries normalize it automatically.',
      cls: 'meet-enrich-modal-desc',
    });

    const form = contentEl.createEl('form', { cls: 'meet-enrich-form' });

    const heardGroup = form.createDiv({ cls: 'meet-enrich-field' });
    const heardId = 'meet-enrich-teach-heard';
    heardGroup.createEl('label', {
      text: 'Heard in transcript',
      attr: { for: heardId },
    });
    const heardInput = heardGroup.createEl('input', {
      type: 'text',
      cls: 'meet-enrich-input',
      attr: {
        id: heardId,
        placeholder: 'e.g. jay rpc',
        maxlength: '200',
        autocomplete: 'off',
      },
    });
    heardInput.value = this.initialHeard;

    const canonicalGroup = form.createDiv({ cls: 'meet-enrich-field' });
    const canonicalId = 'meet-enrich-teach-canonical';
    canonicalGroup.createEl('label', {
      text: 'Canonical term',
      attr: { for: canonicalId },
    });
    const canonicalInput = canonicalGroup.createEl('input', {
      type: 'text',
      cls: 'meet-enrich-input',
      attr: {
        id: canonicalId,
        placeholder: 'e.g. gRPC',
        maxlength: '200',
        autocomplete: 'off',
      },
    });

    const noteGroup = form.createDiv({ cls: 'meet-enrich-field' });
    const noteId = 'meet-enrich-teach-note';
    noteGroup.createEl('label', {
      text: 'Note (optional)',
      attr: { for: noteId },
    });
    const noteInput = noteGroup.createEl('input', {
      type: 'text',
      cls: 'meet-enrich-input',
      attr: {
        id: noteId,
        placeholder: 'Short definition or context',
        maxlength: '500',
        autocomplete: 'off',
      },
    });

    const errorEl = form.createDiv({ cls: 'meet-enrich-modal-error is-hidden' });
    errorEl.setAttr('role', 'alert');

    const footer = form.createDiv({ cls: 'meet-enrich-modal-actions' });
    const cancelBtn = footer.createEl('button', {
      type: 'button',
      text: 'Cancel',
      cls: 'meet-enrich-btn',
    });
    const saveOnlyBtn = footer.createEl('button', {
      type: 'button',
      text: 'Save',
      cls: 'meet-enrich-btn',
    });
    const saveRefreshBtn = footer.createEl('button', {
      type: 'submit',
      text: 'Save & Refresh',
      cls: 'meet-enrich-btn meet-enrich-btn-primary mod-cta',
    });

    const setError = (msg: string | null) => {
      if (msg) {
        errorEl.setText(msg);
        errorEl.removeClass('is-hidden');
      } else {
        errorEl.setText('');
        errorEl.addClass('is-hidden');
      }
    };

    const setBusy = (busy: boolean, refresh: boolean) => {
      this.submitting = busy;
      heardInput.disabled = busy;
      canonicalInput.disabled = busy;
      noteInput.disabled = busy;
      cancelBtn.disabled = busy;
      saveOnlyBtn.disabled = busy;
      saveRefreshBtn.disabled = busy;
      saveOnlyBtn.setText(busy && !refresh ? 'Saving…' : 'Save');
      saveRefreshBtn.setText(busy && refresh ? 'Saving & refreshing…' : 'Save & Refresh');
    };

    const submit = async (andRefresh: boolean) => {
      if (this.submitting) return;
      const validation = validateConfusionPairInput({
        heard: heardInput.value,
        canonical: canonicalInput.value,
        note: noteInput.value,
      });
      if (!validation.ok) {
        setError(validation.error);
        if (!heardInput.value.trim()) {
          heardInput.focus();
        } else {
          canonicalInput.focus();
        }
        return;
      }

      setError(null);
      setBusy(true, andRefresh);
      try {
        const pairResult = await this.store.addConfusionPair(validation.value);
        if (!pairResult.ok) {
          setError(
            pairResult.offline
              ? `meet-sink is offline (${pairResult.error}). Start meet-sink and try again.`
              : pairResult.error,
          );
          return;
        }

        if (!andRefresh) {
          showNotice(
            `Learned "${pairResult.data.pair.heard}" → "${pairResult.data.pair.canonical}" (${pairResult.data.totalPairs} terms).`,
          );
          this.close();
          return;
        }

        const formState = this.store.getFormState(this.sessionId);
        const enrichOptions = buildActionEnrichOptions(TEACH_REFRESH_STAGES, formState);
        const hookResult = await this.store.triggerRunHook(
          this.sessionId,
          enrichOptions,
          'Refreshing glossary + summary…',
        );

        if (!hookResult.ok) {
          setError(
            `Saved "${pairResult.data.pair.canonical}", but refresh failed: ${hookResult.error}`,
          );
          return;
        }

        if (hookResult.data.queued) {
          showNotice(
            `Learned "${pairResult.data.pair.canonical}" and queued glossary + minutes + summary refresh.`,
          );
        } else if (hookResult.data.triggered) {
          showNotice(
            `Learned "${pairResult.data.pair.canonical}" and started glossary + minutes + summary refresh.`,
          );
        } else {
          showNotice(
            `Learned "${pairResult.data.pair.canonical}" (hook not triggered: ${hookResult.data.reason ?? 'not configured'}).`,
          );
        }
        this.close();
      } finally {
        setBusy(false, andRefresh);
      }
    };

    cancelBtn.addEventListener('click', () => this.close());
    saveOnlyBtn.addEventListener('click', () => {
      void submit(false);
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void submit(true);
    });

    window.setTimeout(() => {
      if (this.initialHeard) {
        canonicalInput.focus();
      } else {
        heardInput.focus();
      }
    }, 10);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export interface LinkTraceModalOptions {
  app: App;
  store: MeetingSessionStore;
  sessionId: string;
  identity: MeetingFrontmatterIdentity | null;
  notePath: string;
}

function isLinksV1Payload(value: unknown): value is LinksV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    Array.isArray(obj.cues) &&
    Array.isArray(obj.verified) &&
    Array.isArray(obj.possibleRelated)
  );
}

export class LinkTraceModal extends Modal {
  private readonly store: MeetingSessionStore;
  private readonly sessionId: string;
  private readonly identity: MeetingFrontmatterIdentity | null;
  private readonly notePath: string;

  constructor(options: LinkTraceModalOptions) {
    super(options.app);
    this.store = options.store;
    this.sessionId = options.sessionId;
    this.identity = options.identity;
    this.notePath = options.notePath;
  }

  override onOpen(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass('meet-enrich-modal', 'meet-enrich-modal-wide');
    contentEl.empty();

    const header = contentEl.createDiv({ cls: 'meet-enrich-modal-header' });
    header.createEl('h2', {
      text: 'Link Trace',
      cls: 'meet-enrich-modal-title',
    });

    const bodyEl = contentEl.createDiv({ cls: 'meet-enrich-trace-body' });
    bodyEl.createDiv({ text: 'Loading link trace…', cls: 'meet-enrich-empty-state' });

    void this.loadAndRender(bodyEl);
  }

  private async loadAndRender(bodyEl: HTMLElement): Promise<void> {
    const snapshot = this.store.getSnapshot(this.sessionId);
    const linksRelPath = resolveLinksJsonRelPath({
      sessionId: this.sessionId,
      session: snapshot.session,
      identity: this.identity,
      notePath: this.notePath,
      vaultBasePath: getVaultBasePath(this.app),
    });

    let rawContent: string;
    try {
      const exists = await this.app.vault.adapter.exists(linksRelPath);
      if (!exists) {
        this.renderMissingState(bodyEl, linksRelPath);
        return;
      }
      rawContent = await this.app.vault.adapter.read(linksRelPath);
    } catch (err) {
      bodyEl.empty();
      const errBox = bodyEl.createDiv({ cls: 'meet-enrich-modal-error' });
      errBox.setText(
        `Could not read ${linksRelPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawContent);
    } catch (err) {
      bodyEl.empty();
      const errBox = bodyEl.createDiv({ cls: 'meet-enrich-modal-error' });
      errBox.setText(
        `Invalid JSON in ${linksRelPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    if (!isLinksV1Payload(parsed)) {
      bodyEl.empty();
      const errBox = bodyEl.createDiv({ cls: 'meet-enrich-modal-error' });
      errBox.setText(`Unexpected link trace format in ${linksRelPath}.`);
      return;
    }

    this.renderLinksPayload(bodyEl, parsed, linksRelPath);
  }

  private renderMissingState(bodyEl: HTMLElement, relPath: string): void {
    bodyEl.empty();
    const empty = bodyEl.createDiv({ cls: 'meet-enrich-empty-state' });
    empty.createEl('p', {
      text: 'No link trace has been generated for this meeting yet.',
    });
    empty.createEl('p', {
      text: relPath,
      cls: 'meet-enrich-mono-path',
    });

    const snapshot = this.store.getSnapshot(this.sessionId);
    const actions = empty.createDiv({ cls: 'meet-enrich-modal-actions' });
    const runBtn = actions.createEl('button', {
      type: 'button',
      text: 'Run Re-link + Summarize',
      cls: 'meet-enrich-btn meet-enrich-btn-primary mod-cta',
    });
    if (snapshot.connection === 'offline') {
      runBtn.disabled = true;
      runBtn.title = 'meet-sink is offline';
    }
    runBtn.addEventListener('click', () => {
      const formState = this.store.getFormState(this.sessionId);
      const opts = buildActionEnrichOptions(RELINK_SUMMARIZE_STAGES, formState);
      void this.store.triggerRunHook(this.sessionId, opts, 'Re-linking…').then((res) => {
        if (res.ok) {
          showNotice('Started Re-link + Summarize.');
          this.close();
        } else {
          showNotice(`Failed to trigger re-link: ${res.error}`);
        }
      });
    });
  }

  private renderLinksPayload(bodyEl: HTMLElement, data: LinksV1, relPath: string): void {
    bodyEl.empty();

    const trace = data.trace ?? { steps: 0, toolCalls: 0, rejectedCount: 0, durationMs: 0 };
    const summaryBar = bodyEl.createDiv({ cls: 'meet-enrich-trace-summary' });
    const metrics: Array<{ label: string; value: string }> = [
      { label: 'Agent', value: data.agent || 'acp' },
      { label: 'Verified', value: String(data.verified.length) },
      { label: 'Related', value: String(data.possibleRelated.length) },
      { label: 'Cues', value: String(data.cues.length) },
      { label: 'Steps', value: String(trace.steps ?? 0) },
      { label: 'Tool calls', value: String(trace.toolCalls ?? 0) },
      { label: 'Rejected', value: String(trace.rejectedCount ?? 0) },
      { label: 'Duration', value: formatDurationMs(trace.durationMs) },
    ];
    for (const metric of metrics) {
      const item = summaryBar.createDiv({ cls: 'meet-enrich-trace-metric' });
      item.createSpan({ text: metric.label, cls: 'meet-enrich-trace-metric-label' });
      item.createSpan({ text: metric.value, cls: 'meet-enrich-trace-metric-value' });
    }

    // Verified Links
    const verifiedSection = bodyEl.createDiv({ cls: 'meet-enrich-trace-section' });
    verifiedSection.createEl('h3', {
      text: `Verified Links (${data.verified.length})`,
      cls: 'meet-enrich-trace-heading',
    });

    if (data.verified.length === 0) {
      verifiedSection.createEl('p', {
        text: 'No links passed the evidence verification gate.',
        cls: 'meet-enrich-muted-note',
      });
    } else {
      const list = verifiedSection.createDiv({ cls: 'meet-enrich-trace-list' });
      for (const link of data.verified) {
        this.renderVerifiedLink(list, link);
      }
    }

    // Possible Related
    if (data.possibleRelated.length > 0) {
      const relatedSection = bodyEl.createDiv({ cls: 'meet-enrich-trace-section' });
      relatedSection.createEl('h3', {
        text: `Possible Related (${data.possibleRelated.length})`,
        cls: 'meet-enrich-trace-heading',
      });
      const list = relatedSection.createDiv({ cls: 'meet-enrich-trace-list' });
      for (const item of data.possibleRelated) {
        this.renderPossibleRelated(list, item);
      }
    }

    // Discovery Cues
    const cuesSection = bodyEl.createDiv({ cls: 'meet-enrich-trace-section' });
    const details = cuesSection.createEl('details', { cls: 'meet-enrich-trace-details' });
    if (data.verified.length === 0 && data.cues.length > 0) {
      details.open = true;
    }
    details.createEl('summary', {
      text: `Discovery Cues (${data.cues.length})`,
      cls: 'meet-enrich-trace-details-summary',
    });

    if (data.cues.length === 0) {
      details.createEl('p', {
        text: 'No unresolved discovery cues recorded.',
        cls: 'meet-enrich-muted-note',
      });
    } else {
      const cueList = details.createDiv({ cls: 'meet-enrich-trace-list' });
      for (const cue of data.cues) {
        this.renderCue(cueList, cue);
      }
    }

    bodyEl.createDiv({ text: relPath, cls: 'meet-enrich-mono-path' });
  }

  private renderTargetTitle(
    container: HTMLElement,
    target: { source: string; id: string; title: string; url: string | null },
  ): void {
    const row = container.createDiv({ cls: 'meet-enrich-target-row' });
    row.createSpan({ text: target.source, cls: 'meet-enrich-chip' });

    const label = target.id ? `${target.id} · ${target.title}` : target.title;
    const rawUrl = typeof target.url === 'string' ? target.url.trim() : '';
    if (rawUrl && isSafeHttpUrl(rawUrl)) {
      const anchor = row.createEl('a', {
        text: label,
        cls: 'meet-enrich-target-link',
        attr: {
          href: rawUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
        },
      });
      const iconSpan = anchor.createSpan({ cls: 'meet-enrich-inline-icon' });
      setIcon(iconSpan, 'external-link');
    } else if (rawUrl) {
      const linkBtn = row.createEl('button', {
        type: 'button',
        text: label,
        cls: 'meet-enrich-target-link-btn',
      });
      linkBtn.addEventListener('click', () => {
        void this.app.workspace.openLinkText(unwrapLinkText(rawUrl), this.notePath, false);
        this.close();
      });
    } else {
      row.createSpan({ text: label, cls: 'meet-enrich-target-title' });
    }
  }

  private renderVerifiedLink(list: HTMLElement, link: VerifiedLink): void {
    const item = list.createDiv({ cls: 'meet-enrich-trace-item' });

    const topRow = item.createDiv({ cls: 'meet-enrich-trace-item-top' });
    const relBadge = topRow.createSpan({
      text: formatRelationLabel(link.relation),
      cls: 'meet-enrich-relation-badge',
    });
    relBadge.dataset.relation = link.relation;

    if (link.target.status) {
      topRow.createSpan({ text: link.target.status, cls: 'meet-enrich-chip' });
    }
    if (link.target.updatedAt) {
      topRow.createSpan({
        text: link.target.updatedAt,
        cls: 'meet-enrich-meta-stamp',
      });
    }

    this.renderTargetTitle(item, link.target);

    if (link.evidenceQuote) {
      const quote = item.createDiv({ cls: 'meet-enrich-evidence-quote' });
      quote.createSpan({ text: `"${link.evidenceQuote}"` });
    }

    if (link.rationale) {
      item.createDiv({ text: link.rationale, cls: 'meet-enrich-trace-rationale' });
    }

    if (Array.isArray(link.utteranceIds) && link.utteranceIds.length > 0) {
      const uttRow = item.createDiv({ cls: 'meet-enrich-utterance-row' });
      for (const uid of link.utteranceIds) {
        uttRow.createSpan({ text: `^${uid}`, cls: 'meet-enrich-utterance-tag' });
      }
    }
  }

  private renderPossibleRelated(list: HTMLElement, itemData: PossibleRelatedLink): void {
    const item = list.createDiv({ cls: 'meet-enrich-trace-item' });
    this.renderTargetTitle(item, itemData.target);
    if (itemData.rationale) {
      item.createDiv({ text: itemData.rationale, cls: 'meet-enrich-trace-rationale' });
    }
  }

  private renderCue(list: HTMLElement, cue: LinkCue): void {
    const item = list.createDiv({ cls: 'meet-enrich-trace-item' });
    const topRow = item.createDiv({ cls: 'meet-enrich-trace-item-top' });
    topRow.createSpan({
      text: formatCueKindLabel(cue.kind),
      cls: 'meet-enrich-chip',
    });
    topRow.createSpan({ text: cue.id, cls: 'meet-enrich-meta-stamp' });
    item.createDiv({ text: cue.text, cls: 'meet-enrich-trace-rationale' });

    if (Array.isArray(cue.utteranceIds) && cue.utteranceIds.length > 0) {
      const uttRow = item.createDiv({ cls: 'meet-enrich-utterance-row' });
      for (const uid of cue.utteranceIds) {
        uttRow.createSpan({ text: `^${uid}`, cls: 'meet-enrich-utterance-tag' });
      }
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export interface RevisionConfirmationModalOptions {
  app: App;
  store: MeetingSessionStore;
  sessionId: string;
  identity: MeetingFrontmatterIdentity | null;
  notePath: string;
}

export class RevisionConfirmationModal extends Modal {
  private readonly store: MeetingSessionStore;
  private readonly sessionId: string;
  private readonly identity: MeetingFrontmatterIdentity | null;
  private readonly notePath: string;
  private renderComponent: Component | null = null;
  private applying = false;

  constructor(options: RevisionConfirmationModalOptions) {
    super(options.app);
    this.store = options.store;
    this.sessionId = options.sessionId;
    this.identity = options.identity;
    this.notePath = options.notePath;
  }

  override onOpen(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass('meet-enrich-modal', 'meet-enrich-modal-wide');
    contentEl.empty();

    this.renderComponent = new Component();
    this.renderComponent.load();

    const snapshot = this.store.getSnapshot(this.sessionId);
    const confirmKey = getConfirmationKey(snapshot.session?.enrichment);
    if (confirmKey) {
      this.store.markConfirmationSeen(this.sessionId, confirmKey);
    }

    contentEl.createEl('h2', {
      text: 'Summary Has Manual Edits',
      cls: 'meet-enrich-modal-title',
    });
    contentEl.createEl('p', {
      text: 'Your edits to this meeting summary were preserved instead of overwritten. Review the new candidate summary below. Applying archives your edited version under _artifacts/revisions/ first.',
      cls: 'meet-enrich-modal-desc',
    });

    const previewSection = contentEl.createDiv({ cls: 'meet-enrich-preview-section' });
    previewSection.createEl('h3', {
      text: 'Candidate Summary Preview',
      cls: 'meet-enrich-trace-heading',
    });
    const candidateBox = previewSection.createDiv({ cls: 'meet-enrich-preview-box' });
    candidateBox.setText('Loading candidate summary…');

    const currentDetails = contentEl.createEl('details', { cls: 'meet-enrich-trace-details' });
    currentDetails.createEl('summary', {
      text: 'Compare with your current edited summary',
      cls: 'meet-enrich-trace-details-summary',
    });
    const currentBox = currentDetails.createDiv({ cls: 'meet-enrich-preview-box' });
    currentBox.setText('Loading current summary…');

    const errorEl = contentEl.createDiv({ cls: 'meet-enrich-modal-error is-hidden' });
    errorEl.setAttr('role', 'alert');

    const actions = contentEl.createDiv({ cls: 'meet-enrich-modal-actions' });
    const keepBtn = actions.createEl('button', {
      type: 'button',
      text: 'Keep My Edit',
      cls: 'meet-enrich-btn',
    });
    const applyBtn = actions.createEl('button', {
      type: 'button',
      text: 'Archive My Edit & Apply',
      cls: 'meet-enrich-btn meet-enrich-btn-primary mod-cta',
    });

    keepBtn.addEventListener('click', () => this.close());
    applyBtn.addEventListener('click', () => {
      if (this.applying) return;
      this.applying = true;
      keepBtn.disabled = true;
      applyBtn.disabled = true;
      applyBtn.setText('Archiving & applying…');
      errorEl.addClass('is-hidden');

      const enrichOptions: EnrichOptions = {
        stages: ['summarize'],
        allowOverwriteEdited: true,
      };

      void this.store
        .triggerRunHook(this.sessionId, enrichOptions, 'Archiving & applying summary…')
        .then((res) => {
          if (!res.ok) {
            errorEl.setText(res.error);
            errorEl.removeClass('is-hidden');
            return;
          }
          showNotice('Archived edited summary and started applying the new summary.');
          this.close();
        })
        .finally(() => {
          this.applying = false;
          keepBtn.disabled = false;
          applyBtn.disabled = false;
          applyBtn.setText('Archive My Edit & Apply');
        });
    });

    void this.loadPreviews(candidateBox, currentBox);
  }

  private async loadPreviews(
    candidateBox: HTMLElement,
    currentBox: HTMLElement,
  ): Promise<void> {
    const snapshot = this.store.getSnapshot(this.sessionId);
    const vaultBasePath = getVaultBasePath(this.app);

    const candidateInline = snapshot.session?.enrichment?.candidateSummary;
    const candidatePath = resolveCandidateSummaryRelPath({
      sessionId: this.sessionId,
      session: snapshot.session,
      identity: this.identity,
      notePath: this.notePath,
      vaultBasePath,
    });

    let candidateMarkdown = typeof candidateInline === 'string' && candidateInline.trim()
      ? candidateInline
      : '';

    if (!candidateMarkdown) {
      try {
        if (await this.app.vault.adapter.exists(candidatePath)) {
          candidateMarkdown = await this.app.vault.adapter.read(candidatePath);
        }
      } catch {
        // Handled by fallback message below
      }
    }

    candidateBox.empty();
    if (candidateMarkdown.trim() && this.renderComponent) {
      try {
        await MarkdownRenderer.render(
          this.app,
          candidateMarkdown,
          candidateBox,
          this.notePath,
          this.renderComponent,
        );
      } catch {
        candidateBox.createEl('pre', {
          text: candidateMarkdown,
          cls: 'meet-enrich-preview-pre',
        });
      }
    } else {
      candidateBox.createEl('p', {
        text: `Candidate preview not available at ${candidatePath}. Choosing "Archive My Edit & Apply" will re-generate and archive your edited copy first.`,
        cls: 'meet-enrich-muted-note',
      });
    }

    const summaryPath = resolveSummaryRelPath({
      sessionId: this.sessionId,
      session: snapshot.session,
      identity: this.identity,
      notePath: this.notePath,
    });

    currentBox.empty();
    try {
      if (await this.app.vault.adapter.exists(summaryPath)) {
        const currentMd = await this.app.vault.adapter.read(summaryPath);
        if (currentMd.trim() && this.renderComponent) {
          await MarkdownRenderer.render(
            this.app,
            currentMd,
            currentBox,
            this.notePath,
            this.renderComponent,
          );
          return;
        }
      }
      currentBox.createEl('p', {
        text: `Current summary file is empty or missing (${summaryPath}).`,
        cls: 'meet-enrich-muted-note',
      });
    } catch (err) {
      currentBox.createEl('p', {
        text: `Could not read ${summaryPath}: ${err instanceof Error ? err.message : String(err)}`,
        cls: 'meet-enrich-muted-note',
      });
    }
  }

  override onClose(): void {
    if (this.renderComponent) {
      this.renderComponent.unload();
      this.renderComponent = null;
    }
    this.contentEl.empty();
  }
}
