# Example notebook: "The EU AI Act"

Sources for the example notebook on the EU AI Act. Collected and checked on
2026-12-01.

**The angle.** The AI Act (Regulation (EU) 2024/1689) is law. Parts of it have applied
since February 2025. In July 2026 the "Digital Omnibus on AI" (Regulation (EU) 2026/1744)
pushed the high-risk rules back: by 16 months for Annex III systems and by 12 months for AI
in regulated products (Annex I). This notebook has the law itself in
English and German, the amending act, the Commission's own guidance (FAQ, timeline,
guidelines, the GPAI Code of Practice), two neutral explainers, a German authority, and
both sides of the Omnibus fight. Civil society calls it "a rollback of AI safeguards
before they even apply"; industry says it "falls short" and should have gone further.
That gives the "debate" audio format its two sides.

**The timeline (as of 2026-12-01, checked against the text of Reg. 2026/1744 Art. 1(39)-(40)
and the Commission's AI Act Service Desk timeline):**

| Date | What applies |
| --- | --- |
| 1 Aug 2024 | Entry into force |
| 2 Feb 2025 | Chapters I-II: definitions, AI literacy (Art. 4), prohibited practices (Art. 5) |
| 2 Aug 2025 | GPAI model obligations (Art. 51-56), governance (AI Office, Board, national authorities), penalties |
| 27 Jul 2026 | Omnibus in force (published OJ L 24.7.2026, entry into force on the 3rd day); Art. 102-110 apply from this date |
| 2 Aug 2026 | General date of application, unchanged: Art. 50 transparency, enforcement of GPAI rules by the AI Office |
| **2 Dec 2026** (tomorrow) | New Art. 5 bans (AI that generates non-consensual intimate imagery / CSAM, "nudifier" ban); Art. 50(2) marking of synthetic content for generative systems already on the market before 2 Aug 2026 |
| 2 Aug 2027 | GPAI models placed on the market before 2 Aug 2025 must comply; at least one national AI regulatory sandbox per Member State (moved from 2 Aug 2026) |
| 2 Dec 2027 | High-risk rules (Chapter III, Sections 1-3) for Annex III systems (was 2 Aug 2026) |
| 2 Aug 2028 | High-risk rules for Annex I systems, i.e. AI in regulated products (was 2 Aug 2027) |
| 2 Aug 2030 | Legacy high-risk systems used by public authorities |

The separate "Digital Omnibus" on data (GDPR, ePrivacy, Data Act; COM(2025) 837) is still
in negotiation and does not change the AI Act.

## Sources

Every URL was fetched on 2026-12-01 with plain HTTP (curl), and its main text came back in the
HTML or the PDF's text layer ("checked"). Word counts are rough (tags stripped, navigation
included).

