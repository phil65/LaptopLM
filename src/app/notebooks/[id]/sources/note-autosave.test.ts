import { describe, expect, test } from "bun:test";

import {
  NoteAutosave,
  type NoteChanges,
  type SaveResult,
  type SaveStatus,
} from "./note-autosave";

// A server that answers when the test says so: saves in flight are visible and can end
// in any order the test picks.
function server() {
  const calls: { changes: NoteChanges; answer: (result: SaveResult) => void }[] = [];
  const send = (changes: NoteChanges) =>
    new Promise<SaveResult>((resolve) => {
      calls.push({ changes, answer: resolve });
    });
  return { calls, send };
}

function setup(initial = { title: "Ideas", markdown: "First" }) {
  const { calls, send } = server();
  const statuses: SaveStatus[] = [];
  const saver = new NoteAutosave(initial, send, (status) => statuses.push(status));
  return { calls, saver, statuses };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("note autosave", () => {
  test("sends nothing until something changed", async () => {
    const { calls, saver, statuses } = setup();
    expect(saver.isDirty({ title: "Ideas", markdown: "First" })).toBe(false);
    saver.save({ title: " Ideas ", markdown: "First" });
    await tick();
    expect(calls).toHaveLength(0);
    expect(statuses).toEqual([]);
  });

  test("sends what changed, the title normalized; an empty title is left out", async () => {
    const { calls, saver, statuses } = setup();
    saver.save({ title: " New\ttitle ", markdown: "Second" });
    expect(statuses).toEqual([{ status: "saving" }]);
    expect(calls.map((call) => call.changes)).toEqual([
      { title: "New title", markdown: "Second" },
    ]);
    calls[0]!.answer({ ok: true });
    await tick();
    expect(statuses.at(-1)).toEqual({ status: "saved" });
    expect(saver.isDirty({ title: "New title", markdown: "Second" })).toBe(false);

    // The server refuses an empty title: the text is saved, the title stays.
    saver.save({ title: "  ", markdown: "Third" });
    expect(calls[1]!.changes).toEqual({ markdown: "Third" });
    // An emptied title alone is no change to save.
    expect(saver.isDirty({ title: "", markdown: "Second" })).toBe(false);
    calls[1]!.answer({ ok: true });
    await tick();

    // A title alone goes alone.
    saver.save({ title: "Renamed", markdown: "Third" });
    expect(calls[2]!.changes).toEqual({ title: "Renamed" });
  });

  test("a text edit doesn't send the title: a rename made elsewhere stays", async () => {
    const { calls, saver } = setup();
    saver.save({ title: "Ideas", markdown: "Body only" });
    expect(calls[0]!.changes).toEqual({ markdown: "Body only" });
  });

  test("a title that failed to save goes again with the next save", async () => {
    const { calls, saver } = setup();
    saver.save({ title: "Better", markdown: "First" });
    calls[0]!.answer({ ok: false, error: "Offline" });
    await tick();
    saver.save({ title: "Better", markdown: "Second" });
    expect(calls[1]!.changes).toEqual({ title: "Better", markdown: "Second" });
  });

  test("one save at a time: edits made meanwhile go after it, only the latest", async () => {
    const { calls, saver, statuses } = setup();
    saver.save({ title: "Ideas", markdown: "A" });
    saver.save({ title: "Ideas", markdown: "AB" });
    saver.save({ title: "Ideas", markdown: "ABC" });
    // The first is on its way; the second was overtaken by the third before it went.
    expect(calls).toHaveLength(1);
    calls[0]!.answer({ ok: true });
    await tick();
    expect(calls.map((call) => call.changes.markdown)).toEqual(["A", "ABC"]);
    // Still saving: "Saved" only once the latest edit is on the server.
    expect(statuses.at(-1)).toEqual({ status: "saving" });
    calls[1]!.answer({ ok: true });
    await tick();
    expect(statuses.at(-1)).toEqual({ status: "saved" });
    expect(calls).toHaveLength(2);
  });

  test("an edit back to the saved text while a save is out sends the saved text again", async () => {
    const { calls, saver } = setup();
    saver.save({ title: "Ideas", markdown: "Changed" });
    saver.save({ title: "Ideas", markdown: "First" });
    calls[0]!.answer({ ok: true });
    await tick();
    // The server has "Changed" now; the editor shows "First".
    expect(calls.map((call) => call.changes.markdown)).toEqual(["Changed", "First"]);
  });

  test("a failed save keeps the edit (never rolls it back) and the next save sends it", async () => {
    const { calls, saver, statuses } = setup();
    saver.save({ title: "Ideas", markdown: "Lost?" });
    calls[0]!.answer({ ok: false, error: "Couldn't save, try again" });
    await tick();
    expect(statuses.at(-1)).toEqual({
      status: "failed",
      error: "Couldn't save, try again",
      notFound: false,
    });
    expect(saver.isDirty({ title: "Ideas", markdown: "Lost?" })).toBe(true);
    // Not retried on its own: the next blur, idle pause or "Try again" does.
    await tick();
    expect(calls).toHaveLength(1);
    saver.save({ title: "Ideas", markdown: "Lost?" });
    expect(calls[1]!.changes.markdown).toBe("Lost?");
  });

  test("a save that fails while a newer edit waits stops there; the newer one isn't sent blind", async () => {
    const { calls, saver, statuses } = setup();
    saver.save({ title: "Ideas", markdown: "A" });
    saver.save({ title: "Ideas", markdown: "AB" });
    calls[0]!.answer({ ok: false, error: "Offline" });
    await tick();
    expect(calls).toHaveLength(1);
    expect(statuses.at(-1)).toMatchObject({ status: "failed" });
    expect(saver.isDirty({ title: "Ideas", markdown: "AB" })).toBe(true);
  });

  test("a note deleted meanwhile says so once, and nothing more is sent to it", async () => {
    const { calls, saver, statuses } = setup();
    saver.save({ title: "Ideas", markdown: "B" });
    calls[0]!.answer({ ok: false, error: "This note no longer exists.", notFound: true });
    await tick();
    expect(statuses).toEqual([
      { status: "saving" },
      { status: "failed", error: "This note no longer exists.", notFound: true },
    ]);
    // The editor closing flushes: nothing to send to a note that's gone.
    expect(await saver.flush({ title: "Ideas", markdown: "BC" })).toBe(true);
    expect(calls).toHaveLength(1);
    expect(statuses).toHaveLength(2);
  });

  test("a save asked for from a status callback isn't dropped", async () => {
    const { calls, send } = server();
    let again = true;
    const saver: NoteAutosave = new NoteAutosave(
      { title: "Ideas", markdown: "First" },
      send,
      (status) => {
        if (status.status === "saved" && again) {
          again = false;
          saver.save({ title: "Ideas", markdown: "From the callback" });
        }
      },
    );
    saver.save({ title: "Ideas", markdown: "A" });
    calls[0]!.answer({ ok: true });
    await tick();
    expect(calls.map((call) => call.changes.markdown)).toEqual([
      "A",
      "From the callback",
    ]);
    calls[1]!.answer({ ok: true });
    await tick();
  });

  test("a rejected send counts as a failed save", async () => {
    const statuses: SaveStatus[] = [];
    const saver = new NoteAutosave(
      { title: "Ideas", markdown: "First" },
      () => Promise.reject(new Error("network")),
      (status) => statuses.push(status),
    );
    expect(await saver.flush({ title: "Ideas", markdown: "B" })).toBe(false);
    expect(statuses.at(-1)).toMatchObject({ status: "failed", notFound: false });
  });

  test("flush: saves what's left and says whether the server has it", async () => {
    const { calls, saver } = setup();
    expect(await saver.flush({ title: "Ideas", markdown: "First" })).toBe(true);
    const flushed = saver.flush({ title: "Ideas", markdown: "Last words" });
    await tick();
    calls[0]!.answer({ ok: true });
    expect(await flushed).toBe(true);

    const failing = saver.flush({ title: "Ideas", markdown: "More" });
    await tick();
    calls[1]!.answer({ ok: false, error: "Offline" });
    expect(await failing).toBe(false);
  });

  test("flush waits for a save already on its way, then sends the rest", async () => {
    const { calls, saver } = setup();
    saver.save({ title: "Ideas", markdown: "A" });
    const flushed = saver.flush({ title: "Ideas", markdown: "AB" });
    calls[0]!.answer({ ok: true });
    await tick();
    expect(calls.map((call) => call.changes.markdown)).toEqual(["A", "AB"]);
    calls[1]!.answer({ ok: true });
    expect(await flushed).toBe(true);
  });

  test("stopped (the note is being deleted): nothing more is sent or reported", async () => {
    const { calls, saver, statuses } = setup();
    saver.save({ title: "Ideas", markdown: "A" });
    saver.save({ title: "Ideas", markdown: "AB" });
    saver.stop();
    calls[0]!.answer({ ok: true });
    await tick();
    expect(calls).toHaveLength(1);
    saver.save({ title: "Ideas", markdown: "ABC" });
    expect(await saver.flush({ title: "Ideas", markdown: "ABCD" })).toBe(true);
    expect(calls).toHaveLength(1);
    expect(statuses).toEqual([{ status: "saving" }]);

    // Not deleted after all: saving goes on, from the editor's text.
    saver.resume({ title: "Ideas", markdown: "ABCDE" });
    expect(calls.map((call) => call.changes.markdown)).toEqual(["A", "ABCDE"]);
  });

  test("resumed with nothing left to save, the status catches up", async () => {
    const { calls, saver, statuses } = setup();
    saver.save({ title: "Ideas", markdown: "A" });
    saver.stop();
    // Done while stopped: not reported then.
    calls[0]!.answer({ ok: true });
    await tick();
    expect(statuses).toEqual([{ status: "saving" }]);
    saver.resume({ title: "Ideas", markdown: "A" });
    await tick();
    expect(statuses.at(-1)).toEqual({ status: "saved" });
    expect(calls).toHaveLength(1);
  });

  test("resumed after a save failed while stopped, the edit goes again", async () => {
    const { calls, saver, statuses } = setup();
    saver.save({ title: "Ideas", markdown: "A" });
    saver.stop();
    calls[0]!.answer({ ok: false, error: "Offline" });
    await tick();
    saver.resume({ title: "Ideas", markdown: "A" });
    expect(calls.map((call) => call.changes.markdown)).toEqual(["A", "A"]);
    expect(statuses.at(-1)).toEqual({ status: "saving" });
  });
});
