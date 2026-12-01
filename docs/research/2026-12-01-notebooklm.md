# NotebookLM / Gemini Notebook: product research

Reference material for designing LaptopLM. This document describes what the product is and does. It is not a plan.

NotebookLM was renamed **Gemini Notebook** on 2026-07-16. It now lives at `https://notebook.google.com`, and the old `notebooklm.google.com` address redirects there. Google calls it "the same standalone product". It now syncs with the Notebooks section of the Gemini app, and each notebook gets a "secure cloud computer" for code execution (Ultra first, then Pro). The help center moved from `/notebooklm` to `/gemininotebook`.

**Where each fact comes from.** **[obs]** means I saw it in the owner's browser on 2026-12-01. The UI was in German and the account showed the badge "ULTRA". **[docs]** means it comes from Google's help center or announcements (see Sources). Unmarked statements are things both sources agree on. German UI labels appear in quotes with an English gloss.

Screenshots are in `img/`. All of them show either an empty notebook or a public featured notebook, never the owner's content:

- `nlm-empty-notebook.png`: a new, empty notebook with all three panels.
- `nlm-add-sources.png`: the add-sources dialog.
- `nlm-chat-config.png`: the "configure chat" dialog with the custom goal selected.
- `nlm-featured-workspace.png`: a featured notebook with 34 sources and its Studio list.
- `nlm-mindmap.png`: the mind map viewer, opened in the Studio panel.
- `nlm-quiz.png`: the quiz viewer.

---

## 1. Information architecture

### 1.1 Home (`/`)

**[obs]**

- **Header**, from left to right:
  - The Gemini Notebook logo and wordmark.
  - Tabs as pills: "Alle" (All), "Meine Notebooks" (Mine), "Entdecken" (Discover, with a globe icon), "Für mich freigegeben" (Shared with me), "Sammlungen" (Collections).
  - On the right: a search field ("Notebooks durchsuchen"), a grid/list view toggle (a segmented control with two icons), a settings gear, the plan badge ("ULTRA"), the Google apps grid and the avatar.
- **"Empfohlene Notebooks" (Featured notebooks):** one horizontal row of large cards, with "Alle ansehen" (See all) on the right.
  - Each card has a full-bleed cover image with a dark gradient.
  - At the top left of the card: the publisher's avatar and name (for example a newspaper or a TED speaker), and sometimes a small "book" badge meaning "Vollständiges Buch" (full book).
  - At the bottom: the title in large type, then "date · N Quellen" (N sources), then a globe icon meaning public.
  - Each card has a kebab menu with "Zur Sammlung hinzufügen" (Add to collection) and "Notebook melden" (Report notebook).
- **"Zuletzt geöffnete Notebooks" (Recently opened):** a sort icon next to the heading opens a menu with "Most recent" or "Title" (radio items). A filled pill button "+ Neues Notebook" sits at the right.
  - The cards are smaller, about 210×135 px, with a dark rounded surface.
  - Each card shows a large emoji (assigned automatically after the first sources are added), the title, then "date · N Quellen", plus a globe icon if the notebook is public.
  - The kebab menu has "Titel bearbeiten" (Edit title), "Zur Sammlung hinzufügen", "Oben anpinnen" (Pin to top) and "Löschen" (Delete).
- **Discover tab:** featured notebooks grouped into category rows, for example "Bildung und Lernen" (Education and learning), "Führung, Business und Strategie" (Leadership, business and strategy), "Gesundheit, Biologie und Wellness" (Health, biology and wellness).
  - Each row has "Alle ansehen".
  - The notebooks come from publishers: newspapers, OpenStax, Google Arts & Culture, book authors. They have 7 to 267 sources.
- **Collections tab:** "Meine Sammlungen" (My collections) with a "+ Neue Sammlung" (New collection) button. Collections are user-made folders of notebooks.
- **Settings menu (gear):**
  - "Verbundene Apps" (Connected apps)
  - Help, Feedback, Discord
  - "Ausgabesprache" (Output language)
  - "Benachrichtigungen" (Notifications)
  - "Wasserzeichen entfernen" (Remove watermark), a checkbox for paid plans
  - Licences
  - "Design" (Theme), with the options Light, Dark and Device default
  - "Nutzung anzeigen" (Show usage)
  - "Abo verwalten" (Manage subscription)
- **Usage dialog:** "Nutzung und Limits".
  - It shows two meters: the current window ("0 % genutzt, wird um 22:17 zurückgesetzt", i.e. 0 % used, resets at 22:17, which is a 5-hour window) and the weekly limit (resets in 7 days).
  - It has an upsell line: "AI Ultra: 20× higher limits than AI Pro".

