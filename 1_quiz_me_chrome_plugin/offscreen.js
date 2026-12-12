// Offscreen document: reads PDFs with pdf.js (service workers can't start the pdf.js worker themselves).
import * as pdfjs from './vendor/pdfjs/pdf.min.js';

pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.js');

const MAX_PAGES = 80;

async function extractPdf(url) {
  let res;
  try {
    res = await fetch(url, { credentials: 'include' });
  } catch {
    if (url.startsWith('file:')) throw new Error('To read PDFs from your computer, turn on "Allow access to file URLs" for Recall in chrome://extensions.');
    throw new Error('Could not download the PDF. Check your connection, or open the Recall popup on this tab to allow access to the site.');
  }
  if (!res.ok) throw new Error(`Could not download the PDF (HTTP ${res.status}).`);
  const type = res.headers.get('content-type') || '';
  const data = new Uint8Array(await res.arrayBuffer());
  const isPdf = type.includes('pdf') || (data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46); // "%PDF"
  if (!isPdf) throw new Error('That link did not return a PDF.');

  const task = pdfjs.getDocument({ data, isEvalSupported: false, disableFontFace: true, verbosity: 0 });
  const doc = await task.promise;
  const meta = await doc.getMetadata().catch(() => null);
  const pages = [];
  const n = Math.min(doc.numPages, MAX_PAGES);
  for (let i = 1; i <= n; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    let s = '';
    for (const it of tc.items) {
      if (typeof it.str !== 'string') continue;
      s += it.str;
      if (it.hasEOL) {
        // undo end-of-line hyphenation ("atten-\ntion" → "attention")
        if (/[a-z]-$/.test(s)) s = s.slice(0, -1);
        else s += ' ';
      }
    }
    pages.push(s.replace(/\s+/g, ' ').trim());
    page.cleanup();
  }
  const title = (meta?.info?.Title || '').trim();
  const numPages = doc.numPages;
  await task.destroy().catch(() => {});
  return { pages, title, numPages, truncatedPages: numPages > n };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return;
  if (msg.type === 'pdf-extract') {
    extractPdf(msg.url).then(
      (r) => sendResponse({ ok: true, ...r }),
      (e) => sendResponse({ ok: false, error: e.message || String(e) })
    );
    return true;
  }
});
