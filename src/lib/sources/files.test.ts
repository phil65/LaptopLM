import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { and, eq, sql } from "drizzle-orm";

import { DOCX, bomb, zip } from "../../../test/zip";
import { createTestUser } from "../../../test/users";

import { getDb, schema } from "@/lib/db";
import { createNotebook } from "@/lib/notebooks/queries";
import { createStorage } from "@/lib/storage";

import {
  contentDisposition,
  downloadName,
  fileResponse,
  titleFromFilename,
  UPLOAD_TYPES_MESSAGE,
  uploadResponse,
  type UploadOptions,
} from "./files";

const FIXTURES = fileURLToPath(new URL("../../../test/fixtures/sniff/", import.meta.url));
const KIB = 1024;
const MIB = 1024 * KIB;

const PDF = new TextEncoder().encode("%PDF-1.7\n%âãÏÓ\n1 0 obj << >> endobj\n%%EOF\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

// Each test's own storage root, so "nothing was stored" is a look at one folder.
const base = mkdtempSync(join(tmpdir(), "laptoplm-files-test-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

function freshStorage() {
  const root = join(base, crypto.randomUUID());
  return { root, storage: createStorage(root) };
}

// Files in a storage root, without the temp files of a write in progress.
function stored(root: string): string[] {
  try {
    return readdirSync(root).filter((name) => !name.startsWith("."));
  } catch {
    return [];
  }
}

function uploadTemps(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith("laptoplm-upload-"));
}

async function audio(name: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(
    await readFile(
      fileURLToPath(new URL(`../../../test/fixtures/audio/${name}`, import.meta.url)),
    ),
  );
}

async function fixture(name: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await readFile(FIXTURES + name));
}

const URL_BASE = "http://localhost/api/notebooks/x/sources/upload";

// A browser's multipart request: one file in the field `file`.
function upload(
  bytes: Uint8Array<ArrayBuffer>,
  filename = "file.pdf",
  field = "file",
): Request {
  const form = new FormData();
  form.append(field, new File([bytes], filename, { type: "application/octet-stream" }));
  return new Request(URL_BASE, { method: "POST", body: form });
}

const BOUNDARY = "----laptoplm-test-boundary";

function part(filename: string, field = "file"): string {
  return (
    `--${BOUNDARY}\r\n` +
    `Content-Disposition: form-data; name="${field}"; filename="${filename}"\r\n` +
    "Content-Type: application/octet-stream\r\n\r\n"
  );
}

type StreamOptions = {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  // After the chunks: this one over and over, never closing (an endless body).
  repeat?: Uint8Array;
  // After the chunks: nothing, never closing (a stalled client).
  stall?: boolean;
  // A slow client: each chunk after this long.
  delayMs?: number;
  // Before each chunk is handed out.
  beforePull?: (index: number) => void;
};

// A multipart body as a stream without a Content-Length (chunked), counting how much of
// it the server pulled.
function streamed(chunks: Uint8Array[], options: StreamOptions = {}) {
  const counter = { pulled: 0, total: chunks.length };
  let index = 0;
  let release: (() => void) | undefined;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        options.beforePull?.(index);
        if (options.delayMs) await sleep(options.delayMs);
        const chunk = chunks[index++] ?? options.repeat;
        if (chunk === undefined) {
          if (options.stall) {
            // Until the server cancels the body.
            await new Promise<void>((resolve) => (release = resolve));
            return;
          }
          controller.close();
          return;
        }
        counter.pulled++;
        controller.enqueue(chunk);
      },
      cancel() {
        release?.();
      },
      // Nothing pulled ahead: a pull means the server read.
    },
    { highWaterMark: 0 },
  );
  const request = new Request(URL_BASE, {
    method: "POST",
    body,
    signal: options.signal,
    headers: {
      "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
      ...options.headers,
    },
    // @ts-expect-error -- fetch's option for a streamed body, missing from the DOM types
    duplex: "half",
  });
  return { request, counter };
}

const CLOSING = `\r\n--${BOUNDARY}--\r\n`;

