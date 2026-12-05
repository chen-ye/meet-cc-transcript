import { z } from 'zod';

export const MinutesChatterModeSchema = z.enum(['aside', 'omit', 'keep']);

export const MinutesModalitySchema = z.enum([
  'statement',
  'proposal',
  'decision',
  'action',
  'open_question',
  'aside',
]);

export const MinutesItemSchema = z.object({
  id: z.string(),
  speaker: z.string().nullable(),
  modality: MinutesModalitySchema,
  text: z.string(),
  context: z.string().nullable(),
  owner: z.string().nullable(),
  dueText: z.string().nullable(),
  explicitCommitment: z.boolean().nullable(),
  utteranceIds: z.array(z.string()),
});

export const MinutesSectionSchema = z.object({
  heading: z.string(),
  items: z.array(MinutesItemSchema),
});

export const MinutesUnclearSpanSchema = z.object({
  raw: z.string(),
  utteranceId: z.string(),
  candidates: z.array(z.string()),
});

export const MinutesChunkOutputSchema = z.object({
  sections: z.array(MinutesSectionSchema),
  unclearSpans: z.array(MinutesUnclearSpanSchema),
});

export const MinutesV1Schema = z.object({
  schemaVersion: z.literal('minutes.v1'),
  sessionId: z.string(),
  title: z.string(),
  transcriptUtterancesSha256: z.string(),
  model: z.string(),
  chatterMode: MinutesChatterModeSchema,
  singleSpeakerWarning: z.boolean(),
  verifiedSpeakers: z.array(z.string()),
  sections: z.array(MinutesSectionSchema),
  unclearSpans: z.array(MinutesUnclearSpanSchema),
});
