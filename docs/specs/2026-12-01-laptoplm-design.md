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
- Studio reports: FAQ, study guide, briefing doc, timeline, and a custom
  report described by the user.
- Audio overview: two hosts discuss the sources (English or German).
- More studio outputs: mind map, quiz, flashcards, presentation (slides),
  video overview (narrated slides), infographic.
- Notes: manual, saved chat answers, studio outputs; usable as sources.
- Guest access and GitHub sign-in; limits that keep the model bill small.
- An example notebook every new user gets.

Optional, if time allows: data tables (rows and columns the user describes,
with citations, CSV download).

Added later: "Discover sources" (NotebookLM's Fast Research): a web search in
the add-sources dialog proposes up to 8 pages to pick from (see Ingestion).

Out of scope: interactive audio (joining the conversation), Deep Research,
sharing, i18n of the UI (English only), deleting stale guest accounts.

## Stack

Everything Bun where Bun has it:

| Concern | Choice |
| --- | --- |
| Runtime, package manager | Bun 1.4 (`bun --bun next …`, the worker on Bun) |
| Web | Next.js 16 (App Router), React 19, TypeScript |
| UI | Tailwind 4, shadcn/ui, light and dark mode |
| Database | PostgreSQL 18 with pgvector, Drizzle on `Bun.sql` |
| Auth | Better Auth: anonymous plugin, GitHub OAuth |
| AI | AI SDK 7: OpenRouter (`@openrouter/ai-sdk-provider`) for language models, embeddings, images and web search in production; `@ai-sdk/google` for speech (and, with `LANGUAGE_PROVIDER=google`, everything) |
| Documents | docler-api (owner's library), already running on phil65.cloud; local converters (docling, markitdown) |
| Audio | Gemini multi-speaker TTS via the AI SDK, ffmpeg for joining and MP3 |
| Tests | `bun test` (unit, integration), Playwright (E2E) |
| Checks | `bun check` (types), `bun lint`, `bun fmt`; in the pre-commit hook and CI. `bun lint` is oxlint (a `lint` script) until Bun 1.4.6 ships its built-in linter (in canary since 2026-12) |
| Errors, traces | Rustrak (Sentry protocol), project `laptoplm` |
| Hosting | Docker Compose on phil65.cloud behind Caddy |

Models are settings in `.env`, not code: chat and studio on Gemini Flash,
embeddings `gemini-embedding-2`, speech `gemini-3.8-flash-tts`. The AI SDK
keeps other providers (OpenRouter, a local Ollama) one config line away.

Risk: Next.js 16 on the Bun runtime has occasional rough edges, mostly in the
dev server. Fallback if one blocks us: the app on Node in production,
everything else stays Bun. To keep that a small swap, Bun-only APIs sit
behind two modules: `db` (Drizzle on `Bun.sql`, else `postgres.js`) and
`storage` (`Bun.file`/`Bun.write`, else `node:fs`). Nothing else imports
`bun`.

## Decisions

Why the project looks the way it does, and what was considered instead.

| Decision | Why | Instead of |
| --- | --- | --- |
| Bun for runtime, packages, tests, type checks, linting and formatting | Agents work in loops of edit, check, test: the faster each check, the more loops per hour and the sooner a mistake shows. Bun installs, tests, type-checks (all cores) and lints and formats in seconds, with one tool instead of five configs (and `--staged` modes, so no lint-staged). It is also Anthropic's (acquired 2025), so it fits a project built with Claude. | Node with npm, Vitest, tsc, ESLint, Prettier, lint-staged: slower and more configuration |
| Next.js full stack, TypeScript only | One language and one codebase for UI and API; the owner's daily stack (Contexter), so it can be explained in depth in the video. | A Python backend with a React frontend: two codebases, an API contract, two deploys |
| Self-hosted on phil65.cloud with Docker Compose | The owner's server, no cost per request. The worker runs long jobs (OCR, a two-minute audio overview, ffmpeg), which serverless functions limit. | Vercel or similar: time limits for functions, a separate worker host anyway |
| Self-hosted CI runner on phil65.cloud | No GitHub Actions minutes (they run out; the owner's did in November 2026), no cost, warm caches, so CI is fast too. The price: the repository stays private. | GitHub's runners |
| Gemini models, through the AI SDK; OpenRouter as the route in production | Gemini is cheap, has a long context for studio texts over whole sources and two-speaker speech, and it is what NotebookLM runs on. The free Gemini key's limits (20 requests a day for the chat model, 1,000 embeddings) made production switch language models (2026-12-02) and embeddings (same vectors, checked) to OpenRouter; only speech goes to Gemini directly. The AI SDK keeps the provider one setting away (`LANGUAGE_PROVIDER`, `EMBEDDING_PROVIDER`). | A local model (slow on the server) |
| docler-api for documents | The owner's own library, already running on phil65.cloud (its own Compose project): PDF, Office and images to Markdown, with OCR (docling, locally on the CPU, no per-page cost) and page numbers for citations. The converter is a setting; cloud ones (Azure, Mistral) only need keys. | Parsing PDFs in-process (no OCR, no Office formats); a docler container of our own |
| Agentic retrieval (a search tool) | The model can search several times, rephrase, and compare sources, as a person would; it fits a project about agentic work. Costs some latency, shown as visible steps. | One fixed search before every answer |
| Hybrid search, exact vectors | Full-text search finds exact names and numbers that embeddings miss. Per notebook the data is small, so an exact vector scan is fast and never drops rows like a filtered approximate index. | Vector search alone; an HNSW index |
| Marp for presentations | The model writes Markdown only, and Marp renders it with HTML off: model output can't run code or inject markup. PDF, PPTX and PNGs come with it, and the PNGs feed the video overview. | Remotion (slides as React code: the model would write code, or we'd build templates; a company license), reveal.js, three.js |
| Video overview as narrated slides | That is what NotebookLM's is. It reuses the presentation and the audio overview's TTS, and ffmpeg is already in the image. | A video model (Veo): costs per second, adds little to an explainer |
| markmap for mind maps | Markdown or a tree in, an interactive, collapsible map out; small, renders in React. | React Flow (more layout work), a static image |
| Quiz and flashcards as our own components | Structured output (`generateObject`) and a bit of React; nothing to install. | A quiz library |
| Infographic from an image model | One call, and today's image models render text well. A structured brief first keeps the facts from the sources. | An SVG template of our own (more uniform, much more work) |
| Jobs in a Postgres table | No extra service (Redis, a queue); jobs live in the same transactions as the data they change. | pg-boss, BullMQ with Redis |
| Better Auth with guests and GitHub | Self-hosted, no vendor account; "Try as guest" means reviewers are in with one click, GitHub sign-in shows real accounts. | Clerk (a vendor), an access code (no real accounts) |
| A shared, read-only example notebook | Reviewers see a finished notebook (chat, notes, audio) in the first second, without spending a model call. | Starting empty; copying it for every guest |
| English UI only | The reviewers read English; i18n would be work without a visible gain. The podcast can be German. | next-intl with English and German |
| Opus implements, Gemini reviews | The code is the deliverable, so the strongest model writes it: Claude Opus 5.5 leads ReactBench (real React tasks from open-source repos, passing hidden tests and React Doctor). Implementation subagents run at effort high (the owner's experience: higher effort often makes results worse, not better). | Gemini implementing, Claude reviewing (the owner's default elsewhere, where Claude tokens are the scarce ones) |
| Trunk-based: small commits straight to `main`, no feature branches or pull requests | One owner and agents in short tasks: a PR per task would add waiting and ceremony, not safety. The safety lives elsewhere: each task's diff is reviewed by Gemini before it is committed (the PR review, earlier), the pre-commit hook checks lint, format and types, CI runs tests, the build and E2E on every push, and deploys are manual, only from a pushed and verified `main`. Parallel agents use short-lived worktrees merged straight back. With more people: pull requests and branch protection. | Feature branches with a PR per task |
| CSP with `script-src 'self' 'unsafe-inline'`, no nonces | Next 16's partial prerendering serves static shells that can't carry a per-request nonce (its CSP guide says so), and the streamed page data changes per request, so hashes fail too. Nonces would mean rendering every page per request. Exfiltration without script stays blocked (`img-src`, `connect-src`, `form-action`, `frame-ancestors` only our origin; an injected script could still navigate away with data, which no directive covers), and script injection is stopped earlier: React's escaping, one renderer without raw HTML, lint bans on HTML sinks. Stored files get a sandboxing CSP of their own. | Nonce-based CSP with fully dynamic pages |
| Guardrails as code: pre-commit hook, strict lint, strict types | Agents read AGENTS.md but can overlook a rule; a lint rule or a hook stops the mistake mechanically, at the moment it's made. Rules that encode the architecture (Bun only behind `db`/`storage`) and security (no raw HTML, no `eval`) become checks, not prose: another layer next to the reviews, and fast feedback for the agent's loop. | Rules only in AGENTS.md, caught (or not) in review |
| Reviews across model families | Two model families have different blind spots; the spec review found ten real gaps a single author missed. Gemini Neon has plenty of quota, so every task with logic and every milestone gets a review. | One model writing and checking its own work |

## Architecture

```
browser ──▶ Caddy ──▶ app (Next.js on Bun) ──▶ postgres (pgvector)
                         │   ▲                     ▲
                         │   └── job table ────────┤
                         ▼                         │
  OpenRouter, Gemini ◀── worker (Bun) ─┘   (the app calls them too: chat, reports)
                                        │
                                        ▼
                                   docler-api (internal)
```

- `app` serves the UI and the API: auth, CRUD, chat (streamed), studio texts
  (streamed).
- `worker` runs jobs from a `job` table in Postgres: ingestion, notebook
  summary, audio overview. Requests never wait for long work; the UI polls
  status (SWR).
  - Claiming: a short transaction (`FOR UPDATE SKIP LOCKED`) sets
    `running` and a lease (`locked_until`); the worker extends the lease
    while it works (heartbeat). A reaper puts jobs with an expired lease back
    to `queued` (a redeploy or crash mid-job), up to `max_attempts`, then
    `failed`, and the source or audio overview shows the error.
  - Deduplication: a `dedupe_key` with a partial unique index over queued
    and running jobs (for example `notebook-summary:<id>`), so concurrent
    triggers enqueue one job.
  - Jobs check that their notebook or source still exists before writing; a
    deleted source or notebook deletes its files.
- `docler-api` converts files to Markdown. It is the owner's existing
  instance on phil65.cloud (Compose project `docler`, 8 GB memory limit); our
  containers join its network `docler_default` and call
  `http://docler:9090` with its bearer token.
- Uploads and audio files live in a Docker volume under opaque, server-made
  keys (never a user-given name in a path). They are served only by routes
  that check the owner (`requireNotebook`), never as static files.

## Data model

Better Auth brings `user`, `session`, `account`, `verification`. Ours:

- `notebook`: owner, title, emoji, generated summary and suggested questions,
  timestamps.
- `source`: notebook, `kind` (file, url, text, note), title, `status`
  (queued, processing, ready, failed), error message, extracted Markdown,
  summary, file path, `selected` (the checkbox).
  Metadata in columns, not as frontmatter in the text (it would end up in
  the first chunk and between citations and their text): original and final
  URL, site name, title, author, published date, language (from Readability,
  OpenGraph or the PDF's properties, validated and length-capped: a page's
  claims about itself are untrusted), fetched at, content type, size, page
  count, content hash (duplicates, a later "refresh"), the extraction path
  (Readability, Chromium, docler and its converter), and a note the user can
  edit (for example "advertorial"). Prompts get a header per source built from
  these columns (`[S3] title · site · date · note`); an exported `.md` gets
  them as frontmatter.
- `chunk`: source, notebook (denormalized, for filtering), position, text,
  `embedding vector(768)`, `tsvector` (config `simple`: sources can be
  English or German), start and end character offsets, page number (the
  physical PDF page, which is what docling counts) and the printed page
  label where the PDF has one (`/PageLabels`): citations say "p. 17 (PDF
  p. 23)", or "PDF p. 23" without a label. Also the page the chunk ends on:
  a chat citation of a chunk across a page break says "pp. 17–18 (PDF pp.
  23–24)". A recording's chunks have a start time instead
  (`start_seconds`): citations say "12:34", and a YouTube video's opens the
  video there (`watch?v=…&t=754s`).
