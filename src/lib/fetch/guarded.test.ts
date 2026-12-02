import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { LookupAddress } from "node:dns";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { createServer as createTcpServer } from "node:net";
import type { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { constants, createBrotliCompress, gzipSync } from "node:zlib";

import { selfSignedCertificate } from "../../../test/certificate";
import { isPublicAddress } from "./address";
import type { FetchFailure, ResolvedAddress, Transport } from "./guarded";
import {
  E2E_SITE_HOST,
  FetchRefused,
  MAX_TEXT_BYTES,
  USER_AGENT,
  guardedFetch,
  pinnedLookup,
  precheckUrl,
  testSiteTransport,
} from "./guarded";

// A local server stands in for the web. The transport seam resolves made-up names to it
// and allows its loopback address on top of the real policy, so everything else the
// policy blocks stays blocked.

const FIXTURES = fileURLToPath(new URL("../../../test/fixtures/sniff/", import.meta.url));
const MB = 1024 * 1024;
// MAX_UPLOAD_MB's default.
const MAX_FILE_BYTES = 20 * MB;

const PAGE = `<!doctype html><html><head><title>Article</title></head><body>${"<p>Text.</p>".repeat(300)}</body></html>`;
const pdf = (size: number) => {
  const bytes = new Uint8Array(size).fill(0x20);
  bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
  return bytes;
};

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const routes = new Map<string, Handler>();
const hits: {
  path: string;
  host: string | undefined;
  headers: IncomingMessage["headers"];
}[] = [];
const server = createServer((req, res) => {
  const path = req.url ?? "/";
  hits.push({ path, host: req.headers.host, headers: req.headers });
  const handler = routes.get(path.split("?")[0] ?? "");
  if (handler) handler(req, res);
  else res.writeHead(404).end("missing");
});
let port = 0;

function route(path: string, handler: Handler) {
  routes.set(path, handler);
  return `http://site.test:${port}${path}`;
}

const resolved: string[] = [];
function transport(
  names: Record<string, string[]> = {},
  overrides: Partial<Transport> = {},
): Transport {
  return {
    async resolve(hostname) {
      resolved.push(hostname);
      const addresses =
        names[hostname] ?? (hostname === "site.test" ? ["127.0.0.1"] : []);
      if (addresses.length === 0) throw new Error(`ENOTFOUND ${hostname}`);
      return addresses.map<ResolvedAddress>((address) => ({
        address,
        family: address.includes(":") ? 6 : 4,
      }));
    },
    isAllowed: (address) => address === "127.0.0.1" || isPublicAddress(address),
    timeoutMs: 2000,
    ...overrides,
  };
}

// Streamed without Content-Length, so only the count while reading can stop them.
const streamed = (body: Uint8Array) => (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { "content-type": "application/octet-stream" });
  for (let at = 0; at < body.length; at += 256 * 1024) {
    res.write(body.subarray(at, at + 256 * 1024));
  }
  res.end();
};

async function refusal(promise: Promise<unknown>): Promise<FetchRefused> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof FetchRefused) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

