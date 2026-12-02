import "server-only";

import { setTimeout as sleep } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";

import { APICallError, simulateReadableStream, type JSONSchema7 } from "ai";
import {
  MockEmbeddingModelV4,
  MockImageModelV4,
  MockLanguageModelV4,
  MockSpeechModelV4,
} from "ai/test";

import {
  MAX_SEARCH_QUERY_LENGTH,
  parsePassageNumbers,
  SEARCH_SOURCES_TOOL,
} from "@/lib/chat/contract";
import { pcmToWav, SAMPLE_RATE } from "@/lib/audio/join";
import { EMBEDDING_DIMENSIONS } from "@/lib/db/schema";
import { testSiteEnv } from "@/lib/env";
import { E2E_SITE_HOST } from "@/lib/fetch/guarded";
import { DISCOVER_OUTPUT_NAME } from "@/lib/sources/discover-contract";
import {
  AUDIO_TRANSCRIPT_OUTPUT_NAME,
  MOCK_AUDIO_SEGMENTS,
  MOCK_LONG_VIDEO,
  MOCK_LONG_VIDEO_SECONDS,
  MOCK_PRIVATE_VIDEO,
  MOCK_RECITED_VIDEO,
  MOCK_VIDEO_SECONDS,
  MOCK_VIDEO_SEGMENTS,
} from "@/lib/ingest/extract/audio-transcript";
import { DATA_TABLE_OUTPUT_NAME } from "@/lib/studio-outputs/data-table-content";
import { MIND_MAP_OUTPUT_NAME } from "@/lib/studio/mind-map-tree";

import type { Models } from "./types";

// The AI SDK's mock models with deterministic output (AI_MOCK=1): E2E runs and local work
// without a key. The same input always gives the same output, so tests can assert on it.

type CallOptions = Parameters<MockLanguageModelV4["doGenerate"]>[0];
type GenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

const USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 0, text: 0, reasoning: undefined },
} satisfies GenerateResult["usage"];

const MAX_ARRAY_ITEMS = 3;

function mockString(schema: JSONSchema7, label: string): string {
  if (schema.format === "email") return "mock@example.invalid";
  if (schema.format === "uri" || schema.format === "url")
    return "https://example.invalid/";
  if (schema.format === "date") return "2026-01-01";
  if (schema.format === "date-time") return "2026-01-01T00:00:00Z";
  if (schema.format === "uuid") return "00000000-0000-4000-8000-000000000000";
  let text = `Mock ${label}`;
  if (schema.minLength !== undefined) text = text.padEnd(schema.minLength, ".");
  if (schema.maxLength !== undefined) text = text.slice(0, schema.maxLength);
  return text;
}

// The bounds as Zod writes them (draft 7 and later: exclusive bounds are numbers).
function bound(inclusive: number | undefined, exclusive: unknown) {
  if (
    typeof exclusive === "number" &&
    (inclusive === undefined || exclusive >= inclusive)
  ) {
    return { value: exclusive, exclusive: true };
  }
  return inclusive === undefined ? undefined : { value: inclusive, exclusive: false };
}

// 0 if the bounds allow it, else the lowest value they allow (just above an exclusive
// one: + 1 for integers, halfway to the upper bound or + 1 for numbers), else the
// highest.
function mockNumber(schema: JSONSchema7, integer: boolean): number {
  const low = bound(schema.minimum, schema.exclusiveMinimum);
  const high = bound(schema.maximum, schema.exclusiveMaximum);
  const aboveLow = (value: number) =>
    !low || (low.exclusive ? value > low.value : value >= low.value);
  const belowHigh = (value: number) =>
    !high || (high.exclusive ? value < high.value : value <= high.value);
  if (aboveLow(0) && belowHigh(0)) return 0;
  if (low && !aboveLow(0)) {
    if (integer) return low.exclusive ? Math.floor(low.value) + 1 : Math.ceil(low.value);
    if (!low.exclusive) return low.value;
    return high ? (low.value + high.value) / 2 : low.value + 1;
  }
  // Only the upper bound is below 0.
  const top = high!;
  if (integer) return top.exclusive ? Math.ceil(top.value) - 1 : Math.floor(top.value);
  return top.exclusive ? top.value - 1 : top.value;
}

