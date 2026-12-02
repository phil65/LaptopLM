import { expect, test } from "bun:test";

import { parseEnv, schemas } from "@/lib/env";

import { isPriced, pagesCost, tokenCost, tokenPrice, TOKEN_PRICES } from "./prices";

test("a model by its Gemini ID or OpenRouter's name, per million tokens", () => {
  expect(tokenCost("gemini-3.5-flash-lite", { inputTokens: 1e6 })).toBeCloseTo(0.3, 10);
  expect(
    tokenCost("google/gemini-3.5-flash-lite", { inputTokens: 1e6, outputTokens: 1e6 }),
  ).toBeCloseTo(2.8, 10);
  expect(tokenCost("gemini-embedding-2", { inputTokens: 1e6 })).toBeCloseTo(0.2, 10);
});

test("speech: audio output tokens at their own price", () => {
  const at = new Date("2026-12-02T12:00:00Z");
  expect(tokenCost("gemini-3.8-flash-tts", { outputTokens: 1e6 }, at)).toBeCloseTo(9, 10);
  expect(tokenCost("gemini-3.8-flash-tts", { inputTokens: 1e6 }, at)).toBeCloseTo(
    0.5,
    10,
  );
});

test("dated prices: Gemini's 2027 increase applies from January 1st (UTC)", () => {
  expect(tokenPrice("gemini-3.8-flash", new Date("2026-12-31T23:59:59Z"))).toMatchObject({
    input: 0.825,
    output: 4.125,
  });
  expect(tokenPrice("gemini-3.8-flash", new Date("2027-01-01T00:00:00Z"))).toMatchObject({
    input: 1.65,
    output: 8.25,
  });
  expect(
    tokenPrice("gemini-3.8-flash-tts", new Date("2027-02-01T00:00:00Z")).output,
  ).toBe(18);
});

test("an unknown model costs as much as the most expensive known one", () => {
  expect(isPriced("some-new-model")).toBe(false);
  const all = Object.values(TOKEN_PRICES).flat();
  const unknown = tokenPrice("some-new-model");
  expect(unknown.input).toBe(Math.max(...all.map((price) => price.input)));
  expect(unknown.output).toBe(Math.max(...all.map((price) => price.output)));
});

test("the models the settings name by default are priced", () => {
  const env = parseEnv("ai", schemas.ai, { AI_MOCK: "1" });
  for (const id of [
    env.MODEL_CHAT,
    env.MODEL_GENERATE,
    env.MODEL_FAST,
    env.MODEL_VIDEO,
    env.MODEL_EMBEDDING,
    env.MODEL_SPEECH,
  ]) {
    expect(isPriced(id)).toBe(true);
  }
});

test("a conversion per page", () => {
  expect(pagesCost(10)).toBeCloseTo(0.005, 10);
  expect(pagesCost(-1)).toBe(0);
});

test("the mock models cost what the models they stand in for would", () => {
  const at = new Date("2026-12-02T12:00:00Z");
  expect(tokenPrice("mock-chat", at)).toEqual(tokenPrice("gemini-3.8-flash", at));
  expect(tokenPrice("mock-fast", at)).toEqual(tokenPrice("gemini-3.5-flash-lite", at));
  expect(tokenPrice("mock-video", at)).toEqual(tokenPrice("gemini-3.5-flash-lite", at));
  expect(tokenPrice("mock-speech", at)).toEqual(tokenPrice("gemini-3.8-flash-tts", at));
});
