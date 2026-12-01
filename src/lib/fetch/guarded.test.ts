import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { isPublicAddress } from "./address";
import type { FetchFailure, ResolvedAddress, Transport } from "./guarded";
import { FetchRefused, MAX_TEXT_BYTES, USER_AGENT, guardedFetch } from "./guarded";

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
