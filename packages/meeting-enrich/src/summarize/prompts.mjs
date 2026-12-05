import { formatCitationTimestamp } from '../input.mjs';
import { countWords } from './notes.mjs';

export const VALID_SUMMARIZE_PRESETS = Object.freeze([
  'auto',
  'standup',
  '1on1',
  'review',
  'interview',
]);

const VALID_PRESET_SET = new Set(VALID_SUMMARIZE_PRESETS);

const PRESET_GUIDANCE = Object.freeze({
  auto: 'Adapt section depth naturally to the meeting content (executive summary, decisions, action items, key topics).',
  standup:
    'Preset (standup): Emphasize per-person status updates, active blockers, dependencies, and immediate next-day priorities under Key Topics and Action Items.',
  '1on1':
    'Preset (1on1): Emphasize alignment, feedback, coaching topics, blockers, career/support threads, and mutual commitments.',
  review:
    'Preset (review): Emphasize design/code/architecture feedback, trade-offs evaluated, risks/objections raised, explicit approvals/decisions, and follow-up action items.',
  interview:
    'Preset (interview): Emphasize candidate signal strictly observed in the transcript, demonstrated strengths, areas of concern/probes, and open questions for calibration.',
});

export function normalizeSummarizePreset(preset) {
  const raw = typeof preset === 'string' && preset.trim() ? preset.trim().toLowerCase() : 'auto';
  if (!VALID_PRESET_SET.has(raw)) {
    throw new Error(
      `Invalid summarize preset "${preset}". Expected one of: ${VALID_SUMMARIZE_PRESETS.join(', ')}`,
    );
  }
  return raw;
}

export function computeLengthBudget({ transcript = null, minutes = null } = {}) {
  const utterances = Array.isArray(transcript?.utterances) ? transcript.utterances : [];
  let wordCount = 0;
  for (const u of utterances) {
    wordCount += countWords(u?.text || '');
  }

  let itemCount = 0;
  for (const sec of minutes?.sections || []) {
    itemCount += Array.isArray(sec?.items) ? sec.items.length : 0;
  }

  if (wordCount === 0 && itemCount > 0) {
    for (const sec of minutes?.sections || []) {
      for (const item of sec?.items || []) {
        wordCount += countWords(item?.text || '');
      }
    }
  }

  const utteranceCount = utterances.length;

  if (wordCount < 400 && itemCount <= 6 && utteranceCount < 25) {
    return {
      tier: 'brief',
      wordCount,
      utteranceCount,
      itemCount,
      targetSummarySentences: '2-3 concise sentences',
      maxTopics: '1-2 brief #### subsections',
      guidance:
        'Length scaling (brief): This was a short meeting. Keep ### Summary to 2-3 tight sentences and include only high-signal bullets without padding.',
    };
  }

  if (wordCount <= 1800 && itemCount <= 24 && utteranceCount <= 120) {
    return {
      tier: 'standard',
      wordCount,
      utteranceCount,
      itemCount,
      targetSummarySentences: '1 cohesive paragraph (3-5 sentences)',
      maxTopics: '2-4 #### subsections',
      guidance:
        'Length scaling (standard): Provide a crisp 3-5 sentence ### Summary and balanced ### Decisions, ### Action Items, and 2-4 #### Key Topics.',
    };
  }

  return {
    tier: 'comprehensive',
    wordCount,
    utteranceCount,
    itemCount,
    targetSummarySentences: '1-2 executive paragraphs covering key outcomes and arcs',
    maxTopics: '4-7 detailed #### subsections',
    guidance:
      'Length scaling (comprehensive): This was a substantial, multi-topic meeting. Provide a thorough ### Summary (1-2 paragraphs) and cover all major themes with 4-7 #### Key Topics subsections, explicit decisions, and concrete action items.',
  };
}

export const APPLE_BASELINE_CONTEXT_SIZE = 4096;
export const APPLE_MAX_PROMPT_CHARS = 8500;
export const APPLE_MAX_USER_NOTES_CHARS = 1500;

