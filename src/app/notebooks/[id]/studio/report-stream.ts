import { parseJsonEventStream, uiMessageChunkSchema } from "ai";

import type { ChatCitation } from "@/lib/db/schema";
import type { ErrorBody } from "@/lib/studio-outputs/http";
import type { ReportRequest, ReportType } from "@/lib/studio/reports";

// A studio report (task 3.4's route, /api/notebooks/[id]/studio/report) as the studio
// panel reads it: the note's ID from the X-Note-Id header as soon as the response
// starts (the note is then in the sources panel's list, being written), the text as it
// streams, then done or an error for the user. The route's stream is a UI message stream
// (SSE): text deltas, then the text as stored (`data-stored`: links checked against the
// passages), the citations and `finish`, or an `error` chunk.

export type { ReportType };
export type ReportInput = ReportRequest;

export const REPORT_LABELS: Record<ReportType, string> = {
  faq: "FAQ",
  study_guide: "Study guide",
  briefing: "Briefing doc",
  timeline: "Timeline",
  custom: "Custom report",
};

export const REPORT_DESCRIPTIONS: Record<ReportType, string> = {
  faq: "The questions a reader would ask, answered",
  study_guide: "Key concepts, a quiz with answers, a glossary",
  briefing: "The main points and quotes for a busy reader",
  timeline: "The dated events in order, and who's who",
  custom: "A format you describe",
};

export const REPORT_ORDER: ReportType[] = [
  "briefing",
  "study_guide",
  "faq",
  "timeline",
  "custom",
];

export type ReportResult =
  | {
      ok: true;
      noteId: string;
      // The stored text when the server sent it (`checked`), else the streamed one.
      text: string;
      checked: boolean;
      citations: ChatCitation[];
    }
  | { ok: false; noteId: string | null; message: string; aborted?: true };

export type ReportHandlers = {
  signal?: AbortSignal;
  // The note exists: the sources panel can show it.
  onNote?: (noteId: string) => void;
  // The text so far.
  onText?: (text: string) => void;
  fetch?: typeof fetch;
};

const UNREACHABLE = "Couldn't reach the server, try again";
const CUT_OFF = "The report stopped before it was done. Try again.";

export function reportUrl(notebookId: string): string {
  return `/api/notebooks/${notebookId}/studio/report`;
}

/** Starts a report and reads it to its end; never throws. */
export async function runReport(
  notebookId: string,
  input: ReportInput,
  handlers: ReportHandlers = {},
): Promise<ReportResult> {
  const { signal } = handlers;
  const call = handlers.fetch ?? fetch;
  let response: Response;
  try {
    response = await call(reportUrl(notebookId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal,
    });
  } catch {
    return signal?.aborted
      ? { ok: false, noteId: null, message: "Stopped.", aborted: true }
      : { ok: false, noteId: null, message: UNREACHABLE };
  }
  if (!response.ok || !response.body) {
    const body = (await response.json().catch(() => null)) as Partial<ErrorBody> | null;
    const message =
      body?.message ??
      (response.status === 401
        ? "You're signed out."
        : "Something went wrong, try again");
    return { ok: false, noteId: null, message };
  }

  const noteId = response.headers.get("x-note-id");
  if (noteId) handlers.onNote?.(noteId);
  let text = "";
  let stored: string | null = null;
  let citations: ChatCitation[] = [];
  let error: string | null = null;
  let finished = false;
  const reader = parseJsonEventStream({
    stream: response.body,
    schema: uiMessageChunkSchema,
  }).getReader();
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- a stream is read one chunk at a time
      const { done, value } = await reader.read();
      if (done) break;
      if (!value.success) continue;
      const chunk = value.value;
      if (chunk.type === "text-delta") {
        text += chunk.delta;
        handlers.onText?.(text);
      } else if (chunk.type === "data-stored" && typeof chunk.data === "string") {
        stored = chunk.data;
      } else if (chunk.type === "data-citations" && Array.isArray(chunk.data)) {
        citations = chunk.data as ChatCitation[];
      } else if (chunk.type === "error") {
        error = chunk.errorText;
      } else if (chunk.type === "finish") {
        finished = true;
      }
    }
  } catch {
    if (signal?.aborted) {
      return { ok: false, noteId, message: "Stopped.", aborted: true };
    }
    return { ok: false, noteId, message: CUT_OFF };
  }
  if (signal?.aborted) return { ok: false, noteId, message: "Stopped.", aborted: true };
  if (error !== null) return { ok: false, noteId, message: error };
  if (!finished || !noteId) return { ok: false, noteId, message: CUT_OFF };
  return {
    ok: true,
    noteId,
    text: stored ?? text,
    checked: stored !== null,
    citations,
  };
}
