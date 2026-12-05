import { App, MarkdownView, setIcon } from 'obsidian';

import { normalizeSinkUrl } from './api-core';
import {
  LinkTraceModal,
  RevisionConfirmationModal,
  TeachTermModal,
} from './modals';
import { showNotice } from './notice';
import {
  ALL_ENRICH_STAGES,
  CHATTER_OPTIONS,
  RELINK_SUMMARIZE_STAGES,
  buildActionEnrichOptions,
  derivePanelViewModel,
} from './state';
import type { MeetingSessionStore } from './store';
import type {
  ChatterMode,
  EnrichMetaResponse,
  EnrichStage,
  ExtractedMetaDefaults,
  MeetingEnrichSettings,
  MeetingFrontmatterIdentity,
  PanelViewModel,
  SessionSnapshot,
} from './types';

const CUSTOM_MODEL_SENTINEL = '__custom__';
let nextPanelInstanceId = 0;

export async function flushOpenNoteBuffers(
  app: App,
  notePath: string | null | undefined,
): Promise<void> {
  if (!notePath) return;
  const leaves = app.workspace.getLeavesOfType('markdown');
  for (const leaf of leaves) {
    const view = leaf.view;
    if (view instanceof MarkdownView && view.file?.path === notePath) {
      await view.save();
    }
  }
}

export interface MeetingPanelMountOptions {
  app: App;
  store: MeetingSessionStore;
  getSettings: () => MeetingEnrichSettings;
  sessionId: string;
  identity: MeetingFrontmatterIdentity;
  notePath: string;
  hostEl: HTMLElement;
}

interface ModelSelectorElements {
  selectEl: HTMLSelectElement;
  customInputEl: HTMLInputElement;
}

/**
 * Self-contained DOM controller mounted inside either the Live Preview CM6 block
 * widget or the Reading View Markdown post-processor container.
 */
export class MeetingPanelController {
  private readonly opts: MeetingPanelMountOptions;
  private readonly unsubscribers: Array<() => void> = [];
  private destroyed = false;

  // Header bar elements
  private readonly statusPillEl: HTMLDivElement;
  private readonly statusDotEl: HTMLSpanElement;
  private readonly statusTextEl: HTMLSpanElement;
  private readonly statusDetailEl: HTMLSpanElement;
  private readonly modelBadgeEl: HTMLSpanElement;
  private readonly retryBtn: HTMLButtonElement;

  private readonly primaryBtn: HTMLButtonElement;
  private readonly primaryBtnLabel: HTMLSpanElement;
  private readonly relinkBtn: HTMLButtonElement;
  private readonly rebuildBtn: HTMLButtonElement;
  private readonly teachBtn: HTMLButtonElement;
  private readonly traceBtn: HTMLButtonElement;
  private readonly optionsToggleBtn: HTMLButtonElement;

  // Conditional banner
  private readonly bannerEl: HTMLDivElement;
  private readonly bannerIconEl: HTMLSpanElement;
  private readonly bannerTextEl: HTMLSpanElement;
  private readonly bannerActionBtn: HTMLButtonElement;

  // Options drawer elements
  private readonly drawerEl: HTMLDivElement;
  private readonly presetSelectEl: HTMLSelectElement;
  private readonly chatterSelectEl: HTMLSelectElement;
  private readonly minutesModelSelector: ModelSelectorElements;
  private readonly summarizeModelSelector: ModelSelectorElements;
  private readonly instructionsEl: HTMLTextAreaElement;
  private readonly configPathEl: HTMLSpanElement;
  private readonly resetBtn: HTMLButtonElement;

  private lastViewModel: PanelViewModel | null = null;
  private currentBannerMode: 'none' | 'confirmation' | 'error' = 'none';

