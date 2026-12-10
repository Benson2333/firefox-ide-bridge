import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import { startFirefoxBridge } from '../src/index.mjs';
import { CdpTestClient, poll, startFixtureServer } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let runtime;
let fixture;
let browser;
let targetId;
let sessionId;

before(async () => {
  fixture = await startFixtureServer();
  runtime = await startFirefoxBridge({ headless: true, cdpPort: 0 });
  browser = await CdpTestClient.connect(runtime.cdpWsUrl);
});

after(async () => {
  try {
    browser?.close();
  } catch {
    // ignore
  }
  const firefoxProcess = runtime?.firefox?.process;
  await runtime?.stop();
  await fixture?.close();
  if (firefoxProcess) assert.notEqual(firefoxProcess.exitCode, null, 'Firefox process should exit after stop()');
});

test('CDP discovery endpoints describe Firefox', async () => {
  const versionResponse = await fetch(`${runtime.cdpHttpUrl}/json/version`);
  assert.equal(versionResponse.status, 200);
  const version = await versionResponse.json();
  assert.match(version.Browser, /^Firefox\//);
  assert.equal(version['Protocol-Version'], '1.3');
  assert.match(version.webSocketDebuggerUrl, /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\//);

  const listResponse = await fetch(`${runtime.cdpHttpUrl}/json/list`);
  const list = await listResponse.json();
  assert.ok(Array.isArray(list));
  assert.ok(list.length >= 1, 'at least one page target');
  assert.equal(list[0].type, 'page');
  assert.match(list[0].webSocketDebuggerUrl, /\/devtools\/page\//);

  const protocol = await (await fetch(`${runtime.cdpHttpUrl}/json/protocol`)).json();
  assert.ok(protocol.domains.some((domain) => domain.domain === 'Page'));
  assert.ok(protocol.domains.some((domain) => domain.domain === 'Target'));

  targetId = list[0].id;
  const attached = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  assert.ok(attached.sessionId);
  sessionId = attached.sessionId;

  const targets = await browser.send('Target.getTargets');
  assert.ok(targets.targetInfos.some((info) => info.targetId === targetId));
});

test('Page navigation, DOM queries, input and screenshot work', async () => {
  await browser.send('Page.enable', {}, sessionId);
  await browser.send('Runtime.enable', {}, sessionId);
  await browser.send('Network.enable', {}, sessionId);
  await browser.send('Log.enable', {}, sessionId);

  await browser.send('Page.navigate', { url: `${fixture.baseUrl}/page` }, sessionId);
  await browser.waitFor('Page.loadEventFired', { sessionId, timeout: 25000 });
  await browser.waitFor('Network.loadingFinished', { sessionId, predicate: (params) => params.requestId });

  const title = await browser.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, sessionId);
  assert.equal(title.result.value, 'Fixture');

  const document = await browser.send('DOM.getDocument', { depth: 0 }, sessionId);
  assert.equal(document.root.nodeId, 1);

  const button = await browser.send('DOM.querySelector', { nodeId: 1, selector: '#btn' }, sessionId);
  assert.ok(button.nodeId > 1);

  const outer = await browser.send('DOM.getOuterHTML', { nodeId: button.nodeId }, sessionId);
  assert.match(outer.outerHTML, /id="btn"/);

  const box = await browser.send('DOM.getBoxModel', { nodeId: button.nodeId }, sessionId);
  const x = box.model.content[0] + box.model.width / 2;
  const y = box.model.content[1] + box.model.height / 2;
  await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId);
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId);

  const clicked = await poll(async () => {
    const result = await browser.send('Runtime.evaluate', { expression: 'window.__clicks || 0', returnByValue: true }, sessionId);
    return result.result.value === 1 ? result : null;
  });
  assert.equal(clicked.result.value, 1);

  await browser.send('Runtime.evaluate', { expression: 'document.getElementById("name").focus()' }, sessionId);
  await browser.send('Input.insertText', { text: 'firefox' }, sessionId);
  const inputValue = await browser.send('Runtime.evaluate', { expression: 'document.getElementById("name").value', returnByValue: true }, sessionId);
  assert.equal(inputValue.result.value, 'firefox');

  const screenshot = await browser.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  assert.ok(screenshot.data.startsWith('iVBORw0KGgo'), 'PNG screenshot signature');

  const jpeg = await browser.send('Page.captureScreenshot', { format: 'jpeg', quality: 60 }, sessionId);
  assert.ok(jpeg.data.startsWith('/9j/'), 'JPEG screenshot signature');
});

test('console, exception and preload script events are reported', async () => {
  await browser.send('Runtime.evaluate', { expression: 'console.warn("bridge-console", { a: 1 })' }, sessionId);
  const consoleEvent = await browser.waitFor('Runtime.consoleAPICalled', {
    sessionId,
    predicate: (params) => params.type === 'warning',
  });
  assert.equal(consoleEvent.args[0].value, 'bridge-console');

  const thrown = await browser.send('Runtime.evaluate', { expression: 'throw new Error("bridge-boom")', returnByValue: true }, sessionId);
  assert.match(thrown.exceptionDetails.text, /bridge-boom/);
  assert.ok(thrown.exceptionDetails.exception, 'exception remote object');

  const preload = await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__bridgePreload = true;' }, sessionId);
  assert.ok(preload.identifier);
  await browser.send('Page.navigate', { url: `${fixture.baseUrl}/page?preload=1` }, sessionId);
  await browser.waitFor('Page.loadEventFired', { sessionId, timeout: 25000 });
  const preloaded = await browser.send('Runtime.evaluate', { expression: 'window.__bridgePreload === true', returnByValue: true }, sessionId);
  assert.equal(preloaded.result.value, true);
});

