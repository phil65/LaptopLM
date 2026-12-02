import "server-only";

import { z } from "zod";

import { NotFoundError } from "@/lib/notebooks/access";
import { LimitError, limitResponse } from "@/lib/usage/errors";

import type { CreateStudioOutputInput } from "./options";
import {
  createStudioOutput,
  deleteStudioOutput,
  getStudioOutput,
  listStudioOutputs,
  renameStudioOutput,
  retryStudioOutput,
  StudioOutputError,
  StudioOutputLimitError,
  type StudioOutputLimits,
} from "./queries";

// The studio outputs' routes after their origin and session checks (task 3.5): the
// notebook's list and new outputs (/api/notebooks/[id]/studio/outputs), one output with
// its content, its rename and delete (/api/studio-outputs/[id]), a retry
// (/api/studio-outputs/[id]/retry). The queries check the owner; here the bodies are
// read (capped), validated, and each refusal becomes a status with a message for the UI:
// `{ error, message, fields? }`, `fields` naming the option a message is about.

// Every option at its limit, every character escaped as \uXXXX: under 10 KB.
const MAX_BODY_BYTES = 16 * 1024;

export type ErrorBody = {
  error: string;
  message: string;
  fields?: Record<string, string>;
};

function errorResponse(status: number, body: ErrorBody): Response {
  return Response.json(body, { status });
}

const NO_STORE = { "Cache-Control": "private, no-store" };

class BodyTooLarge extends Error {}

// Capped while streaming, before anything is parsed (as the report route reads its body).
async function readJson(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? Number.NaN);
  if (length > MAX_BODY_BYTES) throw new BodyTooLarge();
  if (!request.body) throw new SyntaxError("No body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a stream is read one chunk at a time
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      // oxlint-disable-next-line no-await-in-loop -- the loop ends here
      await reader.cancel();
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
}

/** An option's issues by its name (`options.customize` → `customize`), first one each. */
export function optionIssues(error: z.ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const [first, name] = issue.path;
    if (first !== "options" || typeof name !== "string") continue;
    fields[name] ??= issue.message;
  }
  return fields;
}

// What every route maps the same way; anything else is a bug and goes on to Next.
function refusal(error: unknown, notFound: string): Response {
  if (error instanceof BodyTooLarge) {
    return errorResponse(413, {
      error: "too-large",
      message: "The request is too large.",
    });
  }
  if (error instanceof SyntaxError) {
    return errorResponse(400, {
      error: "bad-request",
      message: "The request is malformed.",
    });
  }
  if (error instanceof z.ZodError) {
    const fields = optionIssues(error);
    const message = Object.values(fields)[0] ?? "The request is malformed.";
    return errorResponse(400, {
      error: "bad-request",
      message,
      ...(Object.keys(fields).length > 0 && { fields }),
    });
  }
  if (error instanceof NotFoundError) {
    return errorResponse(404, { error: "not-found", message: notFound });
  }
  // The user's rate and quotas, the daily budget.
  if (error instanceof LimitError) return limitResponse(error);
  if (error instanceof StudioOutputLimitError) {
    return errorResponse(429, { error: "limit", message: error.message });
  }
  if (error instanceof StudioOutputError) {
    return errorResponse(409, { error: "refused", message: error.message });
  }
  throw error;
}

const NOTEBOOK_GONE = "Notebook not found";
const OUTPUT_GONE = "This output no longer exists.";

/** GET the notebook's outputs, newest first, without their content. */
export async function listOutputsResponse(
  userId: string,
  notebookId: string,
): Promise<Response> {
  try {
    return Response.json(await listStudioOutputs(userId, notebookId), {
      headers: NO_STORE,
    });
  } catch (error) {
    return refusal(error, NOTEBOOK_GONE);
  }
}

/**
 * POST a new output: the body is `createStudioOutputInput` (type and options). 201 with
 * the output; 400 for invalid options (`fields`), 404, 409 without a ticked ready
 * source, 429 over the cap on outputs in progress, the user's rate or quota (audio
 * overviews a day) or the daily budget.
 */
export async function createOutputResponse(
  userId: string,
  notebookId: string,
  request: Request,
  limits: StudioOutputLimits = {},
): Promise<Response> {
  try {
    const body = await readJson(request);
    // Unknown until createStudioOutput parses it (createStudioOutputInput).
    const input = body as CreateStudioOutputInput;
    const output = await createStudioOutput(userId, notebookId, input, limits);
    return Response.json(output, { status: 201 });
  } catch (error) {
    return refusal(error, NOTEBOOK_GONE);
  }
}

/** GET one output with its content, for its viewer. */
export async function outputResponse(userId: string, id: string): Promise<Response> {
  try {
    return Response.json(await getStudioOutput(userId, id), { headers: NO_STORE });
  } catch (error) {
    return refusal(error, OUTPUT_GONE);
  }
}

const renameInput = z.strictObject({ title: z.string().max(10_000) });

/** PATCH `{ title }`: 409 while it's being made (its job names it) or for a blank title. */
export async function renameOutputResponse(
  userId: string,
  id: string,
  request: Request,
): Promise<Response> {
  try {
    const { title } = renameInput.parse(await readJson(request));
    return Response.json(await renameStudioOutput(userId, id, title));
  } catch (error) {
    return refusal(error, OUTPUT_GONE);
  }
}

/** DELETE: 204, also while its job runs (the job then stores nothing). */
export async function deleteOutputResponse(
  userId: string,
  id: string,
): Promise<Response> {
  try {
    await deleteStudioOutput(userId, id);
    return new Response(null, { status: 204 });
  } catch (error) {
    return refusal(error, OUTPUT_GONE);
  }
}

/** POST a retry of a failed output: 409 for one that isn't failed, 429 over the cap. */
export async function retryOutputResponse(
  userId: string,
  id: string,
  limits: StudioOutputLimits = {},
): Promise<Response> {
  try {
    return Response.json(await retryStudioOutput(userId, id, limits));
  } catch (error) {
    return refusal(error, OUTPUT_GONE);
  }
}
