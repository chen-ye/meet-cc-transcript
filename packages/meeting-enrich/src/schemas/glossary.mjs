import { z } from 'zod';

export const GlossaryMatchSourceSchema = z.enum([
  'confusion-pair',
  'exact',
  'initialism',
  'phonetic',
]);

export const GlossaryMatchSchema = z.object({
  canonical: z.string(),
  abbreviation: z.string().nullable(),
  definition: z.string().nullable(),
  matchedSpan: z.string(),
  utteranceIds: z.array(z.string()),
  score: z.number(),
  matchSource: GlossaryMatchSourceSchema,
});

export const GlossaryV1Schema = z.object({
  schemaVersion: z.literal('glossary.v1'),
  totalIndexed: z.number(),
  matches: z.array(GlossaryMatchSchema),
});