// A value that fits the JSON schema Output.object() sends: the smallest one that
// satisfies its bounds, with readable strings ("Mock summary", "Mock topics 2").
export function mockValue(schema: JSONSchema7 | boolean, label = "value"): unknown {
  if (typeof schema === "boolean") return null;
  if (schema.const !== undefined) return schema.const;
  if (schema.enum?.length) {
    // In an array's item, the choices take turns by its position ("speaker 2": the
    // second one), so a script's lines alternate between its speakers.
    const position = Number(/ (\d+)$/.exec(label)?.[1] ?? 1);
    return schema.enum[(position - 1) % schema.enum.length];
  }
  const variant = schema.anyOf?.[0] ?? schema.oneOf?.[0];
  if (variant !== undefined) return mockValue(variant, label);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "object": {
      // An array's item is told apart by its position ("questions 2"): its fields carry
      // it ("Mock text 2", an option of it "Mock text 2 3"), so a quiz's options or a
      // mind map's nodes aren't all the same text.
      const position = /(?: \d+)+$/.exec(label)?.[0] ?? "";
      const properties = schema.properties ?? {};
      return Object.fromEntries(
        Object.entries(properties).map(([key, value]) => [
          key,
          mockValue(value, `${key}${position}`),
        ]),
      );
    }
    case "array": {
      const count = Math.min(
        Math.max(schema.minItems ?? MAX_ARRAY_ITEMS, 1),
        schema.maxItems ?? Number.POSITIVE_INFINITY,
      );
      const items = Array.isArray(schema.items) ? schema.items[0] : schema.items;
      return Array.from({ length: count }, (_, index) =>
        items === undefined ? null : mockValue(items, `${label} ${index + 1}`),
      );
    }
    case "string":
      return mockString(schema, label);
    case "integer":
      return mockNumber(schema, true);
    case "number":
      return mockNumber(schema, false);
    case "boolean":
      return false;
    default:
      return null;
  }
}

type Prompt = CallOptions["prompt"];
type ToolResultOutput = Extract<
  Extract<Prompt[number], { role: "tool" }>["content"][number],
  { type: "tool-result" }
>["output"];

export const NO_COVERAGE_ANSWER = "The sources don't cover this.";

// The mock's answer to search results: it cites the first passage, and the second when
// there is one; without passages it says the sources don't cover the question.
export function mockChatAnswer(passages: readonly number[]): string {
  const [first, second] = passages;
  if (first === undefined) return NO_COVERAGE_ANSWER;
  const answer = `The sources answer this [${first}].`;
  return second === undefined
    ? answer
    : `${answer} Another passage adds to it [${second}].`;
}

// The first text block of a result, as the contract (src/lib/chat/contract.ts) writes it.
function resultText(output: ToolResultOutput): string | null {
  if (output.type === "text") return output.value;
  if (output.type === "content") {
    const block = output.value.find((part) => part.type === "text");
    return block?.type === "text" ? block.text : null;
  }
  return null;
}

type Turn =
  { type: "text"; text: string } | { type: "tool-call"; toolName: string; input: string };

// The chat's search loop (task 2.0): offered `search_sources` and no result yet since the
// user's last message, the model searches for that message; with results, it answers
// from their passage numbers (a malformed result counts as none). Else undefined.
function chatTurn(options: CallOptions): Turn | undefined {
  const { prompt } = options;
  const lastUser = prompt.findLastIndex((message) => message.role === "user");
  if (lastUser === -1) return undefined;
  const results = prompt
    .slice(lastUser + 1)
    .flatMap((message) => (message.role === "tool" ? message.content : []))
    .filter(
      (part) => part.type === "tool-result" && part.toolName === SEARCH_SOURCES_TOOL,
    );
  if (results.length > 0) {
    const numbers = results.flatMap((part) => {
      if (part.type !== "tool-result") return [];
      const text = resultText(part.output);
      return (text === null ? null : parsePassageNumbers(text)) ?? [];
    });
    return { type: "text", text: mockChatAnswer([...new Set(numbers)]) };
  }
  const offered = options.tools?.some(
    (tool) => tool.type === "function" && tool.name === SEARCH_SOURCES_TOOL,
  );
  if (!offered) return undefined;
  // Tools switched off (the chat's last step) before any search: nothing to cite.
  if (options.toolChoice?.type === "none")
    return { type: "text", text: NO_COVERAGE_ANSWER };
  const question = prompt[lastUser];
  const texts =
    question?.role === "user"
      ? question.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      : [];
  let query = texts.join("\n").trim().slice(0, MAX_SEARCH_QUERY_LENGTH);
  // A cut through an emoji leaves a lone high surrogate, which jsonb refuses.
  if (/[\uD800-\uDBFF]$/.test(query)) query = query.slice(0, -1);
  if (query === "") return { type: "text", text: NO_COVERAGE_ANSWER };
  return {
    type: "tool-call",
    toolName: SEARCH_SOURCES_TOOL,
    input: JSON.stringify({ query }),
  };
}

