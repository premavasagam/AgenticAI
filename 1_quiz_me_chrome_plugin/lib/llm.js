// LLM layer: builds the prompt, calls the chosen provider, and validates the JSON it returns.

export const PROVIDERS = {
  gemini: { label: 'Google Gemini', defaultModel: 'gemini-2.5-flash', keyUrl: 'https://aistudio.google.com/apikey' },
  anthropic: { label: 'Anthropic Claude', defaultModel: 'claude-haiku-5-5', keyUrl: 'https://console.anthropic.com/settings/keys' },
  openai: { label: 'OpenAI / compatible', defaultModel: 'gpt-4o-mini', keyUrl: 'https://platform.openai.com/api-keys' }
};

const MAX_CHARS = 24000;

const SYSTEM = `You are an expert teacher who writes study material that makes knowledge stick.
You turn source text into atomic flashcards and a multiple-choice quiz.
Rules:
- Use ONLY facts from the source. Never invent numbers, names or claims.
- One idea per flashcard. Fronts are specific questions (not "What is discussed?"). Backs are at most 2 short sentences.
- Mix card types: definitions, "why", "how", comparisons, and applying an idea to a new case.
- Skip trivia (author names, dates, navigation text, ads) unless central to the content.
- Quiz distractors must be plausible and roughly the same length as the correct answer.
- Reply with JSON only, no markdown fences.`;

export function buildPrompt({ text, title, url, count = 10, difficulty = 'intermediate', focus = '' }) {
  const quizCount = Math.max(3, Math.ceil(count / 2));
  const clipped = text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) + '\n[...truncated]' : text;
  return `Create study material from the source below.

Learner level: ${difficulty}
Flashcards: exactly ${count}
Quiz questions: exactly ${quizCount}
${focus ? `Focus especially on: ${focus}\n` : ''}
Return JSON with this exact shape:
{
  "title": "short deck title (max 8 words)",
  "summary": ["3 to 5 key takeaways, one sentence each"],
  "cards": [{"front": "question", "back": "answer", "tag": "one-word topic"}],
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
  let s = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('The model did not return JSON.');
  return JSON.parse(s.slice(start, end + 1));
}

export function validateStudySet(obj) {
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const cards = (Array.isArray(obj.cards) ? obj.cards : [])
    .map((c) => ({ front: str(c.front), back: str(c.back), tag: str(c.tag).toLowerCase() }))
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

async function postJSON(url, headers, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || res.statusText;
    throw new Error(`API error ${res.status}: ${msg}`);
  }
  return data;
}

async function callGemini({ apiKey, model }, prompt) {
  const data = await postJSON(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    { 'x-goog-api-key': apiKey },
    {
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.4 }
    }
  );
  return (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
}

async function callAnthropic({ apiKey, model }, prompt) {
  const data = await postJSON(
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
    { model, max_tokens: 8000, system: SYSTEM, messages: [{ role: 'user', content: prompt }] }
  );
  return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

async function callOpenAI({ apiKey, model, baseUrl }, prompt) {
  const base = (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const data = await postJSON(
    `${base}/chat/completions`,
    apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    {
      model,
      temperature: 0.4,
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }]
    }
  );
  return data.choices?.[0]?.message?.content || '';
}

export async function generateStudySet(settings, input) {
  const provider = settings.provider || 'gemini';
  const cfg = {
    apiKey: settings.apiKey,
    model: settings.model || PROVIDERS[provider].defaultModel,
    baseUrl: settings.baseUrl
  };
  if (!cfg.apiKey && provider !== 'openai') throw new Error('NO_KEY');
  const prompt = buildPrompt(input);
  const call = { gemini: callGemini, anthropic: callAnthropic, openai: callOpenAI }[provider];
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await call(cfg, prompt);
      return validateStudySet(parseJSON(raw));
    } catch (e) {
      lastErr = e;
      if (/API error 4(0[0-3])/.test(e.message)) break; // auth / bad request: retrying won't help
    }
  }
  throw lastErr;
}