const encoder = new TextEncoder();

async function setup(options: Partial<UploadOptions> = {}) {
  const user = await createTestUser();
  const notebook = await createNotebook(user.id);
  const { root, storage } = freshStorage();
  return {
    user,
    notebook,
    root,
    opts: { storage, maxBytes: 64 * KIB, maxSources: 50, ...options },
  };
}

async function errorOf(response: Response) {
  return { status: response.status, body: await response.json() };
}

// Sources that take up room in a notebook.
async function fill(notebookId: string, sources: number) {
  await getDb()
    .insert(schema.source)
    .values(
      Array.from({ length: sources }, (_, index) => ({
        notebookId,
        kind: "text" as const,
        title: `Source ${index}`,
      })),
    );
}

// A PDF (or other bytes) uploaded to a fresh notebook.
async function uploaded(title: string, bytes: Uint8Array<ArrayBuffer> = PDF) {
  const context = await setup();
  const response = await uploadResponse(
    context.user.id,
    context.notebook.id,
    upload(bytes, title),
    context.opts,
  );
  expect(response.status).toBe(201);
  const source = await response.json();
  return { ...context, source };
}

describe("upload", () => {
  test("a PDF becomes a queued file source with its ingest job", async () => {
    const { user, notebook, root, opts } = await setup();
    const response = await uploadResponse(
      user.id,
      notebook.id,
      upload(PDF, "Plate tectonics.pdf"),
      opts,
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toMatchObject({
      notebookId: notebook.id,
      kind: "file",
      status: "queued",
      title: "Plate tectonics.pdf",
      contentType: "application/pdf",
      size: PDF.length,
    });
    // The storage key stays on the server.
    expect(body).not.toHaveProperty("fileKey");

    const [row] = await getDb()
      .select()
      .from(schema.source)
      .where(eq(schema.source.id, body.id));
    expect(stored(root)).toEqual([row!.fileKey!]);
    const jobs = await getDb()
      .select()
      .from(schema.job)
      .where(eq(schema.job.dedupeKey, `ingest:${body.id}`));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      type: "ingest",
      status: "queued",
      payload: { sourceId: body.id },
      // A conversion: not a quick job (exploration F9).
      quick: false,
    });
  });

  test("DOCX, PPTX and images pass with their sniffed type", async () => {
    const { user, notebook, opts } = await setup({ maxBytes: 20 * MIB });
    const cases: [Uint8Array<ArrayBuffer>, string, string][] = [
      [
        await fixture("document.docx"),
        "a.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ],
      [
        await fixture("slides.pptx"),
        "b.pptx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ],
      // The name says PDF, the bytes say PNG: the bytes win.
      [PNG, "c.pdf", "image/png"],
      // Audio, transcribed (task 8.3).
      [await audio("tone.mp3"), "d.mp3", "audio/mpeg"],
      [await audio("tone.m4a"), "e.m4a", "audio/mp4"],
      [await audio("tone.wav"), "f.wav", "audio/wav"],
      [await audio("tone.ogg"), "g.ogg", "audio/ogg"],
      [await audio("tone.webm"), "h.webm", "audio/webm"],
    ];
    for (const [bytes, name, contentType] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one upload after another
      const response = await uploadResponse(
        user.id,
        notebook.id,
        upload(bytes, name),
        opts,
      );
      expect(response.status).toBe(201);
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect(await response.json()).toMatchObject({ contentType, title: name });
    }
  });

  test("the temporary file is removed, after success and after a refusal", async () => {
    const before = uploadTemps();
    const { user, notebook, opts } = await setup();
    await uploadResponse(user.id, notebook.id, upload(PDF), opts);
    await uploadResponse(
      user.id,
      notebook.id,
      upload(encoder.encode("MZ\x90\x00")),
      opts,
    );
    expect(uploadTemps()).toEqual(before);
  });

  describe("too large", () => {
    test("refused from the Content-Length, before the body is read", async () => {
      const { user, notebook, root, opts } = await setup();
      const { request, counter } = streamed([encoder.encode(part("big.pdf")), PDF], {
        headers: { "content-length": String(10 * MIB) },
      });
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect(await errorOf(response)).toEqual({
        status: 413,
        body: { error: "too-large", message: "Files can be at most 0 MB." },
      });
      expect(counter.pulled).toBe(0);
      expect(stored(root)).toEqual([]);
    });

    test("stopped while streaming, without a Content-Length", async () => {
      const { user, notebook, root, opts } = await setup();
      // 1 MiB of PDF in 16 KiB chunks against a 64 KiB cap, never closed.
      const chunk = new Uint8Array(16 * KIB).fill(0x20);
      const chunks = [encoder.encode(part("big.pdf")), PDF, ...Array(64).fill(chunk)];
      const { request, counter } = streamed(chunks);
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect((await errorOf(response)).status).toBe(413);
      // It stopped soon after the cap, not at the end of the body.
      expect(counter.pulled).toBeLessThan(counter.total / 2);
      expect(stored(root)).toEqual([]);
    });

    test("a chunked body whose boundary never comes is cut off at the cap", async () => {
      const { user, notebook, root, opts } = await setup();
      const junk = new Uint8Array(16 * KIB).fill(0x61);
      const { request, counter } = streamed([], { repeat: junk });
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect((await errorOf(response)).status).toBe(413);
      // The cap plus the multipart overhead: 128 KiB, eight chunks and a little.
      expect(counter.pulled).toBeLessThanOrEqual(10);
      expect(stored(root)).toEqual([]);
    });

    test("a tiny PDF followed by an endless epilogue is cut off at the cap", async () => {
      const { user, notebook, root, opts } = await setup();
      const junk = new Uint8Array(16 * KIB).fill(0x61);
      const { request, counter } = streamed(
        [encoder.encode(part("a.pdf")), PDF, encoder.encode(CLOSING)],
        { repeat: junk },
      );
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect((await errorOf(response)).status).toBe(413);
      expect(counter.pulled).toBeLessThanOrEqual(12);
      expect(stored(root)).toEqual([]);
    });

    test("a short epilogue is fine (RFC 2046 allows one)", async () => {
      const { user, notebook, opts } = await setup();
      const { request } = streamed([
        encoder.encode(part("a.pdf")),
        PDF,
        encoder.encode(CLOSING),
        encoder.encode("an epilogue"),
      ]);
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect(response.status).toBe(201);
    });

    test("a file of exactly the cap passes", async () => {
      const { user, notebook, opts } = await setup();
      const bytes = new Uint8Array(opts.maxBytes).fill(0x20);
      bytes.set(PDF);
      const response = await uploadResponse(user.id, notebook.id, upload(bytes), opts);
      expect(response.status).toBe(201);
      expect((await response.json()).size).toBe(opts.maxBytes);
    });

    test("a guest's default cap comes from MAX_UPLOAD_MB (20 MB)", async () => {
      const { opts } = await setup();
      const user = await createTestUser({ isAnonymous: true });
      const notebook = await createNotebook(user.id);
      const { request } = streamed([encoder.encode(part("big.pdf"))], {
        headers: { "content-length": String(21 * MIB) },
      });
      const response = await uploadResponse(user.id, notebook.id, request, {
        storage: opts.storage,
      });
      expect(await errorOf(response)).toMatchObject({
        status: 413,
        body: { message: "Files can be at most 20 MB. Sign in with GitHub for more." },
      });
    });

    test("a signed-in user's default cap is higher: USER_MAX_UPLOAD_MB (50 MB)", async () => {
      const { user, notebook, opts } = await setup();
      const { request } = streamed([encoder.encode(part("big.pdf"))], {
        headers: { "content-length": String(51 * MIB) },
      });
      const response = await uploadResponse(user.id, notebook.id, request, {
        storage: opts.storage,
      });
      expect(await errorOf(response)).toMatchObject({
        status: 413,
        body: { message: "Files can be at most 50 MB." },
      });
    });
  });

  describe("the type comes from the bytes", () => {
    test("a renamed .jar as .pptx is refused", async () => {
      const { user, notebook, root, opts } = await setup({ maxBytes: MIB });
      const jar = await fixture("renamed-jar.pptx");
      const response = await uploadResponse(
        user.id,
        notebook.id,
        upload(jar, "slides.pptx"),
        opts,
      );
      expect(await errorOf(response)).toEqual({
        status: 415,
        body: {
          error: "unsupported-type",
          message: "This archive isn't a Word or PowerPoint file.",
        },
      });
      expect(stored(root)).toEqual([]);
    });

    test("a zip bomb is refused", async () => {
      const { user, notebook, root, opts } = await setup({ maxBytes: MIB });
      const archive = zip([...DOCX, bomb("word/media/zeros.bin", 101 * MIB)]);
      expect(archive.length).toBeLessThan(MIB);
      const response = await uploadResponse(
        user.id,
        notebook.id,
        upload(new Uint8Array(archive), "report.docx"),
        opts,
      );
      expect(await errorOf(response)).toEqual({
        status: 415,
        body: {
          error: "unsupported-type",
          message: "This file unpacks to more than can be opened safely.",
        },
      });
      expect(stored(root)).toEqual([]);
    });

    test("HTML, text, an executable, a GIF and an empty file are refused", async () => {
      const { user, notebook, root, opts } = await setup();
      for (const bytes of [
        // GIF can't be read (no converter, Gemini doesn't take it): refused up front.
        encoder.encode("GIF89a\x01\x00\x01\x00\x00\x00\x00;"),
        encoder.encode("<!DOCTYPE html><script>alert(1)</script>"),
        encoder.encode("just some text"),
        encoder.encode("MZ\x90\x00\x03\x00\x00\x00"),
        new Uint8Array(0),
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one upload after another
        const response = await uploadResponse(
          user.id,
          notebook.id,
          upload(bytes, "x.pdf"),
          opts,
        );
        expect(response.status).toBe(415);
      }
      expect(stored(root)).toEqual([]);
    });
  });

  describe("text files and damaged ones (exploration F13)", () => {
    test("a .txt or .md file is a text source", async () => {
      for (const [name, text] of [
        ["notes.txt", "# Notes\n\nPlain words."],
        ["README.md", "# Notes\n\nPlain words."],
        // Opening with HTML, as many READMEs and this repository's AGENTS.md do.
        ["AGENTS.md", "<!-- BEGIN:rules -->\n# Rules"],
        ["README.markdown", '<div align="center"><h1>Project</h1></div>\n\nText.'],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- one upload after another
        const { source } = await uploaded(name, encoder.encode(text));
        expect(source).toMatchObject({ kind: "file", contentType: "text/plain" });
      }
    });

    test("a damaged PDF says so; text under another name is refused", async () => {
      const { user, notebook, root, opts } = await setup();
      const cases: [Uint8Array<ArrayBuffer>, string, string][] = [
        [
          new Uint8Array([0x50, 0x2c, 0x82, 0x40, 0x02, 0x80, 0xfb, 0xd5]),
          "paper.pdf",
          "This file isn't a readable PDF. It may be damaged.",
        ],
        // Text named as a PDF: no PDF, and not a text file either.
        [
          encoder.encode("just some text"),
          "x.pdf",
          "This file isn't a readable PDF. It may be damaged.",
        ],
        [encoder.encode("a,b\n1,2"), "data.csv", UPLOAD_TYPES_MESSAGE],
      ];
      for (const [bytes, name, message] of cases) {
        // oxlint-disable-next-line no-await-in-loop -- one upload after another
        const response = await uploadResponse(
          user.id,
          notebook.id,
          upload(bytes, name),
          opts,
        );
        // oxlint-disable-next-line no-await-in-loop -- one upload after another
        expect(await errorOf(response)).toEqual({
          status: 415,
          body: { error: "unsupported-type", message },
        });
      }
      expect(stored(root)).toEqual([]);
    });
  });

  describe("slow and vanishing clients", () => {
    test("a body that stalls is dropped after the idle timeout", async () => {
      const before = uploadTemps();
      const { user, notebook, root, opts } = await setup({ idleMs: 50 });
      const { request } = streamed([encoder.encode(part("a.pdf")), PDF], { stall: true });
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect(await errorOf(response)).toEqual({
        status: 408,
        body: { error: "timeout", message: "The upload stalled. Try again." },
      });
      expect(stored(root)).toEqual([]);
      expect(uploadTemps()).toEqual(before);
    });

    test("a body that trickles is dropped at the deadline", async () => {
      const { user, notebook, opts } = await setup({ idleMs: 1000, deadlineMs: 150 });
      const { request } = streamed([encoder.encode(part("a.pdf")), PDF], {
        repeat: encoder.encode(" "),
        delayMs: 10,
      });
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect(await errorOf(response)).toMatchObject({
        status: 408,
        body: { error: "timeout" },
      });
    });

    test("a client that goes away mid-file leaves no temporary file", async () => {
      const before = uploadTemps();
      const { user, notebook, root, opts } = await setup();
      const client = new AbortController();
      const { request } = streamed([encoder.encode(part("a.pdf")), PDF], {
        stall: true,
        signal: client.signal,
      });
      setTimeout(() => client.abort(), 50);
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect(response.status).toBe(400);
      expect(stored(root)).toEqual([]);
      expect(uploadTemps()).toEqual(before);
    });
  });

  // Not as root: root writes into a read-only directory anyway.
  test.skipIf(process.getuid?.() === 0)(
    "a failing disk is a server error (500), and reading stops",
    async () => {
      const tempDir = mkdtempSync(join(base, "temp-"));
      const { user, notebook, root, opts } = await setup({ tempDir, maxBytes: MIB });
      const chunk = new Uint8Array(KIB).fill(0x20);
      const { request, counter } = streamed(
        [
          encoder.encode(part("a.pdf")),
          PDF,
          ...Array(200).fill(chunk),
          encoder.encode(CLOSING),
        ],
        {
          // Slow enough that the failed open is seen long before the end.
          delayMs: 1,
          // The upload's own directory exists by the first read: made read-only, the
          // temporary file can't be created.
          beforePull: (index) => {
            if (index !== 0) return;
            for (const dir of readdirSync(tempDir)) chmodSync(join(tempDir, dir), 0o500);
          },
        },
      );
      const error = await uploadResponse(user.id, notebook.id, request, opts).catch(
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ code: "EACCES" });
      expect(counter.pulled).toBeLessThan(counter.total);
      expect(stored(root)).toEqual([]);
      // The (empty) upload directory is gone too.
      expect(readdirSync(tempDir)).toEqual([]);
    },
  );

  describe("malformed requests", () => {
    test("not multipart", async () => {
      const { user, notebook, opts } = await setup();
      const request = new Request(URL_BASE, {
        method: "POST",
        body: PDF,
        headers: { "content-type": "application/pdf" },
      });
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect(await errorOf(response)).toMatchObject({
        status: 400,
        body: { error: "bad-request" },
      });
    });

    test("multipart without a boundary", async () => {
      const { user, notebook, opts } = await setup();
      const request = new Request(URL_BASE, {
        method: "POST",
        body: PDF,
        headers: { "content-type": "multipart/form-data; charset=utf-8" },
      });
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect(response.status).toBe(400);
    });

    test("no file, a field, two files, the wrong field name", async () => {
      const { user, notebook, root, opts } = await setup();
      const empty = new FormData();
      empty.append("title", "hello");
      const two = new FormData();
      two.append("file", new File([PDF], "a.pdf"));
      two.append("file", new File([PDF], "b.pdf"));
      const fieldFirst = new FormData();
      fieldFirst.append("note", "x");
      fieldFirst.append("file", new File([PDF], "a.pdf"));
      for (const request of [
        new Request(URL_BASE, { method: "POST", body: empty }),
        new Request(URL_BASE, { method: "POST", body: two }),
        new Request(URL_BASE, { method: "POST", body: fieldFirst }),
        upload(PDF, "a.pdf", "document"),
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one upload after another
        const response = await uploadResponse(user.id, notebook.id, request, opts);
        // oxlint-disable-next-line no-await-in-loop -- as above
        expect(await errorOf(response)).toMatchObject({
          status: 400,
          body: { error: "bad-request" },
        });
      }
      expect(stored(root)).toEqual([]);
      const rows = await getDb()
        .select()
        .from(schema.source)
        .where(eq(schema.source.notebookId, notebook.id));
      expect(rows).toEqual([]);
    });

    test("a body cut off before its closing boundary", async () => {
      const { user, notebook, root, opts } = await setup();
      const { request } = streamed([encoder.encode(part("a.pdf")), PDF]);
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect(await errorOf(response)).toMatchObject({
        status: 400,
        body: { error: "bad-request" },
      });
      expect(stored(root)).toEqual([]);
    });
  });

  test("another user's notebook is not found, and nothing is read or stored", async () => {
    const { notebook, root, opts } = await setup();
    const other = await createTestUser();
    const { request, counter } = streamed([encoder.encode(part("a.pdf")), PDF]);
    for (const id of [notebook.id, crypto.randomUUID(), "not-a-uuid"]) {
      // oxlint-disable-next-line no-await-in-loop -- one request after another
      const response = await uploadResponse(other.id, id, request, opts);
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect(await errorOf(response)).toEqual({
        status: 404,
        body: { error: "not-found", message: "Notebook not found" },
      });
    }
    expect(counter.pulled).toBe(0);
    expect(stored(root)).toEqual([]);
  });

  describe("the source limit", () => {
    test("a full notebook refuses before the body is read", async () => {
      const { user, notebook, root, opts } = await setup();
      await fill(notebook.id, 50);
      const { request, counter } = streamed([encoder.encode(part("a.pdf")), PDF]);
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect(await errorOf(response)).toEqual({
        status: 422,
        body: {
          error: "limit-reached",
          message: "A notebook can have at most 50 sources.",
        },
      });
      expect(counter.pulled).toBe(0);
      expect(stored(root)).toEqual([]);
    });

    test("five parallel uploads at 48 of 50: exactly two succeed", async () => {
      const { user, notebook, root, opts } = await setup();
      await fill(notebook.id, 48);
      const responses = await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          uploadResponse(user.id, notebook.id, upload(PDF, `${index}.pdf`), opts),
        ),
      );
      const statuses = responses.map((response) => response.status).toSorted();
      expect(statuses).toEqual([201, 201, 422, 422, 422]);

      const files = await getDb()
        .select({ id: schema.source.id, fileKey: schema.source.fileKey })
        .from(schema.source)
        .where(
          and(eq(schema.source.notebookId, notebook.id), eq(schema.source.kind, "file")),
        );
      expect(files).toHaveLength(2);
      // The three refused ones were stored, then removed again.
      expect(stored(root).toSorted()).toEqual(
        files.map((file) => file.fileKey!).toSorted(),
      );
      const [total] = await getDb()
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.source)
        .where(eq(schema.source.notebookId, notebook.id));
      expect(total!.count).toBe(50);
    });
  });

  // Security review LIMITS-5: all of a user's uploads together, across notebooks.
  describe("the storage cap", () => {
    test("parallel uploads to two notebooks can't pass it together", async () => {
      const cap = PDF.length * 3;
      const { user, notebook, root, opts } = await setup({ maxStorageBytes: cap });
      const second = await createNotebook(user.id);
      const responses = await Promise.all(
        Array.from({ length: 6 }, (_, index) =>
          uploadResponse(
            user.id,
            index % 2 === 0 ? notebook.id : second.id,
            upload(PDF, `${index}.pdf`),
            opts,
          ),
        ),
      );
      const statuses = responses.map((response) => response.status).toSorted();
      expect(statuses).toEqual([201, 201, 201, 429, 429, 429]);
      const refused = responses.find((response) => response.status === 429)!;
      expect((await refused.json()).message).toBe(
        `Your uploaded files can take at most 0 MB together. Remove a source first.`,
      );
      // The refused ones were stored, then removed again.
      expect(stored(root)).toHaveLength(3);
    });

    test("a full one refuses before the body is read", async () => {
      const { user, notebook, root, opts } = await setup({ maxStorageBytes: PDF.length });
      expect(
        (await uploadResponse(user.id, notebook.id, upload(PDF, "a.pdf"), opts)).status,
      ).toBe(201);
      const { request, counter } = streamed([encoder.encode(part("b.pdf")), PDF]);
      const response = await uploadResponse(user.id, notebook.id, request, opts);
      expect(response.status).toBe(429);
      expect(counter.pulled).toBe(0);
      expect(stored(root)).toHaveLength(1);
    });
  });

  describe("a failed insert leaves no stored file", () => {
    // A trigger that fails the insert for one title only: the real insert fails, in the
    // real transaction, after the file was stored.
    const failing = `fail-${crypto.randomUUID()}.pdf`;
    const name = `test_fail_${crypto.randomUUID().replaceAll("-", "")}`;

    beforeAll(async () => {
      await getDb().execute(
        sql.raw(`
          CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.title = '${failing}' THEN RAISE EXCEPTION 'insert failed on purpose'; END IF;
            RETURN NEW;
          END $$;
          CREATE TRIGGER ${name} BEFORE INSERT ON source
            FOR EACH ROW EXECUTE FUNCTION ${name}();
        `),
      );
    });

    afterAll(async () => {
      await getDb().execute(
        sql.raw(`DROP TRIGGER ${name} ON source; DROP FUNCTION ${name}();`),
      );
    });

    test("the error propagates, the file is gone, no job is left", async () => {
      const { user, notebook, root, opts } = await setup();
      await expect(
        uploadResponse(user.id, notebook.id, upload(PDF, failing), opts),
      ).rejects.toThrow();
      expect(stored(root)).toEqual([]);
      const rows = await getDb()
        .select()
        .from(schema.source)
        .where(eq(schema.source.notebookId, notebook.id));
      expect(rows).toEqual([]);
    });
  });
});

