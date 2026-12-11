import { z } from "zod";

export const DAEMON_TIMELINE_PAGE_SIZE = 32;

export const DaemonTimelineEntrySchema = z.object({
  cursor: z.int().positive(),
  executionId: z.uuid(),
  turnId: z.string().nullable(),
  timestamp: z.iso.datetime({ offset: true }),
  type: z.enum(["prompt", "message", "tool", "result"]),
  text: z.string(),
  source: z.enum(["host", "codex"]),
});
export const DaemonTimelinePageSchema = z.object({
  status: z.enum(["available", "expired"]),
  events: z.array(DaemonTimelineEntrySchema).max(DAEMON_TIMELINE_PAGE_SIZE),
  cursor: z.int().nonnegative(),
  hasMore: z.boolean(),
  live: z.boolean(),
});
export type DaemonTimelineEntry = z.infer<typeof DaemonTimelineEntrySchema>;
export type DaemonTimelinePage = z.infer<typeof DaemonTimelinePageSchema>;
