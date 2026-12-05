import { formatSafeGlossaryHintLines } from '../glossary/hints.mjs';
import { formatCitationTimestamp } from '../input.mjs';
import { countWords } from './notes.mjs';

export { filterSafeGlossaryMatches, formatSafeGlossaryHintLines } from '../glossary/hints.mjs';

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

function countMinutesModalities(minutes) {
  if (!minutes || !Array.isArray(minutes.sections)) return null;
  const counts = {
    decision: 0,
    action: 0,
    proposal: 0,
    open_question: 0,
    statement: 0,
    aside: 0,
    total: 0,
  };
  for (const sec of minutes.sections) {
    for (const item of sec?.items || []) {
      const mod = item?.modality;
      if (mod && Object.prototype.hasOwnProperty.call(counts, mod)) {
        counts[mod] += 1;
      }
      counts.total += 1;
    }
  }
  return counts;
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
  minutes = null,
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
  const modalityCounts = countMinutesModalities(minutes);
  const zeroDecisionsInMinutes = modalityCounts !== null && modalityCounts.decision === 0;
  const chatterMode = minutes?.chatterMode || 'aside';

  const lines = [
    'You synthesize strictly grounded, high-signal Markdown meeting summaries for embedding inside an Obsidian meeting note.',
    '',
    'Output Format Rules (CRITICAL):',
    '- Output RAW Markdown ONLY. Start directly with `### Summary` (NO YAML frontmatter, NO `#` or `##` headings, NO introductory preamble like "Here is the summary:", and NO surrounding ```markdown code fences).',
    '- Required / allowed top-level headings (use `###` ONLY, with `####` inside Key Topics):',
    '  1. `### Summary` — concise synthesis of purpose, outcomes, and key takeaways.',
    ...(zeroDecisionsInMinutes
      ? ['  2. `### Decisions` — OMIT this heading (0 confirmed decisions in structured minutes).']
      : [
          '  2. `### Decisions` — optional; include ONLY items marked `decision` in the structured minutes (never promote `statement` or `proposal` items into `### Decisions`).',
        ]),
    '  3. `### Action Items` — use consistent `- [ ] **Owner**: Task [^u###]` checkbox formatting (include due date if stated); if `owner=unassigned`, render `- [ ] **Unassigned**: ...` or unowned `- [ ] ...` ONLY if truly actionable.',
    '  4. `### Key Topics` — organize substantive themes under `#### Topic Name` subheadings (merge near-duplicate chunk topic headings into cohesive subsections).',
    ...(effectiveHasLinks
      ? ['  5. `### Related Context` — weave verified external/vault context links and rationales.']
      : ['  5. `### Related Context` — optional; include only if verified links are provided.']),
    '- NEVER create `### <file path>` headings; list external/vault links only inside `### Related Context`.',
    '',
    'Grounding & Citation Rules:',
    '- Cite utterances strictly using short tags like `[^u001]` or `[^u001, ^u005]` — NEVER emit full `[[Meetings/...]]` wikilinks or timestamps yourself (only cite `u###` IDs that actually appear in the provided inputs; NEVER invent utterance IDs, speakers, owners, or decisions). Cite the 1–3 most representative `[^u###]` turns per claim rather than spamming dozens of citations on one sentence.',
    '- Every bullet under `#### Key Topics` MUST include at least one `[^u###]` citation from its source minute item (copy `refs=u###` as `[^u###]`).',
    '- `### Decisions` rule: Include ONLY items marked `decision` in `## Structured Minutes`. NEVER promote a `statement`, `proposal`, or `open_question` (such as a withdrawn or deferred schedule/design proposal) into `### Decisions` — keep those inside `### Key Topics`.',
    '- `### Action Items` rule: Cross-check later minutes items before emitting any `- [ ]` task: if a planned task from earlier in the meeting is reported as already completed during the call (e.g., "I booked it", "I found it", "already done"), do NOT emit it as an open `- [ ]` action item.',
    '- Action Item ownership & commitment rules: NEVER invent or promote `speaker=` into a bold Action Item owner when `owner=unassigned`. Do NOT emit `suggested` items or third-party/non-attendee `owner=unassigned` items without commitment as firm `- [ ]` checkboxes — place them under `### Key Topics` as proposals/suggestions, and keep deferred/tentative (`non-MVP` / `post-MVP` / `suggested`) items out of committed `- [ ]` tasks. NEVER emit an action item that contradicts a `decision` on the same utterance. Merge/deduplicate umbrella or duplicate action items.',
    '- Use canonical glossary terminology and confusion-pair corrections ONLY when sentence grammar and domain context genuinely fit (never force an unrelated hardware/radar expansion onto a mismatched acronym or person\'s name, e.g. software/API "servers" vs hardware panels, or readiness reviews vs radar). NEVER invent or guess parenthetical acronym expansions not defined in the transcript or `glossary.v1` — keep bare acronyms unexpanded rather than fabricating expansions, and do NOT invent expansions that contradict `glossary.v1`.',
    '- Unclear ASR phrasing: Never copy raw nonsensical ASR garbles flagged as unclear verbatim as literal facts (unless resolved by `glossary.v1` or `links.v1` `resolves_reference`); hedge them explicitly or generalize from surrounding context.',
    '- Maintain epistemic accuracy: distinguish firm decisions from open proposals or tentative suggestions, and preserve conditional polarity (`error` vs `allow`), temporal before/after ordering, adjective vs. verb phrasing (e.g. `"slow X"` != `"slow down X"`), and negations accurately without flipping.',
    ...(zeroDecisionsInMinutes
      ? [
          '- There are NO confirmed decisions in the structured minutes—do NOT emit a `### Decisions` heading; summarize proposals/directions inside `### Key Topics`.',
        ]
      : []),
    ...(chatterMode === 'aside' || chatterMode === 'omit'
      ? [
          '- Banter suppression: NEVER elevate casual opening banter, physical office chatter, mic checks, jokes, or `aside` items into `### Summary`, `### Decisions`, `### Action Items`, or `#### Key Topics` (NEVER emit `aside` items in `### Action Items` or `### Decisions`).',
        ]
      : [
          '- Banter suppression: NEVER elevate casual opening banter, physical office chatter, mic checks, jokes, or `aside` items into `### Summary`, `### Decisions`, `### Action Items`, or `#### Key Topics` (NEVER emit `aside` items in `### Action Items` or `### Decisions`).',
        ]),
    `- ${PRESET_GUIDANCE[normalizedPreset]}`,
    `- ${lengthBudget?.guidance || 'Scale summary depth proportionally to meeting substance.'}`,
  ];

  if (noteEmphasis?.hasContent) {
    lines.push(
      '',
      'User Notes Emphasis Weighting:',
      '- Use `## Notes` ONLY to weight emphasis and organization. NEVER attribute names, options, or details appearing ONLY in `## Notes` to a transcript speaker or utterance citation; if a note-only point is included, label it `(from user notes)` with no utterance citation.',
      '- Give extra focus, depth, and visibility to topics, questions, bullets, headings, and especially **bolded** terms from those notes, while keeping every factual claim grounded in the meeting inputs.',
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
      '- Include `### Related Context` summarizing verified links (and any `possibleRelated` hints clearly labeled as possible) using clean `[[ID]]` or `[ID](https://...)` links — NEVER echo raw `[resolves_reference]`, `[background_spec]`, `[possible_related]`, `| rationale:`, or `| evidence:` prompt labels.',
      '- `possibleRelated` items have no transcript utterances — NEVER invent `[^u###]` citations on `possibleRelated` bullets.',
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

const APPLE_MINUTE_TEXT_CAP = 180;
const PRIORITY_MINUTE_MODALITIES = new Set(['decision', 'action', 'open_question']);

function capMinuteItemText(text, maxChars) {
  const clean = typeof text === 'string' ? text.trim() : '';
  if (!Number.isFinite(maxChars) || clean.length <= maxChars) return clean;
  if (maxChars <= 1) return clean.slice(0, Math.max(0, maxChars));
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function formatMinuteItemLine(item, { includeContext = true, maxTextChars = Infinity } = {}) {
  const ownerPart = item.owner
    ? `owner=${item.owner}`
    : item.modality === 'action'
      ? 'owner=unassigned'
      : null;
  const meta = [
    item.modality,
    item.speaker ? `speaker=${item.speaker}` : null,
    ownerPart,
    item.dueText ? `due=${item.dueText}` : null,
    item.explicitCommitment === false ? 'suggested' : null,
    Array.isArray(item.utteranceIds) && item.utteranceIds.length > 0
      ? `refs=${item.utteranceIds.join(',')}`
      : null,
  ]
    .filter(Boolean)
    .join(' | ');
  const text = capMinuteItemText(item.text, maxTextChars);
  const ctx = includeContext && item.context ? ` (Context: ${item.context})` : '';
  return `- [${meta}] ${text}${ctx}`;
}

function buildBalancedSectionOrder(count) {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const order = [];
  const added = new Set();
  const push = (idx) => {
    if (!added.has(idx)) {
      added.add(idx);
      order.push(idx);
    }
  };
  push(0);
  push(count - 1);
  const queue = [[0, count - 1]];
  while (queue.length > 0 && order.length < count) {
    const [lo, hi] = queue.shift();
    if (hi - lo <= 1) continue;
    const mid = Math.floor((lo + hi) / 2);
    push(mid);
    queue.push([lo, mid], [mid, hi]);
  }
  for (let i = 0; i < count; i += 1) {
    push(i);
  }
  return order;
}

function renderMinutesSectionsLines(sections, { omitAsides = false, includeContext = true, maxTextChars = Infinity } = {}) {
  const out = ['## Structured Minutes (Stage 1 Grounded Items)'];
  for (const sec of sections || []) {
    const items = (sec?.items || []).filter((item) => !omitAsides || item?.modality !== 'aside');
    if (items.length === 0) continue;
    out.push(`### ${sec.heading}`);
    for (const item of items) {
      out.push(formatMinuteItemLine(item, { includeContext, maxTextChars }));
    }
  }
  return out;
}

function buildBalancedAppleMinutesLines(sections, budgetChars, { omitAsides = true } = {}) {
  if (!omitAsides) {
    const fullLines = renderMinutesSectionsLines(sections, {
      omitAsides: false,
      includeContext: true,
      maxTextChars: Infinity,
    });
    if (fullLines.join('\n').length <= budgetChars) {
      return fullLines;
    }
  }

  // (a) Omit aside items first (or always when omitAsides is true)
  const noAsideLines = renderMinutesSectionsLines(sections, {
    omitAsides: true,
    includeContext: true,
    maxTextChars: Infinity,
  });
  if (noAsideLines.join('\n').length <= budgetChars) {
    return noAsideLines;
  }

  // (b) Omit context and cap individual item text to 180 chars
  const compactLines = renderMinutesSectionsLines(sections, {
    omitAsides: true,
    includeContext: false,
    maxTextChars: APPLE_MINUTE_TEXT_CAP,
  });
  if (compactLines.join('\n').length <= budgetChars) {
    return compactLines;
  }

  // (c) Budget items evenly across ALL non-aside sections from start to end of the meeting,
  //     prioritizing decision/action/open_question first, then balanced proposal/statement sampling.
  const activeSections = [];
  for (const sec of sections || []) {
    const nonAside = (sec?.items || []).filter((item) => item?.modality !== 'aside');
    if (nonAside.length > 0) {
      activeSections.push({ heading: sec.heading, items: nonAside });
    }
  }
  if (activeSections.length === 0) {
    return noAsideLines;
  }

  const headerLine = '## Structured Minutes (Stage 1 Grounded Items)';
  const sectionOrder = buildBalancedSectionOrder(activeSections.length);
  const perSection = activeSections.map((sec) => {
    const priority = [];
    const secondary = [];
    sec.items.forEach((item, origIdx) => {
      const entry = {
        origIdx,
        line: formatMinuteItemLine(item, {
          includeContext: false,
          maxTextChars: APPLE_MINUTE_TEXT_CAP,
        }),
      };
      if (PRIORITY_MINUTE_MODALITIES.has(item?.modality)) {
        priority.push(entry);
      } else {
        secondary.push(entry);
      }
    });
    return {
      headingLine: `### ${sec.heading}`,
      priority,
      secondary,
      priorityPtr: 0,
      secondaryPtr: 0,
      selected: [],
    };
  });

  let usedChars = headerLine.length;
  let totalSelected = 0;

  const trySelect = (sIdx, entry) => {
    const bucket = perSection[sIdx];
    const headingCost = bucket.selected.length === 0 ? bucket.headingLine.length + 1 : 0;
    const cost = headingCost + entry.line.length + 1;
    if (totalSelected > 0 && usedChars + cost > budgetChars) {
      return false;
    }
    bucket.selected.push(entry);
    usedChars += cost;
    totalSelected += 1;
    return true;
  };

  // Pass 1: Round-robin priority modalities (decision, action, open_question) across all sections
  while (true) {
    let madeProgress = false;
    for (const sIdx of sectionOrder) {
      const bucket = perSection[sIdx];
      if (bucket.priorityPtr < bucket.priority.length) {
        if (trySelect(sIdx, bucket.priority[bucket.priorityPtr])) {
          bucket.priorityPtr += 1;
          madeProgress = true;
        }
      }
    }
    if (!madeProgress) break;
  }

  // Pass 2a: Ensure uncovered sections get at least 1 secondary (proposal/statement) item
  for (const sIdx of sectionOrder) {
    const bucket = perSection[sIdx];
    if (bucket.selected.length === 0 && bucket.secondaryPtr < bucket.secondary.length) {
      if (trySelect(sIdx, bucket.secondary[bucket.secondaryPtr])) {
        bucket.secondaryPtr += 1;
      }
    }
  }

  // Pass 2b: Round-robin remaining proposal/statement items across all sections
  while (true) {
    let madeProgress = false;
    for (const sIdx of sectionOrder) {
      const bucket = perSection[sIdx];
      if (bucket.secondaryPtr < bucket.secondary.length) {
        if (trySelect(sIdx, bucket.secondary[bucket.secondaryPtr])) {
          bucket.secondaryPtr += 1;
          madeProgress = true;
        }
      }
    }
    if (!madeProgress) break;
  }

  const out = [headerLine];
  for (const bucket of perSection) {
    if (bucket.selected.length === 0) continue;
    bucket.selected.sort((a, b) => a.origIdx - b.origIdx);
    out.push(bucket.headingLine);
    for (const entry of bucket.selected) {
      out.push(entry.line);
    }
  }
  return out;
}

export function buildSummarizeUserPrompt({
  transcript = null,
  minutes = null,
  calendar = null,
  glossary = null,
  confusionPairs = [],
  links = null,
  noteEmphasis = null,
  chatter = '',
  modelSpec = 'local:default',
  systemPromptLength = 0,
  contextSize,
} = {}) {
  const isApple = typeof modelSpec === 'string' && modelSpec.toLowerCase().startsWith('apple:');
  const maxApplePromptChars = isApple ? resolveAppleMaxPromptChars(contextSize) : Infinity;
  const effectiveChatter = chatter || minutes?.chatterMode || 'aside';
  const omitAsides = effectiveChatter !== 'keep';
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

  const safeHintLines = formatSafeGlossaryHintLines(glossary, confusionPairs, {
    maxGlossaryLines: 30,
    maxPairLines: 30,
  });
  const verifiedLinks = Array.isArray(links?.verified) ? links.verified : [];
  const possibleLinks = Array.isArray(links?.possibleRelated) ? links.possibleRelated : [];
  const resolvesRefLinks = verifiedLinks.filter((l) => l?.relation === 'resolves_reference');
  const unclearTermCues = Array.isArray(links?.cues)
    ? links.cues.filter((c) => c?.kind === 'unclear_term')
    : [];
  if (
    safeHintLines.length > 0 ||
    resolvesRefLinks.length > 0 ||
    unclearTermCues.length > 0
  ) {
    lines.push(
      '',
      "## Candidate Glossary Hints (Use ONLY when contextually confirmed — NEVER replace ordinary English words or numbers like '10', 'tools', 'ports', 'spaces', 'latching')",
    );
    lines.push(
      '- Keep compound product and proper names intact (do NOT expand a glossary abbreviation when it only appears as a substring inside a compound word, e.g., never turn a compound name ending in `star` into `... Standard Terminal Arrival Route`), only apply glossary expansions when sentence grammar and domain context genuinely fit (never force an unrelated hardware/radar expansion onto a mismatched acronym or person\'s name, e.g. software/API "servers" vs hardware panels, or readiness reviews vs radar), NEVER invent parenthetical acronym expansions not defined in the transcript or `glossary.v1`, and apply any `links.v1` `resolves_reference` / `unclear_term` ASR clarifications.',
    );

    for (const hintLine of safeHintLines) {
      lines.push(hintLine);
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
    lines.push(
      '- Note-only points: NEVER attribute to transcript speakers or utterance citations; label `(from user notes)` with no utterance citation.',
    );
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

  const suffixLines = [];

  if (verifiedLinks.length > 0 || possibleLinks.length > 0) {
    suffixLines.push('', '## Cross-Corpus Links (links.v1)');
    for (const link of verifiedLinks) {
      const targetUrl = link.target?.url ? ` (${link.target.url})` : '';
      const refs = Array.isArray(link.utteranceIds) && link.utteranceIds.length > 0
        ? ` refs=${link.utteranceIds.join(',')}`
        : '';
      suffixLines.push(
        `- [${link.relation}] ${link.target.source}:${link.target.id} — "${link.target.title}"${targetUrl}${refs} | rationale: ${link.rationale} | evidence: "${link.evidenceQuote}"`,
      );
    }
    for (const rel of possibleLinks) {
      const targetUrl = rel.target?.url ? ` (${rel.target.url})` : '';
      suffixLines.push(
        `- [possible_related] ${rel.target.source}:${rel.target.id} — "${rel.target.title}"${targetUrl} | rationale: ${rel.rationale}`,
      );
    }
  }

  const effectiveSysLen =
    typeof systemPromptLength === 'number' && systemPromptLength > 0
      ? systemPromptLength
      : isApple
        ? 2200
        : 0;
  const maxUserChars = isApple ? Math.max(1200, maxApplePromptChars - effectiveSysLen) : Infinity;

  if (minutes && Array.isArray(minutes.sections) && minutes.sections.length > 0) {
    if (isApple) {
      const prefixChars = lines.join('\n').length;
      const suffixChars = suffixLines.join('\n').length;
      const minutesBudgetChars = Math.max(400, maxUserChars - prefixChars - suffixChars - 4);
      const balancedMinutesLines = buildBalancedAppleMinutesLines(
        minutes.sections,
        minutesBudgetChars,
        { omitAsides },
      );
      lines.push('', ...balancedMinutesLines);
    } else {
      lines.push('', ...renderMinutesSectionsLines(minutes.sections, { omitAsides }));
    }
  }

  if (suffixLines.length > 0) {
    lines.push(...suffixLines);
  }

  const utterances = Array.isArray(transcript?.utterances) ? transcript.utterances : [];
  if (utterances.length > 0 && !(isApple && hasVerifiedMinutes)) {
    const currentLen = lines.join('\n').length;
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
  if (isApple && !hasVerifiedMinutes) {
    if (out.length > maxUserChars) {
      out = truncateForBudget(out, maxUserChars);
    }
  } else if (isApple && out.length > maxUserChars) {
    // Only reached if suffixLines/prefixLines alone exceeded maxUserChars; trim trailing suffix rather than head-truncating balanced minutes.
    out = truncateForBudget(out, maxUserChars);
  }
  return out;
}