// A studio report's prompt (src/lib/studio/reports.ts) holds numbered passages inside the
// boundary its instructions announce: the mock report cites the first, so the studio's
// citations work without a key too. Only that boundary counts: a source quoting a passage
// tag is no report (review 3.4 #6).
const PASSAGE_TAG = /<passage-([\w-]+)>/;

export function mockReport(modelId: string, passage: number): string {
  return `# Mock report\n\nMock response from ${modelId} [${passage}].`;
}

function reportTurn(options: CallOptions, modelId: string): Turn | undefined {
  if (options.tools?.length) return undefined;
  const system = options.prompt.find((message) => message.role === "system");
  const boundary =
    system?.role === "system" ? PASSAGE_TAG.exec(system.content)?.[1] : null;
  if (!boundary) return undefined;
  const header = `<passage-${boundary}>[`;
  for (const message of options.prompt) {
    if (message.role !== "user") continue;
    for (const part of message.content) {
      if (part.type !== "text") continue;
      const at = part.text.indexOf(header);
      const number = at === -1 ? null : /^\d+/.exec(part.text.slice(at + header.length));
      if (number) return { type: "text", text: mockReport(modelId, Number(number[0])) };
    }
  }
  return undefined;
}

// The passages of a studio prompt, by the boundary its instructions announce: number and
// text, in order.
function promptPassages(options: CallOptions): { n: number; text: string }[] {
  const system = options.prompt.find((message) => message.role === "system");
  const boundary =
    system?.role === "system" ? PASSAGE_TAG.exec(system.content)?.[1] : null;
  if (!boundary) return [];
  const block = new RegExp(
    String.raw`<passage-${boundary}>\[(\d+)\][^\n]*\n([\s\S]*?)\n</passage-${boundary}>`,
    "g",
  );
  return options.prompt.flatMap((message) =>
    message.role === "user"
      ? message.content.flatMap((part) =>
          part.type === "text"
            ? [...part.text.matchAll(block)].map((match) => ({
                n: Number(match[1]),
                text: match[2] ?? "",
              }))
            : [],
        )
      : [],
  );
}

const MOCK_MIND_MAP_BRANCHES = 3;

// A small mind map (src/lib/studio/mind-map.ts) from the prompt's passages: a branch per
// passage (up to three) labelled with the passage's beginning, as it is, so a hostile
// source's text reaches the viewer as a label; each with one detail. Both cite the passage.
export function mockMindMap(passages: readonly { n: number; text: string }[]) {
  const branches = passages.slice(0, MOCK_MIND_MAP_BRANCHES).map(({ n, text }) => ({
    label: `Mock topic ${n}: ${text.split("\n")[0]!.slice(0, 50)}`,
    passages: [n],
    children: [{ label: `Mock detail ${n}`, passages: [n], children: [] }],
  }));
  return {
    topic: "Mock mind map",
    children:
      branches.length > 0
        ? branches
        : [{ label: "Mock branch", passages: [], children: [] }],
  };
}

// The user's column description in a data table's prompt, between the tags its
// instructions announce, split at commas, semicolons, line breaks and "and".
function promptColumns(options: CallOptions): string[] {
  const system = options.prompt.find((message) => message.role === "system");
  const boundary =
    system?.role === "system" ? PASSAGE_TAG.exec(system.content)?.[1] : null;
  if (!boundary) return [];
  const block = new RegExp(
    String.raw`<columns-${boundary}>\s*([\s\S]*?)\s*</columns-${boundary}>`,
  );
  for (const message of options.prompt) {
    if (message.role !== "user") continue;
    for (const part of message.content) {
      const match = part.type === "text" ? block.exec(part.text) : null;
      if (match) {
        return match[1]!
          .split(/[,;\n]|\band\b/)
          .map((name) => name.trim())
          .filter(Boolean);
      }
    }
  }
  return [];
}