### 1.2 Notebook workspace (`/notebook/<uuid>`)

There are three columns, each a rounded card (radius ~32 px) on a near-black page **[obs]**:

| Panel | Width (window 2686 px wide) | Role |
| --- | --- | --- |
| Sources ("Quellen") | ~648 px (~24 %) | Sources and notes, add/discover sources, the source reader |
| Chat (no card, sits directly on the page) | ~1280 px, content column ~560 px centred | Notebook overview, suggested questions, conversation, prompt box |
| Studio | ~648 px (~24 %) | Generator tiles, list of generated outputs, output viewer |

- **Header [obs]:**
  - On the left: the logo, then the notebook title, which you edit inline (an `editable-project-title` component). Public notebooks get an "Öffentlich" (Public) chip.
  - On the right: "+ Notebook erstellen" (Create notebook), then "Freigeben" (Share) for your own notebooks or "Kopieren" (Copy) for featured ones. Then the notebook kebab, the settings gear, the plan badge, the apps grid and the avatar.
- **Notebook kebab, "Notebook-Konfiguration" [obs]:**
  - "Chat konfigurieren" (Configure chat)
  - "Notebook anpassen" (Customize notebook)
  - "Notebook kopieren" (Copy notebook)
  - "Analysen" (Analytics)
  - "Chatverlauf löschen" (Delete chat history, with the note "only visible to you")
- **Customize notebook dialog [obs]:**
  - A cover image upload ("Titelbild hochladen").
  - The notebook title.
  - "Benutzerdefinierte Notebook-Zusammenfassung festlegen" (Set a custom notebook summary). By default the overview is generated automatically "and refreshed each time the notebook is opened"; a manual one overrides it.
  - A "Fertig" (Done) button.
- **Analytics dialog [obs]:** the empty state says the notebook has to be shared with at least 4 other users and have chat activity in the last 7 days. The data refreshes about every 24 hours.
- **Collapsing panels [obs]:**
  - Each side panel has a collapse icon in its header.
  - A collapsed Sources panel becomes a thin rail with an expand icon and a "+" (add source).
  - A collapsed Studio panel becomes a rail of the eight generator icons, which can still be clicked.
  - The chat column then centres in the full width.
  - I saw no drag-to-resize handles. Instead, widths change with context: opening an output widens Studio to ~750 px and shrinks the others. Infographics open as a near-full-screen overlay.

---

## 2. Sources panel

### 2.1 Empty state and add flows

**Panel top, in an empty notebook [obs]:**

- A dismissible banner: "Das sind die neuen Notizen!" (These are the new notes). It says notes now live together with sources, and that you can chat with them, cite them and generate from them.
- Two buttons side by side: "+ Quellen hinzufügen" (Add sources) and "+ Notiz erstellen" (Create note).
- A **discovery box**:
  - The placeholder "Im Web nach neuen Quellen suchen" (Search the web for new sources).
  - Two dropdown chips: the corpus, "Web" ("best sources from the web") or "Drive" ("your content on Google Drive"); and the mode, "Schnelle Recherche" (Fast Research, "ideal for quick results") or "Deep Research" ("detailed report and in-depth results").
  - A send arrow.
- An empty-state illustration with the text "Saved sources appear here. Add files, websites or other sources… Drop files here or add a source." The whole panel is a drop target.

**Add-sources dialog** (opened with "Quellen hinzufügen"; the URL gets `?addSource=true`) **[obs]:**

- The headline animates: "Ihre Dokumente | in Audio- und Video-Zusammenfassungen umwandeln lassen" (Turn your documents into audio and video summaries). The highlighted word cycles (for example "Websites").
- The same Web/Drive + Fast/Deep discovery box.
- A row of pill buttons, each with its own icon:
  - "Dateien hochladen" (Upload files)
  - "Websites" (with link and YouTube icons)
  - "Google Play Bücher" (Google Play Books)
  - "Drive"
  - "Lehrbücher" (Textbooks)
  - "Kopierter Text" (Copied text)
