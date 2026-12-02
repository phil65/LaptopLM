import "server-only";

import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { storageEnv } from "@/lib/env";

// The only extensions a key can get, and the type each one is served as. Stored files may
// come from untrusted sources, so nothing is ever served as HTML (or anything else a
// browser would run): a route serving these must send `Content-Disposition: attachment`
// (or a safe inline type) and `X-Content-Type-Options: nosniff`.
const TYPES = new Map([
  ["pdf", "application/pdf"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
  ["mp3", "audio/mpeg"],
  ["wav", "audio/wav"],
  ["m4a", "audio/mp4"],
  ["ogg", "audio/ogg"],
  ["webm", "audio/webm"],
  ["mp4", "video/mp4"],
  ["txt", "text/plain"],
  ["md", "text/markdown"],
  ["bin", "application/octet-stream"],
]);

// The caller's content type only picks the extension: it isn't trusted for anything else
// here (uploads check magic bytes before they get this far). HTML is kept as plain text.
const EXTENSIONS = new Map([
  ...[...TYPES].map(([ext, type]) => [type, ext] as const),
  ["text/html", "txt"],
]);

// Server-made keys only: a UUID and an extension, so no user-chosen name and no path
// separator can ever reach the file system.
const KEY = /^[0-9a-f-]{36}\.[a-z0-9]+$/;

type Data = Blob | Uint8Array | ReadableStream<Uint8Array>;
type StoredFile = {
  stream: ReadableStream<Uint8Array>;
  size: number;
  contentType: string;
};

// Bytes [start, end) of a file, as Blob.slice counts them; `size` stays the whole file's.
export type ByteRange = { start: number; end: number };

export type Storage = {
  put(data: Data, opts: { contentType: string }): Promise<{ key: string; size: number }>;
  get(key: string, opts?: { range?: ByteRange }): Promise<StoredFile | null>;
  remove(key: string): Promise<void>;
};

function extensionFor(contentType: string): string {
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  return EXTENSIONS.get(type) ?? "bin";
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

// A storage under its own root. The app uses the default one below; tests make their own,
// so they don't depend on STORAGE_DIR or on which file reads it first.
export function createStorage(rootDir: string): Storage {
  const root = resolve(rootDir);

  // The pattern already rules out traversal; checking the resolved path as well means a
  // future change to the pattern can't open the rest of the disk.
  function pathFor(key: string): string {
    const path = KEY.test(key) ? resolve(root, key) : undefined;
    if (path === undefined || dirname(path) !== root) {
      throw new Error(`Invalid storage key: ${JSON.stringify(key)}`);
    }
    return path;
  }

  return {
    async put(data, opts) {
      const key = `${crypto.randomUUID()}.${extensionFor(opts.contentType)}`;
      const path = pathFor(key);
      // Written under a temp name in the same directory, then renamed (atomic on one file
      // system): a crash or a failed stream never leaves a half-written file under a real
      // key. The temp name can't match KEY, so get() never serves it.
      const temp = join(root, `.${crypto.randomUUID()}.tmp`);
      await mkdir(root, { recursive: true });
      try {
        // A Response's body goes to disk as it arrives (measured: 200 MB through it in
        // 1 MB chunks raised RSS by ~33 MB, and the file grew while the stream ran).
        const size =
          data instanceof ReadableStream
            ? await Bun.write(temp, new Response(data))
            : await Bun.write(temp, data);
        await rename(temp, path);
        return { key, size };
      } catch (error) {
        // Bun leaves a partial file when the source fails. A failing cleanup must not hide
        // the original error.
        await rm(temp, { force: true }).catch(() => {});
        throw error;
      }
    },

    async get(key, opts) {
      const path = pathFor(key);
      // One stat for existence, kind and size (exists() and size were two looks that a
      // concurrent remove could fall between). lstat: a symlink placed in the root is
      // refused rather than followed out of it.
      let stats;
      try {
        stats = await lstat(path);
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
      if (!stats.isFile()) return null;
      const extension = key.slice(key.lastIndexOf(".") + 1);
      const file = Bun.file(path);
      const range = opts?.range;
      return {
        stream: range ? file.slice(range.start, range.end).stream() : file.stream(),
        size: stats.size,
        contentType: TYPES.get(extension) ?? "application/octet-stream",
      };
    },

    async remove(key) {
      // force: a missing file is fine (removing twice, or a key whose file never got
      // written).
      await rm(pathFor(key), { force: true });
    },
  };
}

// Built on first use, so importing this module reads no environment (builds, unit tests).
let defaultStorage: Storage | undefined;

function storage(): Storage {
  defaultStorage ??= createStorage(storageEnv().STORAGE_DIR);
  return defaultStorage;
}

export const put: Storage["put"] = (data, opts) => storage().put(data, opts);
export const get: Storage["get"] = (key, opts) => storage().get(key, opts);
export const remove: Storage["remove"] = (key) => storage().remove(key);
