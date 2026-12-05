import path from 'node:path';
import { formatUtteranceCitation } from '../input.mjs';

function yamlQuote(value) {
  return JSON.stringify(String(value ?? ''));
}

function stripMdExt(filePath) {
  const trimmed = String(filePath || '').trim();
  if (!trimmed) return '';
  const posix = trimmed.split(path.sep).join('/');
  return posix.endsWith('.md') ? posix.slice(0, -3) : posix;
}

const OWNER_MODALITIES = new Set(['action', 'proposal', 'decision']);

function formatItemLine(item, citationOpts, utteranceById) {
  const citations = (item.utteranceIds || [])
    .map((id) => {
      const utt = utteranceById.get(id);
      return formatUtteranceCitation(utt || id, citationOpts);
    })
    .join(', ');

  const modalityTag = `**[${item.modality}]**`;
  const speakerPrefix = item.speaker ? `**${item.speaker}:** ` : '';

  const metaParts = [];
  if (item.owner && OWNER_MODALITIES.has(item.modality)) {
    metaParts.push(`Owner: ${item.owner}`);
  }
  if (item.dueText) {
    metaParts.push(`Due: ${item.dueText}`);
  }
  if (item.modality === 'action' && item.explicitCommitment === false) {
    metaParts.push('suggested');
  }
  const metaSuffix = metaParts.length > 0 ? ` *(${metaParts.join('; ')})*` : '';
  const citationSuffix = citations ? ` (${citations})` : '';

  const lines = [`- ${modalityTag} ${speakerPrefix}${item.text}${metaSuffix}${citationSuffix}`];
  if (item.context) {
    lines.push(`  - *Context:* ${item.context}`);
  }
  return lines.join('\n');
}

export function renderMinutesMarkdown(
  minutes,
  {
    transcript = null,
    citationStyle = 'auto',
    obsidianRoot = '',
    transcriptRelPath = '',
    artifactsDir = '',
    transcriptPath = '',
    relTranscriptTarget = '',
  } = {},
) {
  const utteranceById = new Map();
  for (const u of transcript?.utterances || []) {
    if (u?.utteranceId) {
      utteranceById.set(u.utteranceId, u);
    }
  }

  let resolvedTranscriptPath = transcriptPath;
  let resolvedRelTarget = relTranscriptTarget;

  if (!resolvedTranscriptPath && obsidianRoot && transcriptRelPath) {
    resolvedTranscriptPath = path.resolve(obsidianRoot, transcriptRelPath);
  }
  if (!resolvedRelTarget && citationStyle === 'obsidian' && transcriptRelPath && !obsidianRoot) {
    resolvedRelTarget = stripMdExt(transcriptRelPath);
  }

  const citationOpts = {
    citationStyle,
    sessionId: minutes.sessionId,
    obsidianRoot,
    artifactsDir,
    transcriptPath: resolvedTranscriptPath,
    relTranscriptTarget: resolvedRelTarget,
  };

  const lines = [
    '---',
    `schema_version: ${minutes.schemaVersion}`,
    `session_id: ${yamlQuote(minutes.sessionId)}`,
    `title: ${yamlQuote(minutes.title)}`,
    `model: ${yamlQuote(minutes.model)}`,
    `chatter_mode: ${minutes.chatterMode}`,
    `single_speaker_warning: ${minutes.singleSpeakerWarning ? 'true' : 'false'}`,
    `transcript_sha256: ${minutes.transcriptUtterancesSha256}`,
  ];

  if (Array.isArray(minutes.verifiedSpeakers) && minutes.verifiedSpeakers.length > 0) {
    lines.push('verified_speakers:');
    for (const sp of minutes.verifiedSpeakers) {
      lines.push(`  - ${yamlQuote(sp)}`);
    }
  } else {
    lines.push('verified_speakers: []');
  }
  lines.push('---', '');

  if (minutes.singleSpeakerWarning) {
    lines.push(
      '> [!warning] Single-Speaker Audio Warning',
      '> Only one distinct speaker was detected across 5 or more utterances. Remote participant audio may have been missing or unattributed.',
      '',
    );
  }

  if (Array.isArray(minutes.sections) && minutes.sections.length > 0) {
    for (const section of minutes.sections) {
      lines.push(`## ${section.heading}`);
      for (const item of section.items || []) {
        lines.push(formatItemLine(item, citationOpts, utteranceById));
      }
      lines.push('');
    }
  } else {
    lines.push('> *No minutes items extracted.*', '');
  }

  if (Array.isArray(minutes.unclearSpans) && minutes.unclearSpans.length > 0) {
    lines.push('## Unclear Spans');
    for (const span of minutes.unclearSpans) {
      const utt = utteranceById.get(span.utteranceId);
      const cite = formatUtteranceCitation(utt || span.utteranceId, citationOpts);
      const candText =
        Array.isArray(span.candidates) && span.candidates.length > 0
          ? span.candidates.join(', ')
          : 'none';
      lines.push(`- ${yamlQuote(span.raw)} (${cite}) — candidates: ${candText}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}
