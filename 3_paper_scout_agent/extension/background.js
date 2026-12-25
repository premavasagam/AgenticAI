// Clicking the toolbar icon opens the agent in its own tab (an agent run can take a minute, so a popup
// that closes on blur would cut it off). If you are on an arXiv paper page, its id is passed along.
chrome.action.onClicked.addListener(async (tab) => {
  const m = (tab.url || '').match(/arxiv\.org\/(?:abs|pdf)\/([^\s?#]+?)(?:v\d+)?(?:\.pdf)?$/i);
  const url = chrome.runtime.getURL('panel.html') + (m ? `?paper=${encodeURIComponent(m[1])}` : '');
  chrome.tabs.create({ url });
});
