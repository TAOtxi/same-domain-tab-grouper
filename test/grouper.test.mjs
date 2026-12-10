import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { registerTabGrouper } from '../controller.mjs';
import { hostnameOf, soleSameHostGroup } from '../grouping.mjs';

const page = 'https://example.test/first';
const tab = (id, fields = {}) => ({ id, groupId: -1, pinned: false, windowId: 1, url: page, ...fields });
const member = (id, fields = {}) => tab(id, { groupId: 7, ...fields });

function event() {
  let listener;
  return { addListener(fn) { listener = fn; }, fire: (...args) => listener(...args) };
}

function fixture(existing = [member(10)]) {
  const state = new Map(existing.map((entry) => [entry.id, entry]));
  const markers = new Map();
  const calls = [];

  function worker() {
    const api = {
      storage: { session: {
        async get(key) { return { [key]: markers.get(key) }; },
        async set(values) { for (const [key, value] of Object.entries(values)) markers.set(key, value); },
        async remove(key) { markers.delete(key); },
      } },
      tabs: {
        onCreated: event(), onUpdated: event(), onRemoved: event(), onReplaced: event(),
        async get(id) { return { ...state.get(id) }; },
        async query({ windowId }) { return [...state.values()].filter((entry) => entry.windowId === windowId); },
        async group(options) { calls.push(options); },
      },
      webNavigation: { onCommitted: event() },
    };
    registerTabGrouper(api);
    return api;
  }

  let api = worker();
  return {
    calls, state, markers, restart() { api = worker(); },
    get api() { return api; },
    create(entry) { state.set(entry.id, entry); return api.tabs.onCreated.fire(entry); },
    update(tabId, change) {
      state.set(tabId, { ...state.get(tabId), ...change });
      return api.tabs.onUpdated.fire(tabId, change, state.get(tabId));
    },
    commit(tabId, url, fields = {}) {
      state.set(tabId, { ...state.get(tabId), url, pendingUrl: undefined });
      return api.webNavigation.onCommitted.fire({ tabId, frameId: 0, url, documentLifecycle: 'active', ...fields });
    },
  };
}

test('MV3 manifest declares a real module entry and only required permissions', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.type, 'module');
  assert.deepEqual(manifest.permissions, ['tabs', 'webNavigation', 'storage']);
  assert.equal(manifest.host_permissions, undefined);
  assert.match(readFileSync(new URL(`../${manifest.background.service_worker}`, import.meta.url), 'utf8'), /registerTabGrouper\(chrome\)/);
});

test('complete hostname ignores protocol, case and ports, but preserves subdomains', () => {
  assert.equal(hostnameOf('HTTP://EXAMPLE.TEST:345/path'), 'example.test');
  assert.equal(hostnameOf('https://sub.example.test'), 'sub.example.test');
  for (const url of [undefined, '', 'invalid', 'about:blank', 'chrome://newtab/', 'file:///a']) {
    assert.equal(hostnameOf(url), null);
  }
});

test('joins the sole group only when every member matches', () => {
  assert.equal(soleSameHostGroup(tab(1), [member(2), member(3, { url: 'http://EXAMPLE.test:8080' }), tab(4)]), 7);
  for (const url of [undefined, 'about:blank', 'https://other.test', 'https://sub.example.test']) {
    assert.equal(soleSameHostGroup(tab(1), [member(2), member(3, { url })]), null);
  }
});

test('no match or two matching groups blocks joining; other windows do not count', () => {
  assert.equal(soleSameHostGroup(tab(1), [tab(2)]), null);
  assert.equal(soleSameHostGroup(tab(1), [member(2, { windowId: 2 })]), null);
  assert.equal(soleSameHostGroup(tab(1), [member(2), member(3, { groupId: 9, windowId: 2 })]), 7);
  assert.equal(soleSameHostGroup(tab(1), [member(2), member(3, { groupId: 9 })]), null);
});