export function resolveAppleMaxPromptChars(contextSize) {
  const effective =
    typeof contextSize === 'number' && Number.isFinite(contextSize) && contextSize > 0
      ? contextSize
      : APPLE_BASELINE_CONTEXT_SIZE;
  return Math.round(APPLE_MAX_PROMPT_CHARS * (effective / APPLE_BASELINE_CONTEXT_SIZE));
}

function truncateForBudget(text, maxChars) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  const suffix = '\n... (truncated for context budget)';
  if (maxChars <= suffix.length + 20) {
    return text.slice(0, Math.max(0, maxChars));
  }
  return `${text.slice(0, maxChars - suffix.length).trimEnd()}${suffix}`;
}

export function buildSummarizeSystemPrompt({
  preset = 'auto',
  instructions = '',
  lengthBudget,
  noteEmphasis,
  citationStyle: _citationStyle = 'auto',
  relTranscriptTarget: _relTranscriptTarget = '',
  hasLinks = false,
  links = null,
  modelSpec = '',
} = {}) {
  const isApple = typeof modelSpec === 'string' && modelSpec.toLowerCase().startsWith('apple:');
  const normalizedPreset = normalizeSummarizePreset(preset);
  const verifiedLinks = Array.isArray(links?.verified) ? links.verified : [];
  const possibleLinks = Array.isArray(links?.possibleRelated) ? links.possibleRelated : [];
  const effectiveHasLinks = Boolean(
    hasLinks || verifiedLinks.length > 0 || possibleLinks.length > 0,
  );
  const hasContradicts = verifiedLinks.some((l) => l?.relation === 'contradicts_prior');
  const hasSupersedes = verifiedLinks.some((l) => l?.relation === 'supersedes_prior');
  const hasTicketRelations = verifiedLinks.some(
    (l) => l?.relation === 'duplicate_issue' || l?.relation === 'blocks',
  );

  const lines = [
    'You synthesize strictly grounded, high-signal Markdown meeting summaries for embedding inside an Obsidian meeting note.',
    '',
    'Output Format Rules (CRITICAL):',
    '- Output RAW Markdown ONLY. Start directly with `### Summary` (NO YAML frontmatter, NO `#` or `##` headings, NO introductory preamble like "Here is the summary:", and NO surrounding ```markdown code fences).',
    '- Required / allowed top-level headings (use `###` ONLY, with `####` inside Key Topics):',
    '  1. `### Summary` — concise synthesis of purpose, outcomes, and key takeaways.',
    '  2. `### Decisions` — optional; include only when explicit agreements or choices were made.',
    '  3. `### Action Items` — use Markdown task checkboxes `- [ ]` with owner (if verified), task, due date (if stated), and citation.',
    '  4. `### Key Topics` — organize substantive themes under `#### Topic Name` subheadings.',
    ...(effectiveHasLinks
      ? ['  5. `### Related Context` — weave verified external/vault context links and rationales.']
      : ['  5. `### Related Context` — optional; include only if verified links are provided.']),
    '- NEVER create `### <file path>` headings; list external/vault links only inside `### Related Context`.',
    '',
    'Grounding & Citation Rules:',
    '- Cite utterances strictly using short tags like `[^u001]` or `[^u001, ^u005]` — NEVER emit full `[[Meetings/...]]` wikilinks or timestamps yourself (only cite `u###` IDs that actually appear in the provided inputs; NEVER invent utterance IDs, speakers, owners, or decisions).',
    '- Use canonical glossary terminology and confusion-pair corrections instead of ASR misrecognitions.',
    '- Maintain epistemic accuracy: distinguish firm decisions from open proposals or tentative suggestions.',
    `- ${PRESET_GUIDANCE[normalizedPreset]}`,
    `- ${lengthBudget?.guidance || 'Scale summary depth proportionally to meeting substance.'}`,
  ];

  if (noteEmphasis?.hasContent) {
    lines.push(
      '',
      'User Notes Emphasis Weighting:',
      '- The user wrote manual notes in `## Notes`. Give extra focus, depth, and visibility to topics, questions, bullets, headings, and especially **bolded** terms from those notes, while keeping every factual claim grounded in the meeting inputs.',
    );
  }

  if (effectiveHasLinks) {
    lines.push('', 'Verified Links Weaving Rules:');
    if (hasContradicts) {
      lines.push(
        '- For any `contradicts_prior` link, add a prominent Obsidian callout (`> [!warning] Contradicts Prior Decision: ...`) in `### Summary` or `### Decisions`.',
      );
    }
    if (hasSupersedes) {
      lines.push(
        '- For any `supersedes_prior` link, add a prominent Obsidian callout (`> [!note] Supersedes Prior Decision: ...`) in `### Summary` or `### Decisions`.',
      );
    }
    if (hasTicketRelations) {
      lines.push(
        '- For any `duplicate_issue` or `blocks` link, tag the verified target ID directly onto the matching `- [ ]` line in `### Action Items`.',
      );
    }
    lines.push(
      '- Include `### Related Context` summarizing verified links (and any `possibleRelated` hints clearly labeled as possible).',
    );
  }

  if (typeof instructions === 'string' && instructions.trim()) {
    const instrText = isApple
      ? truncateForBudget(instructions.trim(), APPLE_MAX_USER_NOTES_CHARS)
      : instructions.trim();
    lines.push('', 'Custom User Instructions (follow faithfully while staying grounded):', instrText);
  }

  return lines.join('\n');
}