- A large drop zone: "Drag and drop files here. Supported types: PDF, images, documents, audio files and more."
- The sub-views replace the dialog content and have a back arrow:
  - **Websites:** "Website- und YouTube-URLs". A textarea ("Links einfügen", paste links) takes several URLs separated by spaces or newlines. A notes list says: only visible text is imported; paywalled articles aren't supported; for YouTube only the transcript, only public videos, and recent uploads may fail. Then the "Einfügen" (Insert) button.
  - **Copied text:** one textarea ("Text hier einfügen") and an "Einfügen" button. Per the docs, the pasted text becomes a *note*.
  - **Textbooks:** a catalogue with search and filters (Thema, Level, Land = topic, level, country). Category rows hold open textbooks from OpenStax, eCampusOntario, Open Textbook Library and others. Each entry has "Details ansehen" (View details), and the footer button is "Zu Quellen hinzufügen" (Add to sources).

**Supported sources [docs]:**

- PDF, DOCX, TXT, Markdown, CSV, PPTX, ePub.
- Google Docs, Slides (up to 100 slides) and Sheets (up to 100k tokens).
- Images (JPEG, PNG, GIF, WebP, HEIC, TIFF, …).
- Audio (MP3, WAV, M4A, AAC, OGG, …), transcribed on import.
- Web URLs: text only. A PDF behind a URL is treated as a PDF.
- Public YouTube videos with captions: the transcript only, 72 h delay after upload, removed within 30 days if the video goes private.
- Pasted text.
- Play Books (purchased) and textbooks.
- Gemini chats as context.
- Drive sources re-sync "every few minutes", or manually with "Click to sync with Google Drive". Tabs of a Doc or Sheet are merged into one source. Footnotes and comments are dropped. Inaccessible sources still count against the limit.

**Discover / research [docs]:**

- **Fast Research** returns a list of results. Each has a title, a one-line "why it's relevant" and a link. You expand the list, tick or untick results and import them.
- **Deep Research** runs for minutes in the background. It produces a research report plus cited and uncited sources to pick from. Cancelling discards anything not yet imported. It is 18+ only.

### 2.2 List

**[obs]**

- The header row has a sort icon ("Quellen sortieren": Letzte / Titel / Typ, i.e. recent, title, type) and "Alle auswählen" (Select all) with a checkbox on the right.
- **Notes** are a collapsible group, "Notizen", at the top of the same list, with their own "select all" checkbox. **Sources** follow as a flat list.
- Each row has:
  - A type icon: a blue doc icon for text, and other icons per type (PDF, web, YouTube, audio …).
  - The title, truncated with an ellipsis.
  - A kebab menu that appears on hover.
  - A checkbox on the right.
- Checked rows are what chat and Studio use. The chat box shows the count ("34 Quellen").
- **Row menus:**
  - On a source: "Quelle entfernen" (Remove source) and "Quelle umbenennen" (Rename source).
  - On a note: "Notiz entfernen" (Remove note), "Notiz umbenennen" (Rename note) and "In Docs exportieren" (Export to Docs).
- **[docs]** While a source is processing it shows a spinner, and its checkbox is disabled until it is ready. A failed source shows an error state.

### 2.3 Reading a source

**[obs]** Clicking a source replaces the list *inside the same panel* with a reader:

- The header keeps "Quellen" and gets a collapse icon ("Quellenansicht schließen", close source view), which takes you back to the list.
- Then the source title.
- A **"Quellenübersicht" (Source guide)** card, collapsible and tinted blue-grey, with a sparkle icon:
  - A one-paragraph AI summary in which the key terms are **bold**.
  - Below it, 4 to 6 **topic chips**, for example "Freedom and responsibility", as a listbox. Per the docs, clicking a chip asks chat about that topic.
- Then the full extracted text of the source as clean HTML, with headings, links and bibliography.
- **[docs]** Clicking a citation in chat opens this reader, scrolled to the cited passage with the passage highlighted.

---

## 3. Chat (centre)

### 3.1 Before the first message

