// Paper Scout background worker.
// 1. Clicking the toolbar icon opens the agent in its own tab. The tab you were on is passed along, so the
//    agent can read it (read_page "current_page"), and an arXiv paper id is detected from the URL.
// 2. Weekly digest: a Chrome alarm fires every 7 days, checks arXiv for new papers (last 7 days) on your last
//    searched topic, and shows a notification. Clicking it opens Paper Scout with the list.
import { makeTools } from './lib/tools.js';

const WEEK_MIN = 7 * 24 * 60;
const ALARM = 'weekly-digest';

chrome.action.onClicked.addListener(async (tab) => {
  const params = new URLSearchParams();
  const m = (tab.url || '').match(/arxiv\.org\/(?:abs|pdf)\/([^\s?#]+?)(?:v\d+)?(?:\.pdf)?$/i);
  if (m) params.set('paper', m[1]);
  if (tab.id != null && /^https?:/i.test(tab.url || '')) { params.set('tab', String(tab.id)); params.set('from', tab.title || tab.url); }
  chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') + (params.size ? `?${params}` : '') });
});

async function ensureAlarm() {
  const { digestOn = true } = await chrome.storage.local.get('digestOn');
  const existing = await chrome.alarms.get(ALARM);
  if (digestOn && !existing) await chrome.alarms.create(ALARM, { delayInMinutes: WEEK_MIN, periodInMinutes: WEEK_MIN });
  if (!digestOn && existing) await chrome.alarms.clear(ALARM);
}
chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);
chrome.alarms.onAlarm.addListener((a) => { if (a.name === ALARM) runDigest(); });

export const topicLabel = (t) => (t.area ? t.area.replace(/_/g, ' ') : t.topic) + (t.keywords ? ` + ${t.keywords}` : '');

async function runDigest() {
  const { lastTopic } = await chrome.storage.local.get('lastTopic');
  if (!lastTopic) return { error: 'No topic yet. Search for a topic with the agent first, or type one in the Weekly digest box.' };
  const label = topicLabel(lastTopic);
  let result;
  try {
    result = await makeTools().latest_papers({ area: lastTopic.area || '', topic: lastTopic.area ? '' : lastTopic.topic, keywords: lastTopic.keywords || '', days_back: 7, max_results: 10 });
  } catch (e) {
    result = { count: 0, papers: [], note: e.message };
  }
  const digest = { label, topic: lastTopic, ran_at: new Date().toISOString(), count: result.count || 0, papers: result.papers || [], note: result.note || '' };
  await chrome.storage.local.set({ lastDigest: digest });
  chrome.notifications.create(`digest-${Date.now()}`, {
    type: 'basic', iconUrl: 'icons/icon128.png', priority: 1,
    title: 'Paper Scout: your weekly papers',
    message: digest.count ? `${digest.count} new paper${digest.count === 1 ? '' : 's'} on ${label} in the last 7 days. Click to see them.` : `No new papers on ${label} in the last 7 days.`
  });
  return digest;
}

chrome.notifications.onClicked.addListener((id) => {
  chrome.tabs.create({ url: chrome.runtime.getURL('panel.html?digest=1') });
  chrome.notifications.clear(id);
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.type === 'run-digest') { runDigest().then(reply, (e) => reply({ error: e.message })); return true; }
  if (msg.type === 'digest-setting') { chrome.storage.local.set({ digestOn: msg.on }).then(ensureAlarm).then(() => reply({ ok: true })); return true; }
  return false;
});
