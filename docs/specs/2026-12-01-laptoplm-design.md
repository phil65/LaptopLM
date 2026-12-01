# LaptopLM: design

LaptopLM is a NotebookLM-style research notebook: add sources, chat with them
with citations, and generate notes and an audio overview from them. It is a
prototype for a job application. The brief: build a NotebookLM clone, scope
and structure are free, AI tools are encouraged; deliver the GitHub repo, a
live deployment and a Loom video of at most 10 minutes (the approach, what was
built, a live test).

The prototype has two goals: work well in the reviewers' first minutes, and
show the agentic way it was built (spec, plan, small reviewed tasks).

## Scope

In v1:

- Notebooks with sources: PDF, DOCX, PPTX, images, URLs, pasted text.
- Chat grounded in the ticked sources, with citations down to the passage.
- Studio texts: summary, FAQ, study guide, briefing doc.
- Audio overview: two hosts discuss the sources (English or German).
- Notes: manual, saved chat answers, studio outputs; usable as sources.
- Guest access and GitHub sign-in; limits that keep the model bill small.
- An example notebook every new user gets.

Out of scope: mind map, video overview, flashcards, quiz, interactive audio,
web search for new sources (a possible agentic bonus later), sharing, i18n of
the UI (English only), deleting stale guest accounts.

## Stack

Everything Bun where Bun has it:

