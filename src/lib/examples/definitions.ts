// The example notebooks every user sees (the spec's Example notebook): what the seed
// script (scripts/seed-examples.ts) puts in them. Sources and why each one is there:
// docs/research/example-notebooks/. Pure data, no server code: the home page orders the
// examples by this list.

export type ExampleSource =
  // A web page or a PDF, fetched and ingested like any URL a user adds. `title` replaces
  // the page's own once it's read.
  | { type: "url"; url: string; title?: string; note?: string }
  // A PDF from a site that answers plain fetches with a bot check (AWS WAF): the seed
  // downloads it with a browser's headers, or takes `fileName` from its files folder, and
  // uploads it as a file.
  | { type: "pdf"; url: string; fileName: string; title: string; note?: string }
  // A file of this repository (Markdown), added as text. The Docker image carries it
  // (.dockerignore's exceptions), so the seed runs in the worker's container.
  | { type: "repo"; path: string; title: string; note?: string };

export type ExampleNote = { title: string; markdown: string };

export type ExampleNotebook = {
  // For the command line (--only, --reset).
  slug: string;
  // Fixed, so the seed finds its notebook again and links to an example stay valid.
  id: string;
  title: string;
  emoji: string;
  sources: ExampleSource[];
  notes: ExampleNote[];
};

const SPONSORED = "Advertorial: paid content written for the company, not journalism.";

const everlast: ExampleNotebook = {
  slug: "everlast-ai",
  id: "6f1d3b52-8a8e-4c55-9a4e-0e5b1c7e2a01",
  title: "Everlast AI",
  emoji: "🚀",
  sources: [
    { type: "url", url: "https://kiberatung.de/", title: "Everlast AI – KI-Beratung" },
    { type: "url", url: "https://kiberatung.de/leistungen" },
    {
      type: "url",
      url: "https://kiberatung.de/erfahrungen",
      note: "Case studies: results are the customers' own figures, published by the company.",
    },
    { type: "url", url: "https://kiberatung.de/erfahrungen/david-huth" },
    { type: "url", url: "https://kiberatung.de/ki-telefonassistent" },
    { type: "url", url: "https://kiberatung.de/ai-automations-manager" },
    { type: "url", url: "https://kilernen.de/ueber-uns" },
    { type: "url", url: "https://kiberatung.de/zertifizierungen" },
    {
      type: "url",
      url: "https://kiberatung.de/zertifizierungen/iso-9001-zertifikat.pdf",
      title: "ISO 9001:2015 certificate (Bureau Veritas)",
    },
    { type: "url", url: "https://kilernen.de/" },
    {
      type: "url",
      url: "https://kiberatung.de/blog/ki-telefonassistenten-abmahnungen-datenschutz-risiken",
    },
    {
      type: "url",
      url: "https://everlastai.substack.com/p/browser-use-magnus-muller-uber-das",
    },
    {
      type: "url",
      url: "https://www.schwaebische.de/regional/biberach/biberach/wie-ki-und-roboter-bald-unseren-alltag-revolutionieren-koennten-4054693",
      note: "Independent press report (Schwäbische Zeitung).",
    },
    {
      type: "url",
      url: "https://www.forbes.at/artikel/wer-ist-leonard-schmedding-lebenslauf-und-werdegang",
      note: `${SPONSORED} Marked "Advertorial" by Forbes Austria.`,
    },
    {
      type: "url",
      url: "https://www.handelsblatt.com/adv/firmen/everlast-ai-kritik.html",
      note: `${SPONSORED} Marked "Anzeige": by the advertiser, not Handelsblatt's editors.`,
    },
    {
      type: "url",
      url: "https://kurs-erfahrungen.de/software/claude-code-masterclass-everlast/",
      note: "Third-party course review with affiliate links.",
    },
  ],
  notes: [
    {
      title: "About this example",
      markdown: [
        "Everlast AI (Everlast Consulting GmbH, Biberach an der Riß) builds AI phone",
        "agents and automations for German SMEs, trains people in its academy and runs a",
        "large German YouTube channel. Most sources are the company's own pages; one is",
        "an independent newspaper report, two are paid advertorials and one is an",
        "affiliate review (each source's note says which).",
        "",
        "Things to try:",
        "",
        "- Ask where the sources contradict each other (founding place, staff numbers,",
        "  customer counts).",
        "- Ask which claims only the company itself makes.",
        "- Make a mind map of the company's offers, or an audio overview in German.",
      ].join("\n"),
    },
  ],
};

