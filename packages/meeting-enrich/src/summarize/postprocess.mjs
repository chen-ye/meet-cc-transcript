import path from 'node:path';
import { formatUtteranceCitation } from '../input.mjs';
import { sanitizeSafeHttpUrl } from '../link/gate.mjs';
import { hasMinutesLinkInNote } from './notes.mjs';

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip surrounding code fences, LLM preamble before the first heading,
 * and normalize accidental `#` / `##` top-level headings to `###`.
 */
export function stripPreambleAndFences(rawMarkdown) {
  if (typeof rawMarkdown !== 'string') return '';
  let text = rawMarkdown.replace(/\r\n/g, '\n').trim();
  if (!text) return '';

  // Unwrap whole-response markdown fence if present
  const wrappedFence = /^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```\s*$/i.exec(text);
  if (wrappedFence) {
    text = wrappedFence[1].trim();
  }

  // Strip any leading preamble lines before the first heading of any level
  const firstHeadingMatch = /^(#{1,6})\s+/m.exec(text);
  if (firstHeadingMatch) {
    const firstLevel = firstHeadingMatch[1].length;
    text = text.slice(firstHeadingMatch.index).trim();
    if (firstLevel === 1 || firstLevel === 2) {
      const shift = 3 - firstLevel;
      let inFence = false;
      text = text
        .split('\n')
        .map((line) => {
          if (/^\s*```/.test(line)) {
            inFence = !inFence;
            return line;
          }
          if (inFence) return line;
          const hm = /^(#{1,6})(\s+.*)$/.exec(line);
          if (!hm) return line;
          const nextLevel = Math.min(6, hm[1].length + shift);
          return `${'#'.repeat(nextLevel)}${hm[2]}`;
        })
        .join('\n');
    }
  } else {
    text = `### Summary\n\n${text}`;
  }

  // Remove any trailing lone closing code fence
  text = text.replace(/\n```\s*$/g, '').trim();

  return text;
}

function isShortAllCapsAcronym(str) {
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
  if (!trimmed || /\s/.test(trimmed)) return false;
  return /^[A-Za-z][a-z'’-]*$/.test(trimmed);
}

function resolveGlossaryMatchTarget(m) {
  const canonical = m.canonical.trim();
  const abbr = typeof m.abbreviation === 'string' ? m.abbreviation.trim() : '';
  if (!abbr || abbr === canonical) return canonical;
  if (m.matchSource === 'initialism') return abbr;
  if (m.matchSource === 'phonetic') {
    const heard = m.matchedSpan.trim();
    const isMultiWordCanonical = /\s/.test(canonical);
    const isConciseAbbr = !/\s/.test(abbr);
    if (isMultiWordCanonical && isConciseAbbr && heard.length <= Math.max(abbr.length * 3, 14)) {
      return abbr;
    }
  }
  return canonical;
}

/**
 * Normalize terminology in generated summary markdown using confusion pairs and
 * glossary matches, without mutating markdown links, wikilinks, code spans, or URLs.
 */
export function normalizeSummaryTerminology(markdown, { glossary = null, confusionPairs = [] } = {}) {
  if (typeof markdown !== 'string' || !markdown) return '';

  const rules = [];
  const seenHeard = new Set();

  const addRule = (heard, target) => {
    if (!heard || !target || heard === target) return;
    const caseOnlyDiff = heard.toLowerCase() === target.toLowerCase();
    const caseSensitive = isShortAllCapsAcronym(heard) || caseOnlyDiff;
    const key = `${caseSensitive ? 'cs' : 'ci'}:${caseSensitive ? heard : heard.toLowerCase()}`;
    if (seenHeard.has(key)) return;
    seenHeard.add(key);
    rules.push({ heard, canonical: target, caseSensitive });
  };

  for (const pair of confusionPairs || []) {
    if (!pair || typeof pair.heard !== 'string' || typeof pair.canonical !== 'string') continue;
    const heard = pair.heard.trim();
    const canonical = pair.canonical.trim();
    addRule(heard, canonical);
  }

  for (const m of glossary?.matches || []) {
    if (!m || typeof m.matchedSpan !== 'string' || typeof m.canonical !== 'string') continue;
    if (
      m.matchSource !== 'confusion-pair' &&
      m.matchSource !== 'phonetic' &&
      m.matchSource !== 'initialism'
    ) {
      continue;
    }
    const heard = m.matchedSpan.trim();
    const rawCanonical = m.canonical.trim();
    if (heard.length < 2 || !rawCanonical) continue;

    if (m.matchSource !== 'confusion-pair') {
      const abbr = typeof m.abbreviation === 'string' ? m.abbreviation.trim() : '';
      const hasShortAcronym =
        isShortAllCapsAcronym(abbr) || isShortAllCapsAcronym(rawCanonical);
      const compactHeard = heard.replace(/[.-]+/g, '');
      if (
        isNonUppercaseSingleWord(heard) &&
        compactHeard.length <= 4 &&
        (hasShortAcronym || /\s/.test(rawCanonical))
      ) {
        continue;
      }
      if (heard.toLowerCase() === rawCanonical.toLowerCase()) {
        continue;
      }
    }

    const target = m.matchSource === 'confusion-pair' ? rawCanonical : resolveGlossaryMatchTarget(m);
    if (m.matchSource !== 'confusion-pair' && heard.toLowerCase() === target.toLowerCase()) {
      continue;
    }
    addRule(heard, target);
  }

  if (rules.length === 0) return markdown;

  // Prefer longer phrases first
  rules.sort((a, b) => b.heard.length - a.heard.length);

  const compiled = rules.map((r) => ({
    ...r,
    re: new RegExp(
      `(?<![A-Za-z0-9])${escapeRegExp(r.heard)}(?![A-Za-z0-9])`,
      r.caseSensitive ? 'g' : 'gi',
    ),
  }));

  // Protect code blocks, inline code, wikilinks, markdown links, and URLs
  const protectedRe =
    /(```[\s\S]*?```|`[^`\n]+`|\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)|https?:\/\/[^\s)>\]]+)/g;

  const segments = markdown.split(protectedRe);
  for (let i = 0; i < segments.length; i += 1) {
    if (i % 2 === 1) continue; // Protected token
    let seg = segments[i];
    for (const rule of compiled) {
      seg = seg.replace(rule.re, rule.canonical);
    }
    segments[i] = seg;
  }

  return segments.join('');
}

