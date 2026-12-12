// Runs before first paint so pages never flash the wrong theme.
(function () {
  var pref = 'dark';
  try { pref = localStorage.getItem('recall-theme') || 'dark'; } catch (e) {}
  if (pref === 'system') pref = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', pref);
})();