const euAiAct: ExampleNotebook = {
  slug: "eu-ai-act",
  id: "6f1d3b52-8a8e-4c55-9a4e-0e5b1c7e2a02",
  title: "The EU AI Act",
  emoji: "⚖️",
  sources: [
    {
      type: "pdf",
      url: "https://publications.europa.eu/resource/cellar/dc8116a1-3fe6-11ef-865a-01aa75ed71a1.0006.01/DOC_1",
      fileName: "ai-act-2024-1689-en.pdf",
      title: "Regulation (EU) 2024/1689 (Artificial Intelligence Act)",
      note: "The law as published in July 2024, without the 2026 amendments (see the Digital Omnibus).",
    },
    {
      type: "pdf",
      url: "https://publications.europa.eu/resource/cellar/dc8116a1-3fe6-11ef-865a-01aa75ed71a1.0004.01/DOC_1",
      fileName: "ki-verordnung-2024-1689-de.pdf",
      title: "Verordnung (EU) 2024/1689 (KI-Verordnung)",
      note: "German text of the AI Act, without the 2026 amendments.",
    },
    {
      type: "pdf",
      url: "https://publications.europa.eu/resource/cellar/b459c07f-86fb-11f1-bf5e-01aa75ed71a1.0006.01/DOC_1",
      fileName: "digital-omnibus-ai-2026-1744-en.pdf",
      title: "Regulation (EU) 2026/1744 (Digital Omnibus on AI)",
      note: "The amending act of July 2026: new dates and changes to the AI Act.",
    },
    {
      type: "url",
      url: "https://digital-strategy.ec.europa.eu/en/faqs/navigating-ai-act",
      title: "Navigating the AI Act (Commission FAQ)",
    },
    {
      type: "url",
      url: "https://ai-act-service-desk.ec.europa.eu/en/ai-act/timeline/timeline-implementation-eu-ai-act",
      title: "Timeline for the implementation of the EU AI Act",
    },
    {
      type: "url",
      url: "https://ai-act-service-desk.ec.europa.eu/sites/default/files/2026-01/guide-prohibited_en.pdf",
      title: "Commission Guidelines on prohibited AI practices",
      note: "July 2025: predates the Omnibus's new ban of 2 December 2026.",
    },
    {
      type: "url",
      url: "https://ai-act-service-desk.ec.europa.eu/sites/default/files/2026-01/guide-definition_en.pdf",
      title: "Commission Guidelines on the definition of an AI system",
    },
    {
      type: "url",
      url: "https://ec.europa.eu/newsroom/dae/redirection/document/118119",
      title: "Code of Practice for General-Purpose AI Models: Safety and Security",
    },
    {
      type: "pdf",
      url: "https://www.europarl.europa.eu/RegData/etudes/BRIE/2026/782651/EPRS_BRI(2026)782651_EN.pdf",
      fileName: "eprs-digital-omnibus-on-ai.pdf",
      title: "Digital Omnibus on AI (EPRS briefing)",
    },
    {
      type: "url",
      url: "https://artificialintelligenceact.eu/high-level-summary/",
      title: "High-level summary of the AI Act (Future of Life Institute)",
    },
    {
      type: "url",
      url: "https://www.bundesnetzagentur.de/DE/Fachthemen/Digitales/KI/1_Ziel/start_ziel.html",
      title: "KI-Service-Desk: Ziele, Zielgruppe, Zeitplan (Bundesnetzagentur)",
    },
    {
      type: "url",
      url: "https://edri.org/wp-content/uploads/2026/06/AI-Omnibus-analysis.pdf",
      title: "The AI Omnibus: a rollback of AI safeguards (EDRi and others)",
      note: "Civil society's position against the Omnibus.",
    },
    {
      type: "url",
      url: "https://ccianet.org/news/2026/05/ai-omnibus-eu-negotiators-miss-opportunities-as-they-seal-deal/",
      title: "AI Omnibus: EU Negotiators Miss Opportunities (CCIA Europe)",
      note: "The tech industry's position on the Omnibus.",
    },
  ],
  notes: [
    {
      title: "What applies when (as of 1 December 2026)",
      markdown: [
        "Checked against Regulation (EU) 2026/1744 and the AI Act Service Desk's",
        "timeline.",
        "",
        "| Date | What applies |",
        "| --- | --- |",
        "| 1 Aug 2024 | Entry into force |",
        "| 2 Feb 2025 | Definitions, AI literacy (Art. 4), prohibited practices (Art. 5) |",
        "| 2 Aug 2025 | General-purpose AI model obligations, governance, penalties |",
        "| 2 Aug 2026 | General date of application: transparency (Art. 50) |",
        "| 2 Dec 2026 | New Art. 5 ban (non-consensual intimate imagery); marking of synthetic content for systems on the market before 2 Aug 2026 |",
        "| 2 Aug 2027 | GPAI models placed on the market before 2 Aug 2025; national AI sandboxes |",
        "| 2 Dec 2027 | High-risk rules for Annex III systems (was 2 Aug 2026) |",
        "| 2 Aug 2028 | High-risk rules for AI in regulated products, Annex I (was 2 Aug 2027) |",
        "",
        "Things to try: ask what changed with the Omnibus and who argued for and against",
        "it, or make an audio overview in the debate format.",
      ].join("\n"),
    },
  ],
};

