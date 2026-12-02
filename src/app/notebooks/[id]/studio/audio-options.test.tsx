import { describe, expect, test } from "bun:test";

import { renderToStaticMarkup } from "react-dom/server";

import { AudioOptionsForm, DEFAULT_AUDIO_OPTIONS } from "./audio-options";

// The radio that's checked in a group, by its value.
function checked(html: string): string[] {
  return (html.match(/<input type="radio"[^>]*>/g) ?? [])
    .filter((input) => input.includes('checked=""'))
    .map((input) => /value="([^"]+)"/.exec(input)?.[1] ?? "");
}

describe("AudioOptionsForm", () => {
  test("every format, length and language; the defaults chosen", () => {
    const html = renderToStaticMarkup(<AudioOptionsForm onSubmit={() => {}} />);
    for (const label of [
      "Deep Dive",
      "The Brief",
      "The Critique",
      "The Debate",
      "Shorter",
      "Default",
      "English",
      "German",
    ]) {
      expect(html).toContain(label);
    }
    expect(checked(html)).toEqual(["deep-dive", "default", "en"]);
    expect(DEFAULT_AUDIO_OPTIONS).toEqual({
      format: "deep-dive",
      length: "default",
      language: "en",
    });
    expect(html).toContain('maxLength="500"');
  });

  test("starts from the given options; waits while a create is on its way", () => {
    const html = renderToStaticMarkup(
      <AudioOptionsForm
        initial={{ format: "debate", length: "short", language: "de", customize: "Kids" }}
        onSubmit={() => {}}
        pending
      />,
    );
    expect(checked(html)).toEqual(["debate", "short", "de"]);
    expect(html).toContain(">Kids</textarea>");
    expect(html).toMatch(/<button[^>]*type="submit" disabled="">Starting…<\/button>/);
  });

  test("a Cancel button only with somewhere to go back to (the dialog)", () => {
    const cancel = /<button[^>]*type="button"[^>]*>Cancel<\/button>/;
    expect(renderToStaticMarkup(<AudioOptionsForm onSubmit={() => {}} />)).not.toMatch(
      cancel,
    );
    expect(
      renderToStaticMarkup(<AudioOptionsForm onSubmit={() => {}} onCancel={() => {}} />),
    ).toMatch(cancel);
  });
});
