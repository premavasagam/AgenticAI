// LLM layer: prompts, provider calls, JSON validation, and grounding of source quotes.

export const PROVIDERS = {
  gemini: { label: 'Google Gemini', defaultModel: 'gemini-2.5-flash', keyUrl: 'https://aistudio.google.com/apikey' },
  anthropic: { label: 'Anthropic Claude', defaultModel: 'claude-haiku-5-5', keyUrl: 'https://console.anthropic.com/settings/keys' },
  openai: { label: 'OpenAI / compatible', defaultModel: 'gpt-4o-mini', keyUrl: 'https://platform.openai.com/api-keys' }
};

export const MAX_CHARS = 24000; // small/local models
export const LARGE_CHARS = 120000; // hosted models with long context (a full paper)

export function contextLimit(settings = {}) {
  return settings.provider === 'openai' && settings.baseUrl ? MAX_CHARS : LARGE_CHARS;
}

const STUDY_SYSTEM = `You are an expert teacher who writes study material that makes knowledge stick.
You turn source text into atomic flashcards and a multiple-choice quiz.
Rules:
- Use ONLY facts from the source. Never invent numbers, names or claims.
- Cover the WHOLE source (for a paper: problem, method, key results, limitations), not just the beginning.
- One idea per flashcard. Fronts are specific questions (not "What is discussed?"). Backs are at most 2 short sentences.
- Every card has a "quote": one sentence copied WORD FOR WORD from the source that supports the answer. Do not paraphrase it.
- About one third of the cards are fill-in-the-blank: add "cloze": one sentence with the single key term wrapped in {{double braces}}, e.g. "Attention scores are divided by {{the square root of d_k}} to keep the softmax from saturating." Hide a meaningful term, never a filler word.
- Mix card types: definitions, "why", "how", comparisons, and applying an idea to a new case.
- Skip trivia (author names, dates, navigation text, ads) unless central to the content.
- Quiz distractors must be plausible and roughly the same length as the correct answer.
- Reply with JSON only, no markdown fences.`;

const TUTOR_SYSTEM = `You are a patient tutor helping someone study a flashcard.
Answer in plain text, at most 120 words. Short "- " bullet lines are fine; no headings, no markdown bold.
Base your answer on the SOURCE when it covers the question. If the source does not cover it, say "Not in the source:" and then answer briefly from general knowledge.`;

const KIND_LABEL = { pdf: 'PDF document (likely a research paper)', youtube: 'YouTube video transcript (spoken, may lack punctuation)', page: 'web page', selection: 'passage the learner selected' };

export function buildPrompt({ text, title, url, count = 10, difficulty = 'intermediate', focus = '', kind = 'page', limit = MAX_CHARS, existingFronts = [] }) {
  const quizCount = Math.max(3, Math.ceil(count / 2));
  const clipped = text.length > limit ? text.slice(0, limit) + '\n[...truncated]' : text;
  const existing = existingFronts.length
    ? `\nThe learner's deck already has these cards. Do NOT repeat or rephrase them; cover new ideas:\n${existingFronts.slice(0, 80).map((f) => '- ' + f).join('\n')}\n`
    : '';
  return `Create study material from the source below.

Source type: ${KIND_LABEL[kind] || 'web page'}
Learner level: ${difficulty}
Flashcards: exactly ${count}
Quiz questions: exactly ${quizCount}
${focus ? `Focus especially on: ${focus}\n` : ''}${existing}
Return JSON with this exact shape:
{
  "title": "short deck title (max 8 words)",
  "summary": ["3 to 5 key takeaways, one sentence each"],
  "cards": [{"front": "question", "back": "answer", "tag": "one-word topic", "quote": "exact sentence from the source", "cloze": "optional: sentence with {{hidden term}}"}],
  "quiz": [{"question": "...", "options": ["A", "B", "C", "D"], "answer": 0, "explanation": "why the answer is right"}]
}
"answer" is the 0-based index of the correct option. Vary the position of the correct option.

SOURCE TITLE: ${title || 'Untitled'}
SOURCE URL: ${url || 'n/a'}
SOURCE TEXT:
"""
${clipped}
"""`;
}

// Models sometimes wrap JSON in fences or add chatter; pull out the outermost object.
export function parseJSON(raw) {
  if (!raw) throw new Error('The model returned an empty response.');
  const s = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('The model did not return JSON.');
  return JSON.parse(s.slice(start, end + 1));
}

// "Scaled by {{√d_k}} to …" → a cloze card. Exactly one {{…}} is required.
export function parseCloze(s) {
  if (typeof s !== 'string') return null;
  const m = s.match(/\{\{([^{}]+)\}\}/g);
  if (!m || m.length !== 1) return null;
  const answer = m[0].slice(2, -2).trim();
  if (!answer) return null;
  const sentence = s.trim();
  return { cloze: sentence, front: sentence.replace(/\{\{[^{}]+\}\}/, '_____'), back: answer };
}