function isShortAllCapsAbbrev(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  const compact = trimmed.replace(/[.-]+/g, '');
  return (
    compact.length >= 2 &&
    compact.length <= 4 &&
    compact === compact.toUpperCase() &&
    /[A-Z]/.test(compact)
  );
}

function isNonUppercaseSingleWord(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  return Boolean(trimmed) && !/\s/.test(trimmed) && /^[A-Za-z][a-z'’-]*$/.test(trimmed);
}

export function buildSummarizeUserPrompt({
  transcript = null,
  minutes = null,
  calendar = null,
  glossary = null,
  confusionPairs = [],
  links = null,
  noteEmphasis = null,
  modelSpec = 'local:default',
  systemPromptLength = 0,
  contextSize,
} = {}) {
  const isApple = typeof modelSpec === 'string' && modelSpec.toLowerCase().startsWith('apple:');
  const maxApplePromptChars = isApple ? resolveAppleMaxPromptChars(contextSize) : Infinity;
  const hasVerifiedMinutes = Boolean(
    minutes && Array.isArray(minutes.sections) && minutes.sections.length > 0,
  );
  const title = minutes?.title || transcript?.title || calendar?.title || 'Untitled Meeting';
  const sessionId = minutes?.sessionId || transcript?.sessionId || 'session';
  const speakers =
    Array.isArray(minutes?.verifiedSpeakers) && minutes.verifiedSpeakers.length > 0
      ? minutes.verifiedSpeakers
      : Array.isArray(transcript?.speakers)
        ? transcript.speakers
        : [];

  const lines = [
    `Meeting Title: ${title}`,
    `Session ID: ${sessionId}`,
    `Verified Speakers: ${speakers.length > 0 ? speakers.join(', ') : '(none)'}`,
  ];

  if (minutes?.singleSpeakerWarning) {
    lines.push(
      'Audio Warning: singleSpeakerWarning=true (only one speaker detected across >=5 utterances; do not attribute remote audio to unverified speakers).',
    );
  }

  if (calendar?.matched) {
    lines.push('', '## Calendar Context');
    if (calendar.title) lines.push(`- Event Title: ${calendar.title}`);
    if (calendar.organizer?.name || calendar.organizer?.email) {
      lines.push(
        `- Organizer: ${[calendar.organizer.name, calendar.organizer.email].filter(Boolean).join(' ')}`,
      );
    }
    if (Array.isArray(calendar.attendees) && calendar.attendees.length > 0) {
      const att = calendar.attendees
        .map((a) => [a.name, a.email].filter(Boolean).join(' '))
        .filter(Boolean)
        .join(', ');
      if (att) lines.push(`- Attendees: ${att}`);
    }
  }

  const rawGlossaryMatches = Array.isArray(glossary?.matches) ? glossary.matches : [];
  const glossaryMatches = rawGlossaryMatches.filter((m) => {
    if (!m || typeof m.matchedSpan !== 'string' || typeof m.canonical !== 'string') return false;
    const span = m.matchedSpan.trim();
    const canonical = m.canonical.trim();
    if (!span || !canonical) return false;
    if (m.matchSource === 'exact' && span.toLowerCase() === canonical.toLowerCase()) {
      return false;
    }
    if (m.matchSource !== 'confusion-pair') {
      const abbr = typeof m.abbreviation === 'string' ? m.abbreviation.trim() : '';
      const hasShortAcronym = isShortAllCapsAbbrev(abbr) || isShortAllCapsAbbrev(canonical);
      if (
        hasShortAcronym &&
        isNonUppercaseSingleWord(span) &&
        span.replace(/[.-]+/g, '').length <= 4
      ) {
        return false;
      }
    }
    return true;
  });
  const pairs = Array.isArray(confusionPairs) ? confusionPairs : [];
  const verifiedLinks = Array.isArray(links?.verified) ? links.verified : [];
  const possibleLinks = Array.isArray(links?.possibleRelated) ? links.possibleRelated : [];
  const resolvesRefLinks = verifiedLinks.filter((l) => l?.relation === 'resolves_reference');
  const unclearTermCues = Array.isArray(links?.cues)
    ? links.cues.filter((c) => c?.kind === 'unclear_term')
    : [];
  if (
    glossaryMatches.length > 0 ||
    pairs.length > 0 ||
    resolvesRefLinks.length > 0 ||
    unclearTermCues.length > 0
  ) {
    lines.push('', '## Terminology Normalization (Use Canonical Terms)');
    lines.push(
      '- Keep compound product and proper names intact (do NOT expand a glossary abbreviation when it only appears as a substring inside a compound word, e.g., never turn a compound name ending in `star` into `... Standard Terminal Arrival Route`), and apply any `links.v1` `resolves_reference` / `unclear_term` ASR clarifications.',
    );
    for (const m of glossaryMatches.slice(0, 30)) {
      const abbr = m.abbreviation ? ` (${m.abbreviation})` : '';
      const def = m.definition ? ` — ${m.definition}` : '';
      lines.push(`- "${m.matchedSpan}" -> **${m.canonical}**${abbr}${def}`);
    }
    for (const p of pairs.slice(0, 30)) {
      const note = p.note ? ` (${p.note})` : '';
      lines.push(`- "${p.heard}" -> **${p.canonical}**${note}`);
    }
    for (const rl of resolvesRefLinks.slice(0, 20)) {
      const cue = unclearTermCues.find((c) => c.id && c.id === rl.cueId);
      const fromText = cue?.text
        ? `"${cue.text}"`
        : rl.evidenceQuote
          ? `"${rl.evidenceQuote}"`
          : 'unclear term';
      const targetLabel =
        rl.target?.title && rl.target.title !== rl.target.id
          ? `${rl.target.id} (${rl.target.title})`
          : rl.target?.id || '';
      lines.push(`- ASR clarification: ${fromText} -> **${targetLabel}** — ${rl.rationale}`);
    }
  }

  if (noteEmphasis?.hasContent) {
    lines.push('', '## User Notes (High-Priority Emphasis)');
    if (noteEmphasis.boldTerms.length > 0) {
      lines.push(`- Bolded focus terms: ${noteEmphasis.boldTerms.join(', ')}`);
    }
    if (noteEmphasis.headings.length > 0) {
      lines.push(`- Note headings: ${noteEmphasis.headings.join(', ')}`);
    }
    const rawNotes = isApple
      ? truncateForBudget(noteEmphasis.raw, APPLE_MAX_USER_NOTES_CHARS)
      : noteEmphasis.raw;
    lines.push('', rawNotes);
  }

  if (minutes && Array.isArray(minutes.sections) && minutes.sections.length > 0) {
    lines.push('', '## Structured Minutes (Stage 1 Grounded Items)');
    for (const sec of minutes.sections) {
      lines.push(`### ${sec.heading}`);
      for (const item of sec.items || []) {
        const meta = [
          item.modality,
          item.speaker ? `speaker=${item.speaker}` : null,
          item.owner ? `owner=${item.owner}` : null,
          item.dueText ? `due=${item.dueText}` : null,
          item.explicitCommitment === false ? 'suggested' : null,
          Array.isArray(item.utteranceIds) && item.utteranceIds.length > 0
            ? `refs=${item.utteranceIds.join(',')}`
            : null,
        ]
          .filter(Boolean)
          .join(' | ');
        lines.push(`- [${meta}] ${item.text}${item.context ? ` (Context: ${item.context})` : ''}`);
      }
    }
  }

  if (Array.isArray(minutes?.unclearSpans) && minutes.unclearSpans.length > 0) {
    lines.push('', '## Unclear ASR Spans');
    for (const span of minutes.unclearSpans) {
      const cands = Array.isArray(span.candidates) && span.candidates.length > 0
        ? ` candidates=[${span.candidates.join(', ')}]`
        : '';
      lines.push(`- "${span.raw}" (${span.utteranceId})${cands}`);
    }
  }

  if (verifiedLinks.length > 0 || possibleLinks.length > 0) {
    lines.push('', '## Cross-Corpus Links (links.v1)');
    for (const link of verifiedLinks) {
      const targetUrl = link.target?.url ? ` (${link.target.url})` : '';
      const refs = Array.isArray(link.utteranceIds) && link.utteranceIds.length > 0
        ? ` refs=${link.utteranceIds.join(',')}`
        : '';
      lines.push(
        `- [${link.relation}] ${link.target.source}:${link.target.id} — "${link.target.title}"${targetUrl}${refs} | rationale: ${link.rationale} | evidence: "${link.evidenceQuote}"`,
      );
    }
    for (const rel of possibleLinks) {
      const targetUrl = rel.target?.url ? ` (${rel.target.url})` : '';
      lines.push(
        `- [possible_related] ${rel.target.source}:${rel.target.id} — "${rel.target.title}"${targetUrl} | rationale: ${rel.rationale}`,
      );
    }
  }

  const utterances = Array.isArray(transcript?.utterances) ? transcript.utterances : [];
  if (utterances.length > 0 && !(isApple && hasVerifiedMinutes)) {
    const currentLen = lines.join('\n').length;
    const effectiveSysLen =
      typeof systemPromptLength === 'number' && systemPromptLength > 0
        ? systemPromptLength
        : isApple
          ? 2200
          : 0;
    const remainingForApple = Math.max(400, maxApplePromptChars - effectiveSysLen - currentLen - 64);
    const scaledAppleUtteranceCap = Math.round(3200 * (maxApplePromptChars / APPLE_MAX_PROMPT_CHARS));
    const maxChars = isApple ? Math.min(scaledAppleUtteranceCap, remainingForApple) : minutes ? 16000 : 32000;
    const excerptLines = [];
    let totalChars = 0;
    for (const u of utterances) {
      const ts = formatCitationTimestamp(u.timestamp, u.startMs);
      const line = `[${ts}] ${u.speaker} (${u.utteranceId}): ${u.text}`;
      if (totalChars + line.length + 1 > maxChars) {
        excerptLines.push(`... (${utterances.length - excerptLines.length} more utterances omitted for budget)`);
        break;
      }
      excerptLines.push(line);
      totalChars += line.length + 1;
    }
    lines.push('', '## Transcript Utterances', ...excerptLines);
  }

  let out = lines.join('\n');
  if (isApple) {
    const effectiveSysLen =
      typeof systemPromptLength === 'number' && systemPromptLength > 0 ? systemPromptLength : 2200;
    const maxUserChars = Math.max(1200, maxApplePromptChars - effectiveSysLen);
    if (out.length > maxUserChars) {
      out = truncateForBudget(out, maxUserChars);
    }
  }
  return out;
}
