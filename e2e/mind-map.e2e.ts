import type { Page } from "@playwright/test";

import { expect, guestNotebook, test } from "./fixtures";

// The mind map (task 5.2) through the real panel, server and worker: made by its job with
// the mock model (src/lib/ai/mock.ts, mockMindMap: a branch per passage labelled with the
// passage's beginning, one detail under it), drawn by markmap, folded, and a click on a
// label asks the chat. The source's text begins with markup, so the branch's label is
// hostile: it must stay text.

const WORKER = { timeout: 30_000 };
const HOSTILE = '<img src=x onerror="window.__pwned=1">';
// The mock's label: the passage's first 50 characters.
const BRANCH = `Mock topic 1: ${HOSTILE} Plates move`;

function panels(page: Page) {
  const chat = page.getByRole("region", { name: "Chat" });
  return {
    sources: page.getByRole("region", { name: "Sources" }),
    studio: page.getByRole("region", { name: "Studio" }),
    questions: chat.getByRole("article", { name: "Question", exact: true }),
  };
}

test("a mind map is made, drawn, folds, keeps a hostile label as text and asks the chat", async ({
  page,
}) => {
  await guestNotebook(page);
  const { sources, studio, questions } = panels(page);

  await sources.getByRole("button", { name: "Add sources" }).click();
  const add = page.getByRole("dialog", { name: "Add sources" });
  await add.getByRole("tab", { name: "Text" }).click();
  await add.getByLabel("Title (optional)").fill("Plate tectonics");
  await add
    .getByRole("textbox", { name: "Text", exact: true })
    .fill(`${HOSTILE} Plates move over the mantle.`);
  await add.getByRole("button", { name: "Add", exact: true }).click();
  await expect(add).toBeHidden();
  const source = sources.getByRole("listitem").filter({ hasText: "Plate tectonics" });
  await expect(source.getByRole("checkbox", { name: "Use Plate tectonics" })).toBeEnabled(
    WORKER,
  );

  await studio
    .getByRole("group", { name: "Mind map" })
    .getByRole("button", { name: "Mind map", exact: true })
    .click();
  const row = studio.getByRole("list", { name: "Studio outputs" }).getByRole("listitem");
  // Ready, with the model's central topic as its title.
  await expect(row).toContainText("Mock mind map", WORKER);
  await row.getByRole("button", { name: "Mock mind map", exact: true }).click();

  const map = studio
    .getByRole("article", { name: "Mock mind map" })
    .getByTestId("mind-map");
  const node = (id: string) => map.locator(`[data-key="node:${id}"]`);
  await expect(node("0")).toContainText("Mock mind map");
  const branch = node("0.0");
  // Wrapped onto lines of its own (one <tspan> each), so compared without the spaces.
  await expect
    .poll(async () => (await branch.locator("text").textContent())?.replaceAll(/\s/g, ""))
    .toBe(BRANCH.replaceAll(" ", ""));
  await expect(node("0.0.0")).toContainText("Mock detail 1");

  // The hostile label is text: no element made from it, nothing ran.
  await expect(map.locator("img, image, foreignObject")).toHaveCount(0);
  expect(await page.evaluate(() => "__pwned" in window)).toBe(false);

  // The branch's circle folds it and unfolds it again.
  await branch.locator("rect[rx]").click();
  await expect(node("0.0.0")).toHaveCount(0);
  await branch.locator("rect[rx]").click();
  await expect(node("0.0.0")).toContainText("Mock detail 1");

  // Collapse all and expand all refit the map: every node stays inside the view
  // (exploration F3).
  const toolbar = studio.getByRole("toolbar", { name: "Mind map" });
  const inside = async () => {
    const frame = (await map.boundingBox())!;
    const boxes = await map
      .locator('[data-key^="node:"]')
      .evaluateAll((nodes) =>
        nodes.map((item) => item.getBoundingClientRect().toJSON() as DOMRect),
      );
    return boxes.every(
      (box) =>
        box.left >= frame.x - 1 &&
        box.right <= frame.x + frame.width + 1 &&
        box.top >= frame.y - 1 &&
        box.bottom <= frame.y + frame.height + 1,
    );
  };
  // The view once its animations have ended; "Fit to view" then changes nothing.
  const settledView = async () => {
    await page.waitForTimeout(700);
    return map.evaluate((svg) =>
      svg.querySelector("g[transform]")?.getAttribute("transform"),
    );
  };
  const fitted = async () => {
    const view = await settledView();
    await toolbar.getByRole("button", { name: "Fit to view" }).click();
    return (await settledView()) === view;
  };
  await toolbar.getByRole("button", { name: "Collapse all" }).click();
  await expect(node("0.0.0")).toHaveCount(0);
  expect(await fitted()).toBe(true);
  expect(await inside()).toBe(true);
  await toolbar.getByRole("button", { name: "Expand all" }).click();
  await expect(node("0.0.0")).toContainText("Mock detail 1");
  expect(await fitted()).toBe(true);
  expect(await inside()).toBe(true);

  // A click on a label asks the chat about it, in its branch's context.
  await node("0.0.0").locator("text").click();
  await expect(questions).toHaveText([
    `What do the sources say about "Mock detail 1", in the context of "Mock mind map › ${BRANCH}"?`,
  ]);
  expect(await page.evaluate(() => "__pwned" in window)).toBe(false);
});
