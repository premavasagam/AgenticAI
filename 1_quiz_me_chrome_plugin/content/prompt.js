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
        .chip{font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#fff;color:#1f1d1a;border:1px solid #e7e1d7;
          border-radius:14px;box-shadow:0 10px 30px rgba(0,0,0,.15);padding:12px 14px;display:flex;align-items:center;gap:10px;max-width:360px;
          animation:in .35s cubic-bezier(.2,.8,.3,1)}
        @keyframes in{from{transform:translateY(16px);opacity:0}}
        img{width:28px;height:28px}
        .t b{display:block}
        .t span{color:#6f6a62;font-size:12px}
        button{font:600 13px inherit;border-radius:9px;padding:7px 12px;cursor:pointer;border:1px solid #e8590c;background:#e8590c;color:#fff;white-space:nowrap}
        .x{background:none;border:none;color:#6f6a62;padding:4px 6px;font-size:16px}
        .mute{background:none;border:none;color:#6f6a62;padding:0;font:12px inherit;text-decoration:underline;cursor:pointer}
        @media (prefers-color-scheme: dark){.chip{background:#211f1c;color:#f1ece4;border-color:#34312c}.t span,.x,.mute{color:#a49d92}}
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