const MOCK_TABLE_ROWS = 4;
// The second column's values: sorted as text they'd go 10, 100, 9; the last row's is
// missing ("not in the sources").
const MOCK_TABLE_NUMBERS = ["10", "9", "100", ""];

// A small data table (src/lib/studio-outputs/data-table.ts): the columns the user asked
// for, four rows, each citing a passage in turn. The first row's first cell is the first
// passage's beginning, as it is, so a hostile source's text (a CSV formula) reaches the
// viewer; the second column holds numbers.
export function mockDataTable(
  passages: readonly { n: number; text: string }[],
  columns: readonly string[],
) {
  const names = columns.length > 0 ? columns : ["Mock column"];
  const rows = Array.from({ length: MOCK_TABLE_ROWS }, (_row, row) => {
    const passage = passages.length > 0 ? passages[row % passages.length]! : null;
    const sources = passage ? [passage.n] : [];
    return {
      cells: names.map((_name, column) => {
        const value =
          column === 0
            ? row === 0 && passage
              ? passage.text.split("\n")[0]!.slice(0, 80)
              : `Mock row ${row + 1}`
            : column === 1
              ? MOCK_TABLE_NUMBERS[row]!
              : `Mock cell ${row + 1} ${column + 1}`;
        return { value, sources: value === "" ? [] : sources };
      }),
    };
  });
  return { title: "Mock data table", columns: names, rows };
}

// The web search's site: the E2E run's local one (its pages ingest: scripts/e2e.ts), else
// a name that resolves nowhere.
export const MOCK_SEARCH_SITE = "https://mock-search.example.invalid";

function mockSearchSite(): string {
  const port = testSiteEnv().E2E_SITE_PORT;
  return port === undefined ? MOCK_SEARCH_SITE : `http://${E2E_SITE_HOST}:${port}`;
}

export const MOCK_FOUND_PAGES = 3;

// A web search (src/lib/sources/discover.ts): the pages the "search" found, as the
// answer's citations, and the model's picks: each found page with the query in its title,
// and one URL the search never returned, which the server must drop.
export function mockWebSearch(query: string, site = mockSearchSite()) {
  const found = Array.from({ length: MOCK_FOUND_PAGES }, (_page, index) => ({
    url: `${site}/discover/${index + 1}`,
    title: `Mock page ${index + 1}`,
  }));
  const sources = [
    ...found.map((page, index) => ({
      url: page.url,
      title: `Mock source ${index + 1}: ${query}`,
      reason: `Mock reason ${index + 1}.`,
    })),
    {
      url: `${site}/discover/made-up`,
      title: "Mock made-up source",
      reason: "Not among the search results.",
    },
  ];
  return { found, proposals: { sources } };
}

function lastUserText(options: CallOptions): string {
  const message = options.prompt.findLast((entry) => entry.role === "user");
  if (message?.role !== "user") return "";
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();
}

function isWebSearch(options: CallOptions): boolean {
  const format = options.responseFormat;
  return format?.type === "json" && format.name === DISCOVER_OUTPUT_NAME;
}

// The found pages as a provider hands them over: source parts next to the text.
function foundSources(options: CallOptions) {
  if (!isWebSearch(options)) return [];
  return mockWebSearch(lastUserText(options)).found.map((page) => ({
    type: "source" as const,
    sourceType: "url" as const,
    id: page.url,
    url: page.url,
    title: page.title,
  }));
}

function respond(options: CallOptions, modelId: string): Turn {
  const format = options.responseFormat;
  if (isWebSearch(options)) {
    const { proposals } = mockWebSearch(lastUserText(options));
    return { type: "text", text: JSON.stringify(proposals) };
  }
  if (format?.type === "json" && format.name === MIND_MAP_OUTPUT_NAME) {
    return { type: "text", text: JSON.stringify(mockMindMap(promptPassages(options))) };
  }
  if (format?.type === "json" && format.name === AUDIO_TRANSCRIPT_OUTPUT_NAME) {
    return { type: "text", text: JSON.stringify({ segments: MOCK_AUDIO_SEGMENTS }) };
  }
  if (format?.type === "json" && format.name === DATA_TABLE_OUTPUT_NAME) {
    const table = mockDataTable(promptPassages(options), promptColumns(options));
    return { type: "text", text: JSON.stringify(table) };
  }
  if (format?.type === "json") {
    const value = format.schema ? mockValue(format.schema) : {};
    return { type: "text", text: JSON.stringify(value) };
  }
  return (
    chatTurn(options) ??
    reportTurn(options, modelId) ?? {
      type: "text",
      text: `Mock response from ${modelId}.`,
    }
  );
}