| # | Title | URL | Type | Language | What's in it | Reuse note | Checked |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Regulation (EU) 2024/1689 (Artificial Intelligence Act), OJ L 12.7.2024 | https://publications.europa.eu/resource/cellar/dc8116a1-3fe6-11ef-865a-01aa75ed71a1.0006.01/DOC_1 | PDF | en | The law as published: 180 recitals, 113 articles, 13 annexes (risk tiers, prohibitions, high-risk requirements, GPAI, governance, penalties) | EU legal text: free reuse (EUR-Lex legal notice; Decision 2011/833/EU) | 144 pages, ~91k words, text layer OK. Original version, without the 2026 amendments |
| 2 | Verordnung (EU) 2024/1689 (KI-Verordnung), ABl. L 12.7.2024 | https://publications.europa.eu/resource/cellar/dc8116a1-3fe6-11ef-865a-01aa75ed71a1.0004.01/DOC_1 | PDF | de | The German text of #1, for the German podcast and German questions | as #1 | 144 pages, text layer OK. HTML alternative: `...0004.03/DOC_1` (XHTML, 1.3 MB) |
| 3 | Regulation (EU) 2026/1744 (Digital Omnibus on AI), OJ L 24.7.2026 | https://publications.europa.eu/resource/cellar/b459c07f-86fb-11f1-bf5e-01aa75ed71a1.0006.01/DOC_1 | PDF | en | The amending act: new dates (Art. 113), new Art. 5 ban, AI literacy reworded, SME/small mid-cap relief, AI Office powers, machinery and aviation changes; the recitals give the reasons (late standards and authorities) | as #1 | 41 pages, ~23k words, text layer OK. German: `...0004.01/DOC_1`, also 41 pages |
| 4 | Navigating the AI Act (Commission FAQ) | https://digital-strategy.ec.europa.eu/en/faqs/navigating-ai-act | Web | en (de: `/de/faqs/navigating-ai-act`) | The Commission's official Q&A: scope, risk tiers, high-risk obligations, FRIA, GPAI and the Code, transparency, governance, penalties, timeline; updated 20 Oct 2026, covers the Omnibus dates | Commission content, reuse under Decision 2011/833/EU (attribute) | ~6,400 words (de ~6,200), server-rendered |
| 5 | Timeline for the implementation of the EU AI Act (AI Act Service Desk) | https://ai-act-service-desk.ec.europa.eu/en/ai-act/timeline/timeline-implementation-eu-ai-act | Web | en | Every milestone 2024-2028, marked where the Omnibus changed it; the base for the timeline report and infographic | as #4 | Short (~440 words), text in the HTML |
| 6 | Commission Guidelines on prohibited AI practices, C(2025) 5052 final | https://ai-act-service-desk.ec.europa.eu/sites/default/files/2026-01/guide-prohibited_en.pdf | PDF | en | Art. 5 explained one ban at a time (manipulation, social scoring, emotion recognition at work, biometric categorisation, real-time RBI), with examples and what's out of scope | as #4 | 134 pages, ~64k words, text layer OK. Predates the Omnibus's new 2 Dec 2026 ban |
| 7 | Commission Guidelines on the definition of an AI system, C(2025) 5053 final | https://ai-act-service-desk.ec.europa.eu/sites/default/files/2026-01/guide-definition_en.pdf | PDF | en | Art. 3(1) split into seven elements; "ability to infer" is the line between AI and ordinary rule-based software | as #4 | 13 pages, ~5.5k words |
| 8 | Code of Practice for General-Purpose AI Models: Safety and Security Chapter (10 Jul 2025) | https://ec.europa.eu/newsroom/dae/redirection/document/118119 | PDF | en | Ten commitments for providers of systemic-risk models (frameworks, risk assessment, incident reporting); the voluntary route to comply with Art. 55 | as #4 (written by independent experts, published by the Commission) | 43 pages, ~15k words. Served with `Content-Type: /` and a `Content-Disposition` filename: sniff the type from the bytes. Other chapters: Transparency `.../118120` (6 p), Copyright `.../118115` (6 p) |
| 9 | Digital Omnibus on AI (EPRS briefing, EU Legislation in Progress, PE 782.651, updated 16 Jun 2026) | https://www.europarl.europa.eu/RegData/etudes/BRIE/2026/782651/EPRS_BRI(2026)782651_EN.pdf | PDF | en | Why the Omnibus came, what the Commission proposed, the Council's and Parliament's positions, the deal; a section on stakeholder views (industry for, BEUC and civil society against) | "Reproduction and translation for non-commercial purposes are authorised, provided the source is acknowledged" | 9 pages, ~4.6k words. The server 403s some User-Agents (see gaps) |
| 10 | High-level summary of the AI Act (Future of Life Institute, artificialintelligenceact.eu) | https://artificialintelligenceact.eu/high-level-summary/ | Web | en | The best-known plain-language summary: risk tiers, who's a provider/deployer, GPAI duties; updated 31 Aug 2026 for the Omnibus | "© Future of Life Institute, 2026", no licence stated: public page, linked only | ~4,000 words, WordPress, server-rendered |
| 11 | KI-Service-Desk: Ziele, Zielgruppe, Zeitplan (Bundesnetzagentur) | https://www.bundesnetzagentur.de/DE/Fachthemen/Digitales/KI/1_Ziel/start_ziel.html | Web | de | The German market surveillance authority's view: what the KI-Verordnung wants, who it covers, the dates after the Omnibus (2.12.2027, 2.8.2028) | No licence stated: public page, linked only | ~1,900 words, server-rendered. Its FAQ (`.../KI/_faq/start_faq.html`) is good too, but still says "ab dem 2. August 2027" in places |
| 12 | The AI Omnibus: a rollback of AI safeguards before they even apply (EDRi, ARTICLE 19, Access Now, AlgorithmWatch, Amnesty and others, June 2026) | https://edri.org/wp-content/uploads/2026/06/AI-Omnibus-analysis.pdf | PDF | en | The civil-society case against the deal: Omnibus as a procedural shortcut, weaker registration and oversight, "a race to the bottom"; urges MEPs to vote no | edri.org content is CC BY-SA 4.0 per its footer (the PDF itself states no licence) | 10 pages, ~4.8k words |
| 13 | AI Omnibus: EU Negotiators Miss Opportunities as They Seal Deal (CCIA Europe, 7 May 2026) | https://ccianet.org/news/2026/05/ai-omnibus-eu-negotiators-miss-opportunities-as-they-seal-deal/ | Web | en | The tech industry's view: the delay is "the bare minimum", no grace period for labelling generative AI output, a gap between simplification rhetoric and result | "© CCIA. All rights reserved": public page, linked only | Short (~850 words), server-rendered |

