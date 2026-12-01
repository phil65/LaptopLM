import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { fieldIssues, urlIssues } from "./errors";

const urls = z
  .array(z.url({ protocol: /^https?$/, message: "Enter a URL starting with http(s)://" }))
  .min(1, "Enter at least one URL")
  .max(3, "Add at most 3 URLs at once");

function issuesOf(schema: z.ZodType, value: unknown): z.ZodError {
  const result = schema.safeParse(value);
  if (result.success) throw new Error("expected a failure");
  return result.error;
}

describe("urlIssues", () => {
  test("per line, by the index sent", () => {
    const error = issuesOf(urls, ["https://a.example", "ftp://b.example", "nope"]);
    expect(urlIssues(error)).toEqual({
      lines: [
        { index: 1, message: "Enter a URL starting with http(s)://" },
        { index: 2, message: "Enter a URL starting with http(s)://" },
      ],
      error: null,
    });
  });

  test("about the list: the request's error", () => {
    expect(urlIssues(issuesOf(urls, []))).toEqual({
      lines: [],
      error: "Enter at least one URL",
    });
    const tooMany = urlIssues(issuesOf(urls, ["https://a.example", "b", "c", "d"]));
    expect(tooMany.error).toBe("Add at most 3 URLs at once");
  });

  test("one message per line", () => {
    const strict = z.array(z.string().min(5, "Too short").url("Not a URL"));
    expect(urlIssues(issuesOf(strict, ["x"])).lines).toEqual([
      { index: 0, message: "Too short" },
    ]);
  });
});

describe("fieldIssues", () => {
  const text = z.object({
    title: z.string().max(3, "Title too long"),
    text: z.string().min(1, "The text can't be empty"),
  });

  test("by field, the first message each", () => {
    expect(
      fieldIssues(issuesOf(text, { title: "long", text: "" }), ["title", "text"]),
    ).toEqual({
      fields: { title: "Title too long", text: "The text can't be empty" },
      error: null,
    });
  });

  test("another field or none: the request's error", () => {
    const error = issuesOf(text, { title: "long", text: "x" });
    expect(fieldIssues(error, ["text"])).toEqual({
      fields: {},
      error: "Title too long",
    });
  });
});