describe("file serving", () => {
  test("the owner gets the file as a download, with the safe headers", async () => {
    const { user, source, opts } = await uploaded(`Résumé "final" (v2).pdf`);
    const response = await fileResponse(user.id, source.id, opts);
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "application/pdf",
      "content-length": String(PDF.length),
      "content-disposition":
        `attachment; filename="R_sum_ _final_ (v2).pdf"; ` +
        `filename*=UTF-8''R%C3%A9sum%C3%A9%20%22final%22%20%28v2%29.pdf`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PDF);
  });

  test("the download name ends in the real type's extension", async () => {
    const { user, source, opts } = await uploaded("page.html", PNG);
    const response = await fileResponse(user.id, source.id, opts);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-disposition")).toEndWith(
      "filename*=UTF-8''page.html.png",
    );
  });

  test("another user, a missing source, a malformed ID: not found", async () => {
    const { source, opts } = await uploaded("a.pdf");
    const other = await createTestUser();
    for (const id of [source.id, crypto.randomUUID(), "nope", "' OR 1=1 --"]) {
      // oxlint-disable-next-line no-await-in-loop -- one request after another
      const response = await fileResponse(other.id, id, opts);
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect(await errorOf(response)).toEqual({
        status: 404,
        body: { error: "not-found", message: "File not found" },
      });
    }
  });

  test("a source without a file, or whose file is gone: not found", async () => {
    const { user, notebook, source, root, opts } = await uploaded("a.pdf");
    const [text] = await getDb()
      .insert(schema.source)
      .values({ notebookId: notebook.id, kind: "text", title: "Pasted" })
      .returning();
    expect((await fileResponse(user.id, text!.id, opts)).status).toBe(404);
    rmSync(root, { recursive: true });
    expect((await fileResponse(user.id, source.id, opts)).status).toBe(404);
  });

  test("only uploads are served: another kind of source with a file key isn't", async () => {
    const { user, notebook, source, opts } = await uploaded("a.pdf");
    const [uploadedRow] = await getDb()
      .select({ fileKey: schema.source.fileKey })
      .from(schema.source)
      .where(eq(schema.source.id, source.id));
    const [url] = await getDb()
      .insert(schema.source)
      .values({
        notebookId: notebook.id,
        kind: "url",
        title: "Page",
        fileKey: uploadedRow!.fileKey,
      })
      .returning();
    expect((await fileResponse(user.id, url!.id, opts)).status).toBe(404);
    expect((await fileResponse(user.id, source.id, opts)).status).toBe(200);
  });
});

