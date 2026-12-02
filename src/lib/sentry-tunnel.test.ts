import { afterEach, describe, expect, mock, test } from "bun:test";

import { handleTunnelRequest } from "@sentry/nextjs";

import { MAX_ENVELOPE_BYTES, serveTunnel, type Forward } from "./sentry-tunnel";

const DSN = "http://key@rustrak:8080/3";

function envelope(dsn: string, padding = ""): string {
  return (
    `${JSON.stringify({ dsn, sent_at: "2026-12-02T00:00:00Z" })}\n` +
    `${JSON.stringify({ type: "event" })}\n` +
    `${JSON.stringify({ message: `boom${padding}` })}\n`
  );
}

function post(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request("https://laptoplm.example/api/e", {
    method: "POST",
    headers: { "content-type": "application/x-sentry-envelope", ...headers },
    body,
    duplex: "half",
  } as RequestInit);
}

function recorder() {
  const calls: { request: Request; body: string; allowedDsns: string[] }[] = [];
  const forward: Forward = async (request, allowedDsns) => {
    calls.push({ request, body: await request.text(), allowedDsns });
    return new Response("{}", { status: 200 });
  };
  return { calls, forward };
}

describe("serveTunnel", () => {
  test("forwards the envelope with our DSN as the only one allowed", async () => {
    const { calls, forward } = recorder();
    const response = await serveTunnel(post(envelope(DSN)), { dsn: DSN, forward });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.allowedDsns).toEqual([DSN]);
    expect(calls[0]!.body).toBe(envelope(DSN));
  });

  test("passes on only the content type, the length and the browser's name", async () => {
    const { calls, forward } = recorder();
    await serveTunnel(
      post(envelope(DSN), {
        "user-agent": "Mozilla/5.0 Chrome",
        "x-forwarded-for": "203.0.113.42",
        "cf-connecting-ip": "203.0.113.42",
        cookie: "__Host-session=s",
        referer: "https://laptoplm.example/sign-in?code=SECRET",
        origin: "https://laptoplm.example",
        "sec-ch-ua-platform": "Linux",
      }),
      { dsn: DSN, forward },
    );
    const headers = Object.fromEntries(calls[0]!.request.headers.entries());
    expect(headers).toEqual({
      "content-type": "application/x-sentry-envelope",
      "content-length": String(envelope(DSN).length),
      "user-agent": "Mozilla/5.0 Chrome",
    });
  });

  test("refuses a body over the cap, declared or not, without forwarding", async () => {
    const { calls, forward } = recorder();
    const large = envelope(DSN, "x".repeat(MAX_ENVELOPE_BYTES));
    const declared = await serveTunnel(
      post(large, { "content-length": String(large.length) }),
      { dsn: DSN, forward },
    );
    expect(declared.status).toBe(413);
    // Chunked, without a length.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 20; i++) controller.enqueue(new Uint8Array(64 * 1024));
        controller.close();
      },
    });
    const streamed = await serveTunnel(post(stream), { dsn: DSN, forward });
    expect(streamed.status).toBe(413);
    expect(calls).toEqual([]);
  });

  test("gives up on a body that trickles in", async () => {
    const { calls, forward } = recorder();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"dsn":'));
        // and nothing more
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = await serveTunnel(post(stream), {
      dsn: DSN,
      forward,
      readTimeoutMs: 50,
    });
    expect(response.status).toBe(408);
    expect(cancelled).toBe(true);
    expect(calls).toEqual([]);
  });

  test("refuses an empty body", async () => {
    const { calls, forward } = recorder();
    const response = await serveTunnel(post(""), { dsn: DSN, forward });
    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
  });
});

function sentryForward(): { forward: Forward; sent: string[] } {
  const sent: string[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL) => {
    sent.push(String(input instanceof Request ? input.url : input));
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return {
    sent,
    forward: (request, allowedDsns) => handleTunnelRequest(request, { allowedDsns }),
  };
}

// Sentry's own forwarding behind it, which the route uses: the DSN check.
describe("serveTunnel with Sentry's handleTunnelRequest", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("our DSN goes to its project on our Rustrak", async () => {
    const { forward, sent } = sentryForward();
    const response = await serveTunnel(post(envelope(DSN)), { dsn: DSN, forward });
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toStartWith("http://rustrak:8080/api/3/envelope/?");
    expect(sent[0]).toContain("sentry_key=key");
  });

  test.each([
    "http://key@attacker.example:8080/3",
    "http://key@rustrak:8080/4",
    "http://other@rustrak:8080/3",
    "https://key@rustrak:8080/3",
    "http://key@rustrak:8081/3",
  ])("another DSN is refused and goes nowhere: %s", async (other) => {
    const { forward, sent } = sentryForward();
    const response = await serveTunnel(post(envelope(other)), { dsn: DSN, forward });
    expect(response.status).toBe(403);
    expect(sent).toEqual([]);
  });

  test("an envelope without a DSN or a header line is refused", async () => {
    const { forward, sent } = sentryForward();
    for (const body of ['{"sent_at":"x"}\n{}\n', "not json\n"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const response = await serveTunnel(post(body), { dsn: DSN, forward });
      expect(response.status).toBe(400);
    }
    expect(sent).toEqual([]);
  });
});
