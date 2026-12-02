import { afterAll, describe, expect, test } from "bun:test";

import { rmSync } from "node:fs";

import { setup, storageRoots } from "../../../test/studio-outputs";
import { createTestUser } from "../../../test/users";

import type { schema } from "@/lib/db";
import type { Storage } from "@/lib/storage";

import { outputFileResponse, parseRange } from "./files";
import { createStudioOutput, finishOutput } from "./queries";

const roots = storageRoots();
afterAll(roots.cleanUp);

const MP3 = new Uint8Array(Array.from({ length: 100 }, (_, n) => n));
const PDF = new TextEncoder().encode("%PDF-1.7\n%%EOF\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]);

describe("parseRange", () => {
  test.each<[string | null, number, ReturnType<typeof parseRange>]>([
    [null, 100, null],
    ["bytes=0-9", 100, { start: 0, end: 10 }],
    ["bytes=10-", 100, { start: 10, end: 100 }],
    ["bytes=-10", 100, { start: 90, end: 100 }],
    // Past the end: cut to the file.
    ["bytes=90-500", 100, { start: 90, end: 100 }],
    ["bytes=-500", 100, { start: 0, end: 100 }],
    ["BYTES=0-0", 100, { start: 0, end: 1 }],
    ["bytes=99-99", 100, { start: 99, end: 100 }],
    // Nothing of it in the file.
    ["bytes=100-", 100, "unsatisfiable"],
    ["bytes=100-200", 100, "unsatisfiable"],
    ["bytes=-0", 100, "unsatisfiable"],
    // Ignored: the whole file.
    ["bytes=9-0", 100, null],
    ["bytes=-", 100, null],
    ["bytes=0-1,5-6", 100, null],
    ["items=0-1", 100, null],
    ["bytes=a-b", 100, null],
    ["bytes=1e3-", 100, null],
    ["bytes=0x10-", 100, null],
    ["bytes=-1-2", 100, null],
    ["bytes=1234567890123456-", 100, null],
    ["", 100, null],
    // An empty file has no bytes to range over.
    ["bytes=0-", 0, null],
  ])("%p of %p bytes", (header, size, expected) => {
    expect(parseRange(header, size)).toEqual(expected);
  });
});

type Stored = { data: Uint8Array; file: Omit<schema.StudioOutputFile, "key" | "size"> };

// A ready output whose files are really stored.
async function readyOutput(storage: Storage, files: Stored[], title = "Deck") {
  const { user, notebook } = await setup();
  const output = await createStudioOutput(user.id, notebook.id, {
    type: "presentation",
    options: {},
  });
  const entries: schema.StudioOutputFile[] = [];
  for (const { data, file } of files) {
    // oxlint-disable-next-line no-await-in-loop -- one file after another
    const { key, size } = await storage.put(data, { contentType: file.contentType });
    entries.push({ ...file, key, size });
  }
  await finishOutput(output.id, { content: {}, files: entries, title });
  return { user, output };
}

function get(headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/studio-outputs/x/files/0", { headers });
}

async function bytesOf(response: Response): Promise<Uint8Array> {
  return new Uint8Array(await response.arrayBuffer());
}

describe("outputFileResponse", () => {
  const MEDIA: Stored[] = [
    { data: MP3, file: { role: "mp3", contentType: "audio/mpeg" } },
    { data: PDF, file: { role: "pdf", contentType: "application/pdf" } },
    { data: PNG, file: { role: "png", contentType: "image/png", index: 2 } },
    { data: MP4, file: { role: "mp4", contentType: "video/mp4" } },
  ];

  test("audio to its owner: inline, its own type, nosniff, ranges offered", async () => {
    const { storage } = roots.fresh();
    const { user, output } = await readyOutput(storage, MEDIA, "Über «AI»");
    const response = await outputFileResponse(user.id, output.id, "0", get(), {
      storage,
    });
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "audio/mpeg",
      "content-length": String(MP3.length),
      "content-disposition": `inline; filename="_ber _AI_.mp3"; filename*=UTF-8''%C3%9Cber%20%C2%ABAI%C2%BB.mp3`,
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
    expect(await bytesOf(response)).toEqual(MP3);
  });

  test("a PDF is a download; a slide's PNG and a video are inline, named by their place", async () => {
    const { storage } = roots.fresh();
    const { user, output } = await readyOutput(storage, MEDIA);
    const call = (n: string) =>
      outputFileResponse(user.id, output.id, n, get(), { storage });
    const pdf = await call("1");
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-disposition")).toStartWith(
      'attachment; filename="Deck.pdf"',
    );
    const png = await call("2");
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(png.headers.get("content-disposition")).toStartWith(
      'inline; filename="Deck (3).png"',
    );
    expect(await bytesOf(png)).toEqual(PNG);
    const mp4 = await call("3");
    expect(mp4.headers.get("content-type")).toBe("video/mp4");
    expect(mp4.headers.get("content-disposition")).toStartWith("inline;");
  });

  test("the type comes from the storage, not from what the row claims", async () => {
    const { storage } = roots.fresh();
    // A row claiming HTML for bytes stored as text: served as text, as a download.
    const { user, output } = await readyOutput(storage, [
      { data: PNG, file: { role: "image", contentType: "text/html" } },
    ]);
    const response = await outputFileResponse(user.id, output.id, "0", get(), {
      storage,
    });
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(response.headers.get("content-disposition")).toStartWith("attachment;");
  });

  test("a range: 206 with its bytes, for seeking", async () => {
    const { storage } = roots.fresh();
    const { user, output } = await readyOutput(storage, MEDIA);
    const call = (range: string, extra: Record<string, string> = {}) =>
      outputFileResponse(user.id, output.id, "0", get({ range, ...extra }), { storage });

    const middle = await call("bytes=10-19");
    expect(middle.status).toBe(206);
    expect(middle.headers.get("content-range")).toBe("bytes 10-19/100");
    expect(middle.headers.get("content-length")).toBe("10");
    expect(middle.headers.get("content-type")).toBe("audio/mpeg");
    expect(await bytesOf(middle)).toEqual(MP3.slice(10, 20));

    const tail = await call("bytes=-5");
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-range")).toBe("bytes 95-99/100");
    expect(await bytesOf(tail)).toEqual(MP3.slice(95));

    const open = await call("bytes=98-");
    expect(await bytesOf(open)).toEqual(MP3.slice(98));

    const outside = await call("bytes=100-");
    expect(outside.status).toBe(416);
    expect(outside.headers.get("content-range")).toBe("bytes */100");
    expect(await bytesOf(outside)).toEqual(new Uint8Array(0));

    // Several ranges, or an If-Range (we send no validators to match): the whole file.
    for (const response of [
      await call("bytes=0-1,5-6"),
      await call("bytes=0-9", { "if-range": '"abc"' }),
    ]) {
      expect(response.status).toBe(200);
      expect(await bytesOf(response)).toEqual(MP3);
    }
  });

  test("another user's output, a missing one, malformed IDs or positions: not found", async () => {
    const { storage } = roots.fresh();
    const { output } = await readyOutput(storage, MEDIA);
    const other = await createTestUser();
    const cases: [string, string][] = [
      [output.id, "0"],
      [crypto.randomUUID(), "0"],
      ["nope", "0"],
      ["' OR 1=1 --", "0"],
    ];
    for (const [id, position] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one request after another
      const response = await outputFileResponse(other.id, id, position, get(), {
        storage,
      });
      expect(response.status).toBe(404);
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect(await response.json()).toEqual({
        error: "not-found",
        message: "File not found",
      });
    }
  });

  test("a position without a file, or a file gone from storage: not found", async () => {
    const { root, storage } = roots.fresh();
    const { user, output } = await readyOutput(storage, MEDIA);
    for (const position of ["4", "-1", "1.0", "01x", "99999", "", "constructor"]) {
      // oxlint-disable-next-line no-await-in-loop -- one request after another
      const response = await outputFileResponse(user.id, output.id, position, get(), {
        storage,
      });
      expect(response.status).toBe(404);
    }
    rmSync(root, { recursive: true });
    const response = await outputFileResponse(user.id, output.id, "0", get(), {
      storage,
    });
    expect(response.status).toBe(404);
  });

  test("an output still being made has no files yet", async () => {
    const { storage } = roots.fresh();
    const { user, notebook } = await setup();
    const output = await createStudioOutput(user.id, notebook.id, {
      type: "video",
      options: {},
    });
    const response = await outputFileResponse(user.id, output.id, "0", get(), {
      storage,
    });
    expect(response.status).toBe(404);
  });
});
