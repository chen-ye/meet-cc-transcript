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

/**
 * Normalize terminology in generated summary markdown strictly using explicit
 * user-taught confusionPairs (`confusion-pairs.json`), without mutating markdown
 * links, wikilinks, code spans, or URLs. Probabilistic glossary.matches remain
 * prompt-level hints so they never corrupt clean LLM prose.
 */
export function normalizeSummaryTerminology(
  markdown,
  { glossary: _glossary = null, confusionPairs = [] } = {},
) {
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

const PIPE_EVIDENCE_RE =
  /[ \t]*\|[ \t]*evidence\s*:\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^|\n]*)/gi;
const PAREN_EVIDENCE_RE =
  /[ \t]*\([ \t]*\b[Ee]vidence\s*:\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^()\n]+)[ \t]*\)/g;
const BARE_EVIDENCE_RE =
  /[ \t]*\b[Ee]vidence\s*:\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^()|\n]+)/g;
const BRACKET_RATIONALE_RE =
  /[ \t]*\[[ \t]*\brationale\s*:\s*(?:[^[\]\n]|\[[^\]\n]*\])*\](?!\()/gi;
const TRAILING_PUNCT_COLON_QUOTE_RE =
  /([.!?])[ \t]*:[ \t]*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')[ \t]*\.?[ \t]*$/;

function stripRelatedContextPromptScaffolding(markdown) {
  if (typeof markdown !== 'string' || !markdown) return '';
  return markdown.replace(
    /^(###\s+Related Context[ \t]*\n)([\s\S]*?)(?=^###\s+|(?![\s\S]))/gim,
    (_full, heading, body) => {
      const protectedRe =
        /(`[^`\n]+`|\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)|https?:\/\/[^\s)>\]]+)/g;
      let inFence = false;
      const cleanedBody = body
        .split('\n')
        .map((line) => {
          if (/^\s*```/.test(line)) {
            inFence = !inFence;
            return line;
          }
          if (inFence) return line;

          // Strip Evidence and [rationale: ...] scaffolding on the full line BEFORE code-span
          // splitting so quoted strings containing embedded backticks never truncate mid-quote.
          const withoutEvidence = line
            .replace(PIPE_EVIDENCE_RE, '')
            .replace(PAREN_EVIDENCE_RE, '')
            .replace(BARE_EVIDENCE_RE, '')
            .replace(BRACKET_RATIONALE_RE, '')
            .replace(TRAILING_PUNCT_COLON_QUOTE_RE, '$1')
            .replace(/([.!?])[ \t]*:[ \t]*$/, '$1');

          const segments = withoutEvidence.split(protectedRe);
          for (let i = 0; i < segments.length; i += 1) {
            if (i % 2 === 1) continue;
            let seg = segments[i];
            seg = seg.replace(
              /(?<!\[)\[(?:resolves_reference|background_spec|prior_decision|contradicts_prior|supersedes_prior|duplicate_issue|blocks|possible_related|related|external)\](?!\()[ \t]*/gi,
              '',
            );
            seg = seg.replace(/[ \t]*\|[ \t]*rationale\s*:\s*/gi, ': ');
            segments[i] = seg;
          }
          return segments
            .join('')
            .replace(/[ \t]*\|[ \t]*$/g, '')
            .replace(/[ \t]{2,}(?=[^\n])/g, (match, offset, fullLine) => {
              const before = fullLine.slice(0, offset);
              return before === '' ? match : ' ';
            })
            .replace(/[ \t]+$/g, '');
        })
        .filter((line) => !/^[ \t]*[-*+][ \t]*$/.test(line))
        .join('\n');
      return `${heading}${cleanedBody}`;
    },
  );
}

function stripLeakedPromptMetadata(markdown) {
  if (typeof markdown !== 'string' || !markdown) return '';
  const codeProtected = markdown.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  for (let i = 0; i < codeProtected.length; i += 1) {
    if (i % 2 === 1) continue;
    let seg = codeProtected[i];
    // Strip leaked Stage 1 structured minutes prefix tags like `[decision | owner=... | refs=u042]`
    seg = seg.replace(
      /\[(?:decision|action|proposal|open_question|statement|aside)\s*\|[^\]\n]*\][ \t]*/gi,
      '',
    );
    // Strip empty leaked `refs=[[]]` or `refs=[]`
    seg = seg.replace(/(?:\|\s*)?\brefs=\s*(?:\[\[\s*\]\]|\[\s*\])/gi, '');
    // Strip `refs=` prefix directly preceding wikilinks or bracketed citations
    seg = seg.replace(/\brefs=\s*(?=\[\[|\[)/gi, '');
    codeProtected[i] = seg;
  }
  const joined = stripRelatedContextPromptScaffolding(codeProtected.join(''));
  // Drop bullet lines left completely empty after stripping a leaked prefix tag
  return joined
    .split('\n')
    .filter((line) => !/^[ \t]*[-*+][ \t]*(?:\[\s?\][ \t]*)?$/.test(line))
    .join('\n');
}

export function normalizeDuplicateCheckboxes(markdown) {
  if (typeof markdown !== 'string' || !markdown) return '';
  const nestedCheckboxRe = /^([ \t]*)-\s+\[[ \t]*-\s+\[[ \t]?\][ \t]*(?:-[ \t]+)?/;
  let out = markdown
    .split('\n')
    .map((line) => {
      const hadNested = nestedCheckboxRe.test(line);
      let normalized = hadNested ? line.replace(nestedCheckboxRe, '$1- [ ] ') : line;
      normalized = normalized.replace(/^([ \t]*)(?:-[ \t]+\[[ \t]?\][ \t]*)+/, '$1- [ ] ');
      if (/^([ \t]*-\s+\[[ \t]?\][ \t]*)\]/.test(normalized)) {
        const openCount = (normalized.match(/\[/g) || []).length;
        const closeCount = (normalized.match(/\]/g) || []).length;
        if (closeCount > openCount) {
          normalized = normalized.replace(/^([ \t]*-\s+\[[ \t]?\][ \t]*)\][ \t]*/, '$1');
        }
      }
      if (hadNested) {
        const openCount = (normalized.match(/\[/g) || []).length;
        const closeCount = (normalized.match(/\]/g) || []).length;
        if (closeCount - openCount === 1 && /\][ \t]*$/.test(normalized)) {
          normalized = normalized.replace(/[ \t]*\][ \t]*$/, '');
        }
      }
      return normalized;
    })
    .join('\n');
  out = out.replace(/^([ \t]*)(?:-[ \t]+\[[ \t]?\][ \t]*)+/gm, '$1- [ ] ');
  out = out.replace(
    /^([ \t]*- \[ \] )(?:-[ \t]+)?\[([^\]\n[]+)\](?!\()[ \t]*:?[ \t]*/gm,
    (full, prefix, rawOwner) => {
      const owner = rawOwner.trim();
      if (!owner) return full;
      if (/^[xX]$/.test(owner)) return prefix;
      if (/\^u\d+/i.test(owner) || /^\d{1,2}:\d{2}/.test(owner)) {
        return full;
      }
      return `${prefix}**${owner}**: `;
    },
  );
  // Collapse double `: —` / `: –` / `: - ` after checkbox owner label into `: `
  out = out.replace(
    /^([ \t]*-\s+\[\s?\]\s+(?:\*\*[^*\n]+\*\*|[^:\n]{1,60})):[ \t]*(?:[—–]+|-(?=\s))[ \t]*/gm,
    '$1: ',
  );
  return out;
}

const HEDGE_DECISION_RE =
  /\b(?:no\s+(?:[a-z]+\s+){0,3}(?:consensus|agreement|decisions?)|not a hard commitment|pending decision|not yet decided|nothing\s+(?:was\s+|has been\s+)?decided|none\s+(?:were\s+|was\s+)?(?:made|reached|finalized|decided|confirmed))\b/i;

function countDecisionsInMinutes(minutes) {
  if (!minutes || !Array.isArray(minutes.sections)) return null;
  let count = 0;
  for (const sec of minutes.sections) {
    for (const item of sec?.items || []) {
      if (item?.modality === 'decision') {
        count += 1;
      }
    }
  }
  return count;
}

export function stripUnbackedHedgingDecisions(markdown, minutes = null) {
  if (typeof markdown !== 'string' || !markdown) return '';
  const decisionCount = countDecisionsInMinutes(minutes);
  if (decisionCount === null || decisionCount > 0) return markdown;

  const lines = markdown.split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (/^###\s+Decisions\b[ \t]*$/i.test(line)) {
      const headingLine = line;
      const body = [];
      i += 1;
      while (i < lines.length && !/^###\s+/.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }

      const keptBody = [];
      let skippingIndentedContinuation = false;
      for (const bLine of body) {
        const isBullet = /^\s*[-*+]\s+/.test(bLine);
        const isIndented = /^[ \t]+\S/.test(bLine) && !isBullet;
        if (skippingIndentedContinuation && (isIndented || !bLine.trim())) {
          if (!bLine.trim()) {
            skippingIndentedContinuation = false;
            keptBody.push(bLine);
          }
          continue;
        }
        skippingIndentedContinuation = false;

        if (
          HEDGE_DECISION_RE.test(bLine) ||
          /^\s*(?:[-*+]\s+)?(?:none|n\/a)\.?\s*$/i.test(bLine)
        ) {
          if (isBullet) {
            skippingIndentedContinuation = true;
          }
          continue;
        }

        keptBody.push(bLine);
      }

      const hasSubstantiveBody = keptBody.some((l) => l.trim().length > 0);
      if (hasSubstantiveBody) {
        out.push(headingLine, ...keptBody);
      }
      continue;
    }

    out.push(line);
    i += 1;
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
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

function isPlaceholderExampleUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'example.com' ||
    host.endsWith('.example.com') ||
    host === 'example.org' ||
    host.endsWith('.example.org') ||
    host === 'example.net' ||
    host.endsWith('.example.net')
  );
}

function collectKnownLinkTargets(links = null) {
  const targets = [];
  const allowedUrls = new Set();
  if (!links || typeof links !== 'object') {
    return { targets, allowedUrls };
  }
  for (const item of [...(links.verified || []), ...(links.possibleRelated || [])]) {
    const target = item?.target;
    if (!target || typeof target !== 'object') continue;
    const id = typeof target.id === 'string' ? target.id.trim() : '';
    if (!id) continue;
    const title = typeof target.title === 'string' ? target.title.trim() : '';
    const safeUrl = sanitizeSafeHttpUrl(target.url);
    if (safeUrl) {
      allowedUrls.add(safeUrl);
    }
    targets.push({
      target,
      idLower: id.toLowerCase(),
      strippedIdLower: stripMdExtension(id).toLowerCase(),
      titleLower: title.toLowerCase(),
      safeUrl,
      idTokenRe:
        id.length >= 3
          ? new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(id)}(?![A-Za-z0-9-])`, 'i')
          : null,
    });
  }
  return { targets, allowedUrls };
}

function findMatchingKnownTarget(cleanLabel, rawUrl, knownTargets) {
  const labelLower = cleanLabel.toLowerCase();
  for (const entry of knownTargets) {
    if (
      labelLower === entry.idLower ||
      labelLower === entry.strippedIdLower ||
      (entry.titleLower && labelLower === entry.titleLower)
    ) {
      return entry;
    }
  }
  for (const entry of knownTargets) {
    if (entry.idTokenRe && (entry.idTokenRe.test(cleanLabel) || entry.idTokenRe.test(rawUrl))) {
      return entry;
    }
  }
  return null;
}

function rewriteMismatchedOrPlaceholderMarkdownLinks(markdown, links = null) {
  if (typeof markdown !== 'string' || !markdown) return '';
  const { targets: knownTargets, allowedUrls } = collectKnownLinkTargets(links);
  const codeProtected = markdown.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  for (let i = 0; i < codeProtected.length; i += 1) {
    if (i % 2 === 1) continue;
    codeProtected[i] = codeProtected[i].replace(
      /(?<!!)\[([^\]\n]+)\]\((https?:\/\/[^)\s\n]+)\)/gi,
      (full, label, rawUrl) => {
        const cleanLabel = label.trim();
        const safeUsedUrl = sanitizeSafeHttpUrl(rawUrl);
        const matched = findMatchingKnownTarget(cleanLabel, rawUrl, knownTargets);
        if (matched) {
          if (!matched.safeUrl || safeUsedUrl !== matched.safeUrl) {
            return formatLinkTargetDisplay(matched.target);
          }
          return full;
        }
        if (isPlaceholderExampleUrl(rawUrl) && (!safeUsedUrl || !allowedUrls.has(safeUsedUrl))) {
          return cleanLabel || full;
        }
        return full;
      },
    );
  }
  return codeProtected.join('');
}

export function stripHallucinatedLinkArtifacts(markdown, links = null) {
  if (typeof markdown !== 'string' || !markdown) return '';
  const verified = Array.isArray(links?.verified) ? links.verified : [];
  const possibleRelated = Array.isArray(links?.possibleRelated) ? links.possibleRelated : [];
  const hasAnyLinks = Boolean(links) && (verified.length > 0 || possibleRelated.length > 0);

  const hasContradicts = verified.some((l) => l?.relation === 'contradicts_prior');
  const hasSupersedes = verified.some((l) => l?.relation === 'supersedes_prior');
  const hasProj10 = [...verified, ...possibleRelated].some(
    (l) => typeof l?.target?.id === 'string' && l.target.id.trim().toUpperCase() === 'PROJ-10',
  );

  const lines = markdown.split('\n');
  const kept = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    // When links is null or empty, strip any hallucinated ### Related Context section completely
    if (!hasAnyLinks && /^###\s+Related Context\b/i.test(line)) {
      while (i + 1 < lines.length && !/^###\s+/.test(lines[i + 1])) {
        i += 1;
      }
      continue;
    }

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
  out = rewriteMismatchedOrPlaceholderMarkdownLinks(out, links);
  out = out.replace(/(?:^|\n+)###\s+Related Context[ \t]*\n+(?=###\s+)/g, (m) =>
    m.startsWith('\n') ? '\n\n' : '',
  );
  out = out.replace(/(?:^|\n+)###\s+Related Context[ \t]*\n*$/g, '');
  out = out.replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

function parseUtteranceNum(uid) {
  const m = /^u(\d+)$/i.exec(uid);
  return m ? Number.parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
}

function sortAdjacentCitationRun(run, singleRe, idExtractRe) {
  const matches = run.match(singleRe);
  if (!matches || matches.length <= 1) return run;
  const items = [];
  const seenIds = new Set();
  for (const cite of matches) {
    const m = idExtractRe.exec(cite);
    const num = m ? Number.parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
    const key = m ? `u${m[1]}` : cite;
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    items.push({ cite, num });
  }
  items.sort((a, b) => a.num - b.num);
  return items.map((x) => x.cite).join(', ');
}

const MAX_CITATIONS_PER_BULLET = 4;
const FORMATTED_CITE_TOKEN_SOURCE =
  '(?:\\[\\[[^\\]\\n#]+#\\^u\\d+\\|[^\\]\\n]+\\]\\]|\\[\\d{1,2}:\\d{2}(?::\\d{2})?\\s+\\^u\\d+\\])';

function selectRepresentativeIndices(count, maxKeep = MAX_CITATIONS_PER_BULLET) {
  if (count <= maxKeep) return Array.from({ length: count }, (_, i) => i);
  const picked = new Set([0, count - 1]);
  for (let k = 1; k < maxKeep - 1; k += 1) {
    picked.add(Math.round((k * (count - 1)) / (maxKeep - 1)));
  }
  for (let i = 1; i < count - 1 && picked.size < maxKeep; i += 1) {
    picked.add(i);
  }
  return [...picked].toSorted((a, b) => a - b);
}

function capCitationsInMarkdown(markdown, maxPerBullet = MAX_CITATIONS_PER_BULLET) {
  if (typeof markdown !== 'string' || !markdown) return '';
  const citeTokenRe = new RegExp(FORMATTED_CITE_TOKEN_SOURCE, 'g');
  const adjacentRunRe = new RegExp(
    `${FORMATTED_CITE_TOKEN_SOURCE}(?:\\s*[,;]\\s*${FORMATTED_CITE_TOKEN_SOURCE}){${maxPerBullet},}`,
    'g',
  );
  let inFence = false;
  return markdown
    .split('\n')
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;

      const isBullet = /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
      const segments = line.split(/(`[^`\n]+`)/g);

      if (isBullet) {
        const allCites = [];
        for (let i = 0; i < segments.length; i += 1) {
          if (i % 2 === 1) continue;
          let m;
          citeTokenRe.lastIndex = 0;
          while ((m = citeTokenRe.exec(segments[i])) !== null) {
            allCites.push({ segIdx: i, start: m.index, end: m.index + m[0].length, text: m[0] });
          }
        }
        if (allCites.length > maxPerBullet) {
          const keepIdxSet = new Set(selectRepresentativeIndices(allCites.length, maxPerBullet));
          for (let i = 0; i < segments.length; i += 1) {
            if (i % 2 === 1) continue;
            const segCites = allCites
              .map((c, globalIdx) => ({ ...c, globalIdx }))
              .filter((c) => c.segIdx === i);
            if (segCites.length === 0) continue;
            let rebuilt = '';
            let cursor = 0;
            for (const c of segCites) {
              const before = segments[i].slice(cursor, c.start);
              if (keepIdxSet.has(c.globalIdx)) {
                rebuilt += before + c.text;
              } else {
                rebuilt += before.replace(/\s*[,;]\s*$/, '');
              }
              cursor = c.end;
            }
            rebuilt += segments[i].slice(cursor);
            segments[i] = rebuilt;
          }
          return segments.join('');
        }
      }

      for (let i = 0; i < segments.length; i += 1) {
        if (i % 2 === 1) continue;
        segments[i] = segments[i].replace(adjacentRunRe, (run) => {
          const matches = run.match(citeTokenRe) || [];
          if (matches.length <= maxPerBullet) return run;
          const keepIndices = selectRepresentativeIndices(matches.length, maxPerBullet);
          return keepIndices.map((idx) => matches[idx]).join(', ');
        });
      }
      return segments.join('');
    })
    .join('\n');
}