- **New, empty notebook [obs]:**
  - A large waving-hand emoji.
  - The heading "Lass uns dein Notebook einrichten…" (Let's set up your notebook).
  - A short paragraph.
  - The question "Was ist der Zweck dieses Notebooks?" (What is this notebook for?).
  - Three large chip cards: "Informationen zu einem neuen Thema" (Learn about a new topic), "Etwas Neues erstellen" (Create something new), "Ein Projekt voranbringen" (Move a project forward). Each has a ↪ icon.
- **Notebook with sources ("notebook guide") [obs]:**
  - For featured notebooks: a hero banner with the cover image, publisher, big title and "N Quellen · date".
  - For own notebooks: the emoji. Per the docs, clicking it opens an emoji picker (`xap-emoji-picker` is in the DOM).
  - Then the title, and the **auto-generated summary** of all sources: 2 to 3 paragraphs with bold key phrases.
  - A row of icon buttons under the summary: "In Notiz speichern" (Save to note, a pin icon), copy, thumbs up, thumbs down.
  - **Three suggested-question cards** side by side, each with a ↪ icon. Clicking one sends it. Suggestions also follow each answer (a `follow-up` component).

### 3.2 Prompt box

**[obs]**

- The prompt box is pinned at the bottom: a pill ~470 px wide with a dark fill.
- On the left, a "tune" icon opens the "Verbundene Apps" (Connected apps) menu: Web, Google Drive and "Apps verbinden" (Connect apps). These are tools chat may use.
- The placeholder is "Frage stellen oder etwas erstellen" (Ask a question or create something). The wording says chat is also a generation entry point.
- On the right: the **source counter** ("34 Quellen") and a round send button, disabled while the box is empty.
- Under it, a disclaimer in small grey text: "Gemini Notebook kann Fehler machen. Bitte überprüfe die Antworten." (Gemini Notebook can make mistakes. Please check the answers.)

### 3.3 Messages and citations

**[docs, plus prior knowledge of the product; not observed, because no chat history was available and sending was off-limits]**

- User messages are right-aligned bubbles. Answers are full-width rich text (headings, lists, tables) with no avatar.
- **Citations** are small numbered circular chips inline after the sentence they support. Several chips can follow one sentence.
  - Hovering a chip shows a popover with the quoted passage and the source title.
  - Clicking it opens the source reader in the Sources panel, scrolled to the passage and highlighted.
  - Citations can also be images from the sources. When a source is very short, the whole source is cited, not a passage.
- **Under each answer:** "Save to note" (pin), copy, thumbs up and thumbs down. A thumbs down asks for a reason, for example "Offensive/unsafe".
- **While an answer streams:** "Stop", then you can edit the prompt or choose "Keep generating".
- Answers are grounded only in the selected sources. Creative or off-source requests get "Gemini Notebook can't answer this question".
- Chat history is saved per notebook and per user, and is private to that user.
- **Agentic chat (experimental):** chat can search the web, run code on the notebook's cloud computer and create downloadable files: PNG/SVG charts, images, PDF/Word/Markdown/text, CSV/JSON, XLSX, PPTX. It also shows expandable "thinking steps". Saying "make a site" creates a **Site**, an interactive app, in Studio.
- Voice chat is mobile only.

### 3.4 Configure chat

**[obs]** A dialog with a short intro paragraph and two pill-radio groups (see `img/nlm-chat-config.png`):

- **"Gesprächsziel, ‑stil oder ‑rolle festlegen"** (Set conversational goal, style or role). Each option shows a one-line description below the pills:
  - "Standard" (Default): "best for general research and brainstorming".
  - "Lernhilfe" (Learning guide): "ideal for educational content; helps you understand new concepts and learn skills efficiently".
  - "Benutzerdefiniert" (Custom): reveals a textarea with a 0/10000 character counter. The placeholder gives examples: "answer at PhD level", "act as the host of a role-playing game", "help me prepare for the next board meeting".
- **"Antwortlänge auswählen"** (Choose response length): Standard / Länger (Longer) / Kürzer (Shorter).
- A "Speichern" (Save) button. The selected pill is filled blue with a check mark.

---

## 4. Studio (right)

### 4.1 Generator tiles

**[obs]** A 3-column grid of compact tiles, each with a coloured icon and a label. In German UI order:

| Tile | Icon (Material Symbols) | Colour | Tooltip (translated) |
| --- | --- | --- | --- |
| Audio-Zusammenfassung (Audio Overview) | `audio_spark` | blue | "AI podcast based on your sources" |
| Präsentation (Slide deck) | `tablet` | pink | "Presentation using AI, based on your sources" |
| Videoübersicht (Video Overview) | `videocam` | green | "Explainer video presented to you by AI" |
| Mindmap | `flowchart` | purple | "Mind map using AI" |
| Berichte (Reports), with a "Neu!" (New!) badge | `auto_tab_group` | pink | "Reports based on your sources" |
| Karteikarten (Flashcards) | `copy` | yellow | "Flashcards using AI" |
| Quiz | `quiz` | teal | "Interactive quiz" |
| Infografik (Infographic) | `stacked_bar_chart` | warm/orange | "Infographic using AI" |

- **Tile behaviour:** hovering a tile shrinks it slightly (`scale(0.985)`); pressing it shrinks it more (`0.97`).
- **Animated border:** each tile has a conic-gradient border, a "luminous" effect that animates while the output is being created (`create-artifact-button-creating`).
- **Edit pencil:** the markup contains a hidden chevron/edit icon. In the current "luminous" UI it is hidden by CSS. The docs talk of a pencil icon that customizes before generating, and of Customize dialogs with **"Generate now" / "Generate later"**.
- **Not tested:** whether a plain tile click generates straight away or opens the customize view. I didn't test it because a click could start a generation.
- The docs also list **Data Tables** (and Notes) as Studio outputs. The Data Tables tile didn't appear in this account's grid.
- **Empty state [obs]:** a wand icon and "Studio output is saved here. After adding sources, click to add audio overviews, study guides, mind maps and more."
- **[docs]**
  - Some outputs are generated automatically the first time sources are added. These don't count against limits.
  - Studio shows a cost bar ("expected generation cost") before you generate.
  - A finished output sends a web notification, animates the tab title and shows a blue "unread" dot.
  - "Generate later" queues the job, which is also the fallback when the limit is reached.

### 4.2 Customize options per type

**[docs, not opened]**

- **Audio Overview:**
  - Format: **Deep Dive** (the default; two hosts), **The Brief** (one speaker, under 2 min), **The Critique** (two hosts give feedback), **The Debate** (two hosts, a formal debate).
  - Length: Shorter / Default / Longer (Longer only in English).
  - Language: 80+ languages.
  - A free-text focus prompt.
- **Video Overview:**
  - Format: **Cinematic** (18+, English only), **Explainer**, **Short** (about 60 s).
  - Visual style: Auto-select, Custom (described in text), Classic, Whiteboard, Watercolor, Retro Print, Heritage, Paper-craft, Kawaii, Anime.
  - Language and a steering prompt.
  - Optional "Review producer notes": you see the plan, give feedback once, then "Proceed".
  - Generation can take more than 30 minutes.
- **Slide deck:**
  - Format, language, length and source selection, plus a prompt.
  - Optional "Review outline" before rendering.
  - **Revise** mode: you write instructions per slide, then "Generate revised deck", which makes a new version.
  - You can delete, restore and reorder slides (drag thumbnails).
  - Export to PDF or PPTX. There is a slideshow mode (arrow keys, Esc).
- **Reports:**
  - Two kinds. **Interactive reports** have the default template "Learning Overview" and can embed other Studio outputs. **Document reports** are text only.
  - Templates include FAQ, Study guide, Briefing doc, Timeline and AI-suggested formats. Observed in lists: "Study Guide", "Briefing Doc", "Thematic Typology", "Zeitachse" (Timeline), "FAQ". You can also create your own.
  - "Edit" next to a template lets you customize it.
  - Export to Docs, and to Sheets when the report has tables.
- **Flashcards / Quiz:**
  - Number: fewer / standard / more.
  - Difficulty: easy / medium / hard.
  - A prompt for focus, audience and style.
- **Infographic:**
  - Orientation: Square / Portrait / Landscape.
  - Detail: Concise / Standard / Detailed (beta).
  - Style (18+): Auto, Sketch Note, Kawaii, Professional, …
  - Language and a prompt.
  - Downloads as PNG.
- **Mind map:** no options. It can also be started from a chip in chat.
- **Data table:** language, and a prompt that describes the rows and columns. Exports to Sheets, with citations on a second tab.

### 4.3 Output list

**[obs]**

- The list sits below the tiles. In featured notebooks, which you can't add to, only the list is shown, under an info banner.
- **Each row:**
  - A type icon in the type's colour.
  - The title, which is generated.
  - A metadata line: "[duration ·] [subtype ·] N Quellen · Vor 277 Tagen" (N sources · 277 days ago). Examples: "21:20 · Diskussion · 39 Quellen" for an audio debate, or "Study Guide · 37 Quellen" for a report.
  - Audio rows have an inline ▶ button. Every row has a kebab menu.
- **Row menus:**
  - Audio, mind map and other app outputs: "Teilen" (Share), "Umbenennen" (Rename), "Herunterladen" (Download, audio only), "Prompt und Quellen ansehen" (View prompt and sources), "In neuem Tab öffnen" (Open in new tab), "Löschen" (Delete).
  - Reports: "Als Quelle festlegen" (Set as source, i.e. convert to a source), "Nach Docs exportieren" (Export to Docs), "Nach Google Sheets exportieren" (Export to Sheets), "Löschen".

### 4.4 Viewers

All of these open *inside the Studio panel*, which widens. Each has a breadcrumb "Studio › <type>", a collapse icon that returns to the list, the title, an "N Quellen ansehen" (View N sources) chip, and "Guter / Schlechter Inhalt" (Good / Bad content) feedback buttons at the bottom **[obs]**.

- **Report:**
  - Rich document typography: H1/H2, numbered sections, bulleted sub-points with bold lead-ins, glossary.
  - Header icons: copy with formatting, open in new tab, kebab menu (Export to Docs / Sheets).
  - The "37 Quellen ansehen" chip opens a popover listing the source chips, with a warning: "Sources may have been updated or deleted since this artifact was created. References may be outdated."
- **Mind map** (breadcrumb "App"; rendered in a "web page viewer"):
  - A horizontal tree: a root node on the left, curved purple connector lines to rounded child nodes, and a `>` or `<` toggle on each node to expand or collapse it.
  - Controls at the bottom right: expand/collapse all, zoom +/−, download.
  - Header: open in new tab, maximize.
  - **[docs]** Clicking a node asks chat about that topic.
- **Flashcards** (also an "App"):
  - The hint text "Space to flip, ← / → to switch cards".
  - A large centred card with "1 von 65" (1 of 65) and a kebab menu, a question in large type, and "Antwort ansehen" (See answer) at the bottom.
  - Under the card: a prev arrow, a red "✕ 0" (missed) counter, a green "0 ✓" (got it) counter and a next arrow.
  - **[docs]** "Explain" button, shuffle, delete card, restart, results and retake (same / all / missed only), CSV download.
- **Quiz** (App):
  - "1 von 10" (1 of 10), the question, then four full-width answer rows labelled A to D.
  - "Tipp" (Hint), a dropdown, and a blue "Weiter" (Next) pill button.
  - **[docs]** "Explain" per answer, then results with review and retake.
- **Slide deck ("Präsentation"):**
  - A vertical scroll of full-width 16:9 slides. The slides are image-like, with designed covers, illustrations and a "Source: …" footer, plus a small NotebookLM watermark.
  - Header: "Diashow starten" (Start slideshow, ▶), open in new tab, maximize, and a kebab with "PDF herunterladen" (Download PDF) and "PowerPoint (.pptx) herunterladen" (Download PowerPoint).
- **Infographic:** opens as a large modal overlay over the whole workspace, with zoom +/−, open in new tab, minimize, kebab and close.
- **Audio player** (a bar docked at the bottom of the Studio panel; the list stays visible):
  - The title, thumbs up ("Interessante Diskussion", interesting discussion), thumbs down ("Irrelevante Diskussion", irrelevant discussion), a kebab ("Herunterladen" (Download), "32 Quellen ansehen" (View 32 sources)) and close.
  - A scrubber with "00:02 / 21:20".
  - The speed menu: 0.5×, 0.8×, 1.0×, 1.2×, 1.5×, 1.8×, 2.0×.
  - Back 10 s, a big blue play/pause button, forward 10 s.
  - A "Warteschlange" (Queue) button: audio outputs can be queued like a playlist.
  - Audio starts playing as soon as the row is opened, and keeps playing while you browse.
  - **[docs]** **Interactive mode**: "Join" while the audio plays. The hosts then "call on you", you ask by voice, they answer from the sources and go back to the script. English only, newly generated overviews only, not available through share links.

---

## 5. Notes

- **Notes as sources.** Notes are no longer a separate Studio "noteboard": they live in the Sources list under "Notizen" **[obs, docs]**.
  - Checked notes are used by chat (with citation chips into the note) and by Studio generation, exactly like sources. Unchecked notes are ignored.
  - Limit: 500 to 600 note sources per notebook, separate from the source limit.
- **Creating notes [docs]:**
  - Use "Notiz erstellen" (Create note) for a rich-text editor.
  - Pasted text ("Kopierter Text") also becomes a note.
  - "Save to note" on a chat answer keeps its formatting, tables and clickable citations. Such a note becomes editable only after its citations are removed.
- **Legacy notes [docs]:**
  - Older notes stay in Studio until converted: open one and choose "Convert", or use More › "Convert all notes to source".
  - Mind maps used to be stored as Studio "notes" (`artifact-library-note` still exists in the DOM).
  - Reports can be "Set as source" **[obs]**.
- **Exporting notes [docs]:** a note can be exported to a new Google Doc. The Doc doesn't sync back to the note.
- **Deleting notes [docs]:** deleted notes cannot be recovered.

---

## 6. Visual design

**[obs]**

- **Theme:** dark by default on this account. Light and system themes are available.
  - Page `#0f0f0f`, panel cards `#1f1f1f` (`--nb-sys-color--surface-bright`), hairline borders `rgba(255,255,255,.12)`, primary text `#e6e6e6`, body text `#c7c7c7` (light theme: `#303030`).
  - The accent is a saturated Gemini blue (send button, selected pills, primary buttons, play button).
  - Each output type has its own hue (blue, pink, green, purple, yellow, teal, orange). Those colours are the main colour on the screen.
- **Typography:** "Google Sans Flex" / Google Sans. Small UI labels are ~12 to 13 px. Body text in chat and reports is ~15 to 16 px. Notebook hero titles and viewer document headings are large and light. Flashcard questions are very large (~32 px).
- **Shape:** big radii everywhere: panels ~32 px, cards and tiles 12 to 24 px, buttons and chips as pills. No drop shadows; depth comes from surface tone only.
- **Icons:** Google Material Symbols (outlined, thin), with colour fills only on Studio type icons. Emojis serve as notebook icons.
- **Density:** sources and Studio lists are dense (rows ~36 to 48 px, small type). The chat is airy, with a narrow centred reading column and lots of empty space. Overall it reads as calm and dark, with colour used only for meaning.
- **Empty states:** a centred monochrome line icon, a bold one-line title, grey help text and an inline link ("eine Quelle hinzufügen", add a source).
- **Motion:** tiles press slightly when clicked; an animated conic "luminous" border shows while a tile is generating; the add-sources headline types/fades a word; the tab title animates when an output finishes **[docs]**.
- **Loading and progress [docs]:**
  - Sources show a spinner while processing.
  - Studio outputs appear in the list right away in a "generating…" state with the animated tile. It can take minutes, up to more than 30 minutes for video, and you can keep working meanwhile.
  - Deep Research shows progress in the Sources panel.

---

## 7. Limits, plans, sharing, languages

**[docs]**

- **Per-source limits:** 500,000 words or 200 MB per file, with no page limit. Copy-protected PDFs fail.
- **Plans:**

  | | Free | AI Plus | AI Pro | AI Ultra |
  | --- | --- | --- | --- | --- |
  | Notebooks | 100 | 200 | 500 | 500 |
  | Sources per notebook | 50 | 100 | 300 | 500 to 600 |
  | Note sources | 500 | 500 | 500 | 600 |
  | Usage vs. free | 1× | 2× | 4× | 5× / 20× of Pro |
  | Watermark removal | no | no | yes | yes |

  Paid plans also get better models and early features.
- **Usage limits:**
  - Compute-based, with a 5-hour refreshing window plus a weekly cap, shown as percentages in the Usage dialog **[obs]**.
  - When the limit is hit, chat says "Limit reached. All features are available after 3:00 PM"; you can wait, use "Generate later" or upgrade.
  - Advanced models and features use up more of the limit.
- **Sharing:**
  - The Share dialog offers access "Restricted", "Anyone with a link" or "Public" (public notebooks can show up in search).
  - Roles are owner, editor and viewer. Only owners and editors can share.
  - **"Copy link to chat view"** gives viewers a chat-only view; sources and outputs are hidden but not revoked.
  - Each output (audio, video, slides, site) can have its own link, but the recipient needs access to the notebook. Deleting the output kills the link.
  - Public links: consumer accounts only.
  - Analytics are for paid owners of shared notebooks.
  - Icons show privacy: a lock (private), a people icon (shared), a globe (public).
- **Featured notebooks:** viewers can chat and play the outputs, but can't add sources or generate. Some can be copied ("Kopieren"; disabled on the one I observed).
- **Languages:** 80+ for the UI and for outputs. A global "Output language" setting controls generated content. Some features are English only: Longer audio, Interactive mode, Cinematic video.
- **Privacy:** data isn't used for training unless you submit feedback. Workspace data is never reviewed by humans.
- **Age:** several features are 18+ (Deep Research, slides, sites, video styles, Cinematic).

---

## 8. What matters most for a clone

Ranked by how much each one defines the product's feel:

1. **Grounded answers with clickable inline citations.** Numbered chips, a hover quote, and a click that jumps to the highlighted passage in the source reader. This is the core trust mechanic.
2. **Three-panel workspace:** Sources | Chat | Studio. Everything opens *within* its panel (the source reader replaces the list, output viewers replace the Studio list), so you never leave the notebook.
3. **Source selection controls the context.** Checkboxes per source and note, "select all", and a live "N sources" counter in the prompt box. Chat and Studio use only what's checked.
4. **Zero-effort ingestion:** drag-and-drop anywhere, paste many URLs at once, YouTube, Drive and pasted text, background processing, and a source guide (summary + topic chips) created for each source.
5. **Automatic notebook overview on open:** an emoji, an AI summary with bolded key terms, and three suggested questions, so the empty chat never feels blank.
6. **One-click Studio outputs from the same sources:** a colourful tile grid, background generation, and outputs that stay in a list with type, length, source count and age. Audio Overview (a two-host podcast) is the signature item.
7. **Rich viewers per output type:** an audio player that keeps playing while you browse (speed, ±10 s, queue), mind maps you expand and collapse, flashcards that flip with keyboard control, quizzes with hints, decks and reports with export.
8. **Notes as first-class sources:** save any answer (with its citations) as a note, write your own, and feed notes back into chat and generation.
9. **Light customization:** chat goal/style/length plus a custom prompt; a per-output customize step (format, length, language, focus prompt) with Generate now or later.
10. **Calm dark visual language:** big radii, flat surfaces, a narrow centred chat column, one colour per output type, and short consistent copy, including the "can make mistakes" disclaimer.
11. **Web discovery inside the Sources panel:** fast search versus a deep research report, with results you tick to import.

---

## Observation notes

- **Observed:** 2026-12-01, about 17:15 to 17:35 CET, in the owner's Chrome. UI language German. Dark theme. The account showed the "ULTRA" plan badge, although the Usage dialog offered an "upgrade to AI Ultra", so the exact tier is unclear. Window 2686×1372 CSS px.
- **What I opened:** home (All, Discover, Collections), one public featured notebook (34 sources), one empty notebook of the owner (0 sources), and two of the owner's small notebooks for structure and menus only. I copied none of their content into this document.
- **Actions taken:** only menus and dialogs, each cancelled or closed. In "Configure chat" I switched pills to read them and closed without saving. In the featured notebook the audio started playing when its row was opened; I paused it right away. I toggled the panel collapse buttons and restored them.
- **Not observed, with the reason:**
  - **Chat messages and citations:** no chat history was available, and sending messages was off-limits.
  - **Studio customize dialogs:** in this UI version the edit icon is hidden, and a tile click might start a generation.
  - **Share dialog:** it didn't open in the empty notebook.
  - **Note editor:** opening it might create a note.
  - **Deep/Fast Research results, upload progress, interactive audio, video player, slide revise mode, light theme.**

  All of these are described from the docs.

## Sources

- https://blog.google/innovation-and-ai/products/gemini-notebook/notebooklm-gemini-notebook/ (rename, cloud computer)
- https://thenextweb.com/news/google-notebooklm-gemini-notebook-rebrand
- https://oit.ncsu.edu/2026/07/17/notebooklm-changes-name-to-gemini-notebook/
- https://support.google.com/gemininotebook/answer/16164461 (Learn about Gemini Notebook)
- https://support.google.com/gemininotebook/answer/16206563 (Create a notebook, Studio)
- https://support.google.com/gemininotebook/answer/16215270 (Add or discover sources)
- https://support.google.com/gemininotebook/answer/16179559 (Use chat)
- https://support.google.com/gemininotebook/answer/16262519 (Notes)
- https://support.google.com/gemininotebook/answer/16212820 (Audio Overview)
- https://support.google.com/gemininotebook/answer/16454555 (Video Overviews)
- https://support.google.com/gemininotebook/answer/16212283 (Mind Maps)
- https://support.google.com/gemininotebook/answer/16958963 (Flashcards and Quizzes)
- https://support.google.com/gemininotebook/answer/16757456 (Slide Decks)
- https://support.google.com/gemininotebook/answer/16758265 (Infographics)
- https://support.google.com/gemininotebook/answer/18323649 (Reports)
- https://support.google.com/gemininotebook/answer/18945748 (Sites)
- https://support.google.com/gemininotebook/answer/16322204 (Public and featured notebooks, sharing)
- https://support.google.com/gemininotebook/answer/16213268 (Plans)
- https://support.google.com/gemininotebook/answer/17670842 (Usage limits)
- https://support.google.com/gemininotebook/answer/16269187 (FAQ)
- https://github.com/teng-lin/notebooklm-py/issues/2519 ("Generate later" in Customize dialogs)