describe("names", () => {
  test("a file name becomes a one-line display title", () => {
    expect(titleFromFilename("Plate tectonics.pdf")).toBe("Plate tectonics.pdf");
    expect(titleFromFilename("  two\tlines\r\nhere.pdf ")).toBe("two lines here.pdf");
    // Bidi overrides would show it as "invoicefdp.exe" reversed; zero-width ones hide.
    expect(titleFromFilename("invoice‮fdp.exe")).toBe("invoice fdp.exe");
    expect(titleFromFilename("a​b\u0000c.pdf")).toBe("a b c.pdf");
    // NFC: the composed é.
    expect(titleFromFilename("Résumé.pdf")).toBe("Résumé.pdf");
    expect(titleFromFilename("")).toBe("Untitled file");
    expect(titleFromFilename("‮​")).toBe("Untitled file");
  });

  test("a long title is cut at 200 code points, never inside a pair", () => {
    const title = titleFromFilename(`${"a".repeat(199)}😀😀.pdf`);
    expect([...title]).toHaveLength(200);
    expect(title.endsWith("😀")).toBe(true);
  });

  test("the download name gets the real extension unless it has it", () => {
    expect(downloadName("a.pdf", "application/pdf")).toBe("a.pdf");
    expect(downloadName("A.PDF", "application/pdf")).toBe("A.PDF");
    expect(downloadName("photo.jpeg", "image/jpeg")).toBe("photo.jpeg");
    expect(downloadName("photo", "image/jpeg")).toBe("photo.jpg");
    expect(downloadName("evil.html", "application/pdf")).toBe("evil.html.pdf");
    expect(downloadName("x", "application/octet-stream")).toBe("x");
  });

  test("Content-Disposition: an ASCII fallback and the UTF-8 name", () => {
    expect(contentDisposition("a.pdf")).toBe(
      `attachment; filename="a.pdf"; filename*=UTF-8''a.pdf`,
    );
    expect(contentDisposition(`x"; filename="evil.html`)).toBe(
      `attachment; filename="x_; filename=_evil.html"; ` +
        `filename*=UTF-8''x%22%3B%20filename%3D%22evil.html`,
    );
    expect(contentDisposition("100% *it's*.pdf")).toBe(
      `attachment; filename="100_ *it's*.pdf"; ` +
        `filename*=UTF-8''100%25%20%2Ait%27s%2A.pdf`,
    );
    // No path separators, even from a title that has them.
    expect(contentDisposition("Q1/Q2 C:\\x.pdf")).toBe(
      `attachment; filename="Q1_Q2 C__x.pdf"; filename*=UTF-8''Q1%2FQ2%20C%3A%5Cx.pdf`,
    );
    // No bidi controls or invisible characters in the name browsers use (M1 review):
    // "invoice\u202Efdp.exe" would show as "invoiceexe.pdf".
    expect(contentDisposition("invoice\u202Efdp.exe.pdf")).toBe(
      `attachment; filename="invoice fdp.exe.pdf"; filename*=UTF-8''invoice%20fdp.exe.pdf`,
    );
    expect(contentDisposition("a\u200Bb\u2066c\u061Cd.pdf")).toBe(
      `attachment; filename="a b c d.pdf"; filename*=UTF-8''a%20b%20c%20d.pdf`,
    );
  });
});