export function validateStudySet(obj) {
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const cards = (Array.isArray(obj.cards) ? obj.cards : [])
    .map((c) => {
      const base = { front: str(c.front), back: str(c.back), tag: str(c.tag).toLowerCase(), quote: str(c.quote) };
      const cz = parseCloze(c.cloze) || parseCloze(c.front);
      return cz ? { ...base, ...cz } : base;
    })
    .filter((c) => c.front && c.back);
  const quiz = (Array.isArray(obj.quiz) ? obj.quiz : [])
    .map((q) => ({
      question: str(q.question),
      options: Array.isArray(q.options) ? q.options.map(str).filter(Boolean) : [],
      answer: Number(q.answer),
      explanation: str(q.explanation)
    }))
    .filter((q) => q.question && q.options.length >= 2 && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < q.options.length);
  if (!cards.length) throw new Error('No usable flashcards came back. Try again or select a clearer section of the page.');
  return {
    title: str(obj.title) || 'Untitled deck',
    summary: (Array.isArray(obj.summary) ? obj.summary : []).map(str).filter(Boolean).slice(0, 6),
    cards,
    quiz
  };
}

// ---------- grounding: make sure every quote really exists on the page ----------
// Curly quotes/dashes → straight, case-folded. Each replacement is 1 char → 1 char so indices stay aligned.
export const fold = (s) => s.replace(/[“”„]/g, '"').replace(/[‘’]/g, "'").replace(/[–—]/g, '-').toLowerCase();
const words = (s) => fold(s).match(/[a-z0-9À-￿]+/g) || [];

export function groundQuote(quote, sourceText) {
  if (!quote || !sourceText) return null;
  const q = fold(quote.replace(/\s+/g, ' ').trim()).replace(/^["']|["']$/g, '');
  const sentences = sourceText.split(/(?<=[.!?])\s+|\n+/).map((s) => s.replace(/\s+/g, ' ').trim()).filter((s) => s.length > 15);

  // 1) exact (case/whitespace/quote-style insensitive): return the page's own wording
  for (const s of sentences) {
    const i = fold(s).indexOf(q);
    if (i !== -1) return { text: s.slice(i, i + q.length), exact: true };
  }
  // 2) the model paraphrased a little: take the page sentence that shares the most words
  const qw = new Set(words(q));
  if (qw.size < 4) return null;
  let best = null, bestScore = 0;
  for (const s of sentences) {
    const sw = new Set(words(s));
    let hit = 0;
    for (const w of qw) if (sw.has(w)) hit++;
    const score = hit / qw.size;
    if (score > bestScore) { bestScore = score; best = s; }
  }
  if (best && bestScore >= 0.6) return { text: best.length > 400 ? best.slice(0, 400) : best, exact: false };
  return null; // not on the page: drop it rather than show a made-up quote
}

// locate(text, anchors, quote) is passed in for PDFs/videos to attach a page number or timestamp.
export function groundCards(cards, sourceText, locateFn = null) {
  let grounded = 0;
  const out = cards.map((c) => {
    const g = groundQuote(c.quote, sourceText);
    if (g) grounded++;
    const card = { ...c, quote: g ? g.text : '' };
    if (g && locateFn) {
      const loc = locateFn(g.text);
      if (loc) card.loc = loc;
    }
    return card;
  });
  return { cards: out, grounded };
}

// Chrome "text fragment" link: opens the page scrolled to the sentence with it highlighted.
export function textFragmentUrl(url, quote) {
  if (!url || !quote) return url;
  const enc = (s) => encodeURIComponent(s).replace(/-/g, '%2D');
  const w = quote.replace(/\s+/g, ' ').trim().split(' ');
  const frag = w.length <= 8 ? enc(w.join(' ')) : `${enc(w.slice(0, 4).join(' '))},${enc(w.slice(-4).join(' '))}`;
  return url.split('#')[0] + '#:~:text=' + frag;
}

// ---------- providers ----------
async function postJSON(url, headers, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || res.statusText;
    throw new Error(`API error ${res.status}: ${msg}`);
  }
  return data;
}

async function callGemini({ apiKey, model }, { system, prompt, json }) {
  const data = await postJSON(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    { 'x-goog-api-key': apiKey },
    {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.4, ...(json ? { responseMimeType: 'application/json' } : {}) }
    }
  );
  return (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
}

async function callAnthropic({ apiKey, model }, { system, prompt }) {
  const data = await postJSON(
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
    { model, max_tokens: 8000, system, messages: [{ role: 'user', content: prompt }] }
  );
  return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

async function callOpenAI({ apiKey, model, baseUrl }, { system, prompt, json }) {
  const base = (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const data = await postJSON(
    `${base}/chat/completions`,
    apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    {
      model,
      temperature: 0.4,
      ...(json ? { response_format: { type: 'json_object' } } : {}),
      messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }]
    }
  );
  return data.choices?.[0]?.message?.content || '';
}

function config(settings) {
  const provider = settings.provider || 'gemini';
  if (!settings.apiKey && provider !== 'openai') throw new Error('NO_KEY');
  return {
    call: { gemini: callGemini, anthropic: callAnthropic, openai: callOpenAI }[provider],
    cfg: { apiKey: settings.apiKey, model: settings.model || PROVIDERS[provider].defaultModel, baseUrl: settings.baseUrl }
  };
}

export async function generateStudySet(settings, input) {
  const { call, cfg } = config(settings);
  const prompt = buildPrompt({ ...input, limit: contextLimit(settings) });
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await call(cfg, { system: STUDY_SYSTEM, prompt, json: true });
      return validateStudySet(parseJSON(raw));
    } catch (e) {
      lastErr = e;
      if (/API error 4(0[0-3])/.test(e.message)) break; // auth / bad request: retrying won't help
    }
  }
  throw lastErr;
}

