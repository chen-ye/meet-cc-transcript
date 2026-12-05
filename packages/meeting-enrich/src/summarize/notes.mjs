const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
const NOTES_SECTION_RE = /^##(?!#)\s+Notes[ \t]*(?:\r?\n([\s\S]*?))?(?=^##(?!#)\s+|(?![\s\S]))/m;
const FULL_MEETING_NOTE_HINT_RE =
  /(?:^type:\s*meeting\b|^##(?!#)\s+(?:Summary|Transcript)\b|^>\s*\[!(?:note|abstract)\]-)/m;

export const MIN_SUBSTANCE_WORDS = 5;
export const MIN_SUBSTANCE_CHARS = 160;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract the `## Notes` section from a parent Obsidian meeting note (or plain
 * notes markdown file) and strip empty stub bullets (`- `, `* `, `+ `, `- [ ] `)
 * so `meet-sink`'s default `## Notes\n- \n` stub evaluates to `""`.
 */
export function extractUserNotes(noteMarkdown) {
  if (typeof noteMarkdown !== 'string' || !noteMarkdown.trim()) {
    return '';
  }

  let body = noteMarkdown.replace(/\r\n/g, '\n');
  const hadFrontmatter = FRONTMATTER_RE.test(body);
  if (hadFrontmatter) {
    body = body.replace(FRONTMATTER_RE, '');
  }

  const notesMatch = NOTES_SECTION_RE.exec(body);
  let sectionText;
  if (notesMatch) {
    sectionText = notesMatch[1] || '';
  } else if (hadFrontmatter || FULL_MEETING_NOTE_HINT_RE.test(noteMarkdown)) {
    return '';
  } else {
    sectionText = body;
  }

  const cleanedLines = sectionText
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      if (/^[-*+]\s*$/.test(trimmed)) return false;
      if (/^[-*+]\s*\[\s?\]\s*$/.test(trimmed)) return false;
      return true;
    });

  return cleanedLines.join('\n').trim();
}

/**
 * Parse emphasis signals (`**bold**`, headings, bullets) from normalized user notes.
 */
export function parseNoteEmphasis(normalizedNotes) {
  const raw = typeof normalizedNotes === 'string' ? normalizedNotes.trim() : '';
  if (!raw) {
    return {
      raw: '',
      boldTerms: [],
      headings: [],
      bullets: [],
      hasContent: false,
    };
  }

  const boldTerms = [];
  const seenBold = new Set();
  const boldRe = /\*\*([^*\n]+?)\*\*|__([^_\n]+?)__/g;
  let m;
  while ((m = boldRe.exec(raw)) !== null) {
    const val = (m[1] ?? m[2] ?? '').trim();
    if (val && !seenBold.has(val.toLowerCase())) {
      seenBold.add(val.toLowerCase());
      boldTerms.push(val);
    }
  }

  const headings = [];
  const bullets = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      headings.push(headingMatch[1].trim());
      continue;
    }
    const bulletMatch = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(trimmed);
    if (bulletMatch) {
      bullets.push(bulletMatch[1].trim());
    }
  }

  return {
    raw,
    boldTerms,
    headings,
    bullets,
    hasContent: true,
  };
}

/**
 * Check whether a parent Obsidian meeting note already links or embeds
 * `[[.../<sessionId>-minutes]]` (or `[[...-minutes]]`).
 */
export function hasMinutesLinkInNote(noteMarkdown, sessionId = '') {
  if (typeof noteMarkdown !== 'string' || !noteMarkdown.trim()) {
    return false;
  }
  if (sessionId) {
    const specificRe = new RegExp(
      `\\[\\[[^\\]]*${escapeRegExp(sessionId)}-minutes(?:\\.md)?(?:\\|[^\\]]*)?\\]\\]`,
      'i',
    );
    if (specificRe.test(noteMarkdown)) {
      return true;
    }
  }
  return /\[\[[^\]]*-minutes(?:\.md)?(?:\|[^\]]*)?\]\]/i.test(noteMarkdown);
}

export function countWords(text) {
  if (typeof text !== 'string' || !text.trim()) return 0;
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function formatTranscriptForSubstance(transcript) {
  const utterances = Array.isArray(transcript?.utterances) ? transcript.utterances : [];
  return utterances
    .map((u) => {
      const ts = u?.timestamp || '00:00:00';
      const sp = u?.speaker || 'Speaker';
      const txt = String(u?.text || '').trim();
      return `[${ts}] ${sp}: ${txt}`;
    })
    .join('\n');
}

export function formatMinutesForSubstance(minutes) {
  const lines = [];
  for (const sec of minutes?.sections || []) {
    for (const item of sec?.items || []) {
      const sp = item?.speaker ? `${item.speaker}: ` : '';
      const txt = String(item?.text || '').trim();
      if (txt) {
        lines.push(`${sp}${txt}`);
      }
    }
  }
  return lines.join('\n');
}

/**
 * Substance guard: skips LLM generation when transcript has `<5` words OR `<160`
 * formatted chars unless `extractUserNotes` has non-empty user content OR `--force`.
 */
export function assessTranscriptSubstance({
  transcript = null,
  minutes = null,
  userNotes = '',
  force = false,
} = {}) {
  const normalizedNotes = extractUserNotes(userNotes);
  const hasUserNotes = normalizedNotes.length > 0;

  let wordCount = 0;
  let formattedChars = 0;

  if (transcript && Array.isArray(transcript.utterances)) {
    for (const u of transcript.utterances) {
      wordCount += countWords(u?.text || '');
    }
    formattedChars = formatTranscriptForSubstance(transcript).length;
  } else if (minutes && Array.isArray(minutes.sections)) {
    const formatted = formatMinutesForSubstance(minutes);
    wordCount = countWords(formatted);
    formattedChars = formatted.length;
  }

  const belowThreshold = wordCount < MIN_SUBSTANCE_WORDS || formattedChars < MIN_SUBSTANCE_CHARS;

  if (belowThreshold && !hasUserNotes && !force) {
    return {
      sufficient: false,
      skipped: true,
      reason: 'insufficient_substance',
      wordCount,
      formattedChars,
      hasUserNotes,
      normalizedNotes,
    };
  }

  return {
    sufficient: true,
    skipped: false,
    reason: null,
    wordCount,
    formattedChars,
    hasUserNotes,
    normalizedNotes,
  };
}
