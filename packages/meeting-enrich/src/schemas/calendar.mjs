import { z } from 'zod';

export const CalendarPersonSchema = z.object({
  name: z.string().nullable(),
  email: z.string().nullable(),
});

export const CalendarAttendeeSchema = z.object({
  name: z.string().nullable(),
  email: z.string().nullable(),
  responseStatus: z.string().nullable(),
  self: z.boolean(),
});

export const CalendarAttachmentSchema = z.object({
  title: z.string().nullable(),
  fileUrl: z.string().nullable(),
  fileId: z.string().nullable(),
  mimeType: z.string().nullable(),
});

export const CalendarV1Schema = z.object({
  schemaVersion: z.literal('calendar.v1'),
  matched: z.boolean(),
  matchType: z.string().nullable(),
  eventId: z.string().nullable(),
  recurringEventId: z.string().nullable(),
  title: z.string().nullable(),
  startTime: z.number().nullable(),
  endTime: z.number().nullable(),
  organizer: CalendarPersonSchema.nullable(),
  attendees: z.array(CalendarAttendeeSchema),
  description: z.string().nullable(),
  htmlLink: z.string().nullable(),
  location: z.string().nullable(),
  attachments: z.array(CalendarAttachmentSchema),
  links: z.array(z.string()),
});
