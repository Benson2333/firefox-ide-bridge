// Optional compatibility check with a real, pre-existing CDP client.
// Loads chrome-remote-interface from the local machine (for example the copy
// bundled with Trae) and drives Firefox through firefox-ide-bridge.
// This is NOT a dependency of the bridge; the script skips when CRI is absent.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

import { startFirefoxBridge } from '../src/index.mjs';

const CANDIDATES = [
  process.env.CRI_PATH,
  'C:\\Program Files\\Trae CN\\resources\\app\\node_modules\\chrome-remote-interface',
  'C:\\Program Files\\Trae\\resources\\app\\node_modules\\chrome-remote-interface',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Trae CN', 'resources', 'app', 'node_modules', 'chrome-remote-interface') : null,
  'C:\\Program Files\\Microsoft VS Code\\resources\\app\\node_modules\\chrome-remote-interface',
  '/usr/share/code/resources/app/node_modules/chrome-remote-interface',
  '/Applications/Visual Studio Code.app/Contents/Resources/app/node_modules/chrome-remote-interface',
].filter(Boolean);

function findCri() {
  for (const candidate of CANDIDATES) {
    try {
      const entry = fs.statSync(candidate).isDirectory() ? path.join(candidate, 'index.js') : candidate;
      if (fs.existsSync(entry)) return entry;
    } catch {
      // keep looking
    }
  }
  return null;
}

const entry = findCri();
if (!entry) {
  console.log('[SKIP] chrome-remote-interface not found. Set CRI_PATH to its index.js to run this check.');
  process.exit(0);
}

const require = createRequire(entry);
const CDP = require(entry);

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? `: ${detail}` : ''}`);
};

const runtime = await startFirefoxBridge({ headless: true, cdpPort: 0 });
let client;
try {
  client = await CDP({
    host: '127.0.0.1',
    port: runtime.cdpPort,
    target: (targets) => targets.find((target) => target.type === 'page'),
  });
  record('chrome-remote-interface connect', true, `${runtime.cdpHttpUrl}`);

  const { Page, Runtime, Network, DOM, Log } = client;
  await Promise.all([Page.enable(), Runtime.enable(), Network.enable(), DOM.enable(), Log.enable()]);

  const consoleEvents = [];
  Runtime.consoleAPICalled(({ type, args }) => consoleEvents.push(`${type}:${args.map((arg) => arg.value).join(',')}`));

  await Page.navigate({ url: 'data:text/html,<title>CRI</title><h1 id=h>cri</h1>' });
  await Page.loadEventFired();
  record('Page.navigate + loadEventFired', true);

  const title = await Runtime.evaluate({ expression: 'document.title', returnByValue: true });
  record('Runtime.evaluate', title.result.value === 'CRI', String(title.result.value));

  const document = await DOM.getDocument({ depth: 0 });
  const node = await DOM.querySelector({ nodeId: document.root.nodeId, selector: '#h' });
  const html = await DOM.getOuterHTML({ nodeId: node.nodeId });
  record('DOM.querySelector + getOuterHTML', /id="h"/.test(html.outerHTML), html.outerHTML);

  const screenshot = await Page.captureScreenshot({ format: 'png' });
  record('Page.captureScreenshot', screenshot.data.startsWith('iVBORw0KGgo'), `${screenshot.data.length} base64 chars`);

  await Runtime.evaluate({ expression: 'console.warn("cri-console")' });
  await new Promise((resolve) => setTimeout(resolve, 300));
  record('Runtime.consoleAPICalled', consoleEvents.some((entryText) => entryText.startsWith('warning:')), consoleEvents.join(' | '));

  const frameTree = await Page.getFrameTree();
  record('Page.getFrameTree', Boolean(frameTree.frameTree.frame.id), frameTree.frameTree.frame.url.slice(0, 60));
} catch (error) {
  record('CDP client session', false, error.message);
} finally {
  try {
    await client?.close();
  } catch {
    // ignore
  }
  await runtime.stop();
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
process.exit(failed.length ? 1 : 0);
