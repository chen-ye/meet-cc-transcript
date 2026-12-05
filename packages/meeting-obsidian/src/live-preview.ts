import type { Extension } from '@codemirror/state';
import { WidgetType } from '@codemirror/view';
import {
  App,
  editorInfoField,
  editorLivePreviewField,
} from 'obsidian';

import { extractMeetingIdentity, findSummaryHeadingAnchorInLines } from './anchor';
import {
  createMeetingPanelStateField,
  refreshMeetingPanelEffect,
  type LivePreviewMeetingContext,
} from './live-preview-field';
import { MeetingPanelController } from './panel';
import type { MeetingSessionStore } from './store';
import type { MeetingEnrichSettings } from './types';

export { refreshMeetingPanelEffect };

export interface LivePreviewDeps {
  app: App;
  store: MeetingSessionStore;
  getSettings: () => MeetingEnrichSettings;
}

class MeetingPanelWidget extends WidgetType {
  private readonly deps: LivePreviewDeps;
  private readonly context: LivePreviewMeetingContext;
  private readonly controllers = new WeakMap<HTMLElement, MeetingPanelController>();

  constructor(deps: LivePreviewDeps, context: LivePreviewMeetingContext) {
    super();
    this.deps = deps;
    this.context = context;
  }

  override eq(other: WidgetType): boolean {
    if (!(other instanceof MeetingPanelWidget)) {
      return false;
    }
    return (
      this.context.filePath === other.context.filePath &&
      this.context.identity.sessionId === other.context.identity.sessionId &&
      this.context.identity.summaryTarget === other.context.identity.summaryTarget &&
      this.context.identity.minutesTarget === other.context.identity.minutesTarget
    );
  }

  override toDOM(): HTMLElement {
    const container = document.createElement('div');
    const controller = new MeetingPanelController({
      app: this.deps.app,
      store: this.deps.store,
      getSettings: this.deps.getSettings,
      sessionId: this.context.identity.sessionId,
      identity: this.context.identity,
      notePath: this.context.filePath,
      hostEl: container,
    });
    this.controllers.set(container, controller);
    return container;
  }

  override destroy(dom: HTMLElement): void {
    const controller = this.controllers.get(dom);
    if (controller) {
      controller.destroy();
      this.controllers.delete(dom);
    }
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

export function createLivePreviewExtension(deps: LivePreviewDeps): Extension {
  return createMeetingPanelStateField({
    findAnchorInLines: findSummaryHeadingAnchorInLines,
    resolveContext: (state): LivePreviewMeetingContext | null => {
      if (!deps.getSettings().showInLivePreview) {
        return null;
      }

      const isLivePreview = state.field(editorLivePreviewField, false);
      if (!isLivePreview) {
        return null;
      }

      const info = state.field(editorInfoField, false);
      const file = info?.file;
      if (!file) {
        return null;
      }

      const cache = deps.app.metadataCache.getFileCache(file);
      const identity = extractMeetingIdentity(cache?.frontmatter);
      if (!identity) {
        return null;
      }

      return {
        enabled: true,
        filePath: file.path,
        identity,
      };
    },
    createWidget: (context) => new MeetingPanelWidget(deps, context),
  });
}
