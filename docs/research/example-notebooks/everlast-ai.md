# Example notebook: Everlast AI

Research for a read-only demo notebook in LaptopLM. Collected and checked 2026-12-01.

## Which company

"evetlast AI" is **Everlast AI**, the brand of **Everlast Consulting GmbH** (until 2025
Everlast Media GmbH), Rißstr. 17, 88400 Biberach an der Riß, second office in Neu-Ulm,
Amtsgericht Ulm HRB 748517. Main website: **https://kiberatung.de** (everlastconsulting.de
redirects there; `everlast.ai` is a parked domain for sale, not theirs). Learning platform:
https://kilernen.de. No other German AI company of that name turned up (the other hits are the
US boxing brand and UK Everlast Gyms), so there's no real ambiguity.

What it does: AI consulting and implementation for the German Mittelstand (AI phone/voice
agents as the speciality, process automation, custom AI software, knowledge bases, AI
security, agentic-coding consulting), an AZAV-accredited training arm (13-week "AI Automations
Manager", online masterclasses on kilernen.de), its own software products (RelationFlow,
Voicely), and a large German-language YouTube channel / podcast / newsletter run by co-founder
Leonard Schmedding. Founded 2021 (co-founders Leonard Schmedding, Marvin Schienbein; Stevo
Topic is named in older sources); managing director (CEO) today is Viktor Schöck. Self-reported
figures (Sept 2026): 3,500+ clients, 6,500+ projects, 40+ staff, 418,000+ YouTube subscribers.

Why these sources: the company's own pages give the overview, services, numbers and case
studies; the "Über uns" page and Forbes give a year-by-year timeline (infographic, mind map);
blog/newsletter interviews show the approach and stance on compliance; the Schwäbische Zeitung
article is the one independent news report found; two sponsored pieces and an affiliate course
review add the "criticism and trust" angle. All are plain HTML with real text (checked with
curl: word counts in the HTML after stripping scripts; the site is Next.js but server-rendered).

## Sources

| # | Title | URL | Type | Lang | What's in it | Usage note | Checked |
|---|---|---|---|---|---|---|---|
| 1 | Everlast AI – KI-Beratung (homepage) | https://kiberatung.de/ | web | de | Overview of offers, headline figures (3,500+ clients, 6,500+ projects, 74,000+ workdays saved, 418k YouTube), testimonials, ISO 9001 | company's own page | 200, ~4,700 words |
| 2 | Leistungen | https://kiberatung.de/leistungen | web | de | All services with typical lead times (phone agent 2–4 weeks, automation ~2 weeks, custom software 3–6 months), 4-step process, data protection/hosting, integrations | company's own page | 200, ~4,100 words |
| 3 | Erfahrungen (case studies overview) | https://kiberatung.de/erfahrungen | web | de | ~15 customer stories across industries with stated results (fitness, solar, physio, Kita, real estate, hotel...) | company's own page; results are customers' self-reported figures | 200, ~6,600 words |
| 4 | Case study: David Huth, Butzemillen (Kita operator, Luxembourg) | https://kiberatung.de/erfahrungen/david-huth | web | de | Voice agent "Juliette" at reception: ≥40 % of calls handled, one reception position saved | company's own page (customer testimonial) | 200, ~1,500 words |
| 5 | KI-Telefonassistent | https://kiberatung.de/ki-telefonassistent | web | de | Flagship product: how the phone agent works, integrations, EU hosting, ROI example (600 calls/month: €2,100 vs €540), use cases marked "not validated" | company's own page | 200, ~3,500 words |
| 6 | AI Automations Manager | https://kiberatung.de/ai-automations-manager | web | de | 13-week live training: curriculum in 4 stages, tools (Claude Code, n8n, Make, Supabase), project-based certificate, 550+ graduates | company's own page | 200, ~6,700 words |
| 7 | Über uns (kilernen.de) | https://kilernen.de/ueber-uns | web | de | Company history and timeline, three divisions (consulting, academy, software), team, values, certifications, awards | company's own page | 200, ~1,200 words |
| 8 | Zertifizierungen | https://kiberatung.de/zertifizierungen | web | de | ISO 9001, AZAV, awards (kununu 2023–26, FOCUS Top Arbeitgeber 2025/26, FOCUS Wachstumschampion 2027), memberships (GDD, BvD, Erfolgsfaktor Familie) | company's own page | 200, ~440 words (short but has text) |
| 9 | ISO 9001:2015 certificate (Bureau Veritas) | https://kiberatung.de/zertifizierungen/iso-9001-zertifikat.pdf | PDF (text layer) | de | Certificate for Everlast Consulting GmbH, first certified 30 Sep 2026, valid to 29 Sep 2029 | company's own document | 200, application/pdf, text extracts |
| 10 | kilernen.de (KI Academy) | https://kilernen.de/ | web | de | Course catalogue (KI-Manager, Claude Code / Agentic Coding / Agentic Marketing masterclasses), 18,000+ participants, Trustpilot 4.9 | company's own page | 200, ~3,200 words |
| 11 | KI-Telefonassistenten: Abmahnungen & Datenschutz-Risiken (interview with lawyer Dr. Lutz Keppeler), 18 Mar 2025 | https://kiberatung.de/blog/ki-telefonassistenten-abmahnungen-datenschutz-risiken | web | de | GDPR, US data transfers, EU AI Act transparency duties for voice agents, professional secrecy; shows the compliance stance | company blog (text version of a video interview) | 200, ~4,100 words |
| 12 | Browser Use: Magnus Müller über das Ende der APIs, 26 Nov 2026 | https://everlastai.substack.com/p/browser-use-magnus-muller-uber-das | web (Substack) | de | Interview write-up from Schmedding's weekly newsletter: browser agents, legacy ERP/CRM in the Mittelstand, recommendations, FAQ | company's own newsletter (free, no paywall) | 200, ~1,500 words |
| 13 | "Wie KI und Roboter bald unseren Alltag revolutionieren könnten" (Schwäbische Zeitung, Gerd Mägerle, 17 Nov 2025) | https://www.schwaebische.de/regional/biberach/biberach/wie-ki-und-roboter-bald-unseren-alltag-revolutionieren-koennten-4054693 | web | de | Independent regional report: CEO Viktor Schöck, ~30 staff + freelancers, voice agents as speciality, advice to fix back office before AI | press article (independent); not paywalled when checked | 200, ~870 words |
| 14 | Wer ist Leonard Schmedding? Lebenslauf und Werdegang (Forbes Austria) | https://www.forbes.at/artikel/wer-ist-leonard-schmedding-lebenslauf-und-werdegang | web | de | Year-by-year timeline 2022–2026, YouTube/podcast reach, 11,000+ course participants, eight-figure revenue claim | **advertorial** (marked "Advertorial", press contact at kiberatung.de): treat as company's self-portrait | 200, ~1,850 words |
| 15 | Everlast AI Kritik im Check (Handelsblatt, 3 Jun 2026) | https://www.handelsblatt.com/adv/firmen/everlast-ai-kritik.html | web | de | Addresses criticism (fast growth, "lack of substance", seriousness) and the company's answers | **Anzeige** (paid, content by the advertiser, not Handelsblatt editorial) | 200, ~1,460 words |
| 16 | Claude Code Masterclass Everlast (2026): Seriös? Erfahrungen (kurs-erfahrungen.de, updated 16 Sep 2026) | https://kurs-erfahrungen.de/software/claude-code-masterclass-everlast/ | web | de | Third-party course review: price (€59), content, pros and cons (no refund after unlock, Claude costs extra, company-wide not course-specific ratings), company facts | review site with **affiliate links**; the most critical voice found | 200, ~3,900 words |

