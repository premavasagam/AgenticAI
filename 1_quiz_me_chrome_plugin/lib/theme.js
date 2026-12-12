// Theme preference: 'dark' (default), 'light' or 'system'. Shared by every Recall page via localStorage.
const KEY = 'recall-theme';

export function getThemePref() {
  try { return localStorage.getItem(KEY) || 'dark'; } catch { return 'dark'; }
}

export function resolvedTheme(pref = getThemePref()) {
  return pref === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : pref;
}

export function applyTheme(pref = getThemePref()) {
  document.documentElement.setAttribute('data-theme', resolvedTheme(pref));
  document.querySelectorAll('[data-theme-btn]').forEach((b) => {
    const dark = resolvedTheme(pref) === 'dark';
    b.textContent = dark ? '☀' : '☾';
    b.title = dark ? 'Switch to light theme' : 'Switch to dark theme';
  });
}

export function setThemePref(pref) {
  try { localStorage.setItem(KEY, pref); } catch {}
  applyTheme(pref);
}

export function toggleTheme() {
  // flip what is on screen right now
  const shown = document.documentElement.getAttribute('data-theme') || resolvedTheme();
  setThemePref(shown === 'dark' ? 'light' : 'dark');
}

// Wire up any [data-theme-btn] buttons and keep open pages in sync.
export function initTheme() {
  applyTheme();
  document.querySelectorAll('[data-theme-btn]').forEach((b) => b.addEventListener('click', toggleTheme));
  window.addEventListener('storage', (e) => { if (e.key === KEY) applyTheme(); });
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { if (getThemePref() === 'system') applyTheme(); });
}