export const ASK_PRESETS = {
  explain: 'Explain this in more depth, in simpler words, so it really clicks.',
  example: 'Give one concrete, realistic example of this idea in action.',
  why: 'Why does this matter? How does it connect to the bigger picture of the source?'
};

export async function askAboutCard(settings, { card, question, sourceText, deckTitle }) {
  const { call, cfg } = config(settings);
  const src = (sourceText || '').slice(0, contextLimit(settings));
  const prompt = `DECK: ${deckTitle || ''}
FLASHCARD
Q: ${card.front}
A: ${card.back}
${card.quote ? `Supporting sentence: "${card.quote}"\n` : ''}
LEARNER'S QUESTION: ${question}

SOURCE:
"""
${src || '(the original page text was not saved for this deck)'}
"""`;
  const raw = await call(cfg, { system: TUTOR_SYSTEM, prompt, json: false });
  const text = raw.trim();
  if (!text) throw new Error('The model returned an empty answer. Try again.');
  return text;
}

// ---------- typed answers ----------
const GRADER_SYSTEM = `You grade a learner's typed answer to a flashcard.
Judge meaning, not wording: synonyms, paraphrases and minor typos are fine. Missing the key idea is not.
Reply with JSON only:
{"verdict": "correct" | "partial" | "incorrect",
 "score": 0-100,
 "feedback": "1-2 short sentences to the learner (use 'you'); say what was right and what was missing",
 "missing": ["key idea the learner left out"],
 "grade": 1 | 2 | 3 | 4}
grade: 1 = wrong or blank, 2 = partly right, 3 = right, 4 = right, complete and precise.`;

const normAnswer = (s) => fold(String(s || '')).replace(/[^a-z0-9À-￿]+/g, ' ').trim();

export function similarity(a, b) {
  a = normAnswer(a); b = normAnswer(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return 1 - dp[a.length][b.length] / Math.max(a.length, b.length);
}

// Cloze answers are short terms: check them locally first (instant, free).
export function checkClozeLocally(card, answer) {
  if (!card.cloze) return null;
  const sim = similarity(answer, card.back);
  if (sim >= 0.85) return { verdict: 'correct', score: Math.round(sim * 100), feedback: sim === 1 ? 'Exactly right.' : `Close enough. The exact term is “${card.back}”.`, missing: [], grade: 3, local: true };
  return null;
}

export async function gradeAnswer(settings, { card, answer }) {
  if (!answer.trim()) return { verdict: 'incorrect', score: 0, feedback: 'No answer this time. Read the answer and try to recall it next round.', missing: [], grade: 1, local: true };
  const local = checkClozeLocally(card, answer);
  if (local) return local;
  const { call, cfg } = config(settings);
  const prompt = `FLASHCARD QUESTION: ${card.front}
EXPECTED ANSWER: ${card.back}
${card.quote ? `SOURCE SENTENCE: ${card.quote}\n` : ''}LEARNER'S ANSWER: ${answer}`;
  const raw = await call(cfg, { system: GRADER_SYSTEM, prompt, json: true });
  const r = parseJSON(raw);
  const grade = [1, 2, 3, 4].includes(Number(r.grade)) ? Number(r.grade) : r.verdict === 'correct' ? 3 : r.verdict === 'partial' ? 2 : 1;
  return {
    verdict: ['correct', 'partial', 'incorrect'].includes(r.verdict) ? r.verdict : grade >= 3 ? 'correct' : grade === 2 ? 'partial' : 'incorrect',
    score: Math.max(0, Math.min(100, Number(r.score) || 0)),
    feedback: String(r.feedback || '').trim(),
    missing: Array.isArray(r.missing) ? r.missing.map(String).filter(Boolean).slice(0, 4) : [],
    grade
  };
}
