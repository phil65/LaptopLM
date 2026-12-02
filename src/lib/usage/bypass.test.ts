import { describe, expect, test } from "bun:test";

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// No model call bypasses the budget (task 6.1). src/lib/ai meters every model it hands to
// the AI SDK (./metered.ts there, tested in metered.test.ts); this checks that nothing
// else in the app gets at a model or an SDK call another way: no provider package, no mock
// models, no SDK function that calls a model, outside src/lib/ai. Tests may (they build
// their own models, and pass them through createAi).

const ROOT = join(import.meta.dir, "..", "..", "..");
const SRC = join(ROOT, "src");
const AI_MODULE = "src/lib/ai/";

// The AI SDK's functions that call a model; everything else it exports (errors, types,
// `tool`, stream helpers, the chat transport) is fine anywhere.
const CALLS = new Set([
  "generateText",
  "streamText",
  "generateObject",
  "streamObject",
  "embed",
  "embedMany",
  "generateSpeech",
  "experimental_generateSpeech",
  "generateImage",
  "experimental_generateImage",
  "transcribe",
  "experimental_transcribe",
  "generateVideo",
  "experimental_generateVideo",
  "rerank",
  "wrapLanguageModel",
  "wrapEmbeddingModel",
  "wrapProvider",
  "createProviderRegistry",
  "customProvider",
  "gateway",
  "createGateway",
]);

// Provider packages (`@ai-sdk/react` is the client's useChat: no model in it).
const PROVIDERS = /^(@ai-sdk\/(?!react$)|@openrouter\/|ai\/test$)/;
// Inside src/lib/ai: only its entry point (createAi, the helpers) and its types.
const AI_INTERNALS = /^@\/lib\/ai\/(mock|metered|openrouter)$/;

type Finding = { file: string; problem: string };

const IMPORT = /import\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/g;
const DYNAMIC = /import\(\s*["']([^"']+)["']\s*\)/g;

/** What a module's source does that would get past the metering. */
export function bypasses(file: string, source: string): Finding[] {
  const findings: Finding[] = [];
  for (const match of source.matchAll(IMPORT)) {
    const [, typeOnly, clause = "", from = ""] = match;
    if (typeOnly) continue;
    if (PROVIDERS.test(from)) findings.push({ file, problem: `imports ${from}` });
    if (AI_INTERNALS.test(from)) findings.push({ file, problem: `imports ${from}` });
    if (from === "@/lib/ai" && /\bcreateModels\b/.test(clause)) {
      findings.push({ file, problem: "imports createModels (unmetered models)" });
    }
    if (from !== "ai") continue;
    if (/\*\s+as\b/.test(clause)) findings.push({ file, problem: 'imports * from "ai"' });
    const names = /\{([^}]*)\}/.exec(clause)?.[1] ?? "";
    for (const part of names.split(",")) {
      const name = part
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0];
      if (!part.trim().startsWith("type ") && name && CALLS.has(name)) {
        findings.push({ file, problem: `calls ${name} from "ai" directly` });
      }
    }
  }
  for (const match of source.matchAll(DYNAMIC)) {
    const from = match[1] ?? "";
    if (from === "ai" || PROVIDERS.test(from) || AI_INTERNALS.test(from)) {
      findings.push({ file, problem: `imports ${from} dynamically` });
    }
  }
  return findings;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) return [];
    return [path];
  });
}

function found(source: string): string[] {
  return bypasses("x.ts", source).map((finding) => finding.problem);
}

describe("no model call bypasses the budget", () => {
  test("outside src/lib/ai, nothing reaches a model but through its helpers", () => {
    const findings = sourceFiles(SRC).flatMap((path) => {
      const file = relative(ROOT, path);
      if (file.startsWith(AI_MODULE)) return [];
      return bypasses(file, readFileSync(path, "utf8"));
    });
    expect(findings).toEqual([]);
  });

  test("in src/lib/ai, the helpers use only the metered models", () => {
    const index = readFileSync(join(SRC, "lib/ai/index.ts"), "utf8");
    const body = index.slice(index.indexOf("export function createAi("));
    // The raw models go into meterModels and nowhere else.
    expect([...body.matchAll(/\brawModels\b/g)].map((match) => match.index)).toHaveLength(
      2,
    );
    expect(body).toContain("meterModels(rawModels, meter, captureScope())");
  });

  test("the check finds what it's for", () => {
    expect(found('import { generateText, tool } from "ai";')).toEqual([
      'calls generateText from "ai" directly',
    ]);
    expect(found('import { streamText as st } from "ai";')).toEqual([
      'calls streamText from "ai" directly',
    ]);
    expect(found('import * as sdk from "ai";')).toEqual(['imports * from "ai"']);
    expect(found('import { createGoogle } from "@ai-sdk/google";')).toEqual([
      "imports @ai-sdk/google",
    ]);
    expect(found('import { mockModels } from "@/lib/ai/mock";')).toEqual([
      "imports @/lib/ai/mock",
    ]);
    expect(found('import { createModels } from "@/lib/ai";')).toEqual([
      "imports createModels (unmetered models)",
    ]);
    expect(found('const m = await import("@openrouter/ai-sdk-provider");')).toEqual([
      "imports @openrouter/ai-sdk-provider dynamically",
    ]);
    // Fine: types, errors, tools, the client's packages, the helpers.
    expect(
      found(
        [
          'import type { generateText } from "ai";',
          'import { tool, type ModelMessage, APICallError } from "ai";',
          'import type { GoogleSpeechModelOptions } from "@ai-sdk/google";',
          'import { useChat } from "@ai-sdk/react";',
          'import { generateObject, streamChat } from "@/lib/ai";',
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});