test('a unique match still joins when different-host and mixed-host groups coexist', async () => {
  const differentHost = member(10, { groupId: 8, url: 'https://other.test' });
  const mixedHost = [member(11, { groupId: 9 }), member(12, { groupId: 9, url: 'https://other.test' })];
  const matching = member(13);
  assert.equal(soleSameHostGroup(tab(1), [differentHost, matching]), 7);
  assert.equal(soleSameHostGroup(tab(1), [...mixedHost, matching]), 7);

  const f = fixture([differentHost, ...mixedHost, matching]);
  await f.create(tab(1, { url: 'about:blank' }));
  await f.commit(1, page);
  assert.deepEqual(f.calls, [{ tabIds: 1, groupId: 7 }]);
});

test('creation source is immaterial; eligibility and first valid top-level commit are what count', async () => {
  for (const source of [{}, { openerTabId: 44 }, { active: false }]) {
    const f = fixture();
    const requested = 'https://redirect.test/start';
    const create = f.create(tab(1, { url: 'about:blank', pendingUrl: requested, status: 'loading', ...source }));
    // Fire events without waiting on the asynchronous creation marker.
    const intermediate = f.update(1, { status: 'loading', pendingUrl: requested });
    const commit = f.commit(1, page, { transitionQualifiers: ['server_redirect'] });
    await Promise.all([create, intermediate, commit]);
    assert.deepEqual(f.calls, [{ tabIds: 1, groupId: 7 }]);
  }
});

test('blank page, subframe and prerender commits do not consume marker across worker restart', async () => {
  const f = fixture();
  await f.create(tab(1, { url: 'chrome://newtab/', status: 'complete' }));
  await f.commit(1, 'about:blank');
  await f.commit(1, page, { frameId: 3 });
  await f.commit(1, page, { documentLifecycle: 'prerender' });
  assert.deepEqual(f.calls, []);
  assert.deepEqual([...f.markers.values()], [true]);
  f.restart();
  await f.commit(1, page);
  assert.deepEqual(f.calls, [{ tabIds: 1, groupId: 7 }]);
  assert.equal(f.markers.size, 0);
});

test('existing and previously evaluated tabs are never regrouped, even after no initial match', async () => {
  const f = fixture([tab(9), member(10)]);
  await f.commit(9, page);
  await f.create(tab(1, { url: 'about:blank' }));
  await f.commit(1, 'https://other.test/');
  f.restart();
  await f.commit(1, page);
  assert.deepEqual(f.calls, []);
});

test('creation with an already complete document needs no new commit', async () => {
  const f = fixture();
  await f.create(tab(1, { status: 'complete' }));
  await f.commit(1, page);
  assert.deepEqual(f.calls, [{ tabIds: 1, groupId: 7 }]);
});

test('pinned, grouped or split tabs are excluded at creation and while waiting', async () => {
  for (const change of [{ pinned: true }, { groupId: 7 }, { splitViewId: 17 }]) {
    const f = fixture();
    await f.create(tab(1, change));
    await f.commit(1, page);
    await f.create(tab(2));
    await f.update(2, change);
    await f.update(2, { pinned: false, groupId: -1, splitViewId: -1 });
    await f.commit(2, page);
    assert.deepEqual(f.calls, []);
    assert.equal(f.markers.size, 0);
  }
});

test('cleanup applies to closed and replaced tabs; replacement IDs are not enrolled', async () => {
  const f = fixture();
  await f.create(tab(1));
  await f.api.tabs.onRemoved.fire(1);
  await f.create(tab(2));
  await f.api.tabs.onReplaced.fire(3, 2);
  await f.commit(3, page);
  assert.deepEqual(f.calls, []);
  assert.equal(f.markers.size, 0);
});

test('uses the window containing the new tab at decision time', async () => {
  const f = fixture([member(10), member(11, { windowId: 2, groupId: 13 })]);
  await f.create(tab(1));
  await f.update(1, { windowId: 2 });
  await f.commit(1, page);
  assert.deepEqual(f.calls, [{ tabIds: 1, groupId: 13 }]);
});

test('skips when a candidate leaves the window before the query returns', async () => {
  const f = fixture();
  const query = f.api.tabs.query;
  f.api.tabs.query = (options) => {
    f.state.set(1, tab(1, { windowId: 2 }));
    return query(options);
  };
  await f.create(tab(1));
  await f.commit(1, page);
  assert.deepEqual(f.calls, []);
});
