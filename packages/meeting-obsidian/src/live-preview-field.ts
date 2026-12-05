import {
  StateEffect,
  StateField,
  type EditorState,
  type Range,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  WidgetType,
  type DecorationSet,
} from '@codemirror/view';

import type { MeetingFrontmatterIdentity, SummaryHeadingAnchor } from './types';

export const refreshMeetingPanelEffect = StateEffect.define<void>();

export interface LivePreviewDocLine {
  from: number;
  to: number;
  text: string;
}

export interface LivePreviewMeetingContext {
  enabled: boolean;
  filePath: string;
  identity: MeetingFrontmatterIdentity;
}

export interface LivePreviewFieldFactoryOptions {
  findAnchorInLines: (
    lineCount: number,
    getLine: (lineNumber: number) => LivePreviewDocLine,
  ) => SummaryHeadingAnchor | null;
  resolveContext: (state: EditorState) => LivePreviewMeetingContext | null;
  createWidget: (context: LivePreviewMeetingContext) => WidgetType;
}

function buildDecorations(
  state: EditorState,
  options: LivePreviewFieldFactoryOptions,
): DecorationSet {
  const ctx = options.resolveContext(state);
  if (!ctx || !ctx.enabled) {
    return Decoration.none;
  }

  const anchor = options.findAnchorInLines(state.doc.lines, (lineNumber) =>
    state.doc.line(lineNumber),
  );
  if (!anchor) {
    return Decoration.none;
  }

  const deco: Range<Decoration> = Decoration.widget({
    widget: options.createWidget(ctx),
    block: true,
    side: -1,
  }).range(anchor.from);

  return Decoration.set([deco], true);
}

/**
 * Create the CodeMirror 6 StateField that injects the meeting enrichment
 * control strip as a block widget (`block: true, side: -1`) directly above
 * the `## Summary` line via `EditorView.decorations.from(field)`.
 */
export function createMeetingPanelStateField(
  options: LivePreviewFieldFactoryOptions,
): StateField<DecorationSet> {
  return StateField.define<DecorationSet>({
    create(state): DecorationSet {
      return buildDecorations(state, options);
    },

    update(currentDecos, tr): DecorationSet {
      const hasRefreshEffect = tr.effects.some((effect) =>
        effect.is(refreshMeetingPanelEffect),
      );
      if (tr.docChanged || hasRefreshEffect) {
        return buildDecorations(tr.state, options);
      }

      const prevCtx = options.resolveContext(tr.startState);
      const nextCtx = options.resolveContext(tr.state);
      const contextChanged =
        Boolean(prevCtx?.enabled) !== Boolean(nextCtx?.enabled) ||
        prevCtx?.filePath !== nextCtx?.filePath ||
        prevCtx?.identity.sessionId !== nextCtx?.identity.sessionId ||
        prevCtx?.identity.summaryTarget !== nextCtx?.identity.summaryTarget ||
        prevCtx?.identity.minutesTarget !== nextCtx?.identity.minutesTarget;

      if (contextChanged) {
        return buildDecorations(tr.state, options);
      }

      if (currentDecos === Decoration.none && nextCtx?.enabled) {
        return buildDecorations(tr.state, options);
      }

      return currentDecos;
    },

    provide(field) {
      return EditorView.decorations.from(field);
    },
  });
}
