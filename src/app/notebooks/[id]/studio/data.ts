import type { ErrorBody } from "@/lib/studio-outputs/http";
import type {
  CreateStudioOutputInput,
  StudioOutputType,
} from "@/lib/studio-outputs/options";
import type {
  StudioOutputListEntry,
  StudioOutputView,
} from "@/lib/studio-outputs/queries";

import { FetchError } from "../sources/data";

// The studio panel's client data (task 3.5): the outputs' list, polled while one is being
// made, one output for its viewer, and the calls that change them. Dates come back as
// Dates (revived from the JSON), so a viewer gets the server's StudioOutputView as it is.

export type { StudioOutputListEntry, StudioOutputView };
export type OutputStatus = StudioOutputListEntry["status"];

export const POLL_MS = 2000;

export const outputsKey = (notebookId: string) =>
  `/api/notebooks/${notebookId}/studio/outputs`;
export const outputKey = (id: string) => `/api/studio-outputs/${id}`;

export function isActive(status: OutputStatus): boolean {
  return status === "queued" || status === "running";
}

/** Poll while an output is queued or running. */
export function outputsInterval(list: readonly { status: OutputStatus }[] | undefined) {
  return list?.some((entry) => isActive(entry.status)) ? POLL_MS : 0;
}

type Dated = { createdAt: Date | string; updatedAt: Date | string };

function revive<T extends Dated>(entry: T): T {
  return {
    ...entry,
    createdAt: new Date(entry.createdAt),
    updatedAt: new Date(entry.updatedAt),
  };
}

/** A refused call's message for the user, and the options it is about. */
export class StudioRequestError extends FetchError {
  constructor(
    status: number,
    message: string,
    readonly code: string | null = null,
    readonly fields: Record<string, string> = {},
  ) {
    super(status, message);
    this.name = "StudioRequestError";
  }
}

async function request(url: string, init: RequestInit = {}): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { cache: "no-store", ...init });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new StudioRequestError(0, "Couldn't reach the server, try again");
  }
  if (response.ok) return response;
  const body = (await response.json().catch(() => null)) as Partial<ErrorBody> | null;
  throw new StudioRequestError(
    response.status,
    body?.message ??
      (response.status === 401
        ? "You're signed out."
        : "Something went wrong, try again"),
    body?.error ?? null,
    body?.fields ?? {},
  );
}

function json(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export async function fetchOutputs(url: string): Promise<StudioOutputListEntry[]> {
  const list = (await (await request(url)).json()) as StudioOutputListEntry[];
  return list.map(revive);
}

export async function fetchOutput(url: string): Promise<StudioOutputView> {
  return revive((await (await request(url)).json()) as StudioOutputView);
}

export async function createOutput(
  notebookId: string,
  input: CreateStudioOutputInput,
): Promise<StudioOutputView> {
  const response = await request(outputsKey(notebookId), json("POST", input));
  return revive((await response.json()) as StudioOutputView);
}

export async function renameOutput(
  id: string,
  title: string,
): Promise<StudioOutputListEntry> {
  const response = await request(outputKey(id), json("PATCH", { title }));
  return revive((await response.json()) as StudioOutputListEntry);
}

export async function retryOutput(id: string): Promise<StudioOutputListEntry> {
  const response = await request(`${outputKey(id)}/retry`, { method: "POST" });
  return revive((await response.json()) as StudioOutputListEntry);
}

export async function deleteOutput(id: string): Promise<void> {
  await request(outputKey(id), { method: "DELETE" });
}

/** The list with `entry` in it: replaced where it was, else first (the newest). */
export function withEntry(
  list: readonly StudioOutputListEntry[],
  entry: StudioOutputListEntry,
): StudioOutputListEntry[] {
  return list.some((item) => item.id === entry.id)
    ? list.map((item) => (item.id === entry.id ? entry : item))
    : [entry, ...list];
}

/**
 * The list with a changed output (a rename's or retry's answer) in its place: not added
 * when it's gone from the list (deleted meanwhile), and not over a newer state a poll
 * brought while the answer was on its way.
 */
export function withUpdate(
  list: readonly StudioOutputListEntry[],
  entry: StudioOutputListEntry,
): StudioOutputListEntry[] {
  return list.map((item) =>
    item.id === entry.id && entry.updatedAt.getTime() >= item.updatedAt.getTime()
      ? entry
      : item,
  );
}

/** What the list says about an output's state, on one line. */
export function statusText(
  entry: Pick<StudioOutputListEntry, "status" | "progress" | "error">,
): string {
  switch (entry.status) {
    case "queued":
      return "Waiting to start…";
    case "running": {
      const progress = entry.progress;
      if (!progress) return "Starting…";
      const counts =
        progress.done !== undefined && progress.total !== undefined
          ? ` ${progress.done}/${progress.total}`
          : "";
      return `${progress.step}${counts}…`;
    }
    case "failed":
      return entry.error ?? "This couldn't be made.";
    case "ready":
      return "Ready";
  }
}

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
];

/** "5 minutes ago", "just now". */
export function age(date: Date, now: Date = new Date()): string {
  const seconds = Math.round((now.getTime() - date.getTime()) / 1000);
  const format = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  for (const [unit, size] of UNITS) {
    if (seconds >= size) return format.format(-Math.floor(seconds / size), unit);
  }
  return "just now";
}

export function sourcesText(count: number): string {
  return count === 1 ? "1 source" : `${count} sources`;
}

export type { StudioOutputType };
