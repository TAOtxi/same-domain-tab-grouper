import { hostnameOf, isEligible, soleSameHostGroup } from './grouping.mjs';

export function registerTabGrouper(chrome) {
  const storage = chrome.storage.session;
  const pendingKey = (id) => `awaiting-first-page:${id}`;
  const pendingOperations = new Map();

  // Serialize events for each tab (in particular, do not read storage before
  // onCreated has finished writing). Listeners are installed synchronously.
  function enqueue(tabId, operation) {
    const previous = pendingOperations.get(tabId) ?? Promise.resolve();
    const next = previous.then(operation).catch(() => {
      // Chrome may reject if a tab/window/group closes or is being dragged.
      // Fail closed; don't log URLs or retry on a later page.
    });
    pendingOperations.set(tabId, next);
    void next.then(() => {
      if (pendingOperations.get(tabId) === next) pendingOperations.delete(tabId);
    });
    return next;
  }

  async function decide(tabId, committedUrl) {
    // Consume before any decision, even when no group qualifies. The session
    // marker intentionally holds no URLs and survives idle worker shutdown.
    const key = pendingKey(tabId);
    if (!(await storage.get(key))[key]) return;
    await storage.remove(key);

    const current = await chrome.tabs.get(tabId);
    if (!isEligible(current) || current.url !== committedUrl || current.pendingUrl) return;
    const nearby = await chrome.tabs.query({ windowId: current.windowId });
    // Validate the candidate and members using the same window snapshot. In
    // particular, never let tabs.group move a tab that was dragged elsewhere.
    const candidate = nearby.find((tab) => tab.id === tabId && tab.windowId === current.windowId);
    if (!isEligible(candidate) || candidate.url !== committedUrl || candidate.pendingUrl) return;
    const groupId = soleSameHostGroup(candidate, nearby);
    if (groupId !== null) await chrome.tabs.group({ tabIds: tabId, groupId });
  }

  chrome.tabs.onCreated.addListener((tab) => {
    if (!Number.isInteger(tab.id) || tab.id < 0 || !isEligible(tab)) return;
    return enqueue(tab.id, async () => {
      await storage.set({ [pendingKey(tab.id)]: true });
      // Some tab creation paths already carry a finished document. Never use
      // a provisional URL here; normal navigations use onCommitted below.
      if (tab.status === 'complete' && !tab.pendingUrl && hostnameOf(tab.url)) {
        await decide(tab.id, tab.url);
      }
    });
  });

  chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, url, documentLifecycle }) => {
    if (tabId < 0 || frameId !== 0 || (documentLifecycle && documentLifecycle !== 'active') || !hostnameOf(url)) return;
    return enqueue(tabId, () => decide(tabId, url));
  }, { url: [{ schemes: ['http', 'https'] }] });

  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.pinned === true || (Number.isInteger(change.groupId) && change.groupId >= 0) || change.splitViewId >= 0) {
      return enqueue(tabId, () => storage.remove(pendingKey(tabId)));
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => enqueue(tabId, () => storage.remove(pendingKey(tabId))));
  // Replacing a tab (including prerender swaps) isn't a new tab. Never
  // enroll the replacement ID and discard state for the obsolete ID.
  chrome.tabs.onReplaced.addListener((_addedTabId, removedTabId) => (
    enqueue(removedTabId, () => storage.remove(pendingKey(removedTabId)))
  ));
}
