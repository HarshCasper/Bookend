// Service worker — only job is to open the viewer tab when the toolbar icon is clicked.
// All real work happens in viewer.html so we're not bound by the SW idle timeout.

const VIEWER_URL = chrome.runtime.getURL("viewer.html");

chrome.action.onClicked.addListener(async () => {
  const existing = await chrome.tabs.query({ url: VIEWER_URL });
  if (existing.length > 0) {
    await chrome.tabs.update(existing[0].id, { active: true });
    await chrome.windows.update(existing[0].windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url: VIEWER_URL });
});

// First install: open options so the user can paste their Gemini key.
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") {
    chrome.runtime.openOptionsPage();
  }
});