  constructor(options: MeetingPanelMountOptions) {
    this.opts = options;
    const { hostEl, sessionId } = options;

    hostEl.empty();
    hostEl.addClass('meet-enrich-host');

    const root = hostEl.createDiv({ cls: 'meet-enrich-strip' });
    root.setAttr('role', 'region');
    root.setAttr('aria-label', 'Meeting enrichment controls');

    // --- Main Control Strip ---
    const bar = root.createDiv({ cls: 'meet-enrich-bar' });

    const topRow = bar.createDiv({ cls: 'meet-enrich-top-row' });
    const statusCluster = topRow.createDiv({ cls: 'meet-enrich-status-cluster' });
    this.statusPillEl = statusCluster.createDiv({ cls: 'meet-enrich-pill' });
    this.statusPillEl.setAttr('role', 'status');
    this.statusPillEl.setAttr('aria-live', 'polite');
    this.statusPillEl.dataset.tone = 'neutral';

    this.statusDotEl = this.statusPillEl.createSpan({ cls: 'meet-enrich-pill-dot' });
    this.statusDotEl.setAttr('aria-hidden', 'true');
    this.statusTextEl = this.statusPillEl.createSpan({
      text: 'Connecting…',
      cls: 'meet-enrich-pill-text',
    });

    this.statusDetailEl = statusCluster.createSpan({
      cls: 'meet-enrich-status-detail is-hidden',
    });
    this.modelBadgeEl = statusCluster.createSpan({
      cls: 'meet-enrich-model-badge is-hidden',
    });

    this.retryBtn = statusCluster.createEl('button', {
      type: 'button',
      cls: 'meet-enrich-btn meet-enrich-btn-icon is-hidden',
      attr: {
        'aria-label': 'Retry connecting to meet-sink',
        title: 'Retry connecting to meet-sink',
      },
    });
    setIcon(this.retryBtn, 'refresh-cw');

    const utilityActions = topRow.createDiv({ cls: 'meet-enrich-utility-actions' });

    this.teachBtn = utilityActions.createEl('button', {
      type: 'button',
      cls: 'meet-enrich-btn meet-enrich-btn-ghost',
      attr: { title: 'Teach a transcript mishearing to the glossary' },
    });
    const teachIcon = this.teachBtn.createSpan({ cls: 'meet-enrich-btn-icon-slot' });
    setIcon(teachIcon, 'plus');
    this.teachBtn.createSpan({ text: 'Teach Term' });

    this.traceBtn = utilityActions.createEl('button', {
      type: 'button',
      cls: 'meet-enrich-btn meet-enrich-btn-ghost',
      attr: { title: 'Inspect verified links, cues, and ACP trace' },
    });
    const traceIcon = this.traceBtn.createSpan({ cls: 'meet-enrich-btn-icon-slot' });
    setIcon(traceIcon, 'link');
    this.traceBtn.createSpan({ text: 'Links' });

    const instanceId = ++nextPanelInstanceId;
    const drawerId = `meet-enrich-options-${sessionId.replace(/[^A-Za-z0-9_-]/g, '_')}-${instanceId}`;
    const expanded = options.store.isOptionsExpanded(sessionId);
    this.optionsToggleBtn = utilityActions.createEl('button', {
      type: 'button',
      cls: 'meet-enrich-btn meet-enrich-btn-ghost meet-enrich-options-toggle',
      attr: {
        'aria-expanded': String(expanded),
        'aria-controls': drawerId,
        title: 'Toggle enrichment options (preset, models, chatter, instructions)',
      },
    });
    this.optionsToggleBtn.createSpan({ text: 'Options' });
    const chevronSlot = this.optionsToggleBtn.createSpan({
      cls: 'meet-enrich-chevron-slot',
    });
    setIcon(chevronSlot, 'chevron-down');

    const actions = bar.createDiv({ cls: 'meet-enrich-actions' });

    this.primaryBtn = actions.createEl('button', {
      type: 'button',
      cls: 'meet-enrich-btn meet-enrich-btn-primary',
    });
    const primaryIcon = this.primaryBtn.createSpan({ cls: 'meet-enrich-btn-icon-slot' });
    setIcon(primaryIcon, 'sparkles');
    this.primaryBtnLabel = this.primaryBtn.createSpan({ text: 'Summarize' });

    this.relinkBtn = actions.createEl('button', {
      type: 'button',
      cls: 'meet-enrich-btn',
      attr: { title: 'Run link discovery and re-summarize (stages: link, summarize)' },
    });
    this.relinkBtn.createSpan({ text: 'Re-link + Summarize' });

    this.rebuildBtn = actions.createEl('button', {
      type: 'button',
      cls: 'meet-enrich-btn',
      attr: {
        title: 'Rebuild calendar, glossary, minutes, links, and summary from scratch',
      },
    });
    this.rebuildBtn.createSpan({ text: 'Rebuild All' });

    // --- Conditional Banner ---
    this.bannerEl = root.createDiv({ cls: 'meet-enrich-banner is-hidden' });
    this.bannerIconEl = this.bannerEl.createSpan({ cls: 'meet-enrich-banner-icon' });
    this.bannerTextEl = this.bannerEl.createSpan({ cls: 'meet-enrich-banner-text' });
    this.bannerActionBtn = this.bannerEl.createEl('button', {
      type: 'button',
      cls: 'meet-enrich-btn meet-enrich-btn-compact',
    });

    // --- Collapsible Options Drawer ---
    this.drawerEl = root.createDiv({
      cls: expanded ? 'meet-enrich-options' : 'meet-enrich-options is-hidden',
      attr: { id: drawerId },
    });

    const grid = this.drawerEl.createDiv({ cls: 'meet-enrich-options-grid' });

    // Preset
    const presetField = grid.createDiv({ cls: 'meet-enrich-opt-field' });
    const presetId = `${drawerId}-preset`;
    presetField.createEl('label', { text: 'Preset', attr: { for: presetId } });
    this.presetSelectEl = presetField.createEl('select', {
      cls: 'meet-enrich-select dropdown',
      attr: { id: presetId },
    });
    this.presetSelectEl.createEl('option', { value: '', text: 'Default' });

    // Chatter
    const chatterField = grid.createDiv({ cls: 'meet-enrich-opt-field' });
    const chatterId = `${drawerId}-chatter`;
    chatterField.createEl('label', { text: 'Chatter', attr: { for: chatterId } });
    this.chatterSelectEl = chatterField.createEl('select', {
      cls: 'meet-enrich-select dropdown',
      attr: { id: chatterId },
    });
    this.chatterSelectEl.createEl('option', { value: '', text: 'Default' });
    for (const mode of CHATTER_OPTIONS) {
      this.chatterSelectEl.createEl('option', { value: mode, text: mode });
    }

    // Minutes Model
    this.minutesModelSelector = this.createModelSelector(
      grid,
      `${drawerId}-minutes-model`,
      'Minutes model',
    );

    // Summarize Model
    this.summarizeModelSelector = this.createModelSelector(
      grid,
      `${drawerId}-summarize-model`,
      'Summarize model',
    );

    // Custom Instructions
    const instructionsField = this.drawerEl.createDiv({
      cls: 'meet-enrich-opt-field meet-enrich-opt-field-wide',
    });
    const instrId = `${drawerId}-instructions`;
    instructionsField.createEl('label', {
      text: 'Custom instructions',
      attr: { for: instrId },
    });
    this.instructionsEl = instructionsField.createEl('textarea', {
      cls: 'meet-enrich-textarea',
      attr: {
        id: instrId,
        rows: '2',
        placeholder: 'Optional guidance for this run (e.g. emphasize release blockers and owners)…',
      },
    });

    const drawerFooter = this.drawerEl.createDiv({ cls: 'meet-enrich-options-footer' });
    this.configPathEl = drawerFooter.createSpan({ cls: 'meet-enrich-config-hint' });
    this.resetBtn = drawerFooter.createEl('button', {
      type: 'button',
      text: 'Reset overrides',
      cls: 'meet-enrich-btn meet-enrich-btn-ghost meet-enrich-btn-compact',
    });

    // Hydrate initial form values
    this.syncFormInputsFromStore();
    this.bindEvents();

    this.unsubscribers.push(
      options.store.subscribeMeta((meta, defaults) => {
        if (!this.destroyed) {
          this.renderMetaOptions(meta, defaults);
        }
      }),
    );

    this.unsubscribers.push(
      options.store.subscribe(
        sessionId,
        (snapshot) => {
          if (!this.destroyed) {
            this.renderSnapshot(snapshot);
          }
        },
        { identity: options.identity, notePath: options.notePath },
      ),
    );
  }