## Gaps / ideas

- **Little independent coverage.** Only the Schwäbische Zeitung piece is real journalism; most
  "press" (Handelsblatt, WiWo, Forbes.at, kibubble.de, fair-news.de) is paid advertorial or
  press releases. For a fair notebook, maybe label sources 14–15 as sponsored in their titles.
- **Inconsistent facts across sources** (useful for a demo of "the notebook spots contradictions",
  awkward for an infographic): founding place Kassel (Schwäbische) vs Biberach (company);
  HQ Neu-Ulm (older) vs Biberach (now); 30 vs 40+ staff; customer count 1,500 (early 2025) →
  2,100 → 3,500; YouTube 320k / 351k / 418k; CEO title used for Schmedding in 2024, Schöck today.
- **"FOCUS Wachstumschampion 2027"** is shown on pages dated 2026; plausibly a ranking
  published in advance, not verified with FOCUS/Statista.
- **YouTube and podcasts (VORSPRUNG, KI-REVOLUTION)** are the company's main channel but can't
  be sources; the blog's interview write-ups (`/blog/...im-interview...`) and the Substack
  archive are their text versions. More candidates: `/blog/ki-im-vertrieb-die-besten-anwendungsfalle-fur-deutschen-mittelstand`,
  `/blog/ki-lernen`, `/blog/ki-im-fitnessstudio-mehr-umsatz-und-weniger-kosten-fallstudie`,
  `/blog/ki-omnibus` (EU AI Act omnibus).
- **Press releases** (`/presse`: FOCUS Top-Arbeitgeber, Best Workplace 2024, Erfolgsfaktor
  Familie) are short (~500 words); good for a timeline, little substance.
- **No English material** found; everything is German. A press kit, pitch deck or PDF
  brochure was not found publicly (the ISO certificate is the only PDF).
- Case studies name the customers (published testimonials by the company), fine to use;
  `/erfahrungen` alone covers them, adding many individual pages would be repetitive.
- Skipped: Grokipedia (AI-generated), LinkedIn/X posts, job portals, the Schwäbische X post.

## Owner notes (2026-12-01)

- Employee and customer counts: the company is growing quickly, so the notebook
  and its infographic use the largest current figures (for example "40+").
- Sponsored pieces (Forbes Austria, Handelsblatt) and the affiliate review stay
  marked as such; the owner checks them.
