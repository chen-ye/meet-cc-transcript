import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import { CalendarV1Schema } from '../schemas/calendar.mjs';
import { LinksAgentOutputSchema } from '../schemas/links.mjs';
import { MinutesV1Schema } from '../schemas/minutes.mjs';
import { runAcpSession } from './acp-client.mjs';
import {
  HARD_MAX_POSSIBLE_RELATED,
  HARD_MAX_VERIFIED,
  applyLinksAntiSpamGate,
} from './gate.mjs';
import {
  SUBMIT_LINKS_ALLOWED_TOOL_NAMES,
  createSubmitLinksStdioServer,
  startSubmitLinksHttpServer,
} from './mcp-submit.mjs';
import { DEFAULT_ALLOWED_COMMANDS } from './permissions.mjs';

export * from './permissions.mjs';
export * from './acp-client.mjs';
export * from './gate.mjs';
export * from './mcp-submit.mjs';

const URL_RE = /https?:\/\/[^\s<>)"'`\]]+/gi;
const ISSUE_KEY_RE = /\b([A-Z][A-Z0-9]{1,15}-\d+)\b/g;

export async function writeJsonAtomic(filePath, data) {
  const absPath = path.resolve(filePath);
  await fsp.mkdir(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await fsp.writeFile(tmpPath, payload, 'utf8');
    await fsp.rename(tmpPath, absPath);
  } catch (err) {
    try {
      await fsp.unlink(tmpPath);
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
  return absPath;
}

function collectMatches(text, regex, outSet) {
  if (typeof text !== 'string' || !text) return;
  regex.lastIndex = 0;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const val = (match[1] ?? match[0]).trim().replace(/[.,;:!?]+$/, '');
    if (val) outSet.add(val);
  }
}

export function extractExplicitReferences({ minutes, calendar = null, userNotes = '' } = {}) {
  const urls = new Set();
  const keys = new Set();

  if (minutes) {
    collectMatches(minutes.title, URL_RE, urls);
    collectMatches(minutes.title, ISSUE_KEY_RE, keys);
    for (const section of minutes.sections || []) {
      collectMatches(section.heading, URL_RE, urls);
      collectMatches(section.heading, ISSUE_KEY_RE, keys);
      for (const item of section.items || []) {
        collectMatches(item.text, URL_RE, urls);
        collectMatches(item.text, ISSUE_KEY_RE, keys);
        collectMatches(item.context, URL_RE, urls);
        collectMatches(item.context, ISSUE_KEY_RE, keys);
      }
    }
  }

  if (calendar) {
    collectMatches(calendar.htmlLink, URL_RE, urls);
    for (const link of calendar.links || []) {
      collectMatches(link, URL_RE, urls);
      collectMatches(link, ISSUE_KEY_RE, keys);
    }
    for (const att of calendar.attachments || []) {
      collectMatches(att?.fileUrl, URL_RE, urls);
    }
    collectMatches(calendar.description, URL_RE, urls);
    collectMatches(calendar.description, ISSUE_KEY_RE, keys);
  }

  if (typeof userNotes === 'string' && userNotes.trim()) {
    collectMatches(userNotes, URL_RE, urls);
    collectMatches(userNotes, ISSUE_KEY_RE, keys);
  }

  return {
    urls: [...urls],
    keys: [...keys],
  };
}

const ACTIONABLE_CALENDAR_URL_RE =
  /(?:docs\.google\.com|drive\.google\.com|confluence|jira|github\.com|atlassian\.net\/(?:wiki|browse)|\/wiki\/|\/browse\/|\/pull\/|\/issues\/)/i;
const MEET_OR_CALENDAR_URL_RE =
  /^https?:\/\/(?:meet\.google\.com|www\.google\.com\/calendar|calendar\.google\.com)\//i;

function extractActionableDescriptionUrls(calendar) {
  if (!calendar || typeof calendar.description !== 'string' || !calendar.description.trim()) {
    return [];
  }
  const found = new Set();
  collectMatches(calendar.description, URL_RE, found);
  return [...found].filter(
    (u) => !MEET_OR_CALENDAR_URL_RE.test(u) && ACTIONABLE_CALENDAR_URL_RE.test(u),
  );
}

export function buildDiscoveryPrompt({
  minutes,
  calendar = null,
  userNotes = '',
  vaultDir = '',
  implicitContext = null,
} = {}) {
  const explicit = extractExplicitReferences({ minutes, calendar, userNotes });
  const actionableDescUrls = extractActionableDescriptionUrls(calendar);
  const lines = [
    'You are a strict READ-ONLY meeting context discovery agent.',
    'Investigate the workspace vault and available read-only knowledge sources (vault notes, attached docs, tickets, wiki pages, glossary/dictionary tools) to surface high-signal context that is NOT already explicitly linked in the meeting inputs.',
    '',
    'Focus on five discovery targets:',
    '1. implicit_artifact: Implicit references to specs, RFCs, tickets, PRs, or notes mentioned without explicit links.',
    '2. ungrounded_claim: Contested or unverified spec/metric/policy claims that can be verified or refuted against authoritative docs.',
    '3. decision_continuity: Prior decisions in vault notes, recurring series notes, or tickets that current meeting decisions continue, supersede ("supersedes_prior"), or contradict ("contradicts_prior").',
    '4. action_duplicate: Meeting action items that duplicate or block existing open issues ("duplicate_issue", "blocks").',
    '5. unclear_term: Unclear ASR spans ("unclearSpans") or ambiguous domain terms resolved by real artifacts.',
    '',
    'STRICT RULES:',
    '- Read-only investigation ONLY. Never attempt to edit, create, update, delete, comment, or transition any file or external ticket.',
    '- Budget tool calls conservatively: aim for <= 12 focused read/search tool calls total, then immediately invoke `submit_links` before hitting step or timeout limits.',
    '- Prefer `read`, `glob`, and `grep` for vault files, read-only MCP/Code Mode tools when available, and simple unchained CLI commands (`jira show`, `jira search`, `rg`, `gws docs documents get`, `gws drive files get`, `gws drive files export`, `gws drive files list`, `gws calendar events list`, `acli confluence page view`, `acli jira workitem view`, `acli jira workitem search`).',
    "- For `gws` JSON arguments, ALWAYS use single-quoted `--params '{...}'` (e.g. `gws docs documents get --params '{\"documentId\":\"<ID>\"}'` or `gws drive files export --params '{\"fileId\":\"<ID>\",\"mimeType\":\"text/plain\"}'`). NEVER use backslash-escaped `\\\"` inside double quotes — backslashes and shell metacharacters are blocked. Never pass `-o`/`--output` to `gws` or `-w`/`--web` to `acli`.",
    '- NEVER use shell `for` loops, pipes (`|`), `;`, `&&`, command substitution, redirections, or `uv run` — chained or complex shell commands are blocked.',
    '- Do NOT re-report raw URLs or issue keys already explicitly listed in the Exclude section below as bare links unless inspecting their contents resolves a cue, uncovers linked decisions/specs, or resolves a contradiction/supersession.',
    '- Every entry in "verified" MUST include a non-empty verbatim "evidenceQuote" copied directly from the file or tool output you read.',
    '- Keep output concise and anti-spam: at most 10 "verified" links and at most 3 "possibleRelated" links.',
    '- Allowed "relation" values ONLY: "resolves_reference", "prior_decision", "supersedes_prior", "contradicts_prior", "duplicate_issue", "blocks", "background_spec".',
    '- Allowed cue "kind" values ONLY: "implicit_artifact", "ungrounded_claim", "decision_continuity", "action_duplicate", "unclear_term".',
    '',
    '## Meeting Context',
    `- sessionId: ${minutes.sessionId}`,
    `- title: ${minutes.title}`,
    `- verifiedSpeakers: ${minutes.verifiedSpeakers.join(', ') || '(none)'}`,
    ...(vaultDir ? [`- vaultDir: ${vaultDir}`] : []),
  ];

  if (calendar && calendar.matched) {
    lines.push('', '## Calendar Metadata');
    if (calendar.title) lines.push(`- eventTitle: ${calendar.title}`);
    if (calendar.recurringEventId) {
      lines.push(`- recurringEventId: ${calendar.recurringEventId}`);
    }
    if (calendar.location) {
      lines.push(`- location: ${calendar.location}`);
    }
    if (calendar.organizer?.name || calendar.organizer?.email) {
      lines.push(
        `- organizer: ${[calendar.organizer.name, calendar.organizer.email].filter(Boolean).join(' ')}`,
      );
    }
    if (Array.isArray(calendar.attendees) && calendar.attendees.length > 0) {
      const att = calendar.attendees
        .map((a) => [a.name, a.email].filter(Boolean).join(' '))
        .filter(Boolean)
        .join(', ');
      if (att) lines.push(`- attendees: ${att}`);
    }
    if (calendar.description) {
      lines.push(`- description: ${calendar.description.slice(0, 1000)}`);
    }

    const attachments = Array.isArray(calendar.attachments) ? calendar.attachments : [];
    const hasLeads =
      Boolean(calendar.recurringEventId) ||
      Boolean(calendar.location) ||
      attachments.length > 0 ||
      actionableDescUrls.length > 0;
    if (hasLeads) {
      lines.push('', '## Active Calendar Inspection Leads');
      if (calendar.recurringEventId) {
        lines.push(
          `- Recurring series (${calendar.recurringEventId}): search vault notes and prior instances via \`gws calendar events list --params '{"calendarId":"primary","q":"${String(calendar.title || '').replace(/'/g, '')}"}'\` for prior decisions and continuity.`,
        );
      }
      if (calendar.location) {
        lines.push(`- Event location lead: ${calendar.location}`);
      }
      for (const att of attachments) {
        const metaParts = [
          att.title ? `title=${JSON.stringify(att.title)}` : null,
          att.mimeType ? `mimeType=${att.mimeType}` : null,
          att.fileId ? `fileId=${att.fileId}` : null,
          att.fileUrl ? `fileUrl=${att.fileUrl}` : null,
        ].filter(Boolean);
        lines.push(`- Attachment: ${metaParts.join(' | ')}`);
        if (att.fileId) {
          if (att.mimeType === 'application/vnd.google-apps.document') {
            lines.push(
              `  - Inspect via: \`gws docs documents get --params '{"documentId":"${att.fileId}"}'\` or \`gws drive files export --params '{"fileId":"${att.fileId}","mimeType":"text/plain"}'\``,
            );
          } else {
            lines.push(
              `  - Inspect via: \`gws drive files get --params '{"fileId":"${att.fileId}","fields":"id,name,mimeType,webViewLink"}'\` or \`gws drive files export --params '{"fileId":"${att.fileId}","mimeType":"text/plain"}'\``,
            );
          }
        }
      }
      for (const url of actionableDescUrls) {
        lines.push(`- Actionable description URL (inspect contents): ${url}`);
      }
    }
  }

  if (implicitContext && typeof implicitContext === 'object') {
    const notePaths = Array.isArray(implicitContext.matchedNotes)
      ? implicitContext.matchedNotes.map((n) => n?.relPath).filter(Boolean)
      : [];
    if (notePaths.length > 0) {
      lines.push('', '## Matched Prior Vault Notes (Inspect)', ...notePaths.map((p) => `- ${p}`));
    }
  }

  if (typeof userNotes === 'string' && userNotes.trim()) {
    lines.push('', '## User Notes', userNotes.trim());
  }

  lines.push('', '## Minutes Items');
  for (const section of minutes.sections || []) {
    lines.push(`### ${section.heading}`);
    for (const item of section.items || []) {
      const meta = [
        item.id,
        item.modality,
        item.speaker ? `speaker=${item.speaker}` : null,
        item.owner ? `owner=${item.owner}` : null,
        item.utteranceIds?.length ? `refs=${item.utteranceIds.join(',')}` : null,
      ]
        .filter(Boolean)
        .join(' | ');
      lines.push(`- [${meta}] ${item.text}${item.context ? ` (context: ${item.context})` : ''}`);
    }
  }

  if (Array.isArray(minutes.unclearSpans) && minutes.unclearSpans.length > 0) {
    lines.push('', '## Unclear Spans');
    for (const span of minutes.unclearSpans) {
      lines.push(
        `- raw="${span.raw}" (${span.utteranceId})${span.candidates?.length ? ` candidates=[${span.candidates.join(', ')}]` : ''}`,
      );
    }
  }

  if (explicit.urls.length > 0 || explicit.keys.length > 0) {
    lines.push('', '## Already-Explicit References (Exclude)');
    if (explicit.keys.length > 0) lines.push(`- keys: ${explicit.keys.join(', ')}`);
    if (explicit.urls.length > 0) lines.push(`- urls: ${explicit.urls.join(', ')}`);
  }

  lines.push(
    '',
    '## Output Submission (`submit_links` Tool)',
    '- Once your <= 12-call investigation budget is spent (or earlier once top leads are verified), immediately call `submit_links` (exposed as `meeting_link_output_submit_links` or `submit_links`) with `{ cues, verified, possibleRelated }` on this turn—do not keep browsing past step limits.',
    '- If `submit_links` returns a validation error, fix the arguments and call `submit_links` again before finishing.',
    '- Only if the `submit_links` tool is unavailable, return ONLY a single JSON object (no surrounding prose) matching:',
    JSON.stringify(
      {
        cues: [
          {
            id: 'cue-1',
            kind: 'implicit_artifact',
            text: 'short description of cue',
            utteranceIds: ['u001'],
          },
        ],
        verified: [
          {
            cueId: 'cue-1',
            relation: 'resolves_reference',
            target: {
              source: 'vault | jira | confluence | docs',
              id: 'unique-id-or-path',
              title: 'Document or ticket title',
              url: null,
              status: null,
              updatedAt: null,
            },
            evidenceQuote: 'verbatim quote from read file or tool result',
            rationale: 'why this link matters for the meeting',
            utteranceIds: ['u001'],
          },
        ],
        possibleRelated: [
          {
            target: {
              source: 'vault | jira | confluence | docs',
              id: 'unique-id-or-path',
              title: 'Possibly related item title',
              url: null,
            },
            rationale: 'brief relevance note',
          },
        ],
      },
      null,
      2,
    ),
  );

  return lines.join('\n');
}

export function extractAgentJson(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, error: 'Agent returned empty output (expected JSON object)' };
  }

  const trimmed = rawText.trim();
  const candidates = [trimmed];

  const fenceMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    const block = fenceMatches[i][1]?.trim();
    if (block) {
      candidates.push(block);
    }
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  let lastErr = null;
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        lastErr = 'JSON root must be an object with cues, verified, and possibleRelated arrays';
        continue;
      }
      return { ok: true, data: parsed };
    } catch (err) {
      lastErr = err.message;
    }
  }

  return { ok: false, error: `Failed to parse JSON from agent response: ${lastErr}` };
}