  private createModelSelector(
    parent: HTMLElement,
    fieldId: string,
    label: string,
  ): ModelSelectorElements {
    const field = parent.createDiv({ cls: 'meet-enrich-opt-field' });
    field.createEl('label', { text: label, attr: { for: fieldId } });
    const selectEl = field.createEl('select', {
      cls: 'meet-enrich-select dropdown',
      attr: { id: fieldId },
    });
    const customInputEl = field.createEl('input', {
      type: 'text',
      cls: 'meet-enrich-input meet-enrich-custom-model is-hidden',
      attr: {
        placeholder: 'provider:model (e.g. openai:gpt-4o)',
        autocomplete: 'off',
        'aria-label': `${label} custom identifier`,
      },
    });
    return { selectEl, customInputEl };
  }

  private syncFormInputsFromStore(): void {
    const form = this.opts.store.getFormState(this.opts.sessionId);
    this.presetSelectEl.value = form.preset;
    this.chatterSelectEl.value = form.chatter;
    this.instructionsEl.value = form.instructions;
    this.syncModelControl(this.minutesModelSelector, form.minutesModel);
    this.syncModelControl(this.summarizeModelSelector, form.summarizeModel);
  }

  private syncModelControl(selector: ModelSelectorElements, modelValue: string): void {
    const trimmed = modelValue.trim();
    if (!trimmed) {
      selector.selectEl.value = '';
      selector.customInputEl.addClass('is-hidden');
      selector.customInputEl.value = '';
      return;
    }
    const matchingOption = Array.from(selector.selectEl.options).find(
      (opt) => opt.value === trimmed,
    );
    if (matchingOption) {
      selector.selectEl.value = trimmed;
      selector.customInputEl.addClass('is-hidden');
      selector.customInputEl.value = '';
    } else {
      selector.selectEl.value = CUSTOM_MODEL_SENTINEL;
      selector.customInputEl.removeClass('is-hidden');
      selector.customInputEl.value = trimmed;
    }
  }