function collectRemainingValidCitations(markdown, utteranceById) {
  const remaining = [];
  const seen = new Set();
  const codeProtected = markdown.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  const re = /(?:\[\[[^\]\n#]+#\^(u\d+)\|[^\]\n]+\]\]|\[\d{1,2}:\d{2}(?::\d{2})?\s+\^(u\d+)\])/gi;
  for (let i = 0; i < codeProtected.length; i += 1) {
    if (i % 2 === 1) continue;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(codeProtected[i])) !== null) {
      const uid = (m[1] || m[2] || '').toLowerCase();
      if (uid && utteranceById.has(uid) && !seen.has(uid)) {
        seen.add(uid);
        remaining.push(uid);
      }
    }
  }
  return remaining;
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
    const validIds = [];
    const seenInGroup = new Set();
    for (const uid of ids) {
      if (!uid || seenInGroup.has(uid)) continue;
      seenInGroup.add(uid);
      if (!utteranceById.has(uid)) {
        droppedCitations.push(uid);
        continue;
      }
      validIds.push(uid);
    }
    validIds.sort((a, b) => parseUtteranceNum(a) - parseUtteranceNum(b));
    return validIds.map((uid) => formatValid(uid)).join(', ');
  };

  const formatNumericUtteranceId = (num) => {
    const padded = `u${String(num).padStart(3, '0')}`;
    if (utteranceById.has(padded)) return padded;
    const unpadded = `u${num}`;
    if (utteranceById.has(unpadded)) return unpadded;
    return padded;
  };

  const extractCitationIdsFromSpec = (specText) => {
    if (typeof specText !== 'string' || !specText.trim()) return null;
    let withoutAliases = specText.replace(/\|[^\]\n,]*/g, '');
    // Normalize whitespace around dashes inside utterance ID ranges (e.g. "^u073 - u079")
    withoutAliases = withoutAliases.replace(
      /((?:\^+u|u)\d+)\s*[-–—]\s*((?:\^+u|u)\d+)/g,
      '$1-$2',
    );
    const tokens = withoutAliases
      .split(/[\s,;]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0) return null;

    const ids = [];
    for (const tok of tokens) {
      if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(tok)) continue;

      const rangeMatch = /^((?:\^+u)+|u)(\d+)[-–—]((?:\^+u)+|u)(\d+)$/.exec(tok);
      if (rangeMatch) {
        const startHasCaret = rangeMatch[1].includes('^');
        const startDigits = rangeMatch[2];
        const endHasCaret = rangeMatch[3].includes('^');
        const endDigits = rangeMatch[4];
        const startNum = Number.parseInt(startDigits, 10);
        const endNum = Number.parseInt(endDigits, 10);
        const lo = Math.min(startNum, endNum);
        const hi = Math.max(startNum, endNum);
        const startId = formatNumericUtteranceId(lo);
        const endId = formatNumericUtteranceId(hi);
        if (
          (!startHasCaret && startDigits.length < 2 && !utteranceById.has(startId)) ||
          (!endHasCaret && endDigits.length < 2 && !utteranceById.has(endId))
        ) {
          return null;
        }
        if (hi - lo + 1 <= 4) {
          for (let n = lo; n <= hi; n += 1) {
            ids.push(formatNumericUtteranceId(n));
          }
        } else {
          ids.push(startId, endId);
        }
        continue;
      }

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

  // 0. Repair apple:system malformed markdown citation links like `[DISPLAYS-930](u045)`
  //    or `[proposal](u069, u109)` outside code spans, preserving label and formatting IDs.
  const codeLinkSplit = out.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  for (let i = 0; i < codeLinkSplit.length; i += 1) {
    if (i % 2 === 1) continue;
    codeLinkSplit[i] = codeLinkSplit[i].replace(
      /\[([^\]\n]+)\]\(([^)\n]+)\)/g,
      (full, label, spec) => {
        const ids = extractCitationIdsFromSpec(spec);
        if (!ids) return full;
        const cleanLabel = label.trim();
        const labelIds = extractCitationIdsFromSpec(cleanLabel);
        if (labelIds) {
          return formatIdGroup([...labelIds, ...ids]);
        }
        const formatted = formatIdGroup(ids);
        if (!cleanLabel) return formatted;
        return formatted ? `${cleanLabel} (${formatted})` : cleanLabel;
      },
    );
  }
  out = codeLinkSplit.join('');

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

  // 2b. Double-bracketed citations without `#` (e.g. `[[^u205, ^u209]]`, `[[^u073-u079]]`)
  out = out.replace(/\[\[([^\]\n[#]+)\]\]/g, (full, spec) => {
    const ids = extractCitationIdsFromSpec(spec);
    if (!ids) return full;
    return formatIdGroup(ids);
  });

  // 2c. Hybrid bracketed citations (e.g. `[[^u029], [^u031]]`, `[[^u029], ^u031]`)
  out = out.replace(
    /\[((?:[^[\]\n]*\[[^[\]\n#]+\][^[\]\n]*)(?:\s*[,;]\s*(?:\[[^[\]\n#]+\]|[^[\]\n#]+))*)\]/g,
    (full, inner) => {
      if (inner.includes('#')) return full;
      const unwrapped = inner.replace(/[[\]]/g, ' ');
      const ids = extractCitationIdsFromSpec(unwrapped);
      if (!ids) return full;
      return formatIdGroup(ids);
    },
  );

  // 2d. Normalize mismatched citation brackets (`[[^u087]` or `[^u087]]`) outside
  //     code blocks, valid wikilinks, and markdown links before Step 3.
  const mismatchSplit = out.split(
    /(```[\s\S]*?```|`[^`\n]+`|\[\[[^\]]+\]\]|\[[^\]\n]+\]\([^)\n]+\))/g,
  );
  for (let i = 0; i < mismatchSplit.length; i += 1) {
    if (i % 2 === 1) continue;
    mismatchSplit[i] = mismatchSplit[i]
      .replace(/\[\[([^[\]\n#]+)\](?!\])/g, (full, inner) =>
        extractCitationIdsFromSpec(inner) ? `[${inner}]` : full,
      )
      .replace(/(?<!\[)\[([^[\]\n#]+)\]\](?!\])/g, (full, inner) =>
        extractCitationIdsFromSpec(inner) ? `[${inner}]` : full,
      );
  }
  out = mismatchSplit.join('');

  // 3. Standalone/bracket citations (not preceded by `!` or `[` and not markdown links `](url)`)
  //    outside code blocks/spans:
  //    [14:50 ^u042], [^u042], [^u005, ^u009], [u005, u009], [^u073-u079], [^u073–u079]
  const step3Split = out.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  for (let i = 0; i < step3Split.length; i += 1) {
    if (i % 2 === 1) continue;
    step3Split[i] = step3Split[i].replace(/(?<![![])\[([^\]\n]+)\](?!\()/g, (full, inner) => {
      const ids = extractCitationIdsFromSpec(inner);
      if (!ids) return full;
      return formatIdGroup(ids);
    });
  }
  out = step3Split.join('');

  // 4. Bare ^u### citations outside [[...]], [...](...), and [...] (e.g. "(^u001, ^u999)" or " ^u001")
  const protectedSplit = out.split(/(\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)|(?<![![])\[[^\]\n]+\])/g);
  for (let i = 0; i < protectedSplit.length; i += 1) {
    if (i % 2 === 1) continue;
    protectedSplit[i] = protectedSplit[i].replace(
      /(?:\^+u)+\d+(?:\s*(?:[,;]|[-–—])\s*(?:\^+u|u)+\d+)*/g,
      (group) => {
        const ids = extractCitationIdsFromSpec(group);
        if (!ids) return group;
        return formatIdGroup(ids);
      },
    );
  }
  out = protectedSplit.join('');

  // 4b. Bare `citation: u059` / `refs=u059` / `u059` references outside code spans, wikilinks, markdown links,
  //     brackets, and URLs, converting bare IDs only when present in `utteranceById` (and dropping
  //     invalid IDs explicitly prefixed with `citation:` / `citations:` / `refs=`).
  const protectedBareSplit = out.split(
    /(```[\s\S]*?```|`[^`\n]+`|\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)|(?<![![])\[[^\]\n]+\]|https?:\/\/[^\s)>\]]+)/g,
  );
  for (let i = 0; i < protectedBareSplit.length; i += 1) {
    if (i % 2 === 1) continue;
    protectedBareSplit[i] = protectedBareSplit[i].replace(
      /(?:\b(?:[Cc][Ii][Tt][Aa][Tt][Ii][Oo][Nn][Ss]?|[Rr][Ee][Ff][Ss])\s*[:=]\s*((?:\^?u\d{2,4})(?:\s*[,;]\s*\^?u\d{2,4})*)|\b(u\d{3,4}))\b/g,
      (full, prefixedList, bareId) => {
        if (prefixedList) {
          const ids = prefixedList
            .split(/[\s,;]+/)
            .map((t) => t.trim().replace(/^\^+/, '').toLowerCase())
            .filter(Boolean);
          return formatIdGroup(ids);
        }
        const uid = bareId.toLowerCase();
        if (!utteranceById.has(uid)) return full;
        return formatValid(uid);
      },
    );
    protectedBareSplit[i] = protectedBareSplit[i].replace(/\brefs=\s*(?=\[\[|\[)/gi, '');
  }
  out = protectedBareSplit.join('');

  // 5. Deduplicate & chronologically sort adjacent formatted citations on a line
  out = out.replace(
    /(?:\[\[[^\]\n#]+#\^u\d+\|[^\]\n]+\]\])(?:\s*[,;]\s*\[\[[^\]\n#]+#\^u\d+\|[^\]\n]+\]\])+/g,
    (run) =>
      sortAdjacentCitationRun(
        run,
        /\[\[[^\]\n#]+#\^u\d+\|[^\]\n]+\]\]/g,
        /#\^u(\d+)\|/,
      ),
  );
  out = out.replace(
    /(?:\[\d{1,2}:\d{2}(?::\d{2})?\s+\^u\d+\])(?:\s*[,;]\s*\[\d{1,2}:\d{2}(?::\d{2})?\s+\^u\d+\])+/g,
    (run) =>
      sortAdjacentCitationRun(
        run,
        /\[\d{1,2}:\d{2}(?::\d{2})?\s+\^u\d+\]/g,
        /\^u(\d+)\]/,
      ),
  );

  out = capCitationsInMarkdown(out, MAX_CITATIONS_PER_BULLET);
  out = cleanupOrphanedCitationPunctuation(out);

  const finalValidCitations = collectRemainingValidCitations(out, utteranceById);

  return {
    markdown: out,
    validCitations: finalValidCitations.length > 0 ? finalValidCitations : [...new Set(validCitations)],
    droppedCitations: [...new Set(droppedCitations)],
  };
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

export function normalizeRelatedContextVaultLinks(markdown, links = null) {
  if (typeof markdown !== 'string' || !markdown) return '';
  return markdown.replace(
    /^###\s+Related Context[ \t]*\n([\s\S]*?)(?=^###\s+|(?![\s\S]))/m,
    (full, body) => {
      const heading = full.slice(0, full.length - body.length);
      const sanitizedBody = rewriteMismatchedOrPlaceholderMarkdownLinks(body, links);
      const protectedRe =
        /(```[\s\S]*?```|`[^`\n]+`|\[\[[^\]]+\]\]|\[[^\]]+\]\(https?:\/\/[^)]+\))/g;
      const segments = sanitizedBody.split(protectedRe);
      for (let i = 0; i < segments.length; i += 1) {
        if (i % 2 === 1) continue;
        let seg = segments[i];
        // [Label](Meetings/...md) -> [[Meetings/...|Label]]
        seg = seg.replace(
          /\[([^\]\n]+)\]\(((?:\.\/)?Meetings\/[^)\n]+?\.md)\)/gi,
          (_m, label, rawPath) => {
            const target = stripMdExtension(rawPath);
            const alias = label.replace(/[[\]|\r\n]+/g, ' ').trim() || target;
            return `[[${target}|${alias}]]`;
          },
        );
        // [Meetings/_artifacts/<id>-transcript.md (Label)] or [Meetings/<path>.md] -> [[Meetings/...|...]]
        seg = seg.replace(
          /(?<!\[)\[((?:\.\/)?Meetings\/(?:[^\]\n()]+?\.md|_artifacts\/[^\]\n()]+?-(?:transcript|minutes|summary)))(?:\s*\(([^)\n]+)\))?\](?!\()/gi,
          (_m, rawPath, label) => {
            const target = stripMdExtension(rawPath);
            const cleanRaw = rawPath.replace(/^\.\//, '');
            const aliasSource = typeof label === 'string' && label.trim() ? label : cleanRaw;
            const alias = aliasSource.replace(/[[\]|\r\n]+/g, ' ').trim() || target;
            return `[[${target}|${alias}]]`;
          },
        );
        segments[i] = seg;
      }
      return `${heading}${segments.join('')}`;
    },
  );
}

function collectAllowedIsoDates({ transcript = null, minutes = null } = {}) {
  const dates = new Set();
  const isoRe = /\b(\d{4}-\d{2}-\d{2})\b/g;
  const scan = (text) => {
    if (typeof text !== 'string' || !text) return;
    let m;
    isoRe.lastIndex = 0;
    while ((m = isoRe.exec(text)) !== null) {
      dates.add(m[1]);
    }
  };

  for (const u of transcript?.utterances || []) {
    scan(u?.text);
  }
  for (const sec of minutes?.sections || []) {
    for (const item of sec?.items || []) {
      scan(item?.text);
      scan(item?.context);
      scan(item?.dueText);
    }
  }
  return dates;
}

export function stripFabricatedActionDueDates(markdown, { transcript = null, minutes = null } = {}) {
  if (typeof markdown !== 'string' || !markdown) return '';
  const allowedIsoDates = collectAllowedIsoDates({ transcript, minutes });

  return markdown.replace(
    /^(###\s+Action Items\b[ \t]*\n)([\s\S]*?)(?=^###\s+|(?![\s\S]))/gim,
    (_full, heading, body) => {
      const protectedRe =
        /(```[\s\S]*?```|`[^`\n]+`|\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)|https?:\/\/[^\s)>\]]+)/g;
      const segments = body.split(protectedRe);
      for (let i = 0; i < segments.length; i += 1) {
        if (i % 2 === 1) continue;
        let seg = segments[i];
        const found = seg.match(/\b\d{4}-\d{2}-\d{2}\b/g);
        if (!found) continue;
        const fabricated = [...new Set(found.filter((d) => !allowedIsoDates.has(d)))];
        if (fabricated.length === 0) continue;
        for (const dateStr of fabricated) {
          const d = escapeRegExp(dateStr);
          seg = seg
            .replace(
              new RegExp(`\\*?\\(\\s*(?:due(?:\\s+by)?|by|on)?\\s*[:=]?\\s*${d}\\s*\\)\\*?`, 'gi'),
              '',
            )
            .replace(
              new RegExp(`\\[\\s*(?:due(?:\\s+by)?|by|on)?\\s*[:=]?\\s*${d}\\s*\\]`, 'gi'),
              '',
            )
            .replace(
              new RegExp(`(?:[,;—–-]\\s*|\\s+)(?:due(?:\\s+by)?|by|on)\\s*[:=]?\\s*${d}\\b`, 'gi'),
              '',
            )
            .replace(new RegExp(`(?:[,;—–-]\\s*)?\\b${d}\\b`, 'g'), '');
        }
        segments[i] = seg
          .replace(/\(\s*[,;]+\s*/g, '(')
          .replace(/\s*[,;]+\s*\)/g, ')')
          .replace(/,\s*,+/g, ',')
          .replace(/\(\s*\)/g, '')
          .replace(/[ \t]{2,}/g, ' ')
          .replace(/[ \t]+([.,;:!?])/g, '$1');
      }
      return `${heading}${segments.join('').replace(/[ \t]+$/gm, '')}`;
    },
  );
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
  text = stripLeakedPromptMetadata(text);
  text = normalizeDuplicateCheckboxes(text);
  text = stripUnbackedHedgingDecisions(text, minutes);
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
  text = stripFabricatedActionDueDates(cited.markdown, { transcript, minutes });
  text = weaveLinksSafetyNet(text, links);
  text = normalizeRelatedContextVaultLinks(text, links);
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
