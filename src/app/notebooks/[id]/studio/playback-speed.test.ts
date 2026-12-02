import { describe, expect, test } from "bun:test";

import { parseSpeed, SPEED_KEY, speedLabel } from "./playback-speed";

describe("parseSpeed", () => {
  test("a stored speed comes back", () => {
    expect(parseSpeed("1")).toBe(1);
    expect(parseSpeed("1.25")).toBe(1.25);
    expect(parseSpeed("1.5")).toBe(1.5);
    expect(parseSpeed("2")).toBe(2);
  });

  test("nothing stored, or anything else: 1", () => {
    for (const stored of [null, "", "3", "0.5", "fast", "NaN", "Infinity", "-1"]) {
      expect(parseSpeed(stored)).toBe(1);
    }
  });

  test("labels", () => {
    expect(speedLabel(1)).toBe("1×");
    expect(speedLabel(1.25)).toBe("1.25×");
  });
});

// A window with storage that keeps "1.5" and refuses writes, as a full quota does.
function fakeWindow(stored: Map<string, string>, refuse = false) {
  const target = new EventTarget();
  return Object.assign(target, {
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (refuse) throw new DOMException("Full", "QuotaExceededError");
        stored.set(key, value);
      },
    },
  });
}

// A storage event as another tab's change sends it.
function event(key: string | null, newValue: string | null) {
  return Object.assign(new Event("storage"), { key, newValue });
}

describe("the speed store", () => {
  test("a choice wins over storage that refused it; another tab's choice wins later", async () => {
    const { speedSnapshot, storeSpeed, subscribeSpeed } = await import(
      `./playback-speed?store=${crypto.randomUUID()}`
    );
    const stored = new Map([[SPEED_KEY, "1.5"]]);
    const fake = fakeWindow(stored, true);
    const original = globalThis.window;
    globalThis.window = fake as unknown as Window & typeof globalThis;
    try {
      expect(speedSnapshot()).toBe(1.5);
      let changes = 0;
      const unsubscribe = subscribeSpeed(() => changes++);
      storeSpeed(2);
      expect(speedSnapshot()).toBe(2);
      // Another tab: its value, then storage cleared (key null).
      fake.dispatchEvent(event(SPEED_KEY, "1.25"));
      expect(speedSnapshot()).toBe(1.25);
      stored.clear();
      fake.dispatchEvent(event(null, null));
      expect(speedSnapshot()).toBe(1);
      fake.dispatchEvent(event("other-key", "2"));
      expect(changes).toBe(3);
      unsubscribe();
    } finally {
      globalThis.window = original;
    }
  });
});
