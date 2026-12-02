import "server-only";

import { reserve, settle, type Settlement } from "./budget";
import type { ResolvedScope } from "./scope";

// The one way a paid call is made (task 6.1): `start` reserves its estimate (or throws the
// budget's LimitError), the handle settles it with what it cost. src/lib/ai wraps every
// model in it (./metered.ts there), ingestion its document conversions.

export type MeteredCall = {
  model: string;
  // USD, before the call.
  estimate: number;
  // Who it's for: captured where the call was asked for (src/lib/usage/scope.ts).
  scope: () => Promise<ResolvedScope>;
};

export type MeterHandle = {
  // Once; a later call does nothing. Never throws: a failed write is logged, and the
  // reservation expires.
  settle(settlement: Settlement): Promise<void>;
};

export type Meter = { start(call: MeteredCall): Promise<MeterHandle> };

export const dbMeter: Meter = {
  async start(call) {
    const { feature, userId } = await call.scope();
    const id = await reserve({
      userId,
      feature,
      model: call.model,
      estimate: call.estimate,
    });
    return onceHandle((settlement) => settle(id, settlement));
  },
};

export function onceHandle(
  write: (settlement: Settlement) => Promise<void>,
): MeterHandle {
  let done = false;
  return {
    async settle(settlement) {
      if (done) return;
      done = true;
      try {
        await write(settlement);
      } catch (error) {
        console.error("Could not settle a model call's usage", error);
      }
    },
  };
}

/**
 * `run` as a metered call: reserved before, settled with `settlement(result)` after, or
 * with `onError(error)` when it throws (what a failed call may still have cost).
 */
export async function metered<T>(
  meter: Meter,
  call: MeteredCall,
  run: () => Promise<T>,
  settlement: (result: T) => Settlement,
  onError: (error: unknown) => Settlement,
): Promise<T> {
  const handle = await meter.start(call);
  let result: T;
  try {
    result = await run();
  } catch (error) {
    await handle.settle(onError(error));
    throw error;
  }
  let cost: Settlement;
  try {
    cost = settlement(result);
  } catch (error) {
    // A bug in the pricing mustn't lose the call's result: its estimate stands.
    console.error("Could not price a model call", error);
    cost = { cost: call.estimate };
  }
  await handle.settle(cost);
  return result;
}