// One call per answer: the ID only has to be unique within it.
const TOOL_CALL_ID = "mock-search-1";

function finishReason(turn: Turn): GenerateResult["finishReason"] {
  return { unified: turn.type === "tool-call" ? "tool-calls" : "stop", raw: undefined };
}

function languageModel(modelId: string): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: "mock",
    modelId,
    doGenerate: async (options) => {
      const turn = respond(options, modelId);
      return {
        content: [
          turn.type === "text" ? turn : { ...turn, toolCallId: TOOL_CALL_ID },
          ...foundSources(options),
        ],
        finishReason: finishReason(turn),
        usage: USAGE,
        warnings: [],
      };
    },
    // As a provider streams: a tool call's input first in deltas, then the call itself.
    doStream: async (options) => {
      const turn = respond(options, modelId);
      const body =
        turn.type === "text"
          ? ([
              { type: "text-start", id: "text-1" },
              { type: "text-delta", id: "text-1", delta: turn.text },
              { type: "text-end", id: "text-1" },
            ] as const)
          : ([
              { type: "tool-input-start", id: TOOL_CALL_ID, toolName: turn.toolName },
              { type: "tool-input-delta", id: TOOL_CALL_ID, delta: turn.input },
              { type: "tool-input-end", id: TOOL_CALL_ID },
              { ...turn, toolCallId: TOOL_CALL_ID },
            ] as const);
      return {
        stream: simulateReadableStream({
          chunks: [
            ...body,
            { type: "finish", finishReason: finishReason(turn), usage: USAGE },
          ],
        }),
      };
    },
  });
}

// Gemini reading a YouTube video (src/lib/ai/index.ts' readVideo), as it answers: the
// clip's audio billed as VIDEO tokens, 25 a second (measured); a clip that starts past the
// video's end refused as empty media (400); a video it can't fetch (private, live)
// refused with 403. The video is the file part's watch URL; MOCK_VIDEO_SEGMENTS within
// the clip are its transcript.
const VIDEO_TOKENS_PER_SECOND = 25;

function videoError(statusCode: number, message: string): APICallError {
  return new APICallError({
    message,
    url: "https://generativelanguage.googleapis.com/mock",
    requestBodyValues: {},
    statusCode,
    responseBody: JSON.stringify({ error: { code: statusCode, message } }),
    isRetryable: false,
  });
}