function buildValidUtteranceMap({ transcript = null, minutes = null } = {}) {
  const map = new Map();
  if (transcript && Array.isArray(transcript.utterances)) {
    for (const u of transcript.utterances) {
      if (u?.utteranceId) {
        map.set(u.utteranceId, u);
      }
    }
    return map;
  }

  if (minutes) {
    for (const sec of minutes.sections || []) {
      for (const item of sec.items || []) {
        for (const id of item.utteranceIds || []) {
          if (typeof id === 'string' && id && !map.has(id)) {
            map.set(id, { utteranceId: id, timestamp: '00:00:00' });
          }
        }
      }
    }
    for (const span of minutes.unclearSpans || []) {
      if (span?.utteranceId && !map.has(span.utteranceId)) {
        map.set(span.utteranceId, { utteranceId: span.utteranceId, timestamp: '00:00:00' });
      }
    }
  }

  return map;
}

function cleanupOrphanedCitationPunctuation(text) {
  return text
    .replace(/\(\s*[,;]+\s*/g, '(')
    .replace(/\s*[,;]+\s*\)/g, ')')
    .replace(/,\s*,+/g, ',')
    .replace(/\(\s*\)/g, '')
    .replace(/[ \t]{2,}(?=[^\n])/g, (match, offset, full) => {
      // Preserve leading indentation at line start
      const lineStart = full.lastIndexOf('\n', offset - 1) + 1;
      const before = full.slice(lineStart, offset);
      if (before === '') return match;
      return ' ';
    })
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .replace(/[ \t]+$/gm, '');
}

export function normalizeDuplicateCheckboxes(markdown) {
  if (typeof markdown !== 'string' || !markdown) return '';
  return markdown.replace(/^[ \t]*(?:-[ \t]+\[[ \t]?\][ \t]*)+/gm, '- [ ] ');
}

