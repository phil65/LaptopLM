// One parse of untrusted input, in its own process (./isolated.ts says why): the task and
// its arguments in argv, the input on stdin, one JSON answer on stdout. Run as
// `bun --preload ./src/bun-preload.ts isolated-child.ts <task> <args>`.
import { writeFileSync } from "node:fs";

import { ExtractionError } from "./extract/meta";

// The kernel's first choice when the worker's container runs out of memory: this process,
// not the worker. Raising one's own score needs no privilege; without /proc it stays.
try {
  writeFileSync("/proc/self/oom_score_adj", "1000");
} catch {
  // Not Linux.
}

async function input(): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return new Uint8Array(Buffer.concat(chunks));
}

async function run(task: string, args: Record<string, string>, payload: Uint8Array) {
  switch (task) {
    case "html": {
      const { htmlToMarkdown } = await import("./extract/url");
      return htmlToMarkdown(new TextDecoder().decode(payload), args.pageUrl ?? "");
    }
    case "markdown": {
      const { sanitizeMarkdown } = await import("./extract/markdown");
      return sanitizeMarkdown(new TextDecoder().decode(payload));
    }
    case "labels": {
      const { readPageLabels } = await import("./page-labels");
      return readPageLabels(payload);
    }
    // Tests of the runner: a task that works, one that never ends, one that grows.
    case "echo":
      return new TextDecoder().decode(payload);
    case "spin":
      for (;;);
    case "grow": {
      const kept: string[] = [];
      for (let i = 0; ; i++) kept.push(`${i}`.padEnd(1 << 20, "x"));
    }
    default:
      throw new Error(`Unknown task: ${task}`);
  }
}

const [task = "", rawArgs = "{}"] = process.argv.slice(2);
let answer: string;
try {
  const value = await run(
    task,
    JSON.parse(rawArgs) as Record<string, string>,
    await input(),
  );
  answer = JSON.stringify({ ok: true, value: value ?? null });
} catch (error) {
  answer = JSON.stringify({
    ok: false,
    error: {
      message: error instanceof Error ? error.message : String(error),
      extraction: error instanceof ExtractionError,
      retryable: error instanceof ExtractionError && error.retryable,
    },
  });
}
process.stdout.write(answer, () => process.exit(0));