function videoAnswer(options: CallOptions): GenerateResult {
  type Part = Extract<CallOptions["prompt"][number], { role: "user" }>["content"][number];
  const parts: Part[] = options.prompt.flatMap((message) =>
    message.role === "user" ? message.content : [],
  );
  const part = parts.find((entry) => entry.type === "file" && entry.data.type === "url");
  if (part?.type !== "file" || part.data.type !== "url") {
    throw videoError(400, "Mock video model: no video in the prompt.");
  }
  const videoId = part.data.url.searchParams.get("v") ?? "";
  if (videoId === MOCK_PRIVATE_VIDEO) {
    throw videoError(403, "The caller does not have permission");
  }
  const metadata = (
    part.providerOptions?.google as
      { videoMetadata?: { startOffset?: string; endOffset?: string } } | undefined
  )?.videoMetadata;
  const length =
    videoId === MOCK_LONG_VIDEO ? MOCK_LONG_VIDEO_SECONDS : MOCK_VIDEO_SECONDS;
  const start = Number.parseFloat(metadata?.startOffset ?? "0");
  const end = Math.min(length, Number.parseFloat(metadata?.endOffset ?? `${length}`));
  if (start >= length) {
    throw videoError(
      400,
      "Unable to process input: the file or media data is empty, corrupted, or malformed.",
    );
  }
  const format = options.responseFormat;
  const videoTokens = Math.ceil((end - start) * VIDEO_TOKENS_PER_SECOND);
  // Gemini's recitation check: the transcript stopped, nothing written (production's
  // answer, 2026-12-02); notes pass.
  if (
    videoId === MOCK_RECITED_VIDEO &&
    format?.type === "json" &&
    format.name === AUDIO_TRANSCRIPT_OUTPUT_NAME
  ) {
    return {
      content: [],
      finishReason: { unified: "content-filter", raw: "RECITATION" },
      usage: {
        inputTokens: { ...USAGE.inputTokens, total: videoTokens + 80 },
        outputTokens: USAGE.outputTokens,
      },
      warnings: [],
    };
  }
  const text =
    format?.type === "json"
      ? JSON.stringify({
          segments: MOCK_VIDEO_SEGMENTS.filter(
            (segment) => segment.seconds >= start && segment.seconds < end,
          ).map(({ start: at, text: said }) => ({ start: at, text: said })),
        })
      : "OK";
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: undefined },
    usage: {
      inputTokens: { ...USAGE.inputTokens, total: videoTokens + 80 },
      outputTokens: { ...USAGE.outputTokens, total: Math.ceil(text.length / 4) },
    },
    providerMetadata: {
      google: {
        usageMetadata: {
          promptTokensDetails: [
            { modality: "VIDEO", tokenCount: videoTokens },
            { modality: "TEXT", tokenCount: 80 },
          ],
        },
      },
    },
    warnings: [],
  };
}

function videoModel(): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: "mock",
    modelId: "mock-video",
    // As Google's provider: a YouTube watch URL goes to the model as a URL. Without it the
    // AI SDK would download the page itself.
    supportedUrls: { "*": [/^https:\/\/www\.youtube\.com\/watch\?v=[\w-]+$/] },
    doGenerate: async (options) => videoAnswer(options),
  });
}

// FNV-1a: a stable hash, the same in every process.
function hash(text: string): number {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }
  return value >>> 0;
}

// A hashed bag of words, normalized: texts that share words are close, so a search over
// mock embeddings still finds the chunk that contains the query's words.
export function mockEmbedding(text: string): number[] {
  const vector: number[] = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0);
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const word of words) {
    const slot = hash(word) % EMBEDDING_DIMENSIONS;
    vector[slot] = (vector[slot] ?? 0) + 1;
  }
  // Never the zero vector: its cosine distance is undefined (NaN in pgvector).
  if (words.length === 0) vector[0] = 1;
  const norm = Math.hypot(...vector);
  return vector.map((value) => value / norm);
}

type SpeechCall = Parameters<MockSpeechModelV4["doGenerate"]>[0];

// A tone per turn instead of a voice: as long as the turn's text (about 15 characters a
// second, as speech, within bounds so a test's audio stays short), lower for the host,
// higher for anyone else. A WAV as Gemini's TTS answers (16-bit mono at 24 kHz).
const MOCK_CHARS_PER_SECOND = 15;
const MOCK_TURN_SECONDS = { min: 0.3, max: 2 };
const MOCK_TONES = { host: 220, other: 330 };
// The studio's list polls every 2 s, and a poll right after another is deduplicated (up to
// 4 s apart, seen in E2E): longer than that, so a recording is seen.
const MOCK_SPEECH_MS = 4500;

export function mockSpeech(options: Pick<SpeechCall, "text" | "providerOptions">) {
  const google = options.providerOptions?.google;
  const turns =
    Array.isArray(google?.turns) && google.turns.length > 0
      ? (google.turns as { text?: unknown; speechMetadata?: { speaker?: unknown } }[])
      : [{ text: options.text }];
  const segments = turns.map((turn) => {
    const text = typeof turn.text === "string" ? turn.text : "";
    const seconds = Math.min(
      Math.max(text.length / MOCK_CHARS_PER_SECOND, MOCK_TURN_SECONDS.min),
      MOCK_TURN_SECONDS.max,
    );
    const host = (turn.speechMetadata?.speaker ?? "host") === "host";
    return {
      samples: Math.round(seconds * SAMPLE_RATE),
      hz: host ? MOCK_TONES.host : MOCK_TONES.other,
    };
  });
  const total = segments.reduce((sum, segment) => sum + segment.samples, 0);
  const pcm = new Uint8Array(total * 2);
  const view = new DataView(pcm.buffer);
  let at = 0;
  for (const { samples, hz } of segments) {
    for (let i = 0; i < samples; i++) {
      const value = Math.round(
        0.2 * 32767 * Math.sin((2 * Math.PI * hz * i) / SAMPLE_RATE),
      );
      view.setInt16((at + i) * 2, value, true);
    }
    at += samples;
  }
  return pcmToWav(pcm, { sampleRate: SAMPLE_RATE, channels: 1, bitsPerSample: 16 });
}

