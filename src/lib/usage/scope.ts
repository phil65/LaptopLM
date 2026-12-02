import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

// Who a model call is for and what it does, without passing it through every function on
// the way: the chat and report routes set it (`withUsage`), the worker sets it around each
// job (its owner looked up on the first call). The budget's rows carry it; a call outside
// any scope still counts against the global budget, as "unscoped" and nobody's.

export type UsageScope = {
  // The job type ("ingest-source", "studio-audio"), "chat", "studio-report", ...
  feature: string;
  userId?: string | null;
  // Looked up on first use and kept: a job's owner, through its notebook.
  owner?: () => Promise<string | null>;
};

export type ResolvedScope = { feature: string; userId: string | null };

type State = { scope: UsageScope; user?: Promise<string | null> };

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
  if (scope.userId !== undefined || !scope.owner) {
    return { feature: scope.feature, userId: scope.userId ?? null };
  }
  // The owner is the same for the whole job: looked up once; a failed lookup counts the
  // call as nobody's rather than failing it.
  state.user ??= scope.owner().catch((error: unknown) => {
    console.warn("Could not find whose a model call is", error);
    return null;
  });
  return { feature: scope.feature, userId: await state.user };
}
