import { describe, expect, test } from "bun:test";

import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";

import type { StudioOutputView } from "@/lib/studio-outputs/queries";
import type { FlashcardsContent, QuizContent } from "@/lib/studio-outputs/study-content";

import FlashcardsViewer from "./flashcards";
import QuizViewer from "./quiz";

// The viewers' first render (the interaction is study-state.ts's, tested there): what
// they show, what assistive technology gets, and that model text can't load anything.

const citation = {
  n: 1,
  sourceId: "00000000-0000-4000-8000-000000000001",
  sourceTitle: "Annual report",
  page: 23,
  pageLabel: "17",
  passage: "Rents rose by 12%.",
};

const QUIZ: QuizContent = {
  title: "Rents",
  questions: [
    {
      question: "How much did **rents** rise? ![x](https://attacker.invalid/?d=1)",
      hint: "More than 10%.",
      options: [
        { text: "5%", explanation: "Too low.", correct: false },
        { text: "12%", explanation: "The report says so.", correct: true },
        { text: "<img src=x onerror=alert(1)>", explanation: "No.", correct: false },
        { text: "30%", explanation: "Too high.", correct: false },
      ],
      citations: [1],
    },
    {
      question: "Second?",
      hint: "",
      options: ["a", "b", "c", "d"].map((text, index) => ({
        text,
        explanation: "",
        correct: index === 0,
      })),
      citations: [],
    },
  ],
  citations: [citation],
};

const CARDS: FlashcardsContent = {
  title: "Terms",
  cards: [
    { front: "Subduction", back: "One plate sinks under another.", citations: [1] },
    { front: "Rift", back: "Where plates part.", citations: [] },
  ],
  citations: [citation],
};

function view(type: "quiz" | "flashcards", content: unknown): StudioOutputView {
  return {
    id: "00000000-0000-4000-8000-0000000000aa",
    notebookId: "00000000-0000-4000-8000-0000000000bb",
    type,
    status: "ready",
    progress: null,
    options: {},
    title: "T",
    content: content as Record<string, unknown>,
    files: [],
    sourceIds: [],
    error: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

function render(element: React.ReactElement) {
  const html = renderToStaticMarkup(element);
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return { html, body: document.body };
}

// useId's IDs have colons: a CSS selector would need escaping.
function byId(root: Element, id: string): Element | null {
  return [...root.querySelectorAll("[id]")].find((node) => node.id === id) ?? null;
}

describe("QuizViewer", () => {
  test("the first question, its four options as buttons, the hint, the progress", () => {
    const { body } = render(<QuizViewer output={view("quiz", QUIZ)} />);
    expect(body.textContent).toContain("Question 1 of 2");
    expect(body.querySelector("strong")?.textContent).toBe("rents");
    const options = [...body.querySelectorAll("ul button")];
    expect(options.map((button) => button.textContent)).toEqual([
      "AA: 5%",
      "BB: 12%",
      "CC: <img src=x onerror=alert(1)>",
      "DD: 30%",
    ]);
    // Nothing reveals the answer before it's chosen.
    expect(body.textContent).not.toContain("correct answer");
    expect(body.textContent).not.toContain("The report says so.");
    const hint = [...body.querySelectorAll("button")].find(
      (b) => b.textContent === "Hint",
    );
    expect(hint?.getAttribute("aria-expanded")).toBe("false");
    const panel = byId(body, hint!.getAttribute("aria-controls")!);
    expect(panel?.hasAttribute("hidden")).toBe(true);
    // The live region is there before the answer, empty.
    expect(body.querySelector("output[aria-live=polite]")?.textContent).toBe("");
  });

  test("model text loads nothing and runs nothing", () => {
    const { body } = render(<QuizViewer output={view("quiz", QUIZ)} />);
    expect(body.querySelector("img")).toBeNull();
    expect(body.querySelector("[onerror]")).toBeNull();
  });

  test("content that isn't a quiz: a message, nothing else", () => {
    const broken = { ...QUIZ, questions: [{ ...QUIZ.questions[0]!, options: [] }] };
    for (const content of [null, {}, broken]) {
      const { body } = render(<QuizViewer output={view("quiz", content)} />);
      expect(body.textContent).toBe("This quiz can't be shown.");
    }
  });
});

describe("FlashcardsViewer", () => {
  test("the front shown and named, the back hidden; counter, keys, navigation", () => {
    const { body } = render(<FlashcardsViewer output={view("flashcards", CARDS)} />);
    expect(body.textContent).toContain("Card 1 of 2");
    const card = [...body.querySelectorAll("button")].find((b) =>
      b.hasAttribute("aria-labelledby"),
    )!;
    const name = byId(body, card.getAttribute("aria-labelledby")!);
    expect(name?.textContent).toBe("FrontSubduction");
    expect(name?.hasAttribute("aria-hidden")).toBe(false);
    const back = [...card.querySelectorAll("[aria-hidden=true]")];
    expect(back.map((face) => face.textContent)).toEqual([
      "BackOne plate sinks under another.",
    ]);
    const keys = byId(body, card.getAttribute("aria-describedby")!);
    expect(keys?.textContent).toContain("Space to flip");
    expect(body.querySelector("[aria-live=polite]")?.textContent).toBe(
      "Card 1 of 2, front: Subduction",
    );
    const labels = [...body.querySelectorAll("button")].map((b) => b.textContent);
    expect(labels).toContain("Shuffle");
    expect(labels).toContain("Previous");
    expect(labels).toContain("Next");
    // The first card: no previous one, but focusable (aria-disabled, not disabled).
    const previous = [...body.querySelectorAll("button")].find(
      (b) => b.textContent === "Previous",
    );
    expect(previous?.getAttribute("aria-disabled")).toBe("true");
    expect(previous?.hasAttribute("disabled")).toBe(false);
  });

  test("the turn respects reduced motion", () => {
    const { html } = render(<FlashcardsViewer output={view("flashcards", CARDS)} />);
    expect(html).toContain("motion-reduce:transition-none");
  });

  test("a long side makes the card taller, nothing scrolls inside the button (review 5.3 #2)", () => {
    const { body } = render(<FlashcardsViewer output={view("flashcards", CARDS)} />);
    const card = [...body.querySelectorAll("button")].find((b) =>
      b.hasAttribute("aria-labelledby"),
    )!;
    const faces = [...card.querySelectorAll("[id]")];
    expect(faces).toHaveLength(2);
    for (const face of faces) {
      expect(face.className).toContain("col-start-1 row-start-1");
      expect(face.className).not.toMatch(/overflow|absolute/);
    }
    expect(card.className).not.toMatch(/(?:^|\s)(?:sm:)?h-\d/);
  });

  test("content that isn't a flashcard set: a message", () => {
    const { body } = render(
      <FlashcardsViewer output={view("flashcards", { ...CARDS, cards: [] })} />,
    );
    expect(body.textContent).toBe("These flashcards can't be shown.");
  });
});