// An infographic's stand-in: a small PNG in the asked aspect ratio (its long side
// MOCK_IMAGE_SIDE), a title bar and a grid of fact boxes on a light background, in a
// color from the prompt. A real PNG (signature, IHDR, zlib-compressed IDAT, CRCs), so
// the checks, the storage and the browser treat it as Gemini's.
export const MOCK_IMAGE_SIDE = 96;

export function mockImageSize(aspectRatio: string | undefined): [number, number] {
  const [w = 1, h = 1] = (aspectRatio ?? "1:1").split(":").map(Number);
  const ratio = w > 0 && h > 0 ? w / h : 1;
  return ratio >= 1
    ? [MOCK_IMAGE_SIDE, Math.max(1, Math.round(MOCK_IMAGE_SIDE / ratio))]
    : [Math.max(1, Math.round(MOCK_IMAGE_SIDE * ratio)), MOCK_IMAGE_SIDE];
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  chunk.set(new TextEncoder().encode(type), 4);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

export function mockPng(width: number, height: number, seed: string): Uint8Array {
  const value = hash(seed);
  const accent = [64 + (value & 0x7f), 64 + ((value >>> 8) & 0x7f), 160];
  const background = [248, 248, 244];
  const box = [222, 226, 236];
  const bar = Math.max(2, Math.round(height / 6));
  const columns = 3;
  const rows = 2;
  const gap = Math.max(1, Math.round(width / 24));
  // A row: its filter byte (0, none), then RGB per pixel.
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    for (let x = 0; x < width; x++) {
      let color = background;
      if (y >= gap && y < bar) color = accent;
      else if (y >= bar + gap) {
        const cellW = width / columns;
        const cellH = (height - bar - gap) / rows;
        const inX = x % cellW >= gap / 2 && x % cellW < cellW - gap / 2;
        const inY = (y - bar - gap) % cellH < cellH - gap;
        if (inX && inY) color = box;
      }
      raw.set(color, row + 1 + x * 3);
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  // 8-bit RGB, deflate, no filter method or interlace beyond the defaults.
  header.set([8, 2, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", new Uint8Array()),
  ];
  const png = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    png.set(part, at);
    at += part.length;
  }
  return png;
}

// `speechMs`: how long a recording takes (unit tests take 0).
export function mockModels({
  speechMs = MOCK_SPEECH_MS,
}: { speechMs?: number } = {}): Models {
  return {
    language: {
      chat: languageModel("mock-chat"),
      generate: languageModel("mock-generate"),
      fast: languageModel("mock-fast"),
    },
    video: videoModel(),
    embedding: new MockEmbeddingModelV4({
      provider: "mock",
      modelId: "mock-embedding",
      // As Google's: batching works the same with and without the mock.
      maxEmbeddingsPerCall: 100,
      doEmbed: async ({ values }) => ({
        embeddings: values.map((value) => mockEmbedding(value)),
        warnings: [],
      }),
    }),
    speech: new MockSpeechModelV4({
      provider: "mock",
      modelId: "mock-speech",
      doGenerate: async (options) => {
        // A recording takes a while: long enough for the studio's list to show the step
        // (the E2E test checks it).
        if (speechMs > 0)
          await sleep(speechMs, undefined, { signal: options.abortSignal });
        return {
          audio: mockSpeech(options),
          warnings: [],
          response: { timestamp: new Date(0), modelId: "mock-speech" },
        };
      },
    }),
    image: new MockImageModelV4({
      provider: "mock",
      modelId: "mock-image",
      doGenerate: async ({ prompt, aspectRatio }) => ({
        images: [mockPng(...mockImageSize(aspectRatio), prompt ?? "")],
        warnings: [],
        response: { timestamp: new Date(0), modelId: "mock-image", headers: undefined },
      }),
    }),
  };
}
