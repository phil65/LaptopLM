import { beforeAll, expect, test } from "bun:test";

import { POST as create } from "../../notebooks/[id]/studio/outputs/route";
import { POST as retry } from "./retry/route";
import { DELETE, PATCH } from "./route";

beforeAll(() => {
  // requireSameOrigin reads our origin from the auth settings (as session.test.ts does).
  process.env.BETTER_AUTH_SECRET ??= crypto.randomUUID() + crypto.randomUUID();
  process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
  process.env.GITHUB_CLIENT_ID ??= "test-client-id";
  process.env.GITHUB_CLIENT_SECRET ??= "test-client-secret";
});

function foreign(method: string): Request {
  return new Request("http://localhost:3000/api/x", {
    method,
    headers: { origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ type: "quiz", options: {}, title: "x" }),
  });
}

// The rest is tested on the handlers in src/lib/studio-outputs/http.test.ts.
test.each([
  ["create", create, "POST"],
  ["rename", PATCH, "PATCH"],
  ["delete", DELETE, "DELETE"],
  ["retry", retry, "POST"],
] as const)(
  "%s: a cross-origin request is refused before the session is read: 403",
  async (_name, handler, method) => {
    const response = await handler(foreign(method), {
      params: Promise.resolve({ id: crypto.randomUUID() }),
    });
    expect(response.status).toBe(403);
  },
);