const cloning: ExampleNotebook = {
  slug: "cloning-software",
  id: "6f1d3b52-8a8e-4c55-9a4e-0e5b1c7e2a03",
  title: "Cloning software in the age of AI",
  emoji: "🧬",
  sources: [
    {
      type: "repo",
      path: "docs/specs/2026-12-01-laptoplm-design.md",
      title: "LaptopLM: design",
      note: "LaptopLM's own spec: the clean room's specification.",
    },
    {
      type: "repo",
      path: "docs/research/2026-12-01-notebooklm.md",
      title: "NotebookLM: product research",
      note: "The original product, observed from the outside.",
    },
    {
      type: "repo",
      path: "docs/reviews/2026-12-01-spec.md",
      title: "Review: design spec",
      note: "Gemini reviews the spec Claude wrote.",
    },
    {
      type: "repo",
      path: "docs/reviews/2026-12-01-m0-task-0.4.md",
      title: "Review: M0 task 0.4, auth",
      note: "A code review across model families.",
    },
    {
      type: "url",
      url: "https://www.supremecourt.gov/opinions/20pdf/18-956_d18f.pdf",
      title: "Google LLC v. Oracle America, Inc., 593 U.S. 1 (2021)",
    },
    { type: "url", url: "https://en.wikipedia.org/wiki/Sega_v._Accolade" },
    {
      type: "url",
      url: "https://www.legislation.gov.uk/eudr/2009/24/data.xht?view=snippet&wrap=true",
      title: "Directive 2009/24/EC on the legal protection of computer programs",
    },
    { type: "url", url: "https://en.wikipedia.org/wiki/Clean-room_design" },
    { type: "url", url: "https://en.wikipedia.org/wiki/Wine_(software)" },
    { type: "url", url: "https://www.anthropic.com/engineering/building-c-compiler" },
    { type: "url", url: "https://blog.cloudflare.com/vinext/" },
    { type: "url", url: "https://simonwillison.net/2026/Mar/5/chardet/" },
    {
      type: "url",
      url: "https://www.technollama.co.uk/recreating-adobe-ai-and-the-limits-of-software-copyright",
    },
    {
      type: "url",
      url: "https://arxiv.org/pdf/2310.06770",
      title: "SWE-bench: Can Language Models Resolve Real-World GitHub Issues?",
    },
    {
      type: "url",
      url: "https://www.raymondyxu.com/blog/howDoesAIAffectSoftwareCompanyMoats",
      title: "How does AI affect software company moats? (Raymond Xu)",
    },
    {
      type: "url",
      url: "https://blog.google/innovation-and-ai/products/gemini-notebook/notebooklm-gemini-notebook/",
    },
  ],
  notes: [
    {
      title: "Is LaptopLM a clean-room clone?",
      markdown: [
        "LaptopLM is a NotebookLM clone built by coding agents. Its product research was",
        "written from the outside, by watching NotebookLM in a browser: the first team of",
        "a clean room. Claude subagents then built the app from that spec: the second",
        "team. Four of the sources are LaptopLM's own documents.",
        "",
        "Things to try:",
        "",
        "- Ask whether LaptopLM is a clean-room clone, and what the chardet case says",
        "  about both teams being the same kind of model.",
        "- Ask what EU law allows when you study a program to rebuild it.",
        "- Make an audio overview in the debate format, or a timeline from Sega to 2026.",
      ].join("\n"),
    },
  ],
};

export const EXAMPLES: readonly ExampleNotebook[] = [everlast, euAiAct, cloning];