| Concern | Choice |
| --- | --- |
| Runtime, package manager | Bun 1.4 (`bun --bun next …`, the worker on Bun) |
| Web | Next.js 16 (App Router), React 19, TypeScript |
| UI | Tailwind 4, shadcn/ui, light and dark mode |
| Database | PostgreSQL 18 with pgvector, Drizzle on `Bun.sql` |
| Auth | Better Auth: anonymous plugin, GitHub OAuth |
| AI | AI SDK with `@ai-sdk/google` (Gemini) |
| Documents | docler-api (owner's library), converter Azure Document Intelligence |
| Audio | Gemini multi-speaker TTS via the AI SDK, ffmpeg for joining and MP3 |
| Tests | `bun test` (unit, integration), Playwright (E2E) |
| Checks | `bun check` (types), `bun fmt`, oxlint (via `bunx`) |
| Errors, traces | Rustrak (Sentry protocol), project `laptoplm` |
| Hosting | Docker Compose on phil65.cloud behind Caddy |

Models are settings in `.env`, not code: chat and studio on Gemini Flash,
embeddings `gemini-embedding-2`, speech `gemini-3.8-flash-tts`. The AI SDK
keeps other providers (OpenRouter, a local Ollama) one config line away.

Risk: Next.js 16 on the Bun runtime has occasional rough edges, mostly in the
dev server. Fallback if one blocks us: the app on Node in production,
everything else stays Bun.

## Architecture

```
browser ──▶ Caddy ──▶ app (Next.js on Bun) ──▶ postgres (pgvector)
                         │   ▲                     ▲
                         │   └── job table ────────┤
                         ▼                         │
                      Gemini API ◀── worker (Bun) ─┘
                                        │
                                        ▼
                                   docler-api (internal)
```

- `app` serves the UI and the API: auth, CRUD, chat (streamed), studio texts
  (streamed).
- `worker` runs jobs from a `job` table in Postgres (claimed with
  `FOR UPDATE SKIP LOCKED`, with retries): ingestion, notebook summary, audio
  overview. Requests never wait for long work; the UI polls status (SWR).
- `docler-api` converts files to Markdown. It is internal only and needs a
  bearer token, as in Contexter.
- Uploads and audio files live in a Docker volume (`Bun.file`, `Bun.write`).

## Data model

Better Auth brings `user`, `session`, `account`, `verification`. Ours:

- `notebook`: owner, title, emoji, generated summary and suggested questions,
  timestamps.
- `source`: notebook, `kind` (file, url, text, note), title, `status`
  (queued, processing, ready, failed), error message, extracted Markdown,
  summary, file path, `selected` (the checkbox).
- `chunk`: source, position, text, `embedding vector(768)`, `tsvector`, start
  and end character offsets, page number.
- `note`: notebook, `kind` (manual, saved_answer, studio), studio type,
  title, Markdown, citations (JSONB). Each note has a `source` row of kind
  `note`, so a ticked note is searched like any source.
- `chat_message`: notebook, role, AI SDK `UIMessage` parts (JSONB), citation
  map.
- `audio_overview`: notebook, status, progress, language, length, script
  (JSONB), audio path, duration.
- `job`: type, payload, status, attempts, run-after, error.
- `usage`: user, model, operation, input and output tokens, cost, timestamp.

Every query goes through the owner: one helper (`requireNotebook(userId, id)`)
loads a notebook only for its owner, so a guessed ID shows nothing.

## Ingestion

A job per source:

1. Extract to Markdown.
   - Files: docler-api. The converter is a setting (`DOCLER_CONVERTER`,
     Azure now, Mistral OCR later). Its page-break markers
     (`<!-- docler:page_break {"next_page":N} -->`) give page numbers.
   - URLs: fetch, Readability, Turndown.
   - Text and notes: as is.
2. Chunk: about 800 tokens with overlap; each chunk keeps its character
   offsets and page number (an interval map of the page breaks, ported from
   Contexter's `page-parser.ts`).
3. Embed in batches (`embedMany`, 768 dimensions; to verify that
   `gemini-embedding-2` offers 768, else use what it offers).
4. Summarize the source and suggest three questions.

When the last pending source of a notebook is ready, a job writes the
notebook summary (key terms in bold) and its suggested questions.

Failures are clear in the UI: "PDF has no text", "URL not reachable", "file
too large". A failed source can be retried or removed.

## Retrieval

Hybrid search over the ticked sources: pgvector cosine distance and Postgres
full-text search, each top 20, merged with Reciprocal Rank Fusion, top 8
returned. Full-text search catches exact names and numbers that embeddings
miss.

## Chat

- Agentic retrieval: the model has a `search_sources(query)` tool and decides
  when and how often to search (rephrase, check two sources separately). The
  system prompt requires a search before answering about the sources. At most
  4 steps (`stopWhen: stepCountIs(4)`). The UI shows each search as a
  collapsible step ("Searching: 'Q3 revenue'").
- Citations: each chunk a search returns gets a short ID; the model puts
  markers (`[3]`) after its claims. After the answer the server checks the
  markers against the chunks retrieved in this answer, drops invented ones and
  stores the map (marker, chunk, source, page, offsets) with the message.
- The UI renders markers as numbered chips: hover shows the passage, a click
  opens the source in the left panel, scrolled to the passage and
  highlighted.
- Grounding: if the sources don't cover the question, the answer says so.
- An empty chat shows the notebook summary and the suggested questions. Each
  answer can be saved as a note (citations kept). Messages persist; "clear
  chat" starts over.

## Studio

Texts (summary, FAQ, study guide, briefing doc):

- Context: the full text of the ticked sources, as chunks with their IDs, so
  outputs carry the same citations as the chat. Above a budget (about 500k
  tokens) the source summaries are used instead.
- Optional "customize" instruction (audience, focus).
- Streams into a new note, saved when it finishes.

Audio overview (a job, about a minute or two):

1. Script: `generateObject` with a Zod schema
   (`{ title, lines: [{ speaker: "host" | "guest", text, style }] }`). One
   host explains, the other asks; natural interjections. Length short (about
   2 minutes) or default (about 5). Language English or German. Optional
   "customize" instruction.
2. Speech: `experimental_generateSpeech` with `google.speech(...)`, the
   provider's `multiSpeakerVoiceConfig` (two prebuilt voices) and `turns`
   (text and per-line style). Long scripts are split into parts at speaker
   changes; parts are generated in order, the PCM joined and encoded to MP3
   with ffmpeg (`Bun.spawn`).
3. UI: progress ("Writing script", "Recording 2/4"), then a player with the
   transcript and a download.

## UI

Modelled on today's NotebookLM ("Gemini Notebook"), three columns:

- Left, sources and notes: "Add source" (upload, URL, paste text) and "New
  note"; one list of sources and notes, each with a checkbox and status;
  "select all". An entry opens in the panel: a source shows its summary and
  full text (a cited passage highlighted), a note opens in a Markdown editor
  with preview.
- Middle, chat: the notebook header (emoji, title, number of sources, date),
  the notebook summary with suggested-question cards, the chat, the input
  with a source counter.
- Right, studio: a grid of the five outputs, each with "customize"; below,
  the generated outputs (type, number of sources, age; a play button for
  audio).

Columns can be collapsed; on mobile they are tabs. Home is a grid of notebooks
(emoji, title, date, number of sources) and "New notebook". Sign-in offers
"Try as guest" and GitHub.

## Auth and limits

- Better Auth with the anonymous plugin ("Try as guest") and GitHub OAuth.
  A guest who signs in keeps their notebooks (the plugin links the accounts).
  The owner creates the GitHub OAuth apps (production callback
  `https://laptoplm.phil65.cloud/api/auth/callback/github`, one for
  localhost).
- Per user: a request rate limit; quotas for guests (for example 3
  notebooks, 10 sources each, 20 MB per file, 3 audio overviews a day),
  higher ones for signed-in users. Values are settings.
- Global daily budget: each model call writes its usage (the AI SDK's
  `usage` times a price table) to `usage`. Over the budget, AI features
  answer "the demo's daily budget is used up"; reading still works.

## Example notebook

A prepared notebook (sources, chunks with embeddings, notes, studio texts,
audio overview) lives under a system user. A new user's first sign-in copies
it in the database: no model calls, and reviewers see a finished notebook at
once. The topic is open (something related to the company would fit).

## Deployment

- Compose project `laptoplm` on phil65.cloud: `app` and `worker` (one image
  on `oven/bun`, two commands; ffmpeg in the image), `postgres`
  (`pgvector/pgvector:pg18`), `docler-api`. A volume for files.
- Caddy on the host routes `laptoplm.phil65.cloud` to the app (TLS from
  Caddy). The wildcard DNS record already covers the name; the Hostinger CLI
  is there if DNS needs changes.
- Migrations run before the app serves (`drizzle-kit migrate`).
- `scripts/deploy.sh`: pull on the server, `docker compose up -d --build`.
  A nightly `pg_dump`.
- Errors and traces to the Rustrak instance on phil65.cloud (to check that it
  runs), project `laptoplm`.

## CI

GitHub Actions on a self-hosted runner on phil65.cloud, registered for this
repository only (its own service, user and folder, next to Contexter's).
Jobs: types, lint, format check, unit and integration tests (Postgres as a
service container), build, E2E with mocked models.

A self-hosted runner must never serve a public repository (a pull request
from a fork could run code on the server). So the reviewers are invited as
collaborators, and the repository stays private. If it goes public, the
workflows move to GitHub's runners first.

## Testing

- Unit (`bun test`): chunking and page mapping, RRF merging, citation
  checking (invented markers dropped), splitting the script into TTS parts,
  cost calculation and limits.
- Integration (`bun test`, real Postgres): ingestion end to end with mocked
  models (the AI SDK's mock language and embedding models), hybrid search on
  a small fixed corpus, ownership (user B can't load A's notebook), job
  retries.
- E2E (Playwright, mocked models in CI): guest sign-in, add a text source,
  it becomes ready, ask a question, the answer has a citation, the citation
  opens the passage.
- A manual live smoke test with real Gemini before recording: a small PDF, a
  question, a short audio overview.

## How it's built

The process is part of the deliverable:

- `AGENTS.md` (stack, commands, conventions), this spec and the
  implementation plan in `docs/`.
- Work in small tasks with acceptance criteria. Gemini (`agy`, via the
  gemini-worker skill) implements, Claude reviews the diff and runs the
  checks; the owner decides.
- Small Conventional Commits, so the history tells the story.
- A README section "How this was built": tools, workflow (spec, plan, tasks,
  review), what the agents did, what the owner decided, what went wrong and
  how it was caught. It is also the outline of the Loom video.

## Open points

- The document converter: Azure's free tier for now, Mistral OCR later.
- The example notebook's topic.
- `gemini-embedding-2`'s dimensions.
- Whether Rustrak runs on phil65.cloud.
