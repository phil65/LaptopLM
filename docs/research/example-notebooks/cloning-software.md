# Example notebook: "Cloning software in the age of AI"

Sources for the example notebook every LaptopLM user sees. Collected and
checked on 2026-12-01.

**The angle.** LaptopLM is a NotebookLM clone, built by coding agents, for a
job application. This notebook asks whether that is fine, and what changed
since Phoenix needed two walled-off teams and months of work to clone a BIOS.
The sources run from the law (Sega, Oracle, the EU Software Directive) through
the clean-room tradition (Phoenix, Wine) to 2026, when one engineer and a
model rebuilt Next.js in a week, a maintainer relicensed chardet with an
"AI clean room", and someone cloned seven Adobe apps.

**The joke.** The notebook contains its own case file. LaptopLM's NotebookLM
research is a spec written from the outside, by watching the product in a
browser without looking at its code. That's the first team of a clean room.
Then Claude subagents (the second team) built the app from the spec. Ask the
notebook whether LaptopLM is a clean-room clone, or have the audio overview
debate it. The catch the sources point out (chardet) is that both teams are
the same model family, and the model has read the internet.

## Sources

Local files are uploaded as Markdown; paths are relative to the repository
root. Every URL was fetched on 2026-12-01 and its main text came back in the
fetched HTML or PDF ("checked").

