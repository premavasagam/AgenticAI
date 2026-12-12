# Recall – Turn Any Page into Flashcards

A Chrome extension that turns any article, paper or docs page (or just the part you select) into **AI-generated flashcards and a quiz**, then makes sure you remember it with **spaced repetition** (the SM-2 algorithm used by Anki).

> Read once, remember for months.

## Features

- **One click → study set.** Key takeaways, atomic flashcards and a multiple-choice quiz with explanations.
- **Study just a part.** Select text first, or right-click → *Recall: make flashcards from selection*.
- **Control the output.** Number of cards, level (beginner / intermediate / expert), and an optional focus ("the method", "exam topics").
- **Flip-card mode.** Space to flip, arrow keys to move, shuffle.
- **Quiz mode.** Instant feedback with explanations; questions you miss become flashcards with one click.
- **Spaced-repetition review.** Again / Hard / Good / Easy grading (keys 1–4) that schedules each card 10 minutes to months ahead.
- **Stays on your radar.** The toolbar badge shows how many cards are due, with an optional reminder notification.
- **Library and stats.** Cards due, reviewed today, accuracy, day streak, mastered cards, and search across all decks.
- **Bring your own model.** Google Gemini (free tier), Anthropic Claude, OpenAI, or any OpenAI-compatible endpoint (Groq, a local Ollama).
- **Your data stays yours.** Everything is stored locally. Export a deck to Anki, and back up or restore everything as JSON.
- Keyboard shortcut **Alt+Shift+R**, and dark mode.

## Install (2 minutes)

1. Unzip the folder.
2. Open `chrome://extensions` and switch on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `recall` folder.
4. The Settings page opens. Pick a provider and paste an API key. A free Gemini key: https://aistudio.google.com/apikey
5. Click **Test connection**, then pin Recall to the toolbar.

## How it works

```
popup / right-click / Alt+Shift+R
        │
        ▼
background.js (service worker)
  1. chrome.scripting → reads the selection or the main <article>/<main> text (skips nav and footers)
  2. lib/llm.js → prompt with strict JSON schema → Gemini / Claude / OpenAI
  3. parse + validate the JSON (drops malformed cards, retries once)
  4. lib/store.js → saves the deck to chrome.storage.local, updates the badge
  5. opens app.html#deck=<id>
        │
        ▼
app.html: flashcards · quiz · review (lib/srs.js = SM-2) · library
chrome.alarms every 30 min → badge count + "cards due" notification
```

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest: permissions, popup, context menu, shortcut |
| `background.js` | Page extraction, generation job, context menu, alarms, notifications |
| `lib/llm.js` | Prompt design, provider calls, JSON parsing and validation |
| `lib/srs.js` | Spaced-repetition scheduling (SM-2 variant) |
| `lib/store.js` | Decks, cards, stats, badge, Anki export |
| `popup.*` | Generate panel + due counter |
| `app.*` | Library, deck (flip cards / quiz / list) and review session |
| `options.*` | Provider, key, model, defaults, backup and restore |

## Limits

- Chrome blocks extensions from `chrome://` pages, the Web Store and its built-in PDF viewer. For arXiv papers, open the **HTML** version (arxiv.org/html/…) or select text.
- Very long pages are trimmed to about 24k characters. Select a section to focus on part of it.

---

## Demo video script (about 2½ minutes)

1. **Hook (10s).** "I read a lot of ML papers and docs, and forget most of it within a week. So I built Recall."
2. **Generate (30s).** Open a real article (for example Lilian Weng's blog or an arXiv HTML paper). Click the icon, choose 10 cards, Expert, focus "the method", then click **Make flashcards + quiz**. Show the spinner, then the deck opening.
3. **Takeaways + flip cards (20s).** Read a takeaway, flip a few cards with Space and the arrow keys.
4. **Quiz (30s).** Answer two questions and get one wrong on purpose to show the explanation. On the score screen, click **Add missed questions to review**.
5. **Selection mode (20s).** On another page, select one paragraph, right-click → *Recall: make flashcards from selection*.
6. **Review (30s).** Click Review and grade cards with 1–4. Point at the intervals (10m / 2d / 4d) and explain spaced repetition in one line.
7. **Library + badge (15s).** Show the stats, streak, the due count on the toolbar badge, and Export to Anki.
8. **Close (10s).** "Any page becomes something I actually remember. Works with Gemini's free tier, Claude, OpenAI, or a local model."
