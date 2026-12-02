import { SAVE_FAILED } from "@/lib/call-action";

// The note editor's saving (note-view.tsx), apart from React so its order can be tested
// (note-autosave.test.ts). The editor calls save() after a pause in typing and on blur,
// flush() when it closes.
//
// One save at a time: an edit made while a save is on its way waits, and only the latest
// edit goes after it. So no older save can land after a newer one and put back text the
// user has already changed, whatever order the network keeps. Each save sends what differs
// from what the server has, so a text edit never puts back a title renamed elsewhere.
// A failed save never rolls the editor back (that would lose the edit): the text stays,
// marked unsaved, and the next save sends it.

export type NoteDraft = { title: string; markdown: string };
// What updateNoteAction takes: what changed; never an empty title (the server refuses
// one; the note keeps its title).
export type NoteChanges = { title?: string; markdown?: string };
export type SaveResult = { ok: true } | { ok: false; error: string; notFound?: true };
export type SaveStatus =
  | { status: "saving" }
  | { status: "saved" }
  | { status: "failed"; error: string; notFound: boolean };

// As the server stores it (displayTitle in src/lib/sources/queries.ts), so a pasted tab
// isn't refused as a control character and spaces alone don't count as a change.
function normalTitle(title: string): string {
  return title.replaceAll(/\s+/gu, " ").trim();
}

export class NoteAutosave {
  // What the server has: loaded with the editor, then each save that succeeded.
  #saved: NoteDraft;
  // The latest edit handed to save(), to be sent once the save on its way is done.
  #wanted: NoteDraft | null = null;
  // Whether a run is going, set and cleared synchronously: a save() from a status
  // callback, made as a run ends, starts the next run instead of being left behind.
  #active = false;
  #done: Promise<void> = Promise.resolve();
  #stopped = false;
  // The last status reported; "stale" when it may no longer hold (after a stop), so the
  // next one is reported even if it's the same.
  #status: SaveStatus["status"] | "stale" | null = null;

  constructor(
    initial: NoteDraft,
    private readonly send: (changes: NoteChanges) => Promise<SaveResult>,
    private readonly onStatus: (status: SaveStatus) => void,
  ) {
    this.#saved = { title: normalTitle(initial.title), markdown: initial.markdown };
  }

  #changes(draft: NoteDraft): NoteChanges | null {
    const title = normalTitle(draft.title);
    const titleChanged = title !== "" && title !== this.#saved.title;
    const textChanged = draft.markdown !== this.#saved.markdown;
    if (!titleChanged && !textChanged) return null;
    return {
      ...(titleChanged && { title }),
      ...(textChanged && { markdown: draft.markdown }),
    };
  }

  /** The title the server has: what an emptied title field goes back to. */
  get savedTitle(): string {
    return this.#saved.title;
  }

  /** Whether the draft differs from what the server has. */
  isDirty(draft: NoteDraft): boolean {
    return this.#changes(draft) !== null;
  }

  #report(status: SaveStatus) {
    if (this.#stopped) return;
    // "Saving" once per run, not once per request.
    if (status.status !== "failed" && status.status === this.#status) return;
    this.#status = status.status;
    this.onStatus(status);
  }

  /** Saves the draft: now, or after the save on its way. */
  save(draft: NoteDraft): void {
    if (this.#stopped) return;
    this.#wanted = draft;
    if (this.#active) return;
    this.#active = true;
    this.#done = this.#run();
  }

  async #run(): Promise<void> {
    while (!this.#stopped && this.#wanted) {
      const changes = this.#changes(this.#wanted);
      if (!changes) break;
      this.#report({ status: "saving" });
      let result: SaveResult;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one save at a time is the point
        result = await this.send(changes);
      } catch {
        result = { ok: false, error: SAVE_FAILED };
      }
      if (!result.ok) {
        this.#active = false;
        // Stops here: the edit stays unsaved until the next save() (the next pause,
        // blur or "Try again"), not retried in a loop against a server that refuses.
        this.#report({
          status: "failed",
          error: result.error,
          notFound: result.notFound === true,
        });
        // Gone: nothing more can be saved to it (the editor closing would try again).
        if (result.notFound) this.#stopped = true;
        return;
      }
      this.#saved = {
        title: changes.title ?? this.#saved.title,
        markdown: changes.markdown ?? this.#saved.markdown,
      };
    }
    this.#active = false;
    // Nothing was ever sent (an edit typed and taken back): nothing to report.
    if (this.#status !== null) this.#report({ status: "saved" });
  }

  /**
   * Saves what's left and waits for it: true when the server has the draft (or the saver
   * was stopped), false when a save failed.
   */
  async flush(draft: NoteDraft): Promise<boolean> {
    this.save(draft);
    // A run that ends can be followed by one a status callback started.
    // oxlint-disable-next-line no-await-in-loop -- waits for each run in turn
    while (this.#active) await this.#done;
    return this.#stopped || !this.isDirty(draft);
  }

  /** Nothing more is sent or reported: the note is being deleted. */
  stop(): void {
    this.#stopped = true;
  }

  /**
   * Saving again, from the editor's text: the note couldn't be deleted after all. What
   * ended while stopped wasn't reported, so the status catches up (saved, or saving again
   * what didn't get through).
   */
  resume(draft: NoteDraft): void {
    this.#stopped = false;
    if (this.#status !== null) this.#status = "stale";
    this.save(draft);
  }
}