  private renderMetaOptions(
    meta: EnrichMetaResponse | null,
    defaults: ExtractedMetaDefaults,
  ): void {
    const form = this.opts.store.getFormState(this.opts.sessionId);

    // Populate Presets
    this.presetSelectEl.empty();
    this.presetSelectEl.createEl('option', {
      value: '',
      text: `Default (${defaults.presetDefault})`,
    });
    const presets =
      !form.preset || defaults.presets.includes(form.preset)
        ? defaults.presets
        : [...defaults.presets, form.preset];
    for (const preset of presets) {
      this.presetSelectEl.createEl('option', { value: preset, text: preset });
    }
    this.presetSelectEl.value = form.preset;

    // Populate Chatter
    this.chatterSelectEl.empty();
    this.chatterSelectEl.createEl('option', {
      value: '',
      text: `Default (${defaults.chatterDefault})`,
    });
    for (const mode of CHATTER_OPTIONS) {
      this.chatterSelectEl.createEl('option', { value: mode, text: mode });
    }
    this.chatterSelectEl.value = form.chatter;

    // Populate Minutes Model
    this.populateModelSelect(
      this.minutesModelSelector,
      defaults.minutesDefault,
      defaults.models,
      form.minutesModel,
    );

    // Populate Summarize Model
    this.populateModelSelect(
      this.summarizeModelSelector,
      defaults.summarizeDefault,
      defaults.models,
      form.summarizeModel,
    );

    if (meta?.configPath) {
      this.configPathEl.setText(
        meta.configExists ? `Config: ${meta.configPath}` : `Config: defaults (${meta.configPath})`,
      );
    } else {
      this.configPathEl.setText('Using default enrichment configuration');
    }
  }

  private populateModelSelect(
    selector: ModelSelectorElements,
    defaultModel: string,
    models: string[],
    selectedValue: string,
  ): void {
    selector.selectEl.empty();
    selector.selectEl.createEl('option', {
      value: '',
      text: `Default (${defaultModel})`,
    });
    for (const model of models) {
      selector.selectEl.createEl('option', { value: model, text: model });
    }
    selector.selectEl.createEl('option', {
      value: CUSTOM_MODEL_SENTINEL,
      text: 'Custom model…',
    });
    this.syncModelControl(selector, selectedValue);
  }

