// Recall reading prompt: after you've read ~70% of a long article, offer to make flashcards.
// Only runs if you turn it on in Recall settings.
(() => {
  if (window.__recallPrompt || window.top !== window) return;
  window.__recallPrompt = true;

  const MIN_WORDS = 1200;
  const root = document.querySelector('article, main, [role="main"]') || document.body;
  const words = (root?.innerText || '').split(/\s+/).filter(Boolean).length;
  if (words < MIN_WORDS) return;

  let shown = false;
  chrome.runtime.sendMessage({ type: 'prompt-check', url: location.href }, (r) => {
    if (chrome.runtime.lastError || !r?.show) return;
    const onScroll = () => {
      const doc = document.documentElement;
      const pct = (window.scrollY + window.innerHeight) / Math.max(1, doc.scrollHeight);
      if (pct > 0.7 && !shown) { shown = true; window.removeEventListener('scroll', onScroll); show(); }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
  });

  function show() {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'closed' });
    const mins = Math.max(1, Math.round(words / 230));
    shadow.innerHTML = `
      <style>
        .chip{font:14px/1.4 "Segoe UI Variable Text","SF Pro Text",Inter,system-ui,sans-serif;color:#eceef6;
          background:rgba(13,15,24,.82);backdrop-filter:blur(16px) saturate(1.3);border:1px solid rgba(139,123,255,.45);
          border-radius:16px;box-shadow:0 0 0 1px rgba(34,211,238,.08),0 16px 40px rgba(0,0,0,.45),0 0 30px rgba(124,92,255,.35);
          padding:12px 14px;display:flex;align-items:center;gap:11px;max-width:380px;animation:in .5s cubic-bezier(.34,1.56,.64,1)}
        @keyframes in{from{transform:translateY(24px) scale(.96);opacity:0}}
        img{width:30px;height:30px;filter:drop-shadow(0 0 8px rgba(124,92,255,.7))}
        .t b{display:block;font-weight:700}
        .t span{color:#a3a9c2;font-size:12px}
        button{font:600 13px inherit;border-radius:10px;padding:8px 13px;cursor:pointer;border:none;color:#fff;white-space:nowrap;
          background:linear-gradient(135deg,#7c5cff,#22d3ee);box-shadow:0 0 18px rgba(124,92,255,.5)}
        button:hover{filter:brightness(1.1)}
        .x{background:none;box-shadow:none;color:#8b91a8;padding:4px 6px;font-size:17px}
        .mute{background:none;box-shadow:none;color:#8b91a8;padding:0;font:12px inherit;text-decoration:underline;cursor:pointer}
      </style>
      <div class="chip">
        <img src="${chrome.runtime.getURL('icons/icon48.png')}" alt="">
        <div class="t"><b>Finished reading?</b><span>Lock in this ${mins}-min read with flashcards. <button class="mute">Not on this site</button></span></div>
        <button class="go">Make cards</button>
        <button class="x" title="Dismiss">×</button>
      </div>`;
    const $ = (s) => shadow.querySelector(s);
    $('.x').onclick = () => host.remove();
    $('.mute').onclick = () => { chrome.runtime.sendMessage({ type: 'mute-host', host: location.hostname }); host.remove(); };
    $('.go').onclick = () => {
      $('.go').disabled = true;
      $('.go').textContent = 'Working…';
      $('.t').innerHTML = '<b>Making your cards</b><span>A new tab opens when they are ready.</span>';
      chrome.runtime.sendMessage({ type: 'generate-here' }, (r) => {
        if (r?.ok) host.remove();
        else { $('.go').textContent = 'Try again'; $('.go').disabled = false; $('.t').innerHTML = '<b>Something went wrong</b><span></span>'; $('.t span').textContent = r?.error || ''; }
      });
    };
    document.documentElement.appendChild(host);
  }
})();
