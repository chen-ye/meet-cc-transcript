import { z } from 'zod';

export const LinkCueKindSchema = z.enum([
  'implicit_artifact',
  'ungrounded_claim',
  'decision_continuity',
  'action_duplicate',
  'unclear_term',
]);

export const LinkRelationSchema = z.enum([
  'resolves_reference',
  'prior_decision',
  'supersedes_prior',
  'contradicts_prior',
  'duplicate_issue',
  'blocks',
  'background_spec',
]);

export const LinkCueSchema = z.object({
  id: z.string(),
  kind: LinkCueKindSchema,
  text: z.string(),
  utteranceIds: z.array(z.string()),
});

export const VerifiedLinkTargetSchema = z.object({
  source: z.string(),
  id: z.string(),
  title: z.string(),
  url: z.string().nullable(),
  status: z.string().nullable(),
  updatedAt: z.string().nullable(),
});

export const VerifiedLinkSchema = z.object({
  cueId: z.string().nullable(),
  relation: LinkRelationSchema,
  target: VerifiedLinkTargetSchema,
  evidenceQuote: z.string(),
  rationale: z.string(),
  utteranceIds: z.array(z.string()),
});

export const PossibleRelatedTargetSchema = z.object({
  source: z.string(),
  id: z.string(),
  title: z.string(),
  url: z.string().nullable(),
});

export const PossibleRelatedLinkSchema = z.object({
  target: PossibleRelatedTargetSchema,
  rationale: z.string(),
});

export const LinksTraceSchema = z.object({
  steps: z.number(),
  toolCalls: z.number(),
  rejectedCount: z.number(),
  durationMs: z.number(),
});

export const LinksAgentOutputSchema = z.object({
  cues: z.array(LinkCueSchema),
  verified: z.array(VerifiedLinkSchema),
  possibleRelated: z.array(PossibleRelatedLinkSchema),
});

export const LinksV1Schema = z.object({
  schemaVersion: z.literal('links.v1'),
  sessionId: z.string(),
  agent: z.string(),
  cues: z.array(LinkCueSchema),
  verified: z.array(VerifiedLinkSchema),
  possibleRelated: z.array(PossibleRelatedLinkSchema),
  trace: LinksTraceSchema,
});