export function parseAndValidateAgentOutput(rawText) {
  const extracted = extractAgentJson(rawText);
  if (!extracted.ok) {
    return { ok: false, errorSummary: extracted.error };
  }

  const validated = LinksAgentOutputSchema.safeParse(extracted.data);
  if (!validated.success) {
    const issues = validated.error.issues
      .slice(0, 12)
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    return { ok: false, errorSummary: `Schema validation failed: ${issues}` };
  }

  return { ok: true, data: validated.data };
}

export function buildRepairPrompt(errorSummary, { stopReason = null } = {}) {
  return [
    'Your previous response did not match the required JSON schema.',
    ...(stopReason === 'cancelled'
      ? [
          `Previous turn stopReason: ${stopReason} (the turn was interrupted before emitting valid JSON).`,
        ]
      : []),
    `Validation error: ${errorSummary}`,
    '',
    'Do NOT invoke any tools on this turn. Immediately emit ONLY the valid JSON object matching the schema using only the findings already gathered.',
    'Reply ONLY with a single valid JSON object containing top-level keys "cues" (array), "verified" (array), and "possibleRelated" (array).',
    'Required nullable fields on verified[].target: url (string|null), status (string|null), updatedAt (string|null), and verified[].cueId (string|null).',
    'Required nullable field on possibleRelated[].target: url (string|null).',
    'Allowed verified[].relation values: resolves_reference, prior_decision, supersedes_prior, contradicts_prior, duplicate_issue, blocks, background_spec.',
    'Allowed cues[].kind values: implicit_artifact, ungrounded_claim, decision_continuity, action_duplicate, unclear_term.',
    'Do not include any prose outside the JSON.',
  ].join('\n');
}

