import {
  App,
  MarkdownPostProcessorContext,
  MarkdownRenderChild,
  Plugin,
  TFile,
} from 'obsidian';

import { extractMeetingIdentity } from './anchor';
import { MeetingPanelController } from './panel';
import type { MeetingSessionStore } from './store';
import type { MeetingEnrichSettings } from './types';

export interface ReadingViewDeps {
  app: App;
  plugin: Plugin;
  store: MeetingSessionStore;
  getSettings: () => MeetingEnrichSettings;
}

interface PostProcessorContextWithContainer extends MarkdownPostProcessorContext {
  containerEl?: HTMLElement | null;
}

class MeetingPanelRenderChild extends MarkdownRenderChild {
  private readonly controller: MeetingPanelController;

  constructor(containerEl: HTMLElement, controller: MeetingPanelController) {
    super(containerEl);
    this.controller = controller;
  }

  override onunload(): void {
    this.controller.destroy();
  }
}

function findSummaryHeadingEl(root: HTMLElement): HTMLHeadingElement | null {
  const headings = root.querySelectorAll('h2');
  for (const heading of Array.from(headings)) {
    if (
      heading.closest('blockquote, .callout, pre, code, .markdown-embed, .internal-embed')
    ) {
      continue;
    }
    const text = (heading.textContent ?? '').trim();
    if (/^summary$/i.test(text)) {
      return heading;
    }
  }
  return null;
}

export function registerMeetingReadingView(deps: ReadingViewDeps): void {
  deps.plugin.registerMarkdownPostProcessor(
    (el: HTMLElement, ctx: MarkdownPostProcessorContext) => {
      if (!deps.getSettings().showInReadingView) {
        return;
      }
      const containerEl = (ctx as PostProcessorContextWithContainer).containerEl;
      if (
        !ctx.sourcePath ||
        el.closest('.markdown-embed, .internal-embed') ||
        containerEl?.closest('.markdown-embed, .internal-embed')
      ) {
        return;
      }

      const summaryHeading = findSummaryHeadingEl(el);
      if (!summaryHeading || !summaryHeading.parentElement) {
        return;
      }

      const abstractFile = deps.app.vault.getAbstractFileByPath(ctx.sourcePath);
      if (!(abstractFile instanceof TFile)) {
        return;
      }

      const cache = deps.app.metadataCache.getFileCache(abstractFile);
      const identity = extractMeetingIdentity(cache?.frontmatter);
      if (!identity) {
        return;
      }

      const parent = summaryHeading.parentElement;
      if (parent.querySelector('.meet-enrich-host')) {
        return;
      }

      const hostEl = document.createElement('div');
      parent.insertBefore(hostEl, summaryHeading);

      const controller = new MeetingPanelController({
        app: deps.app,
        store: deps.store,
        getSettings: deps.getSettings,
        sessionId: identity.sessionId,
        identity,
        notePath: abstractFile.path,
        hostEl,
      });

      ctx.addChild(new MeetingPanelRenderChild(hostEl, controller));
    },
  );
}