13 sources: 7 PDFs, 6 web pages; 3 in German or with a German version (#2, #4, #11; #3 also
has one).

## Gaps / ideas

- **EUR-Lex blocks plain fetch.** Every `eur-lex.europa.eu` URL (TXT/HTML, TXT/PDF, ELI)
  answers `202` with an empty body and `x-amzn-waf-action: challenge` (AWS WAF bot check).
  That's why #1-#3 link the Publications Office (Cellar) copies of the same OJ documents.
  The human-readable links for the notebook's source titles: https://eur-lex.europa.eu/eli/reg/2024/1689/oj
  and https://eur-lex.europa.eu/eli/reg/2026/1744/oj. Cellar URLs are opaque; if the source
  card shows the URL, consider setting a nicer title by hand.
- **No consolidated text yet.** I found no consolidated AI Act (with the 2026 amendments) on
  a source that loads without JS. So the notebook has the original (#1) plus the amending
  act (#3). Answers about "what applies when" must combine them. The FAQ (#4) and the
  timeline (#5) already do. Unofficial consolidations exist (e.g. regulation-ai.eu/en/changes/);
  I didn't check them.
- **User-Agent matters at europarl.europa.eu.** With the bare `Mozilla/5.0` UA, #9 answers
  403. With curl's default UA or a full browser UA, it answers 200. Check which UA LaptopLM's fetcher sends.
- **digital-strategy.ec.europa.eu rate-limits.** A library page answered 429 after a few
  requests. The FAQ and policy pages worked. Don't fetch many pages from that host at once.
- **Older guidance.** #6 and #7 date from July 2025. The prohibited-practices guidelines
  don't cover the new Art. 5 ban (in force 2 Dec 2026). The high-risk classification
  guidelines (Art. 6), due February 2026, came up only as a draft
  (`digital-strategy.ec.europa.eu/en/library/draft-commission-guidelines-classification-high-risk-ai-systems`,
  not checked).
- **A law firm**, if you want one more: Gibson Dunn, "EU AI Act Omnibus Agreement — Postponed
  High-Risk Deadlines and Other Key Changes" (27 May 2026, ~2,200 words, loads):
  https://www.gibsondunn.com/eu-ai-act-omnibus-agreement-postponed-high-risk-deadlines-and-other-key-changes/
  It was written after the deal and before the final adoption, but the dates match. The Bird & Bird guide
  (79-page PDF, 26 Feb 2026) is thorough but predates the deal, so its dates are wrong now.
  I left it out.
- **More for the debate:** EDRi's web post on the deal (CC BY-SA, ~1,600 words,
  https://edri.org/our-work/ai-omnibus-deal-eu-lawmakers-should-reject-a-rollback-of-ai-safeguards/),
  and BEUC's position (quoted in #9, not fetched). DIGITALEUROPE's reaction (medtech, a
  "missed opportunity") turned up only in secondary reports.
- **More German:** the BNetzA factsheet "KI-Verordnung auf einen Blick" (2-page PDF,
  `https://www.bundesnetzagentur.de/DE/Fachthemen/Digitales/KI/_functions/factsheet.pdf?__blob=publicationFile&v=1`)
  loads. I didn't check whether it has the post-Omnibus dates. #4 is also available in German.
- **A small inconsistency in secondary sources:** some say the Art. 50(2) grace period is
  "four months", others "three months (from six)". The act itself (#3, Art. 111(4)) just says
  "by 2 December 2026", for systems on the market before 2 Aug 2026. Use that.
- **Good quiz and FAQ material:** #4 and #5. The mind map works best from #1 (structure) plus
  #3 (changes). The infographic: the timeline above.
