import type { MeetingFrontmatterIdentity, SummaryHeadingAnchor } from './types';

export interface LineInfo {
  from: number;
  to: number;
  text: string;
}

const FRONTMATTER_OPEN_RE = /^---[ \t]*$/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const BLOCKQUOTE_RE = /^ {0,3}>/;
const SUMMARY_HEADING_RE = /^ {0,3}##[ \t]+Summary(?:[ \t]+#+)?[ \t]*$/i;

/**
 * Scan document lines (1-based indexing matching CodeMirror 6 Text) and return
 * the top-level `## Summary` heading position while skipping YAML frontmatter,
 * fenced code blocks, and callouts/blockquotes.
 */
export function findSummaryHeadingAnchorInLines(
  lineCount: number,
  getLine: (lineNumber: number) => LineInfo,
): SummaryHeadingAnchor | null {
  let inFrontmatter = false;
  let activeFenceChar = '';
  let activeFenceLength = 0;

  for (let lineNumber = 1; lineNumber <= lineCount; lineNumber += 1) {
    const line = getLine(lineNumber);
    const text = line.text;

    if (lineNumber === 1 && FRONTMATTER_OPEN_RE.test(text)) {
      inFrontmatter = true;
      continue;
    }

    if (inFrontmatter) {
      if (FRONTMATTER_CLOSE_RE.test(text)) {
        inFrontmatter = false;
      }
      continue;
    }

    if (activeFenceChar) {
      const trimmed = text.replace(/^ {0,3}/, '');
      let count = 0;
      while (count < trimmed.length && trimmed[count] === activeFenceChar) {
        count += 1;
      }
      if (count >= activeFenceLength && /^[ \t]*$/.test(trimmed.slice(count))) {
        activeFenceChar = '';
        activeFenceLength = 0;
      }
      continue;
    }

    if (BLOCKQUOTE_RE.test(text)) {
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(text);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const char = marker[0];
      const info = text.slice(fenceMatch[0].length);
      if (char === '~' || !info.includes('`')) {
        activeFenceChar = char;
        activeFenceLength = marker.length;
        continue;
      }
    }

    if (SUMMARY_HEADING_RE.test(text)) {
      return {
        lineNumber,
        from: line.from,
        to: line.to,
        text,
      };
    }
  }

  return null;
}

/**
 * Find the `## Summary` heading anchor directly in a raw Markdown string.
 */
export function findSummaryHeadingAnchor(markdown: string): SummaryHeadingAnchor | null {
  if (typeof markdown !== 'string' || markdown.length === 0) {
    return null;
  }

  const lines: LineInfo[] = [];
  let offset = 0;
  let index = 0;

  while (index <= markdown.length) {
    const nl = markdown.indexOf('\n', index);
    if (nl === -1) {
      const raw = markdown.slice(index);
      const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      lines.push({ from: offset, to: offset + text.length, text });
      break;
    }
    const raw = markdown.slice(index, nl);
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    lines.push({ from: offset, to: offset + text.length, text });
    offset = nl + 1;
    index = nl + 1;
  }

  return findSummaryHeadingAnchorInLines(lines.length, (n) => lines[n - 1]);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

/**
 * Identify a meet-sink meeting note strictly from cached YAML frontmatter.
 */
export function extractMeetingIdentity(
  frontmatter: Record<string, unknown> | null | undefined,
): MeetingFrontmatterIdentity | null {
  if (!frontmatter || typeof frontmatter !== 'object') {
    return null;
  }
  if (frontmatter.type !== 'meeting') {
    return null;
  }
  const sessionId = asNonEmptyString(frontmatter.session_id);
  if (!sessionId) {
    return null;
  }

  return {
    sessionId,
    title: asNonEmptyString(frontmatter.title),
    summaryTarget: asNonEmptyString(frontmatter.summary),
    minutesTarget: asNonEmptyString(frontmatter.minutes),
    transcriptTarget: asNonEmptyString(frontmatter.transcript),
  };
}