describe("guardedFetch", () => {
  test("connects where the lookup points, with the name as Host", async () => {
    // pinned.test exists nowhere: only the seam's lookup can get the request here.
    routes.set("/article", (_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-test": "yes" });
      res.end(PAGE);
    });
    hits.length = 0;
    const result = await guardedFetch(
      `http://pinned.test:${port}/article?x=1#part`,
      {},
      transport({ "pinned.test": ["127.0.0.1"] }),
    );
    expect(result.status).toBe(200);
    expect(result.type).toBe("html");
    expect(new TextDecoder().decode(result.bytes)).toBe(PAGE);
    expect(result.finalUrl).toBe(`http://pinned.test:${port}/article?x=1#part`);
    expect(result.headers.get("x-test")).toBe("yes");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.path).toBe("/article?x=1");
    expect(hits[0]?.host).toBe(`pinned.test:${port}`);
    expect(hits[0]?.headers["user-agent"]).toBe(USER_AGENT);
    expect(hits[0]?.headers["accept-language"]).toBe("en, de");
  });

  test("refuses a host when any of its addresses is blocked, without connecting", async () => {
    hits.length = 0;
    const error = await refusal(
      guardedFetch(
        `http://mixed.test:${port}/article`,
        {},
        transport({ "mixed.test": ["127.0.0.1", "10.0.0.5"] }),
      ),
    );
    expect(error.reason).toBe("blocked-address");
    expect(hits).toHaveLength(0);
  });

  test.each([
    "http://169.254.169.254/latest/meta-data/",
    "http://0.0.0.0:3000/",
    "http://[::]:3000/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[fd00::1]/",
    "http://[64:ff9b::a00:1]/",
    "http://[2002:a00:1::]/",
    "http://127.0.0.1/",
    "http://0x7f.1/", // the URL parser makes these 127.0.0.1
    "http://2130706433/",
    "http://10.0.0.1/",
    "http://172.17.0.1/",
    "http://192.168.1.1/",
    "http://100.64.0.1/",
  ])("refuses the literal address in %s, without DNS", async (url) => {
    resolved.length = 0;
    // The production policy: the seam's resolver only counts lookups.
    const error = await refusal(
      guardedFetch(url, {}, { ...transport(), isAllowed: isPublicAddress }),
    );
    expect(error.reason).toBe("blocked-address");
    expect(resolved).toHaveLength(0);
  });

  test("refuses names that resolve to blocked addresses", async () => {
    const names = { "localtest.me": ["127.0.0.1"], "rebind.test": ["192.168.0.10"] };
    for (const host of Object.keys(names)) {
      const error = await refusal(
        guardedFetch(
          `http://${host}/`,
          {},
          { ...transport(names), isAllowed: isPublicAddress },
        ),
      );
      expect(error.reason).toBe("blocked-address");
    }
  });

  test.each<[string, FetchFailure]>([
    ["ftp://example.com/file", "unsupported-protocol"],
    ["file:///etc/passwd", "unsupported-protocol"],
    ["data:text/html,<p>hi</p>", "unsupported-protocol"],
    ["not a url", "invalid-url"],
    ["http://", "invalid-url"],
  ])("refuses %s", async (url, reason) => {
    expect((await refusal(guardedFetch(url, {}, transport()))).reason).toBe(reason);
  });

  test("refuses a name that doesn't resolve", async () => {
    const error = await refusal(guardedFetch("http://nowhere.test/", {}, transport()));
    expect(error.reason).toBe("unresolvable");
  });

  test("follows redirects, each Location against the current URL", async () => {
    route("/r1", (_req, res) => res.writeHead(301, { location: "/r2" }).end());
    route("/r2", (_req, res) =>
      res.writeHead(302, { location: `http://other.test:${port}/r3` }).end(),
    );
    route("/r3", (_req, res) => res.writeHead(307, { location: "final?done=1" }).end());
    route("/final", (_req, res) => res.writeHead(200).end(PAGE));
    hits.length = 0;
    const result = await guardedFetch(
      `http://site.test:${port}/r1`,
      {},
      transport({ "other.test": ["127.0.0.1"] }),
    );
    expect(result.finalUrl).toBe(`http://other.test:${port}/final?done=1`);
    expect(hits.map((hit) => hit.host)).toEqual([
      `site.test:${port}`,
      `site.test:${port}`,
      `other.test:${port}`,
      `other.test:${port}`,
    ]);
  });

  test.each([
    ["http://169.254.169.254/latest/meta-data/"],
    ["http://[::1]/"],
    ["http://internal.test/"],
  ])("refuses a redirect to %s", async (location) => {
    route("/to-internal", (_req, res) => res.writeHead(302, { location }).end());
    const error = await refusal(
      guardedFetch(
        `http://site.test:${port}/to-internal`,
        {},
        transport({ "internal.test": ["172.18.0.3"] }),
      ),
    );
    expect(error.reason).toBe("blocked-address");
  });

  test("refuses redirects to other protocols or without a Location", async () => {
    const toFile = route("/to-file", (_req, res) =>
      res.writeHead(302, { location: "file:///etc/passwd" }).end(),
    );
    expect((await refusal(guardedFetch(toFile, {}, transport()))).reason).toBe(
      "unsupported-protocol",
    );
    const nowhereUrl = route("/nowhere", (_req, res) => res.writeHead(302).end());
    const nowhere = await refusal(guardedFetch(nowhereUrl, {}, transport()));
    expect(nowhere.reason).toBe("bad-redirect");
  });

  test("posts a body of our own, with its type", async () => {
    let received = "";
    const api = route("/api", (req, res) => {
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (received += chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ method: req.method }));
      });
    });
    hits.length = 0;
    const result = await guardedFetch(
      api,
      { post: { body: '{"videoId":"é"}', contentType: "application/json" } },
      transport(),
    );
    expect(JSON.parse(new TextDecoder().decode(result.bytes))).toEqual({
      method: "POST",
    });
    expect(received).toBe('{"videoId":"é"}');
    expect(hits[0]?.headers["content-type"]).toBe("application/json");
    expect(hits[0]?.headers["content-length"]).toBe("16");
  });

  test("a POST follows no redirect", async () => {
    const target = route("/target", (_req, res) =>
      res.writeHead(200).end("x".repeat(600)),
    );
    const moved = route("/moved", (_req, res) =>
      res.writeHead(307, { location: target }).end(),
    );
    hits.length = 0;
    const error = await refusal(
      guardedFetch(
        moved,
        { post: { body: "{}", contentType: "application/json" } },
        transport(),
      ),
    );
    expect(error.reason).toBe("bad-redirect");
    expect(hits.map((hit) => hit.path)).toEqual(["/moved"]);
  });

  test("a GET with noRedirects follows none either", async () => {
    const target = route("/stay", (_req, res) => res.writeHead(200).end("x".repeat(600)));
    const moved = route("/elsewhere", (_req, res) =>
      res.writeHead(302, { location: target }).end(),
    );
    hits.length = 0;
    const error = await refusal(guardedFetch(moved, { noRedirects: true }, transport()));
    expect(error.reason).toBe("bad-redirect");
    expect(hits.map((hit) => hit.path)).toEqual(["/elsewhere"]);
  });

  test("allows 5 redirects and refuses the 6th", async () => {
    route("/hop", (req, res) => {
      const left = Number(new URL(req.url ?? "", "http://x").searchParams.get("left"));
      if (left === 0) res.writeHead(200).end(PAGE);
      else res.writeHead(302, { location: `/hop?left=${left - 1}` }).end();
    });
    const five = await guardedFetch(
      `http://site.test:${port}/hop?left=5`,
      {},
      transport(),
    );
    expect(five.finalUrl).toEndWith("/hop?left=0");
    const six = await refusal(
      guardedFetch(`http://site.test:${port}/hop?left=6`, {}, transport()),
    );
    expect(six.reason).toBe("too-many-redirects");
  });

  test("refuses error statuses", async () => {
    const error = await refusal(
      guardedFetch(`http://site.test:${port}/absent`, {}, transport()),
    );
    expect(error.reason).toBe("http-error");
    expect(error.status).toBe(404);
  });

  test("sniffs a PDF served as Content-Type: /", async () => {
    const body = pdf(4096);
    const url = route("/paper", (_req, res) => {
      res.writeHead(200, { "content-type": "/" }).end(body);
    });
    const result = await guardedFetch(url, {}, transport());
    expect(result.type).toBe("pdf");
    expect(result.bytes).toEqual(body);
    expect(result.headers.get("content-type")).toBe("/");
  });

  test("caps HTML and text at 10 MB", async () => {
    const html = new TextEncoder().encode(
      `<html><body>${"x".repeat(MAX_TEXT_BYTES)}</body></html>`,
    );
    const error = await refusal(
      guardedFetch(route("/huge-page", streamed(html)), {}, transport()),
    );
    expect(error.reason).toBe("too-large");
    const text = new Uint8Array(MAX_TEXT_BYTES + 1).fill(0x61);
    const textError = await refusal(
      guardedFetch(route("/huge-text", streamed(text)), {}, transport()),
    );
    expect(textError.reason).toBe("too-large");
    const fits = new Uint8Array(MAX_TEXT_BYTES).fill(0x61);
    const result = await guardedFetch(
      route("/big-text", streamed(fits)),
      {},
      transport(),
    );
    expect(result.type).toBe("text");
  });

  test("caps PDFs and images at MAX_UPLOAD_MB, above the text cap", async () => {
    const result = await guardedFetch(
      route("/big-pdf", streamed(pdf(12 * MB))),
      {},
      transport(),
    );
    expect(result.type).toBe("pdf");
    expect(result.bytes.length).toBe(12 * MB);
    const error = await refusal(
      guardedFetch(
        route("/huge-pdf", streamed(pdf(MAX_FILE_BYTES + 1))),
        {},
        transport(),
      ),
    );
    expect(error.reason).toBe("too-large");
  });

  test("refuses early on a Content-Length over the cap", async () => {
    // Claims 30 MB, sends the first bytes, then nothing: waiting would end in the timeout.
    const url = route("/claims-large", (_req, res) => {
      res.writeHead(200, { "content-length": String(30 * MB) });
      res.write(pdf(4096));
    });
    const error = await refusal(
      guardedFetch(url, {}, transport({}, { timeoutMs: 10_000 })),
    );
    expect(error.reason).toBe("too-large");
    // Over the text cap, under the file cap: decided once the first bytes say HTML.
    const page = route("/claims-page", (_req, res) => {
      res.writeHead(200, { "content-length": String(12 * MB) });
      res.write(PAGE);
    });
    const pageError = await refusal(
      guardedFetch(page, {}, transport({}, { timeoutMs: 10_000 })),
    );
    expect(pageError.reason).toBe("too-large");
  });

  test("refuses unknown and empty content", async () => {
    const binary = route("/binary", (_req, res) =>
      res.writeHead(200).end(new Uint8Array(2048).fill(0x01)),
    );
    expect((await refusal(guardedFetch(binary, {}, transport()))).reason).toBe(
      "unsupported-type",
    );
    const empty = route("/empty", (_req, res) => res.writeHead(200).end());
    expect((await refusal(guardedFetch(empty, {}, transport()))).reason).toBe(
      "unsupported-type",
    );
  });

  test("accepts Office files, refuses other archives", async () => {
    const docx = new Uint8Array(await readFile(`${FIXTURES}document.docx`));
    const jar = new Uint8Array(await readFile(`${FIXTURES}renamed-jar.pptx`));
    const result = await guardedFetch(
      route("/doc", (_req, res) => res.writeHead(200).end(docx)),
      {},
      transport(),
    );
    expect(result.type).toBe("docx");
    const error = await refusal(
      guardedFetch(
        route("/jar", (_req, res) => res.writeHead(200).end(jar)),
        {},
        transport(),
      ),
    );
    expect(error.reason).toBe("unsupported-type");
  });

  test("decodes gzip and refuses unknown encodings", async () => {
    const url = route("/gzip", (_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(PAGE));
    });
    const result = await guardedFetch(url, {}, transport());
    expect(new TextDecoder().decode(result.bytes)).toBe(PAGE);
    const zstd = route("/zstd", (_req, res) => {
      res.writeHead(200, { "content-encoding": "zstd" }).end("whatever");
    });
    expect((await refusal(guardedFetch(zstd, {}, transport()))).reason).toBe(
      "unsupported-encoding",
    );
  });

  test("caps the decoded size of a compressed body", async () => {
    const bomb = gzipSync(new Uint8Array(MAX_TEXT_BYTES + 1).fill(0x61));
    const url = route("/bomb", (_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip" }).end(bomb);
    });
    expect((await refusal(guardedFetch(url, {}, transport()))).reason).toBe("too-large");
  });

  test("times out waiting for an answer", async () => {
    const url = route("/silent", () => {});
    const started = performance.now();
    const error = await refusal(guardedFetch(url, {}, transport({}, { timeoutMs: 200 })));
    expect(error.reason).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("times out on a body that stalls (the timeout covers everything)", async () => {
    const url = route("/stalls", (_req, res) => {
      res.writeHead(200);
      res.write(PAGE);
    });
    const error = await refusal(guardedFetch(url, {}, transport({}, { timeoutMs: 300 })));
    expect(error.reason).toBe("timeout");
  });

  test("times out across redirects", async () => {
    route("/slow-hop", (req, res) => {
      const left = Number(new URL(req.url ?? "", "http://x").searchParams.get("left"));
      setTimeout(() => {
        if (left === 0) res.writeHead(200).end(PAGE);
        else res.writeHead(302, { location: `/slow-hop?left=${left - 1}` }).end();
      }, 100);
    });
    // Each hop takes 100 ms, well within a per-request timeout of 250 ms; the four
    // together are not.
    const error = await refusal(
      guardedFetch(
        `http://site.test:${port}/slow-hop?left=3`,
        {},
        transport({}, { timeoutMs: 250 }),
      ),
    );
    expect(error.reason).toBe("timeout");
  });

  test("stops when the caller aborts, with the caller's reason", async () => {
    const url = route("/silent-too", () => {});
    const controller = new AbortController();
    const reason = new Error("job cancelled");
    setTimeout(() => controller.abort(reason), 50);
    const promise = guardedFetch(url, { signal: controller.signal }, transport());
    await expect(promise).rejects.toBe(reason);
  });
});