function collectMinutesUtteranceIds(minutes) {
  const ids = new Set();
  for (const section of minutes?.sections || []) {
    for (const item of section?.items || []) {
      for (const uid of item?.utteranceIds || []) {
        if (typeof uid === 'string' && uid.trim()) {
          ids.add(uid.trim());
        }
      }
    }
  }
  for (const span of minutes?.unclearSpans || []) {
    if (typeof span?.utteranceId === 'string' && span.utteranceId.trim()) {
      ids.add(span.utteranceId.trim());
    }
  }
  return ids;
}

export async function discoverMeetingLinks({
  minutes,
  calendar = null,
  userNotes = '',
  vaultDir = process.cwd(),
  allowedReadRoots = [],
  implicitContext = null,
  agentCmd,
  allowedCommands = DEFAULT_ALLOWED_COMMANDS,
  timeoutMs = 120000,
  maxVerified = HARD_MAX_VERIFIED,
  maxPossibleRelated = HARD_MAX_POSSIBLE_RELATED,
  validUtteranceIds = null,
  signal,
  env = process.env,
  onProgress,
}) {
  const validatedMinutes = MinutesV1Schema.parse(minutes);
  const validatedCalendar = calendar ? CalendarV1Schema.parse(calendar) : null;
  const resolvedVaultDir = path.resolve(vaultDir || process.cwd());

  const discoveryPrompt = buildDiscoveryPrompt({
    minutes: validatedMinutes,
    calendar: validatedCalendar,
    userNotes,
    vaultDir: resolvedVaultDir,
    implicitContext,
  });

  let submitServer = null;
  let acpResult;
  try {
    acpResult = await runAcpSession({
      agentCmd,
      cwd: resolvedVaultDir,
      allowedReadRoots,
      allowedCommands,
      allowedExactToolNames: SUBMIT_LINKS_ALLOWED_TOOL_NAMES,
      timeoutMs,
      signal,
      env,
      onProgress,
      prepareMcpServers: async ({ initResponse }) => {
        const supportsHttp = initResponse?.agentCapabilities?.mcpCapabilities?.http === true;
        submitServer = supportsHttp
          ? await startSubmitLinksHttpServer()
          : await createSubmitLinksStdioServer();
        return {
          mcpServers: [submitServer.mcpServerConfig],
          cleanup: () => submitServer.close(),
        };
      },
      run: async ({ promptAndCollectText }) => {
        const firstTurn = await promptAndCollectText(discoveryPrompt);
        const submitted = submitServer ? await submitServer.getSubmittedPayload() : null;
        if (submitted) {
          return submitted;
        }

        const firstParsed =
          firstTurn.stopReason === 'cancelled' && !firstTurn.text.trim()
            ? {
                ok: false,
                errorSummary:
                  'Agent turn ended with stopReason="cancelled" and empty output (expected JSON object)',
              }
            : parseAndValidateAgentOutput(firstTurn.text);
        if (firstParsed.ok) {
          return firstParsed.data;
        }

        if (typeof onProgress === 'function') {
          try {
            onProgress({
              type: 'schema_repair',
              error: firstParsed.errorSummary,
              stopReason: firstTurn.stopReason ?? null,
            });
          } catch {
            // Ignore progress callback failures
          }
        }

        const repairTurn = await promptAndCollectText(
          buildRepairPrompt(firstParsed.errorSummary, { stopReason: firstTurn.stopReason }),
        );
        const repairedSubmitted = submitServer ? await submitServer.getSubmittedPayload() : null;
        if (repairedSubmitted) {
          return repairedSubmitted;
        }
        const repairedParsed = parseAndValidateAgentOutput(repairTurn.text);
        if (!repairedParsed.ok) {
          const stopDetail = repairTurn.stopReason ? ` (stopReason=${repairTurn.stopReason})` : '';
          throw new Error(
            `ACP agent output failed LinksAgentOutputSchema validation after 1 repair attempt${stopDetail}: ${repairedParsed.errorSummary}`,
          );
        }
        return repairedParsed.data;
      },
    });
  } finally {
    if (submitServer) {
      await submitServer.close();
    }
  }

  const resolvedValidUtteranceIds = validUtteranceIds
    ? new Set(validUtteranceIds)
    : collectMinutesUtteranceIds(validatedMinutes);

  return applyLinksAntiSpamGate(acpResult.result, {
    sessionId: validatedMinutes.sessionId,
    agent: acpResult.agentLabel,
    trace: acpResult.trace,
    maxVerified,
    maxPossibleRelated,
    validUtteranceIds: resolvedValidUtteranceIds,
  });
}
