import { afterAll, expect, test } from "bun:test";

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { CONTENT_TYPES } from "@/lib/sniff";

import { createStorage } from "./index";

// Each test gets its own root (a folder that doesn't exist yet), so no test depends on
// another having written first, and nothing goes through STORAGE_DIR.
const base = mkdtempSync(join(tmpdir(), "laptoplm-storage-"));

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function fresh() {
  const root = join(base, crypto.randomUUID());
  return { root, storage: createStorage(root) };
}

const bytes = new TextEncoder().encode("%PDF-1.7 hello");

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

type Data = Blob | Uint8Array | ReadableStream<Uint8Array>;

const sources: [string, (content: Uint8Array<ArrayBuffer>) => Data][] = [
  ["Uint8Array", (content) => content],
  ["Blob", (content) => new Blob([content])],
  ["ReadableStream", (content) => streamOf(content.slice(0, 5), content.slice(5))],
];

for (const [name, make] of sources) {
  for (const content of [bytes, new Uint8Array(0)]) {
    test(`round trip of ${content.length} bytes from a ${name}, as the first write`, async () => {
      const { root, storage } = fresh();
      expect(existsSync(root)).toBe(false);

      const { key, size } = await storage.put(make(content), {
        contentType: "application/pdf",
      });
      expect(key).toMatch(/^[0-9a-f-]{36}\.pdf$/);
      expect(size).toBe(content.length);

      const file = await storage.get(key);
      expect(file).not.toBeNull();
      expect(file!.size).toBe(content.length);
      expect(file!.contentType).toBe("application/pdf");
      expect(await readAll(file!.stream)).toEqual(content);
    });
  }
}