describe("guardedFetch: credentials", () => {
  test.each([
    "http://user:secret@site.test/",
    "http://user@site.test/",
    "http://:secret@site.test/",
  ])("refuses %s", async (url) => {
    expect((await refusal(guardedFetch(url, {}, transport()))).reason).toBe(
      "credentials-in-url",
    );
  });

  test("refuses a redirect to an address with credentials", async () => {
    const url = route("/to-userinfo", (_req, res) =>
      res.writeHead(302, { location: `http://trusted.org@site.test:${port}/` }).end(),
    );
    expect((await refusal(guardedFetch(url, {}, transport()))).reason).toBe(
      "credentials-in-url",
    );
  });
});

// A brotli stream of `size` bytes of "a": about 200 KB on the wire for a gigabyte.
async function brotliOf(size: number): Promise<Uint8Array> {
  const compress = createBrotliCompress({
    params: { [constants.BROTLI_PARAM_QUALITY]: 1 },
  });
  const out: Uint8Array[] = [];
  compress.on("data", (chunk: Uint8Array) => out.push(chunk));
  const block = new Uint8Array(16 * MB).fill(0x61);
  for (let written = 0; written < size; written += block.length) {
    if (!compress.write(block))
      await new Promise((resolve) => compress.once("drain", resolve));
  }
  compress.end();
  await new Promise((resolve) => compress.once("end", resolve));
  return Buffer.concat(out);
}

