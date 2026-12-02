import { expect, test } from "bun:test";

import {
  OPEN_SOURCE_EVENT,
  onOpenSource,
  openSourceAt,
  type PassageTarget,
} from "./open-source";

test("the panel gets each target while it listens, a new object each time", () => {
  const events = new EventTarget();
  const got: PassageTarget[] = [];
  const stop = onOpenSource((target) => got.push(target), events);
  const target = {
    sourceId: "s1",
    passage: "## Key findings",
    page: 23,
    pageLabel: "17",
    seconds: 754,
  };
  openSourceAt(target, events);
  openSourceAt(target, events);
  expect(got).toEqual([target, target]);
  // A second click on the same chip scrolls to it again: the view sees a new target.
  expect(got[0]).not.toBe(got[1]);

  stop();
  openSourceAt(target, events);
  expect(got).toHaveLength(2);
});

test("a malformed event opens nothing; optional fields are null", () => {
  const events = new EventTarget();
  const got: PassageTarget[] = [];
  onOpenSource((target) => got.push(target), events);
  for (const detail of [null, "s1", { sourceId: "s1" }, { passage: "x" }]) {
    events.dispatchEvent(new CustomEvent(OPEN_SOURCE_EVENT, { detail }));
  }
  events.dispatchEvent(
    new CustomEvent(OPEN_SOURCE_EVENT, {
      detail: { sourceId: "s1", passage: "x", page: 1.5, pageLabel: 17, seconds: -1 },
    }),
  );
  expect(got).toEqual([{ sourceId: "s1", passage: "x", page: null, pageLabel: null }]);
});

test("a passage across a page break keeps its last page (exploration F5)", () => {
  const events = new EventTarget();
  const got: PassageTarget[] = [];
  onOpenSource((target) => got.push(target), events);
  openSourceAt(
    {
      sourceId: "s1",
      passage: "x",
      page: 29,
      pageLabel: "21",
      endPage: 30,
      endPageLabel: "22",
    },
    events,
  );
  expect(got[0]).toMatchObject({ endPage: 30, endPageLabel: "22" });
});