| # | Title | URL or repo path | Type | Language | What's in it | Reuse note | Checked |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | LaptopLM: design | `docs/specs/2026-12-01-laptoplm-design.md` | Markdown | en | The brief (build a NotebookLM clone), scope, the Decisions table (why Bun, Gemini, agentic retrieval, ...) and "How it's built" (Claude implements, Gemini reviews, the owner decides) | Own work | Read, 454 lines |
| 2 | NotebookLM / Gemini Notebook: product research | `docs/research/2026-12-01-notebooklm.md` | Markdown | en | The original product observed from outside (UI, sources, chat, Studio, limits), "what matters most for a clone", and how it was observed without copying anyone's content: the clean room's spec | Own work; the `img/` screenshots stay out (Google's UI) | Read, 474 lines |
| 3 | Review: design spec | `docs/reviews/2026-12-01-spec.md` | Markdown | en | Gemini reviews the Claude-written spec (SSRF, prompt injection, job queue, ...); each finding fixed, partly kept or rejected by the owner, e.g. "scope creep" | Own work | Read, 118 lines |
| 4 | Review: M0 task 0.4, auth | `docs/reviews/2026-12-01-m0-task-0.4.md` | Markdown | en | A code review across model families; one finding checked and refuted with a concurrency test ("checked, not a bug"), one "fixed differently" because the suggested fix crashed Next | Own work | Read, 91 lines |
| 5 | Google LLC v. Oracle America, Inc., 593 U.S. 1 (2021), slip opinion | https://www.supremecourt.gov/opinions/20pdf/18-956_d18f.pdf | PDF | en | The Supreme Court holds Google's copying of ~11,500 lines of Java SE API declarations a fair use (Breyer); Thomas's dissent with Alito | US government work, public domain | 62 pages, text layer OK |
| 6 | Sega v. Accolade | https://en.wikipedia.org/wiki/Sega_v._Accolade | Web | en | Ninth Circuit 1992: disassembling Genesis games to learn the interface is fair use "as a matter of law"; background, settlement, influence | CC BY-SA 4.0 (attribute, share alike) | ~3,000 words |
| 7 | Directive 2009/24/EC on the legal protection of computer programs | https://www.legislation.gov.uk/eudr/2009/24/data.xht?view=snippet&wrap=true | Web | en | The EU rules: ideas and interfaces not protected (Art. 1(2)), observing and testing a program (Art. 5(3)), decompilation for interoperability (Art. 6) | Open Government Licence v3.0; EUR-Lex content reusable under Decision 2011/833/EU | Whole directive on one page |
| 8 | Clean-room design | https://en.wikipedia.org/wiki/Clean-room_design | Web | en | The two-team method, Phoenix's and Compaq's IBM BIOS, NEC v. Intel, Sony v. Connectix, ReactOS, Coherent | CC BY-SA 4.0 | Full text |
| 9 | Wine (software) | https://en.wikipedia.org/wiki/Wine_(software) | Web | en | 30+ years of reimplementing the Windows API by black-box testing, licence change to LGPL, sponsors (CodeWeavers, Valve), ReactOS's reuse of its code | CC BY-SA 4.0 | Full text; long (~130k chars) |
| 10 | Building a C compiler with a team of parallel Claudes (Nicholas Carlini, 2026-02-05) | https://www.anthropic.com/engineering/building-c-compiler | Web | en | 16 Opus 4.6 agents, ~2,000 sessions, ~$20k: a 100k-line Rust C compiler that builds Linux; GCC as the oracle, harness lessons, limits | © Anthropic; link and quote | Full text |
| 11 | How we rebuilt Next.js with AI in one week (Cloudflare, 2026-02-24) | https://blog.cloudflare.com/vinext/ | Web | en | vinext: one engineer, Claude via OpenCode, ~$1,100, 94% of the Next.js 16 API; Next's own test suite as the specification | © Cloudflare; link and quote | Full text |
| 12 | Can coding agents relicense open source through a "clean room" implementation of code? (Simon Willison, 2026-03-05) | https://simonwillison.net/2026/Mar/5/chardet/ | Web | en | The chardet 7.0 case: LGPL to MIT via Claude Code, Mark Pilgrim's objection, JPlag scores, Fontana's view; updates through 2026-03-27 | No licence stated (©); link and quote | Full text, ~1,300 words |
| 13 | Recreating Adobe: AI and the limits of software copyright (Andres Guadamuz / TechnoLlama, 2026-10-09, updated 2026-11-15) | https://www.technollama.co.uk/recreating-adobe-ai-and-the-limits-of-software-copyright | Web | en | ArtCraft's "clean-room" Adobe clones made with Claude: clean rooms as evidence, functionality vs. GUI, US vs. EU/UK (SAS v WPL), what litigation will test | CC BY-NC-SA 4.0 (non-commercial: fine for a free demo) | Full text |
| 14 | SWE-bench: Can Language Models Resolve Real-World GitHub Issues? (Jimenez et al., ICLR 2024) | https://arxiv.org/pdf/2310.06770 | PDF | en | The benchmark behind "agents can code": 2,294 real GitHub issues from 12 Python repos, judged by the repos' tests | CC BY 4.0 | v3 (2024-11-11) |
| 15 | How does AI affect software company moats? (Raymond Xu, 2026-06) | https://www.raymondyxu.com/blog/howDoesAIAffectSoftwareCompanyMoats | Web | en | Cheap code plus agents as users: network effects, switching costs and distribution weaken, proprietary data strengthens | "© 2026 MIT Licensed" (footer) | Full text, ~2,000 words |
| 16 | NotebookLM is now Gemini Notebook (Google, 2026-07-16) | https://blog.google/innovation-and-ai/products/gemini-notebook/notebooklm-gemini-notebook/ | Web | en | What's being cloned, in Google's words: from Project Tailwind (2023) to 30M users, the rename, a cloud computer per notebook | © Google; link and quote | Full text |

The mix: 4 of LaptopLM's own documents, 3 legal texts, 2 on the
clean-room history, 4 on the AI era (agents cloning, the licence fight, the
copyright view), 1 benchmark, 1 on moats, 1 on NotebookLM. All English;
two PDFs, ten web pages, four Markdown files.

## Doubtful, and what was left out

- **EUR-Lex** (`eur-lex.europa.eu`, the HTML, the PDF and the ELI link) returns
  an empty page to a plain fetch (a JavaScript bot check). legislation.gov.uk's
  copy (#7) is the same codified text (the UK's "EU-derived" archive). If EUR-Lex is
  wanted for the citation, upload its PDF by hand.
- **Raymond Xu (#15)** came back as full text, but the site may render on the
  client. Check that LaptopLM's Readability fetch gets the text, otherwise
  paste it. The header says 2026-06-16, the body 2026-06-26.
- **Wine (#9)** is long; it makes many chunks and may crowd the retrieval
  for broad questions. The "Development" and "Legal" sections are what
  matters; the clean-room page (#8) covers the principle.
- **chardet**: Willison (#12) is a fair summary of both sides. For the debate
  format, both primary voices load and read well:
  Dan Blanchard's "Everything Claude Saw"
  (https://dan-blanchard.github.io/blog/chardet-rewrite-controversy/, ©,
  his admission that subagents read the old code in three sessions) and LWN's
  Jonathan Corbet (https://lwn.net/Articles/1061534/, readable without a
  subscription, ©). Heather Meeker's lawyer's view
  (https://heathermeeker.com/2026/04/09/the-chardet-controversy-open-source-and-the-ai-clean-room/)
  loads too. Any of them can replace #14 or #15 if the notebook should
  argue more and measure less.
- **No court has ruled** on an AI-made clean room yet (as of 2026-12-01).
  The newest pieces on the ArtCraft clones, Techdirt's "The End Of
  Copyright-Locked Software" (2026-11-16) and Fast Company's "We're not ready
  for all this AI slop software" (2026-11-30), return 403 to a fetch, so
  they're out; TechnoLlama (#13) covers the same case.
- **Left out:** Computer Associates v. Altai (Wikipedia explains the
  abstraction-filtration-comparison test well, but it's another court case);
  the LibreOffice fork (a fork, not a clone); Google's Audio Overview help
  page (https://support.google.com/gemininotebook/answer/16212820, lists the
  Deep Dive, Brief, Critique and Debate formats; loads, © Google), which
  would let the notebook explain the debate format it's generating.
- **Licences:** only #5 (public domain), #6, #8, #9 (CC BY-SA), #7 (OGL),
  #14 (CC BY) and #15 (MIT) are open. The rest are quoted with a link,
  which is how LaptopLM uses a source anyway. #13's NC clause fits as long
  as the demo is free.

## Gaps and ideas

- **Licence compliance by agents, measured:** "When Code Works but the
  License Doesn't" (arXiv 2611.23299, 2026-11-04, NeurIPS VeriCode workshop):
  Codex, Cursor and Antigravity reach 92% functional success but only 59%
  licence-compliant success. On topic and fresh, but CC BY-NC-ND and a
  workshop paper. LiCoEval (arXiv 2408.02487, ICSE 2025) is the older one,
  on plain LLMs.
- **Satire:** MALUS, "Clean Room as a Service" (malus.sh, March 2026,
  from a FOSDEM 2026 talk). Good for the debate, but check that the page has
  text before adding it.
- **A German source** would test the audio overview in German. Candidates:
  heise or golem coverage of chardet or vinext (not checked).
- **Counter-voice on moats:** saas.group's "AI Didn't Break SaaS. It Just
  Made Your Moat Visible" (2026-07-22, loads, ©, but marketing in tone).
  Royce Lua's "If Code Is No Longer the Moat, What Is?" (2026-04-10, loads,
  all rights reserved).
- **An image source:** a photo or scan of the Compaq Portable or the Phoenix
  BIOS boot screen (Wikimedia Commons) would show image ingestion with OCR.
- **Prompts for the prepared outputs:** a timeline (1983 Apple v. Franklin
  to the 2026 ArtCraft clones), a debate on "Is LaptopLM a clean-room
  clone?", a FAQ ("Can I clone an API? Decompile for interoperability in the
  EU? Relicense with an AI rewrite?"), a quiz on the cases.