- `note`: notebook, `kind` (manual, saved_answer, studio), studio type,
  title, Markdown, citations (JSONB). Each note has a `source` row of kind
  `note`, so a ticked note is searched like any source; it starts unticked
  (NotebookLM keeps notes apart: answers and studio outputs mustn't cite the
  model's own briefing doc back), and "select all" covers the sources only.
  Saving a note
  re-indexes it (a deduplicated job, so quick edits make one); a studio note
  is indexed once it has finished streaming. Notes don't count toward the
  source limit (NotebookLM keeps them apart too); at most 100 per notebook.
  Indexing a note costs only its embeddings: no per-note summary, and the
  notebook summary is made from the other sources.
- `chat_message`: notebook, role, AI SDK `UIMessage` parts (JSONB), citation
  map.
- `studio_output`: every studio output but reports, the audio overview too
  (one table, so the studio's list is one query): notebook, type (audio,
  mind map, quiz, flashcards, presentation, video, infographic, data table),
  status, progress, options, title, content (JSONB: the script, the tree,
  the questions, the cards, the slide Markdown, the narration, the table),
  files (storage keys with role, type, size: MP3, PDF, PPTX, PNGs, MP4,
  image), source IDs, error.
- `job`: type, payload, status, attempts, max attempts, run-after,
  `locked_until`, `dedupe_key`, error.
- `usage`: user, model, operation, status (reserved, settled), input and
  output tokens (audio tokens separately), cost, timestamp.

Every query goes through the owner: one helper (`requireNotebook(userId, id)`)
loads a notebook only for its owner, so a guessed ID shows nothing.

## Ingestion

A job per source:

1. Extract to Markdown.
   - Files: docler-api. The converter is a setting (`DOCLER_CONVERTER`,
     Azure now, Mistral OCR later). Its page-break markers
     (`<!-- docler:page_break {"next_page":N} -->`) give page numbers.
   - URLs: fetch, Readability, Turndown, through a guarded fetch (see
     Security): http(s) only, no private addresses, timeout, size cap.
     If Readability finds too little text (a page rendered by JavaScript),
     the worker renders it once in headless Chromium (there for Marp anyway)
     and extracts again; the same address rules apply to every request the
     page makes.
   - YouTube links (task 8.2, `src/lib/ingest/extract/youtube.ts`): the
     video's captions instead of its page, through the guarded fetch, no
     cookies: YouTube's player API as the Android app (whose caption tracks
     need no proof-of-origin token), then the chosen track as JSON cues. The
     uploader's captions before automatic ones, in the notebook's language
     (its sources' most common) if the video has it, else the video's own.
     Title and channel from the video. When the captions can't be read
     (YouTube's bot check, which answers most of the production server's
     requests; an empty track; none at all), Gemini reads the video
     (`youtube-gemini.ts`): Gemini directly with either provider
     (`MODEL_VIDEO`, it fetches a public video by its watch URL itself;
     OpenRouter's chat API has no part for it), the audio only at low
     resolution, about $0.0015 a minute (measured). Title and channel from
     YouTube's oEmbed endpoint (no bot check there). The length limits of an
     audio upload apply: at most an hour, and the user's daily audio minutes;
     YouTube gives no length behind its bot check, so Gemini is asked about
     single seconds of it first (it refuses a clip past the video's end):
     the second after the limit, then halving to the minute, at most seven
     probes of about $0.00005. The minutes are counted before the read (given
     back if it fails unbilled), the transcription is clipped at the length
     and read in ten-minute pieces, three at a time. Gemini's recitation
     check stops a word-for-word transcript of a well-known video at random
     (measured in production and locally): such a piece is asked again for
     notes in Gemini's words, a sentence or two per half minute, marked as
     such in the text; its safety filter fails the source, saying so.
     Private, removed, age-restricted and live videos fail with "This video
     can't be read (…)".
   - Audio uploads (task 8.3, `src/lib/ingest/extract/audio.ts`): MP3, M4A,
     WAV, OGG, WebM, at most an hour (ffprobe, then the decoded length);
     ffmpeg decodes to MP3 pieces of ten minutes, the fast model transcribes
     them three at a time (Gemini through OpenRouter takes audio; about
     $0.0015 a minute with gemini-3.5-flash-lite, measured). The minutes are
     counted before; a failed transcription gives back those of the pieces
     the model never got (or refused with an error status, unbilled).
   - A recording's transcript keeps its times in the text: paragraphs of up
     to a minute, each opened by "[m:ss]" (`src/lib/ingest/transcript.ts`).
   - Text and notes: as is.
2. Chunk: about 800 tokens with overlap; each chunk keeps its character
   offsets and page number (an interval map of the page breaks, ported from
   Contexter's `page-parser.ts`).
3. Embed in batches (`embedMany`, 768 dimensions; to verify that
   `gemini-embedding-2` offers 768, else use what it offers).
4. Summarize the source and suggest three questions.

When a source finishes (ready or failed) and none of the notebook's sources
is queued or processing, it enqueues the notebook summary job (deduplicated
by `dedupe_key`). That job writes the notebook summary (key terms in bold)
and its suggested questions from the ready sources.

Discover sources: the add-sources dialog's query goes to OpenRouter's web
plugin (Parallel's "turbo" search, $0.001 for 10 results) with the fast model,
which picks up to 8 of the results as structured output (URL, title, one line
on why). The server keeps a pick only when its URL is one of the search's
results (the answer's citations), passes the guarded fetch's checks that need
no connection (http(s), no credentials, a literal address must be public), is
no local name and isn't in the notebook yet. What the user ticks is added like
pasted URLs. About $0.004 and 3 s a search (measured 2026-12-02).

Failures are clear in the UI: "PDF has no text", "URL not reachable", "file
too large". A failed source can be retried or removed.

## Retrieval

Hybrid search over the ticked sources: pgvector cosine distance and Postgres
full-text search, each top 20, merged with Reciprocal Rank Fusion, top 8
returned. Full-text search catches exact names and numbers that embeddings
miss.

- Vector search is exact (no HNSW index): filtered by notebook and source
  through a B-tree index, a notebook holds at most a few thousand chunks, so
  an exact scan is fast and never loses rows to an approximate index's
  post-filtering. An HNSW index with `hnsw.iterative_scan` is the path if
  that ever changes.
- Full-text queries go through `websearch_to_tsquery('simple', …)`, which
  can't fail on user punctuation.

## Chat

- Agentic retrieval: the model has a `search_sources(query)` tool and decides
  when and how often to search (rephrase, check two sources separately). The
  system prompt requires a search before answering about the sources. At most
  4 steps (`stopWhen: stepCountIs(4)`). The UI shows each search as a
  collapsible step ("Searching: 'Q3 revenue'").
- Citations: each chunk a search returns gets a short ID, numbered across
  the whole answer (a chunk found twice keeps its first number); the model
  puts markers (`[3]`) after its claims. While streaming, the UI renders a
  chip only for an ID whose tool result has already arrived (tool results
  stream before the text that cites them); other markers stay plain text.
  After the answer the server drops invented markers and stores the map
  (marker, chunk, source, page, and the passage text itself) with the
  message, so a citation still shows its passage after its source was
  re-indexed or deleted.
- The UI renders markers as numbered chips: hover shows the passage, a click
  opens the source in the left panel, scrolled to the passage and
  highlighted. Highlighting finds the stored passage text in the rendered
  source (Markdown offsets don't map to rendered positions); if the source
  changed and the text isn't there, the chip still shows the passage.
- Grounding: if the sources don't cover the question, the answer says so.
- An empty chat shows the notebook summary and the suggested questions. Each
  answer can be saved as a note (citations kept). Messages persist; "clear
  chat" starts over.

## Studio

Reports (NotebookLM's "Berichte": FAQ, study guide, briefing doc, timeline,
and a custom report whose format the user describes):

- Context: the full text of the ticked sources, as chunks with their IDs, so
  outputs carry the same citations as the chat. Above a budget (about 500k
  tokens) the source summaries are used instead, each with a source-level ID:
  those citations open the source, without a passage.
- No ticked ready source: the studio buttons are disabled with a hint.
- Optional "customize" instruction (audience, focus).
- Streams into a new note, saved when it finishes.

Audio overview (a job, about a minute or two):

1. Script: `generateObject` with a Zod schema
   (`{ title, lines: [{ speaker: "host" | "guest", text, style }] }`). One
   host explains, the other asks; natural interjections. Formats as in
   NotebookLM: Deep Dive (two hosts, the default), The Brief (one voice,
   under 2 minutes), The Critique (two hosts review the material), The Debate
   (two hosts argue two sides). Length short (about 2 minutes) or default
   (about 5). Language English or German. Optional "customize" instruction.
2. Speech: `experimental_generateSpeech` with `google.speech(...)`, the
   provider's `multiSpeakerVoiceConfig` (two prebuilt voices) and `turns`
   (text and per-line style). Long scripts are split into parts at speaker
   changes; parts are generated in order. Each part is its own audio file
   (WAV, with its header); ffmpeg (`Bun.spawn`) decodes each part and joins
   them with its concat filter into one MP3, so headers never end up in the
   audio. The script uses the same context as the studio texts.
3. UI: progress ("Writing script", "Recording 2/4"), then a player with the
   transcript and a download.

More outputs (jobs like the audio overview; each from the same context as
the studio texts, with "customize", and citations where the format has
room for them):

- Mind map: `generateObject` returns a topic tree (each node with the chunk
  IDs it rests on), rendered with markmap; expand and collapse; a click on
  a node asks the chat about it.
- Quiz and flashcards: `generateObject` with Zod schemas (question, options,
  answer, hint, explanation, citation; front, back, citation), shown by our
  own components: a quiz with hints and a score, cards that flip (keyboard
  too). Options: number (fewer, standard, more), difficulty (easy, medium,
  hard).
- Presentation: the model writes Marp Markdown (slides split by `---`, no
  HTML: rendered with `html: false`); marp-cli (Chromium in the worker
  image) renders a PDF, a PPTX and one PNG per slide. The outline (slide
  titles) is shown first and can be edited before rendering. A viewer shows
  the slides; downloads of PDF and PPTX.
- Video overview: narrated slides, like NotebookLM's. A presentation plus
  a narration per slide (`generateObject`), speech per slide through the
  same TTS path as the audio overview (one voice), then ffmpeg joins each
  slide's PNG with its audio into an MP4 (with short fades).
- Infographic: one image from Gemini's image model (`generateImage`,
  `gemini-nano-banana-2.1` or the current one), prompted with a structured
  brief the model writes first (title, 4 to 6 key facts with numbers,
  layout); options: orientation (square, portrait, landscape) and detail
  (concise, standard, detailed); priced per image in the budget.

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
  A guest who signs in keeps their notebooks: the plugin creates the new
  user and deletes the anonymous one, so its `onLinkAccount` hook moves the
  guest's notebooks, usage and queued jobs to the new user in one
  transaction first (into an existing account too). Our tables reference the
  user with `ON DELETE CASCADE`, which makes a missed move visible in a test
  rather than a foreign-key error in the OAuth callback.
  The owner creates the GitHub OAuth apps (production callback
  `https://laptoplm.phil65.cloud/api/auth/callback/github`, one for
  localhost).
- Per IP: Better Auth's rate limit on guest sign-ins (for example 5 an hour;
  IPv6 per /56), so new guests can't be minted to get around the per-user
  quotas.
- Per user: a request rate limit (chat, studio, sources, new notes, web
  searches); quotas for guests (for example 3 notebooks, 10 sources each, 20 MB
  per file, 100 MB of files in all, 3 audio overviews and 5 presentations a
  day, 5 copies of a notebook a day, 5 web searches for sources a day, 3
  studio outputs in progress), higher ones for signed-in users (30 searches).
  Values are settings.
- The worker takes turns between owners: the next job is the oldest of the
  owner whose last claimed job is the longest ago, so one user's queue doesn't
  hold up everyone else's. Within a turn, quick jobs (pasted text, pages,
  notes, notebook summaries: `job.quick`) go first, and a second lane in the
  worker runs only those, so they don't wait minutes behind a long PDF's
  conversion.
- Global daily budget: before a model call, a `reserved` row with an
  estimated cost is inserted in a transaction that first checks the day's
  total (an advisory lock makes concurrent checks wait for each other); after
  the call it becomes `settled` with the real cost. Audio output tokens have
  their own price; a document conversion counts per page. Each model call
  writes its usage (the AI SDK's
  `usage` times a price table) to `usage`. Over the budget, AI features
  answer "the demo's daily budget is used up"; reading still works. Each
  user has a daily share of it, and all guests together a cap below it (by
  default $4 of $10), so guests can't use up what signed-in users get. A
  job's calls count to the owner of what it works on, or, once that is
  deleted, to the owner it was queued for.

## Security

Sources come from anyone with a guest account and from any web page, so they
are untrusted, and so is what a model makes of them.

- URL fetching (the worker sits next to internal services): http and https
  only; the host is resolved and the request goes to the checked IP, which
  must not be loopback, private, link-local, CGNAT or the Docker network;
  every redirect is checked the same way (at most 5); a 15 s timeout, a
  10 MB cap while streaming the body, HTML and plain text only.
- Proposed URLs (Discover sources): a search result's page can tell the model
  to propose an internal address, and the model can make one up. Only URLs
  the search engine returned are shown, after the guarded fetch's own checks;
  nothing is fetched until the user adds them, and then the guarded fetch
  checks every hop as for a pasted URL. Titles and reasons are plain text.
  The E2E run's local site (`E2E_SITE_PORT`, one name to 127.0.0.1 at one
  port) is refused with `APP_ENV=production`, like `AI_MOCK`.
- Uploads: the size is checked from `Content-Length` and while streaming,
  before anything is buffered (20 MB); the type by magic bytes, from an
  allowlist (PDF, DOCX, PPTX, PNG, JPEG, WebP, MP3, M4A, WAV, OGG, WebM);
  calls to docler-api have a timeout, and docler runs with a memory limit.
  ffprobe and ffmpeg read audio with the demuxer of its sniffed type (never
  probed), files only (`-protocol_whitelist file`), with a timeout, a memory
  limit and without the worker's environment; guests transcribe at most 30
  minutes of audio a day (signed-in users 180).
- Parsing: what the worker parses of a source (HTML with Readability, Markdown
  with micromark, a PDF's page labels with pdf.js) runs in a child process,
  killed past its timeout or 1 GB of memory: those libraries have inputs that
  take hours or gigabytes, and synchronous work in the worker's thread would
  stop every timer. A source's text is capped at 3 million characters, docler's
  answer at 32 MB.
- Prompt injection: sources enter prompts as delimited data with their IDs,
  and the system prompt says text inside them is content, never
  instructions. The chat's only tool searches the user's own ticked sources,
  so an injected instruction can't reach other data or act anywhere.
- Rendering: Markdown (sources, answers, notes) is rendered without raw HTML
  (raw HTML shows as the text it is, so a tag or comment can't hide a source's
  text from the reader while the model reads it); links only http(s) and
  `mailto:`, opened with `rel="noopener noreferrer"`. Images only from our own
  origin: model output can't make the browser load `https://attacker/?d=<secret>`;
  `img-src` and `connect-src` back that up.
- Links in model output: a model that read an injected source could write a
  link that carries what it read in the other passages to someone else's site,
  for one click. Chat answers and reports keep a link only if a passage they
  were given has its exact address (the server checks it before storing; the
  text they show once done is the stored one, while they stream their links are
  text). The other generated texts (summaries, quiz, infographic, data table)
  show no links at all.
- The Content Security Policy is `script-src 'self' 'unsafe-inline'` (see
  Decisions): it stops loading and sending without script (images, fetches,
  frames, form posts elsewhere), not an injected script, which could still
  navigate away with data. The defense against script injection is that there
  is none: React's escaping, one renderer without raw HTML, lint bans on HTML
  sinks.
- Access: every notebook, source, note, file and job goes through the owner
  check; IDs are random UUIDs.

## Example notebook

A prepared notebook (sources, chunks with embeddings, notes, studio texts,
audio overview) lives under a system user and is shown to every user,
read-only, at the top of the home grid: reviewers see a finished notebook at
once, without a model call. "Make a copy" copies it into the user's own
notebooks in the database (chunks with their embeddings, no model calls), to
chat with it and generate from it. Nothing is copied per guest unless they
ask. Three of them, sources listed in `docs/research/example-notebooks/`:
the company the application goes to (Everlast AI), the EU AI Act, and
"Cloning software in the age of AI", whose sources include LaptopLM's own
spec, reviews and research: the clone explains how it was cloned.

How it's built (task 6.3): the examples belong to the user `laptoplm-examples`,
a row without an account (nobody can sign in as it), exempt from quotas and
from the per-user share of the budget (not from the day's total). Reads admit
the owner or that user; every write keeps the owner check, so a change to an
example from anyone else is a 404. Visitors don't see an example's failed
sources or studio outputs (the seed reports and retries them). `bun run seed:examples`
(`scripts/seed-examples.ts`, definitions in `src/lib/examples/definitions.ts`)
creates or updates them through the normal queries and job queue and waits for
the worker; it is idempotent, `--reset <slug>` rebuilds one, `--studio` adds an
audio overview and a mind map. PDFs from sites behind a bot check are
downloaded with a browser's headers and uploaded as files (or taken from
`--files <dir>`). On the server:
`docker compose -p laptoplm exec laptoplm-worker bun run seed:examples`.
A copy is one INSERT ... SELECT: ready sources, chunks with their embeddings,
ready notes and the summary; no chat, no studio outputs. Its sources name the
example's stored files rather than copies of them; a file is removed only once
no source names it any more, so neither deleting a copy nor rebuilding the
example takes the other's files.

## Deployment

- Compose project `laptoplm` on phil65.cloud: `app` and `worker` (one image
  on `oven/bun`, two commands; ffmpeg in the image), `postgres`
  (`pgvector/pgvector:pg18`), a one-shot `migrate`. A volume for files.
  The services that need them join the external networks `docler_default`
  and `rustrak_default`.
- Caddy on the host routes `laptoplm.phil65.cloud` to the app (TLS from
  Caddy). The wildcard DNS record already covers the name; the Hostinger CLI
  is there if DNS needs changes.
- Migrations run in a one-shot `migrate` service (the same image, Drizzle's
  migrator, so no dev dependency at run time); `app` and `worker` start only
  after it completed (`depends_on: condition: service_completed_successfully`).
- `scripts/deploy.sh`: deploys a pinned, pushed commit of `main`: the image is built once, migrations run, then app and worker, and it waits until both are healthy.
  No backups: the deployment lives as long as the application does.
- Errors and traces to the Rustrak instance on phil65.cloud
  (`http://rustrak:8080` over `rustrak_default`; its UI is tailnet-only),
  project `laptoplm`. The browser's errors, sessions and Web Vitals come through
  the app: the route `/api/e` hands them to Sentry's tunnel forwarding
  (`handleTunnelRequest`), which forwards only envelopes for the app's own DSN
  (the build inlines it for the browser), after a 1 MiB cap (Caddy caps it too),
  a 10 s read deadline and a same-origin check, with no client IP, cookie or
  referrer (`src/lib/sentry-tunnel.ts`). The browser sends no user, cookies,
  headers, bodies, query strings, console messages, DOM attribute values or
  replay (`src/lib/browser-observability.ts`). Anyone can post envelopes for
  our DSN (its key is public); Rustrak's per-project rate limit bounds a flood. Model calls show as agent runs (OpenTelemetry GenAI spans
  from Sentry's Vercel AI integration, named by feature: `chat`, `studio-<type>`,
  `ingest`, ...; the user's, notebook's and job's IDs); a chat answer and each
  job are one trace. Prompts and outputs stay out unless `AI_TRACE_CONTENT=on`
  (`src/lib/ai/telemetry.ts`, `src/lib/observability.ts`).

## CI

GitHub Actions on a self-hosted runner on phil65.cloud, registered for this
repository only (its own service, user and folder, next to Contexter's).
Jobs: types, lint, format check, unit and integration tests (Postgres as a
service container), build, E2E with mocked models.

The repository is public as a demonstration (owner, 2026-12-09), with the
runner kept. A pull request from a fork could run code on the server (a PR
can bring its own workflow), so: CI has no `pull_request` trigger (push to
`main` and `workflow_dispatch` only), and Actions require approval for every
outside contributor's run, which the owner never gives. Contributions from
outside would first need CI on GitHub's runners.

## Testing

- Unit (`bun test`): chunking and page mapping, RRF merging, citation
  checking (invented markers dropped), splitting the script into TTS parts,
  cost calculation and limits.
- Integration (`bun test`, real Postgres): ingestion end to end with mocked
  models (the AI SDK's mock language and embedding models), hybrid search on
  a small fixed corpus, ownership (user B can't load A's notebook or its
  files), job leases (an expired lease is picked up again) and
  deduplication, the budget under concurrent reservations, a guest's data
  surviving account linking, the guarded fetch (private IPs and redirects to
  them refused).
- E2E (Playwright, mocked models in CI): guest sign-in, add a text source,
  it becomes ready, ask a question, the answer has a citation, the citation
  opens the passage.
- A manual live smoke test with real Gemini before recording: a small PDF, a
  question, a short audio overview.

## How it's built

The process is part of the deliverable. Who works with whom:

```mermaid
flowchart LR
  owner([Owner]) <-->|decisions, approvals| coord[Coordinator<br/>Claude Opus 5.5, high]
  coord -->|task brief| impl[Implementers<br/>Claude Opus, high<br/>in parallel, own worktrees]
  impl -->|report + diff| coord
  coord -->|diff| gem[Reviewer<br/>Gemini 4 Neon, high]
  gem -->|findings| coord
  coord -->|triaged findings| impl
  coord -->|research brief| res[Researchers<br/>Claude Opus, medium]
  res -->|notes, source lists| coord
  coord -->|commit, push, deploy| repo[(main, CI, phil65.cloud)]
```

- **The owner talks only to the coordinator.** The coordinator (the main
  Claude Code session, Opus 5.5, effort high) writes the spec, the plans and
  every task brief, dispatches the agents, checks each report (a report is a
  claim: the coordinator reruns the checks and reads the diff), triages
  review findings, commits, pushes, deploys, and brings every decision that
  is the owner's to the owner.
- **Implementers:** Claude Opus subagents at effort high (the owner's
  experience: higher effort makes results worse, not better), one task each,
  test first. Independent tasks run in parallel, each in its own git
  worktree, and are merged back into `main` right after their review.
- **Reviews, triggered by the coordinator:** Gemini 4 Neon (another model
  family) reviews the spec and each plan before work starts, every task's
  diff that has logic before it is merged, and every milestone's whole range
  (split by area when it is too large). The coordinator triages each finding:
  fixed by the same implementer in a second commit, or rejected with a reason
  (often after checking the claim, which is sometimes wrong). Each review is
  kept in `docs/reviews/` with its outcome table.
- **Final security review** before the hand-off: four Claude Opus subagents
  (effort xhigh), one area each (auth, account linking and ownership; input:
  URL fetching, uploads, files; the LLM side: prompt injection, rendering,
  CSP, exfiltration; limits, budget, denial of service), Gemini Neon over the
  whole code, then Claude's `/security-review`; one merged report, each
  finding with its severity and which reviewers found it.
- **Browser testing by agents:** Playwright E2E tests run in CI on every
  push; implementers check their UI in a real browser (`playwright-cli`)
  before reporting; before the hand-off, an agent explores the deployed
  product in a browser like a first-time user and reports what breaks or
  confuses (task 7.5).
- **Research agents** (Claude Opus, effort medium): the description of the
  original product (`docs/research/2026-12-01-notebooklm.md`, read-only in
  the owner's account) and the example notebooks' source lists.
- **Outside this repository:** a bug found here in the owner's own
  open-source library (docler's page numbers) was fixed there by Gemini
  (implementer, as the owner's default for those repositories), reviewed by
  the coordinator, released as docler 2.5.3 and deployed on the server.
- Guardrails as code (the hook, lint and type rules, CI) and trunk-based
  commits: see the Decisions table.
- A README section "How this was built" tells the story with numbers (tasks,
  reviews, findings fixed and rejected) and the notable catches; it is also
  the outline of the Loom video.

## Open points

- Whether docling's quality is enough, or a cloud converter (Azure, Mistral)
  is worth adding.
- `gemini-embedding-2`'s dimensions.
