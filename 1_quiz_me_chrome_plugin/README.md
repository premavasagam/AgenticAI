# Recall – Turn Anything You Read into Flashcards

A Chrome extension that turns **articles, arXiv papers, PDFs and YouTube videos** into AI-generated flashcards and quizzes, checks every card against the source, and helps you remember it with **spaced repetition** (the SM-2 algorithm used by Anki).

> Read once, remember for months.

## Features

**Make cards from anything**
- **Web pages:** the main article text, skipping nav bars, ads and footers.
- **arXiv and PDFs:** reads the full paper with a bundled copy of pdf.js and skips the reference list. On an arXiv abstract page, Recall automatically uses the full PDF.
- **YouTube:** uses the video's transcript, from the captions track or, if that fails, YouTube's own transcript panel.
- **Selections:** select a passage and right-click → *Recall: make flashcards from selection*.
- **Add to an existing deck:** build one deck from several papers, posts and videos. The AI is shown your existing cards so it doesn't repeat them.
- You can set the number of cards, the level (beginner / intermediate / expert) and an optional focus, e.g. "the method", "limitations".

**Cards you can trust**
- **Grounded:** every card carries the exact source sentence. Recall verifies that the quote really appears in the source and drops any the model made up.
- **📍 Jump to the source:** web pages open scrolled to the highlighted sentence, PDFs open at the right page (📍 Page 4), and videos open at the right second (▶ 12:34).
- **Fill-in-the-blank (cloze) cards** mixed in with question-and-answer cards.
- **Edit, delete or add your own cards**, either kind. Press **E** on any flashcard to edit it.

**Study**
- **Flip cards:** Space to flip, arrow keys to move, shuffle.
- **Quiz:** multiple choice with explanations. Missed questions become cards with one click.
- **Spaced-repetition review:** Again / Hard / Good / Easy (keys 1–4), scheduled from 10 minutes to months ahead.
- **⌨ Type your answer:** fill-in-the-blank answers are checked instantly on your device. Other answers are graded by AI on meaning, not exact wording; it tells you what you missed and suggests a grade (★).
- **💡 Ask AI about a card:** "Explain more", "Example", "Why it matters", or any question you type, answered from the original source. 📌 Pin a good answer to the card.

**Look and feel**
- **Neon dark theme** (default) with glass panels and gradient accents, plus a clean **light theme**. Switch with ☀/☾ in the top bar or popup, or choose *Match my system* in Settings.
- **Motion:** spring card flips, sliding card changes, a pop on correct quiz answers, a shake on wrong ones, a progress ring in Review, and confetti when you finish a session. All motion turns off if your system prefers reduced motion.
- **Study heatmap:** a calendar of your reviews over the last 6 months, with active days and your best streak. Each deck shows a progress ring for the share of cards you've studied.

**Habits**
- **Reading prompt (opt-in):** after you read about 70% of a long article, a small chip offers to make cards. You can turn it off for individual sites.
- The toolbar badge shows how many cards are due, and an optional reminder notification nudges you.
- **Library and stats:** cards due, reviewed today, accuracy, streak, mastered cards, and search.
- **Bring your own model:** Gemini (free tier), Claude, OpenAI, or any OpenAI-compatible endpoint, including local Ollama.
- **Your data stays local:** export decks to Anki, and back up or restore everything as JSON. Shortcut: **Alt+Shift+R**. Dark mode is supported.

## Install (2 minutes)

1. Unzip the folder.
2. Open `chrome://extensions` and switch on **Developer mode**.
3. Click **Load unpacked** and choose the `recall` folder.
4. In Settings, pick a provider and paste an API key. A free Gemini key: https://aistudio.google.com/apikey
5. Click **Test connection**, then pin Recall to the toolbar (puzzle-piece icon → 📌).

## How it works