test("the extension comes from the content type", async () => {
  const { storage } = fresh();
  const cases: [string, string, string][] = [
    ["application/pdf", "pdf", "application/pdf"],
    [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
    ["image/png", "png", "image/png"],
    ["IMAGE/JPEG", "jpg", "image/jpeg"],
    ["image/webp", "webp", "image/webp"],
    ["image/gif", "gif", "image/gif"],
    ["audio/mpeg", "mp3", "audio/mpeg"],
    ["video/mp4", "mp4", "video/mp4"],
    ["text/plain; charset=utf-8", "txt", "text/plain"],
    ["text/markdown", "md", "text/markdown"],
    // Never stored or served as HTML: the content may come from anywhere.
    ["text/html", "txt", "text/plain"],
    ["application/x-evil", "bin", "application/octet-stream"],
    ["constructor", "bin", "application/octet-stream"],
    ["", "bin", "application/octet-stream"],
  ];
  for (const [given, extension, served] of cases) {
    const { key } = await storage.put(bytes, { contentType: given });
    expect(key.endsWith(`.${extension}`)).toBe(true);
    expect((await storage.get(key))!.contentType).toBe(served);
  }
});

test("every sniffed type is stored as itself (HTML as text)", async () => {
  const { storage } = fresh();
  for (const [type, contentType] of Object.entries(CONTENT_TYPES)) {
    const { key } = await storage.put(bytes, { contentType });
    expect((await storage.get(key))!.contentType).toBe(
      type === "html" ? "text/plain" : contentType,
    );
  }
});

test("a key with an unknown extension is served as octet-stream", async () => {
  const { root, storage } = fresh();
  for (const extension of ["constructor", "html", "exe"]) {
    const key = `${crypto.randomUUID()}.${extension}`;
    mkdirSync(root, { recursive: true });
    await Bun.write(join(root, key), bytes);
    expect((await storage.get(key))!.contentType).toBe("application/octet-stream");
  }
});

test("a range reads only its bytes, and the size stays the file's", async () => {
  const { storage } = fresh();
  const { key } = await storage.put(bytes, { contentType: "application/pdf" });
  const part = await storage.get(key, { range: { start: 2, end: 7 } });
  expect(part!.size).toBe(bytes.length);
  expect(await readAll(part!.stream)).toEqual(bytes.slice(2, 7));
  const tail = await storage.get(key, { range: { start: 9, end: bytes.length } });
  expect(new TextDecoder().decode(await readAll(tail!.stream))).toBe("hello");
});

test("two puts give different keys", async () => {
  const { storage } = fresh();
  const a = await storage.put(bytes, { contentType: "text/plain" });
  const b = await storage.put(bytes, { contentType: "text/plain" });
  expect(a.key).not.toBe(b.key);
});

test("a missing key gives null, with or without a root", async () => {
  const { storage } = fresh();
  const key = `${crypto.randomUUID()}.pdf`;
  expect(await storage.get(key)).toBeNull();
  await storage.put(bytes, { contentType: "application/pdf" });
  expect(await storage.get(key)).toBeNull();
});

test("a key that isn't a regular file gives null", async () => {
  const { root, storage } = fresh();
  const dir = `${crypto.randomUUID()}.pdf`;
  mkdirSync(join(root, dir), { recursive: true });
  expect(await storage.get(dir)).toBeNull();
});

test("remove deletes the file, and a missing key is fine", async () => {
  const { storage } = fresh();
  await storage.remove(`${crypto.randomUUID()}.pdf`);
  const { key } = await storage.put(bytes, { contentType: "application/pdf" });
  await storage.remove(key);
  expect(await storage.get(key)).toBeNull();
  await storage.remove(key);
});

const badKeys = [
  "../etc/passwd",
  "a/b.pdf",
  `../${crypto.randomUUID()}.pdf`,
  `${crypto.randomUUID()}/x.pdf`,
  `${crypto.randomUUID().toUpperCase()}.pdf`,
  `${crypto.randomUUID()}.PDF`,
  `${crypto.randomUUID()}.pdf/`,
  `${crypto.randomUUID()}`,
  `${crypto.randomUUID()}.`,
  `${crypto.randomUUID()}.tar.gz`,
  `${crypto.randomUUID()}.pdf\n`,
  "",
];

for (const key of badKeys) {
  test(`refuses the key ${JSON.stringify(key)}`, async () => {
    const { storage } = fresh();
    await expect(storage.get(key)).rejects.toThrow("Invalid storage key");
    await expect(storage.remove(key)).rejects.toThrow("Invalid storage key");
  });
}

test("a failed write leaves nothing behind and keeps its error", async () => {
  const { root, storage } = fresh();
  await storage.put(bytes, { contentType: "application/pdf" });
  const before = readdirSync(root).toSorted();
  const failing = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(bytes);
      controller.error(new Error("connection reset"));
    },
  });
  await expect(storage.put(failing, { contentType: "application/pdf" })).rejects.toThrow(
    "connection reset",
  );
  // Neither a file under a real key nor a leftover temp file.
  expect(readdirSync(root).toSorted()).toEqual(before);
});

// In a child process: storageEnv() caches STORAGE_DIR for the whole process, and setting it
// here would decide it for every other test file of the run.
test("the module's own functions use STORAGE_DIR", async () => {
  const { root } = fresh();
  const script = `
    import { get, put } from "./src/lib/storage/index.ts";
    const { key } = await put(new Uint8Array([1, 2, 3]), { contentType: "image/png" });
    console.log(JSON.stringify({ key, size: (await get(key))?.size }));
  `;
  // With the preload, as every Bun process that runs our server modules (src/bun-preload.ts).
  const child = Bun.spawn(["bun", "--preload", "./src/bun-preload.ts", "-e", script], {
    cwd: resolve(import.meta.dir, "../../.."),
    env: { ...process.env, STORAGE_DIR: root },
    stderr: "inherit",
  });
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  const { key, size } = JSON.parse(output) as { key: string; size: number };
  expect(size).toBe(3);
  expect(readdirSync(root)).toEqual([key]);
});
