import "server-only";

import { JobError } from "@/lib/jobs/registry";
import { buildStudioContext } from "@/lib/studio/context";
import {
  defineStudioJob,
  type StudioJobOptions,
  type StudioRun,
} from "@/lib/studio-outputs/job";
import { presentationOptions } from "@/lib/studio-outputs/options";

import type { PresentationContent } from "./deck";
import {
  generateDeck,
  MESSAGES as DECK_MESSAGES,
  type GenerateDeck,
} from "./generate-deck";
import { deckToMarp, MarpCheckError, verifyMarp } from "./marp";
import { BrowserMissingError, renderDeck, type RenderStep } from "./render";

// The presentation's job (task 5.4): the studio context, the slides from the model, the
// Marp Markdown made from them and checked, then marp-cli's PNGs (one per slide, `index`
// i for slide i), PDF and PPTX, stored as the output's files.

export const PPTX_TYPE =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export const STEPS = {
  reading: "Reading the sources",
  writing: "Writing the slides",
  slides: "Rendering the slides",
  pdf: "Making the PDF",
  pptx: "Making the PowerPoint file",
  saving: "Saving",
} as const;

export const MESSAGES = {
  ...DECK_MESSAGES,
  // The server's fault (no Chromium in the image): reported, not retried.
  noBrowser: "Slides can't be rendered on this server right now.",
  unexpected: "The slides couldn't be made. Try again.",
} as const;

const RENDER_STEPS: RenderStep[] = ["slides", "pdf", "pptx"];

export type PresentationDeps = {
  generate?: GenerateDeck;
  render?: typeof renderDeck;
};

export function presentationRun(deps: PresentationDeps = {}): StudioRun {
  const render = deps.render ?? renderDeck;
  return async (output, { signal, progress, store }) => {
    const options = presentationOptions.parse(output.options);
    await progress(STEPS.reading);
    const context = await buildStudioContext({ notebookId: output.notebookId });
    if (context.mode === "empty") {
      throw new JobError(MESSAGES.noSources, { retryable: false });
    }

    await progress(STEPS.writing);
    const deck = await generateDeck(
      {
        context,
        length: options.length,
        language: options.language,
        customize: options.customize,
        signal,
      },
      { generate: deps.generate },
    );
    const markdown = deckToMarp(deck);
    try {
      verifyMarp(markdown, deck.slides);
    } catch (error) {
      // A gap in the escaping: the same deck fails the same way again.
      if (error instanceof MarpCheckError) {
        throw new JobError(MESSAGES.unexpected, {
          retryable: false,
          report: true,
          cause: error,
        });
      }
      throw error;
    }

    let rendered;
    try {
      rendered = await render(markdown, {
        slideCount: deck.slides.length,
        signal,
        onStep: (step) =>
          progress(STEPS[step], {
            done: RENDER_STEPS.indexOf(step),
            total: RENDER_STEPS.length,
          }),
      });
    } catch (error) {
      if (error instanceof BrowserMissingError) {
        throw new JobError(MESSAGES.noBrowser, {
          retryable: false,
          report: true,
          cause: error,
        });
      }
      throw error;
    }

    await progress(STEPS.saving);
    const files = [];
    for (const [index, png] of rendered.slides.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- one file at a time, in order
      files.push(await store(png, { role: "png", contentType: "image/png", index }));
    }
    files.push(
      await store(rendered.pdf, { role: "pdf", contentType: "application/pdf" }),
    );
    files.push(await store(rendered.pptx, { role: "pptx", contentType: PPTX_TYPE }));

    const content: PresentationContent = { ...deck, markdown };
    return {
      content,
      files,
      title: deck.title,
      // The sources the context really holds (a long notebook's summaries may leave some
      // out).
      sourceIds: [...new Set(context.passages.map((passage) => passage.sourceId))],
    };
  };
}

export function definePresentationJob(options: PresentationDeps & StudioJobOptions = {}) {
  const { generate, render, ...jobOptions } = options;
  return defineStudioJob(
    "presentation",
    presentationRun({ generate, render }),
    jobOptions,
  );
}

export const presentationJob = definePresentationJob();