  private bindEvents(): void {
    const { sessionId, store, app, identity, notePath } = this.opts;

    this.retryBtn.addEventListener('click', () => {
      void store.refreshMeta(true);
      void store.refreshSession(sessionId, { identity, notePath });
    });

    this.primaryBtn.addEventListener('click', () => {
      const stages = this.lastViewModel?.primaryActionStages ?? null;
      const label = this.lastViewModel?.primaryActionLabel ?? 'Summarize';
      void this.runEnrichAction(stages, `${label}…`);
    });

    this.relinkBtn.addEventListener('click', () => {
      void this.runEnrichAction(RELINK_SUMMARIZE_STAGES, 'Re-linking & summarizing…');
    });

    this.rebuildBtn.addEventListener('click', () => {
      void this.runEnrichAction(ALL_ENRICH_STAGES, 'Rebuilding all stages…');
    });

    this.teachBtn.addEventListener('click', () => {
      new TeachTermModal({
        app,
        store,
        sessionId,
      }).open();
    });

    this.traceBtn.addEventListener('click', () => {
      new LinkTraceModal({
        app,
        store,
        sessionId,
        identity,
        notePath,
      }).open();
    });

    this.optionsToggleBtn.addEventListener('click', () => {
      const nextExpanded = !store.isOptionsExpanded(sessionId);
      store.setOptionsExpanded(sessionId, nextExpanded);
      this.optionsToggleBtn.setAttr('aria-expanded', String(nextExpanded));
      if (nextExpanded) {
        this.drawerEl.removeClass('is-hidden');
      } else {
        this.drawerEl.addClass('is-hidden');
      }
    });

    this.bannerActionBtn.addEventListener('click', () => {
      if (this.currentBannerMode === 'confirmation') {
        new RevisionConfirmationModal({
          app,
          store,
          sessionId,
          identity,
          notePath,
        }).open();
      } else if (this.currentBannerMode === 'error') {
        void this.runEnrichAction(
          this.lastViewModel?.primaryActionStages ?? null,
          'Retrying…',
        );
      }
    });

    this.presetSelectEl.addEventListener('change', () => {
      store.updateFormState(sessionId, { preset: this.presetSelectEl.value });
    });

    this.chatterSelectEl.addEventListener('change', () => {
      const val = this.chatterSelectEl.value as ChatterMode | '';
      store.updateFormState(sessionId, { chatter: val });
    });

    this.bindModelSelector(this.minutesModelSelector, (model) => {
      store.updateFormState(sessionId, { minutesModel: model });
    });

    this.bindModelSelector(this.summarizeModelSelector, (model) => {
      store.updateFormState(sessionId, { summarizeModel: model });
    });

    this.instructionsEl.addEventListener('input', () => {
      store.updateFormState(sessionId, { instructions: this.instructionsEl.value });
    });

    this.resetBtn.addEventListener('click', () => {
      store.resetFormState(sessionId);
      this.renderMetaOptions(store.getMeta(), store.getMetaDefaults());
      this.syncFormInputsFromStore();
    });
  }

  private bindModelSelector(
    selector: ModelSelectorElements,
    onChange: (value: string) => void,
  ): void {
    selector.selectEl.addEventListener('change', () => {
      if (selector.selectEl.value === CUSTOM_MODEL_SENTINEL) {
        selector.customInputEl.removeClass('is-hidden');
        selector.customInputEl.focus();
        onChange(selector.customInputEl.value.trim());
      } else {
        selector.customInputEl.addClass('is-hidden');
        selector.customInputEl.value = '';
        onChange(selector.selectEl.value);
      }
    });

    selector.customInputEl.addEventListener('input', () => {
      if (selector.selectEl.value === CUSTOM_MODEL_SENTINEL) {
        onChange(selector.customInputEl.value.trim());
      }
    });
  }