```
popup / right-click / Alt+Shift+R / reading-prompt chip
        │
        ▼
background.js (service worker): readSource(tab)
  ├─ YouTube   → captions track (json3) or transcript panel   → text + timestamp anchors
  ├─ PDF/arXiv → offscreen.html runs pdf.js on the file        → text + page anchors, references stripped
  └─ web page  → selection or main <article>/<main> text
        │
  lib/llm.js   → prompt (strict JSON schema, cloze, "don't repeat existing cards") → Gemini / Claude / OpenAI
               → validate JSON (retry once)
               → ground quotes: exact match / best-matching sentence / drop if not found
  lib/sources.js → map each quote to its page number or timestamp
  lib/store.js → deck + cards in chrome.storage.local; source text stored separately (for Ask AI)
        │
        ▼
app.html: flashcards · quiz · review (lib/srs.js = SM-2, typed answers graded by AI) · library · card editor
```

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest: permissions, popup, context menu, shortcut |
| `background.js` | Source readers, generation job, deck merging, reading-prompt registration, alarms |
| `offscreen.html/js` | Runs pdf.js (service workers can't start its worker) |
| `content/prompt.js` | Opt-in "Finished reading?" chip |
| `lib/llm.js` | Prompts, provider calls, JSON validation, grounding, cloze parsing, answer grading |
| `lib/sources.js` | PDF/arXiv/YouTube detection, page/time anchors, deep links |
| `lib/srs.js` | Spaced-repetition scheduling (SM-2 variant) |
| `lib/store.js` | Decks, cards, sources, stats, badge, Anki export, backup |
| `popup.*`, `app.*`, `options.*` | User interface |
| `lib/theme.js`, `theme-init.js` | Dark/light theme, applied before first paint |
| `lib/confetti.js` | Session-complete confetti (canvas, no library) |
| `vendor/pdfjs/` | Mozilla pdf.js 6.2 (Apache-2.0) |

## Permissions

Recall asks for as little as possible. By default it can only read the tab you click it on, plus arXiv and your AI provider. It asks for more access only when you need it:
- Reading a PDF from a site other than arXiv triggers a one-time prompt for that site.
- Turning on the reading prompt asks for access to pages you read. It only checks page length and scroll position, and nothing is sent anywhere unless you click **Make cards**.

## Limits

- Scanned PDFs (images with no text layer) can't be read. Up to 80 pages are read per PDF.
- Local PDFs (`file://`) need **Allow access to file URLs** turned on for Recall in `chrome://extensions`.
- YouTube changes its page often. If a video's transcript can't be read, open the transcript panel under the video and try again, or select text instead.
- Chrome blocks extensions on `chrome://` pages and the Web Store.

---

## Demo video script (about 3½ minutes)

1. **Hook (10s).** "As a data scientist I read papers every week, and forget most of them. So I built Recall."
2. **arXiv paper (40s).** Open an arXiv abstract page. The popup says *"The full paper (PDF) behind this abstract"*. Choose 10 cards, Expert, focus "the method", then make the deck.
3. **Grounding (25s).** Flip a card and point at "From the page". Click **📍 Page 4** and the PDF opens on that page. "Every card is checked against the paper."
4. **Cloze + Ask AI (25s).** Show a fill-in-the-blank card. Click **💡 Explain more**, then **📌 Pin to card**.
5. **YouTube (25s).** On a lecture, click Recall → *"This video's transcript"*. Set **Save to** to the same deck. Show a card with **▶ 12:34** jumping to that moment.
6. **Review with typed answers (40s).** Turn on **Type answers**. Type a half-right answer and the AI says what you missed and suggests Hard ★. Type a fill-in-the-blank answer for an instant check.
7. **Edit (15s).** Press E, fix a card, add your own fill-in-the-blank card.
8. **Reading prompt (15s).** Scroll a long blog post and the "Finished reading?" chip appears.
9. **Library + badge (15s).** Show the study heatmap, deck rings, streak, the due count on the toolbar, and Export to Anki. Tap ☀ to show the light theme.
10. **Close (10s).** "Papers, posts and talks become things I actually remember. Works with Gemini's free tier, Claude, OpenAI, or a local model."
