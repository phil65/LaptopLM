import { describe, expect, test } from "bun:test";

import {
  columnsClass,
  NONE_COLLAPSED,
  parseCollapsed,
  railsFor,
  tabAfterKey,
} from "./layout-state";

describe("parseCollapsed", () => {
  test("the stored columns", () => {
    expect(parseCollapsed('{"sources":true,"studio":false}')).toEqual({
      sources: true,
      studio: false,
    });
  });

  test("anything else is nothing collapsed", () => {
    for (const raw of [null, "", "nope", "null", "[]", "42", '{"sources":"yes"}']) {
      expect(parseCollapsed(raw)).toEqual(NONE_COLLAPSED);
    }
    // Unknown keys go; a missing one is open.
    expect(parseCollapsed('{"studio":true,"chat":true}')).toEqual({
      sources: false,
      studio: true,
    });
  });
});

describe("the grid", () => {
  test("each case its own columns", () => {
    const classes = new Set([
      columnsClass({ sources: false, studio: false }, false),
      columnsClass({ sources: true, studio: false }, false),
      columnsClass({ sources: false, studio: true }, false),
      columnsClass({ sources: true, studio: true }, false),
      columnsClass({ sources: false, studio: false }, true),
    ]);
    expect(classes.size).toBe(5);
  });

  test("expanded: the studio wide, the sources a rail, whatever is stored", () => {
    for (const collapsed of [
      { sources: false, studio: false },
      { sources: true, studio: true },
    ]) {
      expect(columnsClass(collapsed, true)).toBe(columnsClass(NONE_COLLAPSED, true));
      expect(railsFor(collapsed, true)).toEqual({ sources: true, studio: false });
    }
    expect(railsFor({ sources: false, studio: true }, false)).toEqual({
      sources: false,
      studio: true,
    });
  });
});

describe("tabAfterKey", () => {
  test("arrows wrap, Home and End go to the ends, other keys do nothing", () => {
    expect(tabAfterKey("sources", "ArrowRight")).toBe("chat");
    expect(tabAfterKey("studio", "ArrowRight")).toBe("sources");
    expect(tabAfterKey("sources", "ArrowLeft")).toBe("studio");
    expect(tabAfterKey("chat", "Home")).toBe("sources");
    expect(tabAfterKey("chat", "End")).toBe("studio");
    expect(tabAfterKey("chat", "Enter")).toBeNull();
  });
});
