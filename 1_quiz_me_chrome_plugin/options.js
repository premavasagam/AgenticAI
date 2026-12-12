import { getSettings, saveSettings, updateBadge, exportAll } from './lib/store.js';
import { PROVIDERS, generateStudySet } from './lib/llm.js';
import { initTheme, getThemePref, setThemePref } from './lib/theme.js';

initTheme();
document.getElementById('theme').value = getThemePref();
document.getElementById('theme').addEventListener('change', (e) => setThemePref(e.target.value));

const $ = (id) => document.getElementById(id);
const fields = ['provider', 'apiKey', 'model', 'baseUrl', 'count', 'difficulty'];

function msg(text, cls = '') { $('msg').textContent = text; $('msg').className = cls; }

function syncProvider() {
  const p = PROVIDERS[$('provider').value];
  $('model').placeholder = p.defaultModel;
  $('keyLink').href = p.keyUrl;
  $('baseUrlRow').classList.toggle('hidden', $('provider').value !== 'openai');
}

async function load() {
  const s = await getSettings();
  for (const f of fields) $(f).value = s[f];
  $('dailyReminder').checked = s.dailyReminder;
  $('readingPrompt').checked = s.readingPrompt && (await chrome.permissions.contains({ origins: ['<all_urls>'] }));
  renderMuted(s.mutedHosts);
  syncProvider();
}

function renderMuted(hosts) {
  $('mutedRow').classList.toggle('hidden', !hosts.length);
  $('muted').textContent = hosts.join(', ');
}

$('readingPrompt').addEventListener('change', async (e) => {
  if (e.target.checked) {
    // first await in the click: Chrome shows the permission prompt
    const ok = await chrome.permissions.request({ origins: ['<all_urls>'] });
    if (!ok) { e.target.checked = false; msg('The reading prompt needs access to the pages you read.', 'err'); return; }
  }
  await saveSettings({ readingPrompt: e.target.checked });
  const r = await chrome.runtime.sendMessage({ type: 'sync-reading-prompt' });
  msg(r?.ok ? (e.target.checked ? 'Reading prompt on ✓ (reload open tabs to see it)' : 'Reading prompt off') : r?.error || 'Could not update', r?.ok ? 'ok' : 'err');
});
$('clearMuted').addEventListener('click', async () => { await saveSettings({ mutedHosts: [] }); renderMuted([]); msg('Cleared ✓', 'ok'); });

async function save() {
  const patch = Object.fromEntries(fields.map((f) => [f, $(f).value.trim()]));
  patch.count = Number(patch.count);
  patch.dailyReminder = $('dailyReminder').checked;
  // custom endpoints (Ollama, Groq…) need permission for that origin
  if (patch.provider === 'openai' && patch.baseUrl) {
    try {
      const origin = new URL(patch.baseUrl).origin + '/*';
      const ok = await chrome.permissions.request({ origins: [origin] });
      if (!ok) { msg('Permission for that URL was declined.', 'err'); return false; }
    } catch { msg('Base URL is not a valid URL.', 'err'); return false; }
  }
  await saveSettings(patch);
  msg('Saved ✓', 'ok');
  return true;
}

$('provider').addEventListener('change', () => { $('model').value = ''; syncProvider(); });
$('save').addEventListener('click', save);
$('test').addEventListener('click', async () => {
  if (!(await save())) return;
  msg('Testing…');
  $('test').disabled = true;
  try {
    const set = await generateStudySet(await getSettings(), {
      title: 'Test',
      text: 'Spaced repetition is a learning technique where reviews of material are spaced out over increasing intervals. Each successful recall makes the memory more durable, so the next review can wait longer. Failed recalls reset the interval. The SM-2 algorithm, used by Anki, adjusts an ease factor for each card based on how hard it was to remember.',
      count: 2
    });
    msg(`Works ✓ (got “${set.cards[0].front}”)`, 'ok');
  } catch (e) {
    msg(e.message === 'NO_KEY' ? 'Add an API key first.' : e.message, 'err');
  } finally {
    $('test').disabled = false;
  }
});

$('backup').addEventListener('click', async () => {
  const data = await exportAll();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  a.download = `recall-backup-${new Date().toLocaleDateString('en-CA')}.json`;
  a.click();
});
$('restore').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'recall' || typeof data.decks !== 'object') throw new Error();
    const { decks = {} } = await chrome.storage.local.get('decks');
    await chrome.storage.local.set({ decks: { ...decks, ...data.decks }, ...(data.stats ? { stats: data.stats } : {}), ...(data.texts || {}) });
    await updateBadge();
    msg(`Restored ${Object.keys(data.decks).length} decks ✓`, 'ok');
  } catch {
    msg("That file isn't a Recall backup.", 'err');
  }
});

load();
