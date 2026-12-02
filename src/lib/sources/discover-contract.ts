// "Discover sources" (the add-sources dialog's web search), the parts the client, the
// server (./discover.ts) and the mock model (src/lib/ai/mock.ts) share.

// The structured output's name: the mock answers it with its fixed list.
export const DISCOVER_OUTPUT_NAME = "discovered_sources";

// What the user types: a topic or a question, not a document.
export const MAX_DISCOVER_QUERY = 300;

// Results shown at most (NotebookLM's Fast Research shows about as many).
export const MAX_DISCOVERED = 8;

// One proposed source, checked (./discover.ts). Every text in it comes from the web or a
// model: rendered as plain text.
export type DiscoveredSource = {
  url: string;
  title: string;
  // The URL's host without "www.", for the list.
  domain: string;
  reason: string;
};
