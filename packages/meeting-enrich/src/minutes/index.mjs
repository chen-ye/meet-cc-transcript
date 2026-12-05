import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

export {
  DEFAULT_MAX_BACKCHANNEL_WORDS,
  DEFAULT_MAX_WORDS_PER_TURN,
  countWords,
  lacksTerminalPunctuation,
  normalizeTurns,
  startsLowercase,
} from './normalize.mjs';

export {
  APPLE_BASELINE_CONTEXT_SIZE,
  APPLE_CHUNK_CHARS,
  APPLE_MAX_CHUNK_CHARS,
  DEFAULT_LARGE_CHUNK_CHARS,
  DEFAULT_OVERLAP_TURNS,
  chunkNormalizedTurns,
  filterGlossaryForChunk,
  formatTurnForPrompt,
  inert,
  resolveAppleChunkChars,
  resolveAppleContextSize,
  resolveChunkBudget,
} from './chunker.mjs';

export {
  buildParticipantCatalog,
  computeSingleSpeakerWarning,
  resolveVerifiedParticipant,
  verifyMinutes,
} from './verify.mjs';

export { renderMinutesMarkdown } from './render.mjs';

export {
  buildMinutesChunkPrompt,
  buildMinutesSystemPrompt,
  extractUserNotesText,
  formatEnrichError,
  generateMeetingMinutes,
} from './extract.mjs';

export { VALID_SUMMARIZE_PRESETS, normalizeSummarizePreset } from '../summarize/prompts.mjs';

export async function writeFileAtomic(targetPath, content) {
  const absPath = path.resolve(targetPath);
  await fsp.mkdir(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsp.writeFile(tmpPath, content, 'utf8');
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