test('Storage cookies and isolated-world shim are usable', async () => {
  await browser.send('Runtime.evaluate', { expression: 'document.cookie = "bridge=1; path=/"' }, sessionId);
  const cookies = await browser.send('Storage.getCookies', {}, sessionId);
  assert.ok(Array.isArray(cookies.cookies));
  assert.ok(cookies.cookies.some((cookie) => cookie.name === 'bridge'));

  const world = await browser.send('Page.createIsolatedWorld', { frameId: targetId, worldName: 'bridge-utility' }, sessionId);
  assert.ok(world.executionContextId > 0);
  const evaluated = await browser.send(
    'Runtime.evaluate',
    { expression: 'document.title', contextId: world.executionContextId, returnByValue: true },
    sessionId
  );
  assert.equal(evaluated.result.value, 'Fixture');

  const frameTree = await browser.send('Page.getFrameTree', {}, sessionId);
  assert.equal(frameTree.frameTree.frame.id, targetId);
});

test('targets can be created, listed and closed', async () => {
  const created = await browser.send('Target.createTarget', { url: 'data:text/html,<title>BridgeSecond</title>' });
  assert.ok(created.targetId);
  const targets = await browser.send('Target.getTargets');
  assert.ok(targets.targetInfos.some((info) => info.targetId === created.targetId));

  const attached = await browser.send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
  assert.ok(attached.sessionId);

  const closed = await browser.send('Target.closeTarget', { targetId: created.targetId });
  assert.equal(closed.success, true);
  await poll(async () => {
    const after = await browser.send('Target.getTargets');
    return !after.targetInfos.some((info) => info.targetId === created.targetId);
  });
});

test('page-scoped WebSocket endpoint accepts CDP commands', async () => {
  const pageClient = await CdpTestClient.connect(`ws://127.0.0.1:${runtime.cdpPort}/devtools/page/${targetId}`);
  try {
    const result = await pageClient.send('Runtime.evaluate', { expression: '2 + 3', returnByValue: true });
    assert.equal(result.result.value, 5);
  } finally {
    pageClient.close();
  }
});

test('network monitoring and Fetch interception (fulfill, fail, auto-continue)', async () => {
  await browser.send('Network.enable', {}, sessionId);

  await browser.send('Fetch.enable', { patterns: [{ urlPattern: '*api*' }] }, sessionId);
  await browser.send('Page.navigate', { url: `${fixture.baseUrl}/page?intercept=1` }, sessionId);

  const paused = await browser.waitFor('Fetch.requestPaused', {
    sessionId,
    predicate: (params) => params.request.url.includes('/api'),
    timeout: 20000,
  });
  assert.equal(paused.request.method, 'GET');
  await browser.send(
    'Fetch.fulfillRequest',
    {
      requestId: paused.requestId,
      responseCode: 200,
      responseHeaders: { 'content-type': 'application/json' },
      body: Buffer.from('{"mocked":true}').toString('base64'),
    },
    sessionId
  );

  const apiValue = await poll(async () => {
    const result = await browser.send('Runtime.evaluate', { expression: 'window.__api || ""', returnByValue: true }, sessionId);
    return result.result.value || null;
  });
  assert.equal(apiValue, '{"mocked":true}');

  assert.ok(
    browser.events.some((event) => event.method === 'Network.requestWillBeSent' && event.sessionId === sessionId),
    'requestWillBeSent event'
  );
  assert.ok(
    browser.events.some((event) => event.method === 'Network.responseReceived' && event.sessionId === sessionId),
    'responseReceived event'
  );
  assert.ok(
    browser.events.some((event) => event.method === 'Network.loadingFinished' && event.sessionId === sessionId),
    'loadingFinished event'
  );

  await browser.send('Fetch.disable', {}, sessionId);
  await browser.send('Fetch.enable', { patterns: [{ urlPattern: '*img.png*' }] }, sessionId);
  await browser.send('Page.reload', {}, sessionId);

  const imagePaused = await browser.waitFor('Fetch.requestPaused', {
    sessionId,
    predicate: (params) => params.request.url.includes('/img.png'),
    timeout: 20000,
  });
  await browser.send('Fetch.failRequest', { requestId: imagePaused.requestId, errorReason: 'Failed' }, sessionId);

  const failed = await browser.waitFor('Network.loadingFailed', {
    sessionId,
    predicate: (params) => params.requestId === imagePaused.requestId,
    timeout: 15000,
  });
  assert.equal(failed.requestId, imagePaused.requestId);

  await browser.send('Fetch.disable', {}, sessionId);
  await browser.send('Page.reload', {}, sessionId);
  await browser.waitFor('Page.loadEventFired', { sessionId, timeout: 25000 });
});

test('Debugger domain degrades explicitly instead of pretending to support breakpoints', async () => {
  const enabled = await browser.send('Debugger.enable', {}, sessionId);
  assert.equal(enabled.debuggerId, 'firefox-bidi-debugger');

  await assert.rejects(
    browser.send('Debugger.setBreakpointByUrl', { lineNumber: 1, url: 'http://127.0.0.1/' }, sessionId),
    (error) => error.code === -32601 && /script-pause|breakpoint/i.test(error.message)
  );
});

test('implementation stays dependency-free and never launches Chrome/Edge', async () => {
  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  const sources = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.mjs')) sources.push(full);
    }
  };
  await walk(path.join(ROOT, 'src'));

  for (const file of sources) {
    const content = await readFile(file, 'utf8');
    for (const match of content.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      assert.ok(
        specifier.startsWith('.') || specifier.startsWith('node:'),
        `${path.basename(file)} imports third-party module ${specifier}`
      );
    }
    assert.ok(!/chrome\.exe|msedge\.exe/i.test(content), `${path.basename(file)} must not reference Chrome/Edge`);
  }
});
