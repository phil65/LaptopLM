import "server-only";

import type { TraceScope } from "@/lib/usage/scope";

// The AI SDK's telemetry for every call createAi makes (./index.ts). The SDK publishes
// each call's lifecycle on the `ai:telemetry` tracing channel, which Sentry's Vercel AI
// integration turns into OpenTelemetry GenAI spans (src/lib/observability.ts): an
// `invoke_agent <functionId>` span per generateText/streamText, a `generate_content`
// span per model call, an `execute_tool` span per tool call.
//
// Telemetry is the SDK's default as soon as anything listens, prompts and outputs
// included; so it's set on every call here: named by its feature (the budget's
// `feature`: chat, ingest-source, notebook-summary, studio-<type>, ...), with the
// user's, notebook's and job's IDs, and without the text unless `content` is on.

export type TelemetrySettings = {
  // Off without a DSN or at an AI sample rate of 0: nobody listens, or nothing would be
  // kept; the SDK then skips its bookkeeping.
  enabled: boolean;
  // AI_TRACE_CONTENT: prompts and outputs (users' documents and chats) in the traces.
  content: boolean;
};

type RuntimeContext = Record<string, string>;

export type CallTelemetry = {
  telemetry: {
    isEnabled: boolean;
    functionId?: string;
    recordInputs?: boolean;
    recordOutputs?: boolean;
    includeRuntimeContext?: Record<string, true>;
  };
  runtimeContext?: RuntimeContext;
};

/** The `telemetry` and `runtimeContext` options of one call in `trace`'s scope. */
export function callTelemetry(
  settings: TelemetrySettings,
  trace: TraceScope,
): CallTelemetry {
  if (!settings.enabled) return { telemetry: { isEnabled: false } };
  const { feature, ...ids } = trace;
  const runtimeContext: RuntimeContext = Object.fromEntries(
    Object.entries(ids).filter((entry): entry is [string, string] => !!entry[1]),
  );
  return {
    telemetry: {
      isEnabled: true,
      functionId: feature,
      recordInputs: settings.content,
      recordOutputs: settings.content,
      // Only these keys of the runtime context reach the telemetry (the SDK's default:
      // none of them).
      includeRuntimeContext: Object.fromEntries(
        Object.keys(runtimeContext).map((key) => [key, true as const]),
      ),
    },
    runtimeContext,
  };
}

/** For generateSpeech, which takes no runtime context; the transcript stays out too. */
export function speechTelemetry(
  settings: TelemetrySettings,
  trace: TraceScope,
): CallTelemetry["telemetry"] {
  const { includeRuntimeContext: _, ...telemetry } = callTelemetry(
    settings,
    trace,
  ).telemetry;
  return telemetry;
}
