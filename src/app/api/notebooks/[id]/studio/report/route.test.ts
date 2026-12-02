import { beforeAll, expect, test } from "bun:test";

import { POST } from "./route";

beforeAll(() => {
  // requireSameOrigin reads our origin from the auth settings (as session.test.ts does).
  process.env.BETTER_AUTH_SECRET ??= crypto.randomUUID() + crypto.randomUUID();
  process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
  process.env.GITHUB_CLIENT_ID ??= "test-client-id";
  process.env.GITHUB_CLIENT_SECRET ??= "test-client-secret";
});

// The rest (400, 404, 409, the report) is tested on reportResponse in
// src/lib/studio/reports.test.ts.
test("a cross-origin POST is refused before the session is even read: 403", async () => {
  const response = await POST(
    new Request("http://localhost:3000/api/notebooks/x/studio/report", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ type: "faq" }),
    }),
    { params: Promise.resolve({ id: crypto.randomUUID() }) },
  );
  expect(response.status).toBe(403);
});