describe("guardedFetch: compression", () => {
  test("a brotli bomb stops at the cap without inflating in memory", async () => {
    const bomb = await brotliOf(1024 * MB);
    expect(bomb.length).toBeLessThan(MB);
    const url = route("/brotli-bomb", (_req, res) => {
      res.writeHead(200, { "content-encoding": "br" }).end(bomb);
    });
    let peak = process.memoryUsage().rss;
    const before = peak;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 5);
    try {
      const error = await refusal(
        guardedFetch(url, {}, transport({}, { timeoutMs: 10_000 })),
      );
      expect(error.reason).toBe("too-large");
    } finally {
      clearInterval(sampler);
    }
    // The text cap (10 MB) and some buffers, far from the gigabyte it unpacks to.
    expect(peak - before).toBeLessThan(200 * MB);
  });

  test("a flood of compressed data that inflates to nothing is capped on the wire", async () => {
    // deflate (zlib-wrapped): a header, then empty stored blocks (BFINAL 0, LEN 0, NLEN
    // 0xffff) that never end the stream and produce no output.
    const blocks = new Uint8Array(1024 * 1024 * 5);
    for (let at = 0; at < blocks.length; at += 5) blocks.set([0, 0, 0, 0xff, 0xff], at);
    let sent = 0;
    const url = route("/deflate-flood", (_req, res) => {
      res.writeHead(200, { "content-encoding": "deflate" });
      res.write(Uint8Array.from([0x78, 0x01]));
      const pump = () => {
        while (sent < 100 * MB && !res.destroyed) {
          sent += blocks.length;
          if (!res.write(blocks)) {
            res.once("drain", pump);
            return;
          }
        }
        res.end();
      };
      pump();
    });
    const error = await refusal(
      guardedFetch(url, {}, transport({}, { timeoutMs: 10_000 })),
    );
    expect(error.reason).toBe("too-large");
    // Stopped after the cap (20 MB), not after all 100 MB.
    expect(sent).toBeLessThan(60 * MB);
  });

  test("a compressed stream cut short is refused", async () => {
    const gzipped = gzipSync(PAGE.repeat(10));
    const url = route("/half-gzip", (_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip" });
      res.end(gzipped.subarray(0, Math.floor(gzipped.length / 2)));
    });
    expect((await refusal(guardedFetch(url, {}, transport()))).reason).toBe(
      "broken-response",
    );
  });
});

