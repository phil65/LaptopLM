import { beforeAll, expect, test } from "bun:test";

import { POST } from "./route";

beforeAll(() => {
  // requireSameOrigin reads our origin from the auth settings (as session.test.ts does).
  process.env.BETTER_AUTH_SECRET ??= crypto.randomUUID() + crypto.randomUUID();
  process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
  process.env.GITHUB_CLIENT_ID ??= "test-client-id";
  process.env.GITHUB_CLIENT_SECRET ??= "test-client-secret";
});

// The rest (404, 409, the answer) is tested on chatResponse in src/lib/chat/answer.test.ts.
test("a cross-origin POST is refused before the session is even read: 403", async () => {
  const response = await POST(
    new Request("http://localhost:3000/api/notebooks/x/chat", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({
        trigger: "submit-message",
        message: { id: "a", text: "Hi" },
      }),
    }),
    { params: Promise.resolve({ id: crypto.randomUUID() }) },
  );
  expect(response.status).toBe(403);
});