  private async runEnrichAction(
    stages: readonly EnrichStage[] | null,
    actionLabel: string,
  ): Promise<void> {
    const { app, notePath, sessionId, store } = this.opts;
    await flushOpenNoteBuffers(app, notePath);
    const formState = store.getFormState(sessionId);
    const enrichOptions = buildActionEnrichOptions(stages, formState);

    const res = await store.triggerRunHook(sessionId, enrichOptions, actionLabel);
    if (!res.ok) {
      showNotice(`Meeting enrichment failed: ${res.error}`);
      return;
    }
    if (res.data.queued) {
      showNotice('Enrichment already running — queued your request to run next.');
    } else if (!res.data.triggered && res.data.reason === 'no_command_configured') {
      showNotice(
        'meet-sink has no onSessionEndCommand configured. Set it via `meet-sink config set --on-session-end ...`.',
      );
    }
  }

  private renderSnapshot(snapshot: SessionSnapshot): void {
    const sinkUrl = normalizeSinkUrl(this.opts.getSettings().sinkUrl);
    const vm = derivePanelViewModel(snapshot, sinkUrl);
    this.lastViewModel = vm;

    this.statusPillEl.dataset.tone = vm.tone;
    this.statusTextEl.setText(vm.statusLabel);

    if (vm.statusDetail) {
      this.statusDetailEl.setText(vm.statusDetail);
      this.statusDetailEl.removeClass('is-hidden');
      this.statusDetailEl.title = vm.statusDetail;
    } else {
      this.statusDetailEl.setText('');
      this.statusDetailEl.addClass('is-hidden');
      this.statusDetailEl.title = '';
    }

    if (vm.activeModel) {
      this.modelBadgeEl.setText(vm.activeModel);
      this.modelBadgeEl.removeClass('is-hidden');
      this.modelBadgeEl.title = `Active model: ${vm.activeModel}`;
    } else {
      this.modelBadgeEl.setText('');
      this.modelBadgeEl.addClass('is-hidden');
    }

    if (vm.isOffline || snapshot.connection === 'unauthorized' || snapshot.connection === 'error') {
      this.retryBtn.removeClass('is-hidden');
    } else {
      this.retryBtn.addClass('is-hidden');
    }

    this.primaryBtnLabel.setText(vm.primaryActionLabel);
    this.primaryBtn.disabled = vm.isActionDisabled;
    this.relinkBtn.disabled = vm.isActionDisabled;
    this.rebuildBtn.disabled = vm.isActionDisabled;
    this.teachBtn.disabled = vm.isOffline || snapshot.connection === 'unauthorized';

    // Conditional Banner
    if (vm.needsConfirmation) {
      this.currentBannerMode = 'confirmation';
      this.bannerEl.dataset.tone = 'warning';
      this.bannerEl.removeClass('is-hidden');
      this.bannerIconEl.empty();
      setIcon(this.bannerIconEl, 'alert-triangle');
      this.bannerTextEl.setText(
        'Manual edits in Summary were preserved. A new candidate summary is ready.',
      );
      this.bannerActionBtn.setText('Review & Apply…');
      this.bannerActionBtn.removeClass('is-hidden');
    } else if (vm.tone === 'error' && vm.errorMessage) {
      this.currentBannerMode = 'error';
      this.bannerEl.dataset.tone = 'error';
      this.bannerEl.removeClass('is-hidden');
      this.bannerIconEl.empty();
      setIcon(this.bannerIconEl, 'alert-circle');
      this.bannerTextEl.setText(vm.errorMessage);
      this.bannerActionBtn.setText('Retry');
      this.bannerActionBtn.removeClass('is-hidden');
    } else if (
      snapshot.errorMessage &&
      !vm.isOffline &&
      snapshot.connection !== 'unauthorized' &&
      snapshot.connection !== 'not_found'
    ) {
      this.currentBannerMode = 'error';
      this.bannerEl.dataset.tone = 'error';
      this.bannerEl.removeClass('is-hidden');
      this.bannerIconEl.empty();
      setIcon(this.bannerIconEl, 'alert-circle');
      this.bannerTextEl.setText(snapshot.errorMessage);
      this.bannerActionBtn.addClass('is-hidden');
    } else {
      this.currentBannerMode = 'none';
      this.bannerEl.addClass('is-hidden');
    }
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
  }
}
