import type { ExampleNotebook } from "../src/lib/examples/definitions";

// The example notebook of the E2E run: scripts/e2e.ts seeds it (through the seed's own
// code, ingested by the run's worker with the mock models) before the tests start, and
// examples.e2e.ts opens it. A repository file as its source: no network.
export const E2E_EXAMPLE: ExampleNotebook = {
  slug: "e2e",
  id: "6f1d3b52-8a8e-4c55-9a4e-0e5b1c7e2aee",
  title: "Clean rooms (example)",
  emoji: "🧪",
  sources: [
    {
      type: "repo",
      path: "test/fixtures/examples/clean-rooms.md",
      title: "Clean-room design",
      note: "Encyclopedia-style summary",
    },
  ],
  notes: [{ title: "Questions to try", markdown: "Ask who cloned the IBM PC BIOS." }],
};
