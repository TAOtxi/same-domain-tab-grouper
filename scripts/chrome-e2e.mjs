// Node 22+; use a fresh Chrome profile and the local CDP pipe (no debugging port).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const chrome = process.env.CHROME_BIN ?? (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
const path = fileURLToPath(new URL('../', import.meta.url));
const profile = await mkdtemp(join(tmpdir(), 'sdg-chrome-e2e-'));
let browser, stopped, server;
let stderr = '', stage = 'start Chrome';
const pending = new Map();
let seq = 0;

async function until(label, fn, timeout = 10_000) {
  const end = performance.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await delay(100);
  } while (performance.now() < end);
  throw new Error(`Timed out: ${label}`);
}

function cdp(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    if (browser.exitCode !== null || browser.signalCode !== null) return reject(new Error('Chrome exited'));
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP timeout: ${method}`));
    }, 10_000);
    pending.set(id, (error, result) => {
      clearTimeout(timer);
      if (error) reject(new Error(`${method}: ${error.message}`));
      else resolve(result);
    });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
}

try {
  browser = spawn(chrome, [
    `--user-data-dir=${profile}`, '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--headless', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  stopped = new Promise((resolve) => {
    const onStop = (error) => {
      for (const [id, done] of pending) {
        pending.delete(id);
        done(error);
      }
      resolve();
    };
    browser.once('error', onStop);
    browser.once('exit', (code, signal) => onStop(new Error(`Chrome exited (${code ?? signal})`)));
  });
  browser.stderr.on('data', (data) => { stderr = (stderr + data).slice(-30_000); });
  browser.stdio[3].on('error', () => {}); // Browser exit rejects outstanding CDP commands.
  let buffer = '';
  browser.stdio[4].setEncoding('utf8');
  browser.stdio[4].on('data', (data) => {
    buffer += data;
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const done = pending.get(message.id);
      if (done) {
        pending.delete(message.id);
        done(message.error, message.result);
      }
    }
  });

  console.log((await cdp('Browser.getVersion')).product);
  stage = 'start loopback fixture server';
  server = createServer((req, res) => {
    const port = server.address().port;
    if (req.url === '/redirect') return res.writeHead(302, { Location: `http://127.0.0.1:${port}/redirected` }).end();
    return res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end(
      `<!doctype html><title>Fixture</title><a id="open" target="_blank" rel="noopener" href="http://127.0.0.1:${port}/link">Open fixture</a>`,
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const a = `http://127.0.0.1:${port}`;
  const b = `http://localhost:${port}`;
  async function targets() { return (await cdp('Target.getTargets')).targetInfos; }
  async function attach(targetId) { return (await cdp('Target.attachToTarget', { targetId, flatten: true })).sessionId; }
  async function evaluate(session, expression, context = {}) {
    const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...context }, session);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }

  stage = 'render fixture before extension installation';
  const initial = await until('initial page target', async () => (await targets()).find((item) => item.type === 'page'));
  const initialPage = await attach(initial.targetId);
  const initialNav = await cdp('Page.navigate', { url: `${b}/old` }, initialPage);
  assert.equal(initialNav.errorText, undefined);
  await until('fixture renderer', () => evaluate(initialPage,
    `location.href === ${JSON.stringify(`${b}/old`)} && document.title === 'Fixture'`));

  stage = 'load extension and attach worker';
  const { id } = await cdp('Extensions.loadUnpacked', { path });
  console.log(`Loaded unpacked extension: ${id}`);
  const workerTarget = async () => (await targets()).find((item) =>
    item.type === 'service_worker' && item.url === `chrome-extension://${id}/background.mjs`);
  async function attachWorker(target) {
    const session = await attach(target.targetId);
    await until('extension API ready in worker', () => evaluate(session,
      'typeof chrome !== "undefined" && !!chrome.tabs && !!chrome.storage?.session'));
    return session;
  }
  let worker = await attachWorker(await until('extension service worker', workerTarget));
  const call = (fn, ...args) => evaluate(worker, `(${fn})(...${JSON.stringify(args)})`);
  const get = (id) => call((id) => chrome.tabs.get(id), id);
  const query = (opts) => call((opts) => chrome.tabs.query(opts), opts);
  const markers = () => call(() => chrome.storage.session.get(null));
  const mark = (id) => `awaiting-first-page:${id}`;
  const group = (...ids) => call((ids) => chrome.tabs.group({ tabIds: ids }), ids);
  const navigate = (id, url) => call((id, url) => chrome.tabs.update(id, { url }), id, url);
  const window = () => call(() => chrome.windows.create({ url: 'about:blank' }));
  const create = (windowId, url = 'about:blank') => call((windowId, url) => chrome.tabs.create({ windowId, url }), windowId, url);
  const loaded = (id, url) => until(`tab ${id} loads ${url}`, async () => {
    const tab = await get(id);
    return tab.url === url && tab.status === 'complete' && !tab.pendingUrl && tab;
  });
  async function settled(id, url, expected, windowId) {
    await loaded(id, url);
    await until(`tab ${id} consumes marker`, async () => !(mark(id) in await markers()));
    if (expected !== -1) {
      try { await until(`tab ${id} joins group ${expected}`, async () => (await get(id)).groupId === expected, 2_000); }
      catch (err) { throw new Error(`${err.message}; actual tab: ${JSON.stringify(await get(id))}`); }
    } else {
      // The controller consumes the marker just before its asynchronous checks.
      for (let i = 0; i < 5; i++) {
        assert.equal((await get(id)).groupId, -1, `tab ${id} should remain ungrouped`);
        await delay(100);
      }
    }
    const tab = await get(id);
    assert.equal(tab.groupId, expected);
    assert.equal(tab.windowId, windowId);
    return tab;
  }
  async function seed(win, url) {
    const tab = await create(win, url);
    await loaded(tab.id, url);
    await until(`seed ${tab.id} consumes marker`, async () => !(mark(tab.id) in await markers()));
    assert.equal((await get(tab.id)).groupId, -1);
    return tab.id;
  }
  async function blankNavigation(win, url, expected) {
    const { id } = await create(win);
    await until(`blank tab ${id} is tracked`, async () => (await markers())[mark(id)] === true);
    await navigate(id, url);
    return settled(id, url, expected, win);
  }
  async function scenario(name, run) {
    stage = name;
    await run();
    console.log(`PASS ${name}`);
  }

  const old = (await query({ url: `${b}/old` }))[0];
  assert.ok(old, 'existing fixture was not found');
  const win = old.windowId;
  const anchor = await seed(win, `${a}/anchor`);
  const other = await seed(win, `${b}/other`);
  const mixedA = await seed(win, `${a}/mixed-a`);
  const mixedB = await seed(win, `${b}/mixed-b`);
  const ambiguity = await seed(win, `${a}/second-a`);
  const primary = await group(anchor);

  await scenario('blank tab then same-host navigation', () => blankNavigation(win, `${a}/blank-navigation`, primary));
  await scenario('existing tab not enrolled', async () => {
    await navigate(old.id, `${a}/old-after-load`);
    await settled(old.id, `${a}/old-after-load`, -1, win);
  });
  await scenario('opener link from a different hostname', async () => {
    const source = (await targets()).find((item) => item.type === 'page' && item.url === `${b}/other`);
    assert.ok(source);
    await evaluate(await attach(source.targetId), `document.querySelector('#open').click()`, { userGesture: true });
    const tab = await until('link target opened', async () => (await query({ windowId: win, url: `${a}/link` }))[0]);
    await settled(tab.id, `${a}/link`, primary, win);
    assert.equal((await get(other)).groupId, -1);
  });
  await scenario('different and mixed groups do not block unique match; server redirect', async () => {
    const unrelated = await group(other);
    const mixed = await group(mixedA, mixedB);
    const tab = await create(win, `${b}/redirect`);
    await settled(tab.id, `${a}/redirected`, primary, win);
    assert.equal((await get(other)).groupId, unrelated);
    assert.equal((await get(mixedA)).groupId, mixed);
    assert.equal((await get(mixedB)).groupId, mixed);
  });
  await scenario('two matching groups leave tab ungrouped', async () => {
    const second = await group(ambiguity);
    assert.notEqual(second, primary);
    await blankNavigation(win, `${a}/ambiguous`, -1);
    await call((id) => chrome.tabs.ungroup(id), ambiguity);
  });
  await scenario('mixed-only group refuses new tab; subsequent navigation not retried', async () => {
    const { id: w } = await window();
    const t1 = await seed(w, `${a}/local-mixed-a`);
    const t2 = await seed(w, `${b}/local-mixed-b`);
    await group(t1, t2);
    const tab = await blankNavigation(w, `${a}/mixed-only`, -1);
    await call((id) => chrome.tabs.ungroup(id), t2); // Now only same-host group remains.
    await navigate(tab.id, `${a}/no-retry`);
    await settled(tab.id, `${a}/no-retry`, -1, w);
  });
  await scenario('groups in other windows do not count', async () => {
    const { id: w } = await window();
    await blankNavigation(w, `${a}/cross-window`, -1);
  });
  await scenario('idle worker stops; first navigation resumes processing', async () => {
    // Create a unique blank page so the CDP target can be found without
    // updating the tab URL or calling extension APIs after detaching.
    const placeholder = 'about:blank#sdg-worker-idle';
    const tab = await create(win, placeholder);
    await until('blank tab marker before idle', async () => (await markers())[mark(tab.id)] === true);
    await loaded(tab.id, placeholder);
    const page = await until('unique placeholder target', async () => (await targets()).find((item) => item.type === 'page' && item.url === placeholder));
    const session = await attach(page.targetId);
    const priorTarget = (await workerTarget()).targetId;
    await cdp('Target.detachFromTarget', { sessionId: worker });
    await until('worker to idle-shut down', async () => !(await workerTarget()), 65_000);
    const url = `${a}/worker-restart`;
    const nav = await cdp('Page.navigate', { url }, session);
    assert.equal(nav.errorText, undefined);
    const nextTarget = await until('worker restarted by navigation', workerTarget);
    assert.notEqual(nextTarget.targetId, priorTarget);
    worker = await attachWorker(nextTarget);
    await settled(tab.id, url, primary, win);
  });
  console.log('All real Chrome scenarios passed.');
} catch (error) {
  console.error(`FAIL [${stage}] ${error.stack ?? error}`);
  if (stderr) console.error(stderr.trim().split('\n').slice(-12).join('\n'));
  process.exitCode = 1;
} finally {
  server?.close();
  if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
    browser.kill('SIGTERM');
    const timeout = AbortSignal.timeout(3_000);
    await Promise.race([stopped, delay(3_000, undefined, { signal: timeout }).catch(() => {})]);
    if (browser.exitCode === null && browser.signalCode === null) {
      browser.kill('SIGKILL');
      await stopped;
    }
  }
  // Delete only the absolute directory produced by mkdtemp above.
  assert.ok(basename(profile).startsWith('sdg-chrome-e2e-'));
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