describe("guardedFetch: broken connections", () => {
  test.each([
    ["with Content-Length", { "content-length": "100000" }],
    ["chunked", {}],
  ])("a connection dropped mid-body (%s) is refused", async (_name, headers) => {
    const url = route("/dropped", (_req, res) => {
      res.writeHead(200, headers);
      res.write(PAGE.repeat(2));
      setTimeout(() => res.socket?.destroy(), 20);
    });
    expect((await refusal(guardedFetch(url, {}, transport()))).reason).toBe(
      "broken-response",
    );
  });

  // Raw responses, for what node:http's server won't send: a reset right after a
  // redirect's headers, a malformed chunk. The response's 'error' must not go unhandled.
  const raw = createTcpServer((socket: Socket) => {
    socket.once("data", (data) => {
      const path = data.toString("latin1").split(" ")[1];
      if (path === "/reset-redirect") {
        socket.write(
          "HTTP/1.1 302 Found\r\nLocation: /ok\r\nContent-Length: 50\r\n\r\nab",
        );
        socket.destroy();
      } else if (path === "/bad-chunk") {
        socket.end(
          "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\nnot a chunk",
        );
      } else {
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(PAGE)}\r\nConnection: close\r\n\r\n${PAGE}`,
        );
      }
    });
  });
  let rawPort = 0;
  beforeAll(async () => {
    await new Promise<void>((resolve) => raw.listen(0, "127.0.0.1", resolve));
    rawPort = (raw.address() as AddressInfo).port;
  });
  afterAll(() => raw.close());

  test("a reset right after a redirect's headers doesn't stop the redirect", async () => {
    const result = await guardedFetch(
      `http://site.test:${rawPort}/reset-redirect`,
      {},
      transport(),
    );
    expect(result.finalUrl).toBe(`http://site.test:${rawPort}/ok`);
    expect(result.type).toBe("html");
  });

  test("a malformed chunk is refused", async () => {
    const error = await refusal(
      guardedFetch(`http://site.test:${rawPort}/bad-chunk`, {}, transport()),
    );
    expect(["broken-response", "unreachable"]).toContain(error.reason);
  });
});

describe("guardedFetch: cancellation", () => {
  test("never resolves when the caller has already aborted", async () => {
    let calls = 0;
    const reason = new Error("cancelled before");
    const controller = new AbortController();
    controller.abort(reason);
    const seam = transport(
      {},
      {
        resolve: async () => {
          calls++;
          throw new Error("ENOTFOUND");
        },
      },
    );
    await expect(
      guardedFetch("http://nowhere.test/", { signal: controller.signal }, seam),
    ).rejects.toBe(reason);
    expect(calls).toBe(0);
  });

  test("a resolver that fails after the abort leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", onUnhandled);
    try {
      let failLate: (() => void) | undefined;
      const seam = transport(
        {},
        {
          resolve: () =>
            new Promise((_resolve, reject) => {
              failLate = () => reject(new Error("ENOTFOUND, too late"));
            }),
        },
      );
      const controller = new AbortController();
      const promise = guardedFetch(
        "http://slow.test/",
        { signal: controller.signal },
        seam,
      );
      const reason = new Error("cancelled during DNS");
      controller.abort(reason);
      await expect(promise).rejects.toBe(reason);
      failLate?.();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("pinnedLookup", () => {
  const addresses: ResolvedAddress[] = [
    { address: "93.184.215.14", family: 4 },
    { address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 },
  ];
  type Answer = {
    error: NodeJS.ErrnoException | null;
    address: unknown;
    family?: number;
  };
  function ask(options: unknown): { answer: Promise<Answer>; synchronous: boolean } {
    let returned = false;
    let synchronous = false;
    const answer = new Promise<Answer>((resolve) => {
      const lookup = pinnedLookup(addresses) as (
        hostname: string,
        options: unknown,
        callback: (
          error: NodeJS.ErrnoException | null,
          address: unknown,
          family?: number,
        ) => void,
      ) => void;
      lookup("any.name", options, (error, address, family) => {
        synchronous = !returned;
        resolve({ error, address, family });
      });
    });
    returned = true;
    return {
      answer,
      get synchronous() {
        return synchronous;
      },
    };
  }

  test("calls back asynchronously", async () => {
    const call = ask({ all: true });
    await call.answer;
    expect(call.synchronous).toBe(false);
  });

  test("hands out all checked addresses with `all`", async () => {
    const { address } = await ask({ all: true }).answer;
    expect(address as LookupAddress[]).toEqual(addresses);
  });

  test.each([
    ["no options", undefined, "93.184.215.14", 4],
    ["an empty object", {}, "93.184.215.14", 4],
    ["family 6", { family: 6 }, "2606:2800:21f:cb07:6820:80da:af6b:8b2c", 6],
    ["a numeric family", 6, "2606:2800:21f:cb07:6820:80da:af6b:8b2c", 6],
    ["family IPv4", { family: "IPv4" }, "93.184.215.14", 4],
  ])(
    "without `all`, the first of the family (%s)",
    async (_name, options, address, family) => {
      const answer = await ask(options).answer;
      expect(answer.error).toBeNull();
      expect(answer.address).toBe(address);
      expect(answer.family).toBe(family);
    },
  );

  test("an error for a family it has no address of", async () => {
    const only4: ResolvedAddress[] = [{ address: "93.184.215.14", family: 4 }];
    const error = await new Promise<NodeJS.ErrnoException | null>((resolve) =>
      pinnedLookup(only4)("any.name", { family: 6 }, (failure) => resolve(failure)),
    );
    expect(error?.code).toBe("ENOTFOUND");
  });
});

describe("guardedFetch: https", () => {
  const { key, cert } = selfSignedCertificate("pinned.test");
  const sni: (string | false)[] = [];
  const secure = createHttpsServer({ key, cert }, (req, res) => {
    res
      .writeHead(200, { "content-type": "text/html" })
      .end(`${PAGE}<!-- ${req.headers.host} -->`);
  });
  secure.on("secureConnection", (socket: TLSSocket) => {
    sni.push((socket as TLSSocket & { servername: string | false }).servername);
  });
  let securePort = 0;
  const names = { "pinned.test": ["127.0.0.1"], "other.test": ["127.0.0.1"] };

  // A forward proxy that only counts what reaches it.
  const proxied: string[] = [];
  const proxy = createServer((req, res) => {
    proxied.push(`${req.method} ${req.url}`);
    res.writeHead(200).end(PAGE);
  });
  proxy.on("connect", (req: IncomingMessage, socket: Socket) => {
    proxied.push(`CONNECT ${req.url}`);
    socket.destroy();
  });
  let proxyPort = 0;

  beforeAll(async () => {
    await new Promise<void>((resolve) => secure.listen(0, "127.0.0.1", resolve));
    securePort = (secure.address() as AddressInfo).port;
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    proxyPort = (proxy.address() as AddressInfo).port;
  });
  afterAll(() => {
    secure.closeAllConnections();
    secure.close();
    proxy.closeAllConnections();
    proxy.close();
  });

  test("connects through the pinned lookup, with the name as SNI and Host", async () => {
    sni.length = 0;
    // pinned.test exists nowhere: only the lookup can get the connection here.
    const result = await guardedFetch(
      `https://pinned.test:${securePort}/`,
      {},
      transport(names, { ca: cert }),
    );
    expect(result.status).toBe(200);
    expect(new TextDecoder().decode(result.bytes)).toEndWith(
      `<!-- pinned.test:${securePort} -->`,
    );
    expect(sni).toEqual(["pinned.test"]);
  });

  test("refuses a certificate for another name", async () => {
    const error = await refusal(
      guardedFetch(
        `https://other.test:${securePort}/`,
        {},
        transport(names, { ca: cert }),
      ),
    );
    expect(error.reason).toBe("unreachable");
    expect((error.cause as NodeJS.ErrnoException).code).toBe(
      "ERR_TLS_CERT_ALTNAME_INVALID",
    );
  });

  test("refuses a certificate it doesn't trust", async () => {
    const error = await refusal(
      guardedFetch(`https://pinned.test:${securePort}/`, {}, transport(names)),
    );
    expect(error.reason).toBe("unreachable");
  });

  test("ignores proxy variables", async () => {
    const variables = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
    const saved = new Map(
      [...variables, ...variables.map((name) => name.toLowerCase())].map((name) => [
        name,
        process.env[name],
      ]),
    );
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;
    for (const name of saved.keys()) {
      process.env[name] = name.toUpperCase() === "NO_PROXY" ? "" : proxyUrl;
    }
    try {
      proxied.length = 0;
      // The control: Bun's own fetch reads them at call time, so they are live here.
      await fetch(`http://control.test:${port}/`).then((response) => response.text());
      expect(proxied).toEqual([`GET http://control.test:${port}/`]);

      proxied.length = 0;
      const plain = await guardedFetch(
        route("/no-proxy", (_req, res) => res.writeHead(200).end(PAGE)),
        {},
        transport(),
      );
      const tls = await guardedFetch(
        `https://pinned.test:${securePort}/`,
        {},
        transport(names, { ca: cert }),
      );
      expect(plain.type).toBe("html");
      expect(tls.type).toBe("html");
      expect(proxied).toEqual([]);
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("the E2E site's transport", () => {
  test("connects its one host and port to the local server", async () => {
    routes.set("/e2e-page", (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
    });
    const result = await guardedFetch(
      `http://${E2E_SITE_HOST}:${port}/e2e-page`,
      {},
      testSiteTransport(port),
    );
    expect(result.type).toBe("html");
  });

  test("refuses loopback everywhere else: another port, the address itself, a redirect there", async () => {
    const site = testSiteTransport(port);
    routes.set("/e2e-redirect", (_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${port}/e2e-page` }).end();
    });
    for (const url of [
      `http://${E2E_SITE_HOST}:${port + 1}/e2e-page`,
      `http://127.0.0.1:${port}/e2e-page`,
      `http://localhost:${port}/e2e-page`,
      `http://${E2E_SITE_HOST}:${port}/e2e-redirect`,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one URL after another
      const error = await refusal(guardedFetch(url, {}, site));
      expect(error.reason).toBe("blocked-address");
    }
  });
});

describe("precheckUrl", () => {
  const strict = transport({}, { isAllowed: isPublicAddress });

  test("passes public http(s) URLs, without looking the name up", () => {
    resolved.length = 0;
    expect(precheckUrl("https://example.org/a?b=1", strict).href).toBe(
      "https://example.org/a?b=1",
    );
    expect(precheckUrl("http://8.8.8.8/", strict).hostname).toBe("8.8.8.8");
    expect(resolved).toEqual([]);
  });

  test.each([
    ["ftp://example.org/file", "unsupported-protocol"],
    // Spelled apart: the lint refuses the literal.
    [["javascript", "alert(1)"].join(":"), "unsupported-protocol"],
    ["not a url", "invalid-url"],
    ["https://user:secret@example.org/", "credentials-in-url"],
    ["https://trusted.org@evil.example/", "credentials-in-url"],
    ["http://127.0.0.1/", "blocked-address"],
    ["http://0x7f.1/", "blocked-address"],
    ["http://2130706433/", "blocked-address"],
    ["http://[::1]/", "blocked-address"],
    ["http://[::ffff:10.0.0.1]/", "blocked-address"],
    ["http://169.254.169.254/latest/meta-data/", "blocked-address"],
    ["http://192.168.1.1/", "blocked-address"],
  ] as const)("refuses %s (%s)", (url, reason) => {
    let error: unknown;
    try {
      precheckUrl(url, strict);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(FetchRefused);
    expect((error as FetchRefused).reason).toBe(reason);
  });
});