export function stripHallucinatedLinkArtifacts(markdown, links = null) {
  if (typeof markdown !== 'string' || !markdown) return '';
  const verified = Array.isArray(links?.verified) ? links.verified : [];
  const possibleRelated = Array.isArray(links?.possibleRelated) ? links.possibleRelated : [];

  const hasContradicts = verified.some((l) => l?.relation === 'contradicts_prior');
  const hasSupersedes = verified.some((l) => l?.relation === 'supersedes_prior');
  const hasProj10 = [...verified, ...possibleRelated].some(
    (l) => typeof l?.target?.id === 'string' && l.target.id.trim().toUpperCase() === 'PROJ-10',
  );

  const lines = markdown.split('\n');
  const kept = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    // Strip unbacked Contradicts / Supersedes Prior Decision callout blocks (including continuation `>` lines)
    if (
      (!hasContradicts &&
        /^\s*>\s*\[![^\]]+\]\s*Contradicts Prior Decision\b/i.test(line)) ||
      (!hasSupersedes &&
        /^\s*>\s*\[![^\]]+\]\s*Supersedes Prior Decision\b/i.test(line))
    ) {
      while (i + 1 < lines.length && /^\s*>/.test(lines[i + 1])) {
        i += 1;
      }
      continue;
    }

    // Strip unbacked Contradicts / Supersedes Prior Decision bullets
    if (
      (!hasContradicts &&
        /^\s*[-*+]\s+.*(?:\bContradicts Prior Decision\b|\*\*?contradicts_prior\*\*?)/i.test(line)) ||
      (!hasSupersedes &&
        /^\s*[-*+]\s+.*(?:\bSupersedes Prior Decision\b|\*\*?supersedes_prior\*\*?)/i.test(line))
    ) {
      continue;
    }

    // Strip leaked PROJ-10 / [PROJ-10](url) when PROJ-10 is absent from links.v1
    if (!hasProj10 && /\bPROJ-10\b/i.test(line)) {
      if (/^\s*-\s+\[\s?\]\s+/.test(line)) {
        const cleanedTask = line
          .replace(/\s*\*\((?:duplicate of|blocks)\s+\[?PROJ-10\]?(?:\([^)]*\))?\)\*/gi, '')
          .replace(/\s*\(\s*(?:duplicate of|blocks)?\s*\[?PROJ-10\]?(?:\([^)]*\))?\s*\)/gi, '')
          .replace(/\s*\[PROJ-10\]\([^)]*\)/gi, '')
          .replace(/\s*\bPROJ-10\b\s*[:\-—]?/gi, ' ')
          .replace(/[ \t]{2,}/g, ' ')
          .trimEnd();
        const taskBody = cleanedTask.replace(/^\s*-\s+\[\s?\]\s*/, '').trim();
        if (taskBody) {
          kept.push(cleanedTask);
        }
        continue;
      }
      continue;
    }

    kept.push(line);
  }

  let out = kept.join('\n');
  out = out.replace(/(?:^|\n+)###\s+Related Context[ \t]*\n+(?=###\s+)/g, (m) =>
    m.startsWith('\n') ? '\n\n' : '',
  );
  out = out.replace(/(?:^|\n+)###\s+Related Context[ \t]*\n*$/g, '');
  out = out.replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

/**
 * Validate every `^u###` citation in the summary against canonical utterances,
 * repairing malformed/nested/multi-ID LLM citations, deduplicating repeated IDs
 * within a group, dropping hallucinated IDs, and normalizing to the requested style.
 */
export function validateAndFormatCitations(
  markdown,
  {
    transcript = null,
    minutes = null,
    citationStyle = 'auto',
    obsidianRoot = '',
    artifactsDir = '',
    transcriptPath = '',
    relTranscriptTarget = '',
    sessionId = '',
  } = {},
) {
  if (typeof markdown !== 'string' || !markdown) {
    return { markdown: '', validCitations: [], droppedCitations: [] };
  }

  const utteranceById = buildValidUtteranceMap({ transcript, minutes });
  const validCitations = [];
  const droppedCitations = [];

  const citationOpts = {
    citationStyle,
    sessionId: sessionId || transcript?.sessionId || minutes?.sessionId || '',
    obsidianRoot,
    artifactsDir,
    transcriptPath,
    relTranscriptTarget,
  };

  const formatValid = (id) => {
    const utt = utteranceById.get(id);
    validCitations.push(id);
    return formatUtteranceCitation(utt || id, citationOpts);
  };

  const formatIdGroup = (ids) => {
    const formatted = [];
    const seenInGroup = new Set();
    for (const uid of ids) {
      if (!uid || seenInGroup.has(uid)) continue;
      seenInGroup.add(uid);
      if (!utteranceById.has(uid)) {
        droppedCitations.push(uid);
        continue;
      }
      formatted.push(formatValid(uid));
    }
    return formatted.join(', ');
  };

  const extractCitationIdsFromSpec = (specText) => {
    if (typeof specText !== 'string' || !specText.trim()) return null;
    const withoutAliases = specText.replace(/\|[^\]\n,]*/g, '');
    const tokens = withoutAliases
      .split(/[\s,;]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0) return null;

    const ids = [];
    for (const tok of tokens) {
      if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(tok)) continue;
      const m = /^(\^*u)+(\d+)$/.exec(tok);
      if (!m) return null;
      const digits = m[2];
      const hasCaret = tok.includes('^');
      const uid = `u${digits}`;
      if (!hasCaret && digits.length < 2 && !utteranceById.has(uid)) {
        return null;
      }
      ids.push(uid);
    }
    return ids.length > 0 ? ids : null;
  };

  let out = markdown;

  // 1. Unwrap nested wikilink citations like [[path#[[path#^u270|13:13:37]]]] -> [[path# ^u270 ]]
  for (let pass = 0; pass < 5; pass += 1) {
    let changed = false;
    out = out.replace(
      /\[\[([^\]\n#]+)#((?:[^[\]\n]|\[\[[^\]\n]+\]\])+)\]*/g,
      (full, outerTarget, body) => {
        if (!body.includes('[[')) return full;
        const unwrapped = body.replace(
          /\[\[(?:[^\]\n#]+#)?([^\]\n|]+)(?:\|[^\]\n]*)?\]\]/g,
          ' $1 ',
        );
        const ids = extractCitationIdsFromSpec(unwrapped);
        if (!ids) return full;
        changed = true;
        return `[[${outerTarget}#${ids.map((id) => `^${id}`).join(', ')}]]`;
      },
    );
    if (!changed) break;
  }

  // 2. Obsidian wikilink citations (single or multi-ID, including ^^u005 / ^u^u009):
  //    [[...#^u042|14:50]], [[...#^u005, ^u009]], [[...#^^u005, ^u^u009]]
  out = out.replace(/\[\[([^\]\n#]+)#([^\]\n]+)\]\]/g, (full, _target, spec) => {
    const ids = extractCitationIdsFromSpec(spec);
    if (!ids) return full;
    return formatIdGroup(ids);
  });

  // 3. Standalone/bracket citations (not preceded by `!` or `[` and not markdown links `](url)`):
  //    [14:50 ^u042], [^u042], [^u005, ^u009], [u005, u009]
  out = out.replace(/(?<![![])\[([^\]\n]+)\](?!\()/g, (full, inner) => {
    const ids = extractCitationIdsFromSpec(inner);
    if (!ids) return full;
    return formatIdGroup(ids);
  });

  // 4. Bare ^u### citations outside [[...]], [...](...), and [...] (e.g. "(^u001, ^u999)" or " ^u001")
  const protectedSplit = out.split(/(\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)|(?<![![])\[[^\]\n]+\])/g);
  for (let i = 0; i < protectedSplit.length; i += 1) {
    if (i % 2 === 1) continue;
    protectedSplit[i] = protectedSplit[i].replace(
      /(?:\^+u)+\d+(?:\s*[,;]\s*(?:\^+u)+\d+)*/g,
      (group) => {
        const ids = extractCitationIdsFromSpec(group);
        if (!ids) return group;
        return formatIdGroup(ids);
      },
    );
  }
  out = protectedSplit.join('');

  // 4b. Bare `citation: u059` / `u059` references outside code spans, wikilinks, markdown links,
  //     brackets, and URLs, converting bare IDs only when present in `utteranceById` (and dropping
  //     invalid IDs explicitly prefixed with `citation:` / `citations:`).
  const protectedBareSplit = out.split(
    /(```[\s\S]*?```|`[^`\n]+`|\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)|(?<![![])\[[^\]\n]+\]|https?:\/\/[^\s)>\]]+)/g,
  );
  for (let i = 0; i < protectedBareSplit.length; i += 1) {
    if (i % 2 === 1) continue;
    protectedBareSplit[i] = protectedBareSplit[i].replace(
      /(?:\b[Cc][Ii][Tt][Aa][Tt][Ii][Oo][Nn][Ss]?:\s*(u\d{3,4}(?:\s*[,;]\s*u\d{3,4})*)|\b(u\d{3,4}))\b/g,
      (full, prefixedList, bareId) => {
        if (prefixedList) {
          const ids = prefixedList
            .split(/[\s,;]+/)
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean);
          return formatIdGroup(ids);
        }
        const uid = bareId.toLowerCase();
        if (!utteranceById.has(uid)) return full;
        return formatValid(uid);
      },
    );
  }
  out = protectedBareSplit.join('');

  // 5. Deduplicate immediately adjacent identical formatted citations (e.g. "[^u001], [^u001]")
  out = out.replace(/(\[\[[^\]\n]+\]\])(?:\s*[,;]\s*\1)+/g, '$1');
  out = out.replace(/(\[\d{1,2}:\d{2}(?::\d{2})?\s+\^u\d+\])(?:\s*[,;]\s*\1)+/g, '$1');

  out = cleanupOrphanedCitationPunctuation(out);

  return {
    markdown: out,
    validCitations: [...new Set(validCitations)],
    droppedCitations: [...new Set(droppedCitations)],
  };
}

function stripMdExtension(targetPath) {
  const normalized = String(targetPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  return normalized.replace(/\.md$/i, '');
}

function isVaultMarkdownTarget(target) {
  const id = typeof target?.id === 'string' ? target.id.trim() : '';
  if (!id) return false;
  if (/\.md$/i.test(id)) return true;
  if (/^Meetings\//i.test(id)) return true;
  if (target?.source === 'vault' && id.includes('/')) return true;
  return false;
}

function formatLinkTargetDisplay(target) {
  if (!target) return '';
  const safeUrl = sanitizeSafeHttpUrl(target.url);
  if (safeUrl) {
    return `[${target.id}](${safeUrl})`;
  }
  if (isVaultMarkdownTarget(target)) {
    const wikilinkTarget = stripMdExtension(target.id);
    const rawAlias = (typeof target.title === 'string' && target.title.trim()) || target.id;
    const alias = rawAlias.replace(/[[\]|\r\n]+/g, ' ').trim() || wikilinkTarget;
    return `[[${wikilinkTarget}|${alias}]]`;
  }
  return target.id;
}

function formatLinkTargetWithTitle(target) {
  const ref = formatLinkTargetDisplay(target);
  if (!ref) return '';
  if (ref.startsWith('[[') && ref.includes('|')) {
    return ref;
  }
  const titlePart = target?.title && target.title !== target.id ? ` — ${target.title}` : '';
  return `${ref}${titlePart}`;
}

function targetMatchesText(text, target) {
  if (!text || !target?.id) return false;
  if (text.includes(target.id)) return true;
  if (isVaultMarkdownTarget(target)) {
    const stripped = stripMdExtension(target.id);
    if (stripped && text.includes(stripped)) return true;
  }
  return false;
}

function extractCitationIdsFromLine(line) {
  const ids = new Set();
  const re = /\^(u\d+)\b/g;
  let m;
  while ((m = re.exec(line)) !== null) {
    ids.add(m[1]);
  }
  return ids;
}

/**
 * Deterministic safety net ensuring `links.v1` high-signal relations
 * (`contradicts_prior`, `supersedes_prior`, `duplicate_issue`, `blocks`, and
 * `### Related Context`) are surfaced even if an LLM omits them.
 */
export function weaveLinksSafetyNet(markdown, links = null) {
  if (!links || typeof markdown !== 'string') return markdown;
  const verified = Array.isArray(links.verified) ? links.verified : [];
  const possibleRelated = Array.isArray(links.possibleRelated) ? links.possibleRelated : [];
  if (verified.length === 0 && possibleRelated.length === 0) return markdown;

  let out = markdown;

  // 1. Ensure contradicts_prior / supersedes_prior callouts appear
  const conflictCallouts = [];
  for (const link of verified) {
    if (link.relation !== 'contradicts_prior' && link.relation !== 'supersedes_prior') continue;
    const title = link.target?.title || '';
    const alreadyPresent =
      targetMatchesText(out, link.target) ||
      (title && out.toLowerCase().includes(title.toLowerCase()));
    if (alreadyPresent) continue;

    const kindLabel =
      link.relation === 'contradicts_prior' ? 'Contradicts Prior Decision' : 'Supersedes Prior Decision';
    const calloutType = link.relation === 'contradicts_prior' ? 'warning' : 'note';
    conflictCallouts.push(
      `> [!${calloutType}] ${kindLabel}: ${formatLinkTargetWithTitle(link.target)}\n> ${link.rationale}`,
    );
  }

  if (conflictCallouts.length > 0) {
    const summaryHeading = /^###\s+Summary[ \t]*\n+/m.exec(out);
    const block = `${conflictCallouts.join('\n\n')}\n\n`;
    if (summaryHeading) {
      const insertPos = summaryHeading.index + summaryHeading[0].length;
      out = `${out.slice(0, insertPos)}${block}${out.slice(insertPos)}`;
    } else {
      out = `${block}${out}`;
    }
  }

  // 2. Ensure duplicate_issue / blocks ticket keys are annotated on matching `- [ ]` Action Items
  const ticketLinks = verified.filter(
    (l) => l.relation === 'duplicate_issue' || l.relation === 'blocks',
  );
  if (ticketLinks.length > 0) {
    const actionMatch = /^###\s+Action Items[ \t]*\n([\s\S]*?)(?=^###\s+|(?![\s\S]))/m.exec(out);
    if (actionMatch) {
      const sectionStart = actionMatch.index;
      const fullSection = actionMatch[0];
      const sectionLines = fullSection.split('\n');
      let modified = false;

      for (const link of ticketLinks) {
        const ticketId = link.target?.id;
        if (!ticketId) continue;
        if (fullSection.includes(ticketId)) continue;

        const linkIds = new Set(link.utteranceIds || []);
        const label = link.relation === 'duplicate_issue' ? 'duplicate of' : 'blocks';
        const badge = `*(${label} ${formatLinkTargetDisplay(link.target)})*`;

        let bestIdx = -1;
        let bestScore = -1;
        for (let idx = 0; idx < sectionLines.length; idx += 1) {
          const line = sectionLines[idx];
          if (!/^\s*-\s+\[\s?\]\s+/.test(line)) continue;
          const lineIds = extractCitationIdsFromLine(line);
          let overlap = 0;
          for (const uid of linkIds) {
            if (lineIds.has(uid)) overlap += 3;
          }
          const rationaleWords = `${link.rationale} ${link.target?.title || ''}`
            .toLowerCase()
            .split(/\W+/)
            .filter((w) => w.length >= 4);
          const lineLower = line.toLowerCase();
          for (const w of rationaleWords) {
            if (lineLower.includes(w)) overlap += 1;
          }
          if (overlap > bestScore) {
            bestScore = overlap;
            bestIdx = idx;
          }
        }

        if (bestIdx >= 0) {
          sectionLines[bestIdx] = `${sectionLines[bestIdx]} ${badge}`;
          modified = true;
        }
      }

      if (modified) {
        out = `${out.slice(0, sectionStart)}${sectionLines.join('\n')}${out.slice(
          sectionStart + fullSection.length,
        )}`;
      }
    }
  }

  // 3. Ensure ### Related Context exists when verified/possibleRelated links are present
  const missingVerified = verified.filter(
    (l) => l.target?.id && !targetMatchesText(out, l.target),
  );
  const hasRelatedHeading = /^###\s+Related Context\b/m.test(out);

  if (!hasRelatedHeading) {
    const contextLines = ['### Related Context'];
    for (const link of verified) {
      contextLines.push(`- **${link.relation}** ${formatLinkTargetWithTitle(link.target)}: ${link.rationale}`);
    }
    for (const rel of possibleRelated) {
      contextLines.push(`- *possible* ${formatLinkTargetWithTitle(rel.target)}: ${rel.rationale}`);
    }
    out = `${out.trimEnd()}\n\n${contextLines.join('\n')}`;
  } else if (missingVerified.length > 0) {
    const relMatch = /^###\s+Related Context[ \t]*\n([\s\S]*?)(?=^###\s+|(?![\s\S]))/m.exec(out);
    if (relMatch) {
      const extra = missingVerified
        .map((link) => `- **${link.relation}** ${formatLinkTargetWithTitle(link.target)}: ${link.rationale}`)
        .join('\n');
      const insertAt = relMatch.index + relMatch[0].trimEnd().length;
      out = `${out.slice(0, insertAt)}\n${extra}${out.slice(insertAt)}`;
    }
  }

  return out;
}

export function resolveMinutesLinkTarget({
  obsidianRoot = '',
  artifactsDir = '',
  minutesPath = '',
  minutesRelPath = '',
  sessionId = '',
} = {}) {
  const explicit = typeof minutesRelPath === 'string' ? minutesRelPath.trim() : '';
  if (explicit) {
    const posix = explicit.split(path.sep).join('/');
    return posix.endsWith('.md') ? posix.slice(0, -3) : posix;
  }
  if (!obsidianRoot) return '';
  const rootAbs = path.resolve(obsidianRoot);
  const targetAbs = minutesPath
    ? path.resolve(minutesPath)
    : artifactsDir && sessionId
      ? path.resolve(artifactsDir, `${sessionId}-minutes.md`)
      : '';
  if (!targetAbs) return '';
  const rel = path.relative(rootAbs, targetAbs).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
  return rel.endsWith('.md') ? rel.slice(0, -3) : rel;
}

/**
 * Append a plain wikilink footer (`[[.../<sessionId>-minutes|Detailed Minutes]]`,
 * NEVER `![[...]]`) when the parent note lacks `[[...-minutes]]`.
 */
export function appendMinutesFooterIfNeeded(
  markdown,
  { parentNoteMarkdown = '', minutesLinkTarget = '', sessionId = '' } = {},
) {
  let out = typeof markdown === 'string' ? markdown.trimEnd() : '';
  if (!out) return '';

  const target = typeof minutesLinkTarget === 'string' ? minutesLinkTarget.trim() : '';
  if (
    target &&
    !hasMinutesLinkInNote(parentNoteMarkdown, sessionId) &&
    !hasMinutesLinkInNote(out, sessionId)
  ) {
    out = `${out}\n\n---\n\nSee [[${target}|Detailed Minutes]].`;
  }

  return `${out}\n`;
}

export function postprocessSummaryMarkdown(
  rawMarkdown,
  {
    transcript = null,
    minutes = null,
    glossary = null,
    confusionPairs = [],
    links = null,
    citationStyle = 'auto',
    obsidianRoot = '',
    artifactsDir = '',
    transcriptPath = '',
    relTranscriptTarget = '',
    minutesLinkTarget = '',
    parentNoteMarkdown = '',
    sessionId = '',
  } = {},
) {
  let text = stripPreambleAndFences(rawMarkdown);
  text = normalizeDuplicateCheckboxes(text);
  text = stripHallucinatedLinkArtifacts(text, links);
  text = normalizeSummaryTerminology(text, { glossary, confusionPairs });
  const cited = validateAndFormatCitations(text, {
    transcript,
    minutes,
    citationStyle,
    obsidianRoot,
    artifactsDir,
    transcriptPath,
    relTranscriptTarget,
    sessionId,
  });
  text = weaveLinksSafetyNet(cited.markdown, links);
  text = normalizeDuplicateCheckboxes(text);
  text = appendMinutesFooterIfNeeded(text, {
    parentNoteMarkdown,
    minutesLinkTarget,
    sessionId: sessionId || transcript?.sessionId || minutes?.sessionId || '',
  });

  return {
    markdown: text,
    validCitations: cited.validCitations,
    droppedCitations: cited.droppedCitations,
  };
}
