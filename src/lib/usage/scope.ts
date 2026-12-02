import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

// Who a model call is for and what it does, without passing it through every function on
// the way: the chat and report routes set it (`withUsage`), the worker sets it around each
// job (its owner looked up on the first call). The budget's rows carry it; a call outside
// any scope still counts against the global budget, as "unscoped" and nobody's.

export type UsageScope = {
  // The job type ("ingest-source", "studio-audio"), "chat", "studio-report", ...
  feature: string;
  // Who the calls are for. With `owner`: whom they started for, when the lookup finds
  // nobody (what they work on was deleted meanwhile): they still count to that user's
  // share, never to nobody's (security review LIMITS-1).
  userId?: string | null;
  // Looked up for each call: the owner of the notebook the calls are about (which changes
  // hands when a guest signs in while a job or an answer runs; review 6.1 #3).
  owner?: () => Promise<string | null>;
  // What the calls' traces name besides the feature (src/lib/ai/telemetry.ts): IDs only.
  // A job's user is its owner when it started; the budget looks it up for each call.
  trace?: { userId?: string | null; notebookId?: string | null; jobId?: string };
};

// A model call's trace context, known when the call is made.
export type TraceScope = {
  feature: string;
  userId?: string;
  notebookId?: string;
  jobId?: string;
};

export type ResolvedScope = { feature: string; userId: string | null };

type State = { scope: UsageScope };

const storage = new AsyncLocalStorage<State>();

const UNSCOPED: ResolvedScope = { feature: "unscoped", userId: null };

/** Runs `run` with the scope; the model calls it makes (also later, async) count to it. */
export function withUsage<T>(scope: UsageScope, run: () => T): T {
  return storage.run({ scope }, run);
}

/**
 * The current scope, to be resolved later: a stream's later steps and its tools' calls run
 * where the stream is read, which may be outside the scope it was started in. The model
 * helpers (src/lib/ai) capture it when they're called and use it for every call they make.
 */
export function captureScope(): () => Promise<ResolvedScope> {
  const state = storage.getStore();
  return () => resolveState(state);
}

/** What the current scope tells a model call's trace; "unscoped" outside any. */
export function currentTrace(): TraceScope {
  const scope = storage.getStore()?.scope;
  if (!scope) return { feature: UNSCOPED.feature };
  const userId = scope.trace?.userId ?? scope.userId;
  const { notebookId, jobId } = scope.trace ?? {};
  return {
    feature: scope.feature,
    ...(userId && { userId }),
    ...(notebookId && { notebookId }),
    ...(jobId && { jobId }),
  };
}

/** Runs `run` in a captured scope's state again (a tool's execute, called by a stream). */
export function bindScope<A extends unknown[], R>(
  run: (...args: A) => R,
): (...args: A) => R {
  const state = storage.getStore();
  if (!state) return run;
  return (...args) => storage.run(state, () => run(...args));
}

async function resolveState(state: State | undefined): Promise<ResolvedScope> {
  if (!state) return UNSCOPED;
  const { scope } = state;
  const started = scope.userId ?? null;
  if (!scope.owner) return { feature: scope.feature, userId: started };
  // A failed lookup counts the call to whom it started for rather than failing it.
  const owner = await scope.owner().catch((error: unknown) => {
    console.warn("Could not find whose a model call is", error);
    return null;
  });
  return { feature: scope.feature, userId: owner ?? started };
}
