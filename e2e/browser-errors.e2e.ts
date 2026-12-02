import type { ReceivedEnvelope } from "../test/sentry-sink";
import { TUNNEL_PATH } from "../src/lib/browser-observability";
import { e2eSentryDsn } from "../test/sentry-sink";
import { expect, test, whenHydrated } from "./fixtures";

// The browser's errors and sessions reach Rustrak through our own server: the run's app
// reports to an envelope sink (test/sentry-sink.ts, SENTRY_DSN), and its build inlines
// the same DSN for the browser (playwright.config.ts).
const sinkUrl = `http://127.0.0.1:${process.env.E2E_SENTRY_PORT}`;
const dsn = e2eSentryDsn(process.env.E2E_SENTRY_PORT ?? "");

async function received(): Promise<ReceivedEnvelope[]> {
  const response = await fetch(`${sinkUrl}/envelopes`);
  return (await response.json()) as ReceivedEnvelope[];
}

function lines(envelope: ReceivedEnvelope): Record<string, unknown>[] {
  return envelope.body
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("a browser error goes through the tunnel, and nothing to another origin", async ({
  page,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  const elsewhere: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol !== "data:" && url.protocol !== "blob:" && url.origin !== origin) {
      elsewhere.push(request.url());
    }
  });

  await page.goto("/sign-in?code=QUERYSECRET");
  await whenHydrated(page.getByRole("button", { name: "Try as guest" }));

  const marker = `e2e browser error ${crypto.randomUUID()}`;
  const tunnelled = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === TUNNEL_PATH &&
      response.request().method() === "POST" &&
      (response.request().postData() ?? "").includes(marker),
  );
  // An uncaught error in a task of its own, as a broken handler would throw.
  await page.evaluate((message) => {
    setTimeout(() => {
      throw new Error(message);
    });
  }, marker);
  const response = await tunnelled;
  expect(response.status()).toBe(200);
  expect(response.url()).toBe(`${origin}${TUNNEL_PATH}`);

  // Forwarded to the sink, for the project and key of the DSN.
  let envelope: ReceivedEnvelope | undefined;
  await expect
    .poll(async () => {
      envelope = (await received()).find((item) => item.body.includes(marker));
      return envelope !== undefined;
    })
    .toBe(true);
  expect(envelope!.url).toMatch(/^\/api\/3\/envelope\/\?/);
  expect(envelope!.url).toContain("sentry_key=e2e");
  // Nothing of the browser's session: the tunnel forwards no cookie.
  expect(envelope!.headers.cookie).toBeUndefined();
  expect(envelope!.body).not.toContain("QUERYSECRET");

  const [header, , event] = lines(envelope!);
  expect(header!.dsn).toBe(dsn);
  expect(event).toMatchObject({
    environment: "production",
    release: "e2ec0de",
    platform: "javascript",
    exception: { values: [{ type: "Error", value: marker }] },
  });
  expect(event!.user).toBeUndefined();
  expect((event!.request as { url?: string }).url).toBe(`${origin}/sign-in`);

  // The page's session came the same way (Rustrak's sessions and visitors).
  const sessions = (await received()).filter(
    (item) =>
      /Chrome/.test(item.headers["user-agent"] ?? "") &&
      lines(item).some((line) => line.type === "session"),
  );
  expect(sessions.length).toBeGreaterThan(0);

  expect(elsewhere).toEqual([]);
});

function relayEnvelope(target: string): string {
  return (
    `${JSON.stringify({ dsn: target, sent_at: new Date().toISOString() })}\n` +
    `${JSON.stringify({ type: "event" })}\n` +
    `${JSON.stringify({ message: "relay attempt" })}\n`
  );
}

test("the tunnel forwards only envelopes for our own DSN", async ({ request }) => {
  // Another host, and another project on our Rustrak: refused, nothing forwarded.
  for (const target of [
    "http://key@attacker.example:8080/3",
    dsn.replace(/\/3$/, "/4"),
    dsn.replace("e2e@", "other@"),
  ]) {
    const response = await request.post(TUNNEL_PATH, {
      headers: { "content-type": "application/x-sentry-envelope" },
      data: relayEnvelope(target),
    });
    expect(response.status(), target).toBe(403);
  }
  // Not an envelope at all.
  const garbage = await request.post(TUNNEL_PATH, {
    headers: { "content-type": "application/x-sentry-envelope" },
    data: "not json\n",
  });
  expect(garbage.status()).toBe(400);
  expect(
    (await received()).filter((item) => item.body.includes("relay attempt")),
  ).toEqual([]);

  // Ours goes through.
  const ours = await request.post(TUNNEL_PATH, {
    headers: { "content-type": "application/x-sentry-envelope" },
    data: relayEnvelope(dsn),
  });
  expect(ours.status()).toBe(200);
  await expect
    .poll(async () =>
      (await received()).some((item) => item.body.includes("relay attempt")),
    )
    .toBe(true);
});
