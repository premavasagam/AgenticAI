// Reads the API key from extension/.env (this folder). The file is NOT listed in web_accessible_resources,
// so web pages cannot fetch it; only the extension's own pages can. A key saved in the panel is the fallback.
export async function loadEnv() {
  const env = {};
  try {
    const res = await fetch(chrome.runtime.getURL('.env'), { cache: 'no-store' });
    if (res.ok) {
      for (const line of (await res.text()).split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
        if (m && !line.trim().startsWith('#')) env[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
      }
      env.source = '.env';
    }
  } catch { /* no .env file */ }
  if (!env.GEMINI_API_KEY || env.GEMINI_API_KEY === 'your_key_here') {
    const { apiKey } = await chrome.storage.local.get('apiKey');
    if (apiKey) { env.GEMINI_API_KEY = apiKey; env.source = 'saved in this browser'; }
    else delete env.GEMINI_API_KEY;
  }
  return env;
}
