"use server";

import { z, ZodError } from "zod";

import { WebSearchUnavailableError } from "@/lib/ai";
import { requireUser } from "@/lib/auth/session";
import { NotFoundError } from "@/lib/notebooks/access";
import { LimitError } from "@/lib/usage/errors";
import { fieldIssues, urlIssues, type LineError } from "@/lib/sources/errors";
import { discoverSources } from "@/lib/sources/discover";
import type { DiscoveredSource } from "@/lib/sources/discover-contract";
import {
  addTextSource,
  addUrlSources,
  removeSource,
  renameSource,
  retrySource,
  setAllSourcesSelected,
  setSourceNote,
  setSourceSelected,
  SourceLimitError,
  SourceNotFoundError,
} from "@/lib/sources/queries";

// The sources panel's changes. Like the notebook actions (./notebooks.ts): public POST
// endpoints, each checks the session and takes its input as unknown; the queries check
// the owner. Nothing is revalidated: the panel's list is client data (SWR), which the
// panel refreshes after each call and polls while anything is pending.

type Failure = { ok: false; error: string; notFound?: true };
export type SourceActionResult = { ok: true } | Failure;
export type AddUrlsResult =
  { ok: true; added: number } | (Failure & { lines?: LineError[] });
export type DiscoverResult = { ok: true; results: DiscoveredSource[] } | Failure;
export type AddTextResult =
  { ok: true; id: string } | (Failure & { fields?: { title?: string; text?: string } });

const NOTEBOOK_GONE = "This notebook no longer exists.";
const SOURCE_GONE = "This source no longer exists.";
const INVALID = "Invalid input";

// The client sends whatever it has; the shapes are checked here, the values (URLs,
// titles, limits) by the queries, whose ZodErrors become the form's messages.
const notebookRef = z.object({ notebookId: z.string() });
const sourceRef = z.object({ id: z.string() });
const urlsInput = notebookRef.extend({ urls: z.array(z.string()).max(1000) });
const discoverInput = notebookRef.extend({ query: z.string().max(10_000) });
const textInput = notebookRef.extend({
  title: z.string().optional(),
  text: z.string(),
});
const renameInput = sourceRef.extend({ title: z.string() });
const noteInput = sourceRef.extend({ note: z.string() });
const selectInput = sourceRef.extend({ selected: z.boolean() });
const selectAllInput = notebookRef.extend({ selected: z.boolean() });

// A missing source is checked first: SourceNotFoundError is a NotFoundError too.
function known(error: unknown): Failure | null {
  if (error instanceof SourceNotFoundError) {
    return { ok: false, error: SOURCE_GONE, notFound: true };
  }
  if (error instanceof NotFoundError) {
    return { ok: false, error: NOTEBOOK_GONE, notFound: true };
  }
  if (error instanceof SourceLimitError) return { ok: false, error: error.message };
  // The rate limit and the daily budget.
  if (error instanceof LimitError) return { ok: false, error: error.message };
  return null;
}

async function change(run: () => Promise<unknown>): Promise<SourceActionResult> {
  try {
    await run();
    return { ok: true };
  } catch (error) {
    const failure = known(error);
    if (failure) return failure;
    if (error instanceof ZodError) {
      return { ok: false, error: error.issues[0]?.message ?? INVALID };
    }
    throw error;
  }
}

export async function addUrlSourcesAction(input: unknown): Promise<AddUrlsResult> {
  const user = await requireUser();
  const parsed = urlsInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  const { notebookId, urls } = parsed.data;
  try {
    const rows = await addUrlSources(user.id, notebookId, urls);
    return { ok: true, added: rows.length };
  } catch (error) {
    const failure = known(error);
    if (failure) return failure;
    if (error instanceof ZodError) {
      const { lines, error: general } = urlIssues(error);
      return {
        ok: false,
        error: general ?? "Some of the URLs can't be added.",
        lines,
      };
    }
    throw error;
  }
}

// The search's own failures (the provider down, an answer that doesn't fit the schema)
// are thrown on: logged by Next, and the dialog says the search failed.
export async function discoverSourcesAction(input: unknown): Promise<DiscoverResult> {
  const user = await requireUser();
  const parsed = discoverInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  const { notebookId, query } = parsed.data;
  try {
    return { ok: true, results: await discoverSources(user.id, notebookId, query) };
  } catch (error) {
    const failure = known(error);
    if (failure) return failure;
    if (error instanceof ZodError) {
      return { ok: false, error: error.issues[0]?.message ?? INVALID };
    }
    if (error instanceof WebSearchUnavailableError) {
      return { ok: false, error: "Web search isn't available here." };
    }
    throw error;
  }
}

export async function addTextSourceAction(input: unknown): Promise<AddTextResult> {
  const user = await requireUser();
  const parsed = textInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  const { notebookId, title, text } = parsed.data;
  try {
    const row = await addTextSource(user.id, notebookId, { title, text });
    return { ok: true, id: row.id };
  } catch (error) {
    const failure = known(error);
    if (failure) return failure;
    if (error instanceof ZodError) {
      const { fields, error: general } = fieldIssues(error, ["title", "text"] as const);
      return {
        ok: false,
        error: general ?? Object.values(fields)[0] ?? INVALID,
        fields,
      };
    }
    throw error;
  }
}

export async function retrySourceAction(input: unknown): Promise<SourceActionResult> {
  const user = await requireUser();
  const parsed = sourceRef.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  return change(() => retrySource(user.id, parsed.data.id));
}

export async function removeSourceAction(input: unknown): Promise<SourceActionResult> {
  const user = await requireUser();
  const parsed = sourceRef.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  return change(() => removeSource(user.id, parsed.data.id));
}

export async function renameSourceAction(input: unknown): Promise<SourceActionResult> {
  const user = await requireUser();
  const parsed = renameInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  const { id, title } = parsed.data;
  return change(() => renameSource(user.id, id, title));
}

export async function setSourceNoteAction(input: unknown): Promise<SourceActionResult> {
  const user = await requireUser();
  const parsed = noteInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  const { id, note } = parsed.data;
  return change(() => setSourceNote(user.id, id, note));
}

export async function setSourceSelectedAction(
  input: unknown,
): Promise<SourceActionResult> {
  const user = await requireUser();
  const parsed = selectInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  const { id, selected } = parsed.data;
  return change(() => setSourceSelected(user.id, id, selected));
}

export async function setAllSourcesSelectedAction(
  input: unknown,
): Promise<SourceActionResult> {
  const user = await requireUser();
  const parsed = selectAllInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  const { notebookId, selected } = parsed.data;
  return change(() => setAllSourcesSelected(user.id, notebookId, selected));
}
