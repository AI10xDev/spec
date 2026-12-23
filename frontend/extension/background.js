// @ts-nocheck — this script runs only in the Manifest V3 service worker.
let opening

async function openWorkspace() {
  const url = chrome.runtime.getURL("index.html")
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["TAB"], documentUrls: [url] })
  const existing = contexts.find(({ tabId, windowId }) => tabId >= 0 && windowId >= 0)
  if (existing) {
    try {
      await chrome.tabs.update(existing.tabId, { active: true })
      await chrome.windows.update(existing.windowId, { focused: true })
      return
    } catch { /* The tab may have closed after getContexts. */ }
  }
  await chrome.tabs.create({ url })
}

function activateWorkspace() {
  opening ??= openWorkspace().finally(() => { opening = undefined })
  return opening
}

chrome.action.onClicked.addListener(() => {
  void activateWorkspace().catch(() => console.error("Could not open the Spec workspace tab."))
})
