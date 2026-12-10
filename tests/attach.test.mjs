import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startFirefoxBridge } from '../src/index.mjs';
import { getFreePort, launchFirefox, removeProfile } from '../src/launcher.mjs';
import { CdpTestClient } from './helpers.mjs';

test('attach mode uses a running Firefox and leaves it alive', async () => {
  const port = await getFreePort();
  const firefox = await launchFirefox({ headless: true, port });
  let runtime;

  try {
    runtime = await startFirefoxBridge({ attach: true, bidiPort: port, cdpPort: 0 });

    const version = await (await fetch(`${runtime.cdpHttpUrl}/json/version`)).json();
    assert.match(version.Browser, /^Firefox\//);

    const browserClient = await CdpTestClient.connect(runtime.cdpWsUrl);
    const targets = await browserClient.send('Target.getTargets');
    assert.ok(targets.targetInfos.length >= 1);

    const pageClient = await CdpTestClient.connect(
      `ws://127.0.0.1:${runtime.cdpPort}/devtools/page/${targets.targetInfos[0].targetId}`
    );
    const userAgent = await pageClient.send('Runtime.evaluate', { expression: 'navigator.userAgent', returnByValue: true });
    assert.match(userAgent.result.value, /Firefox/);

    pageClient.close();
    browserClient.close();
    await runtime.stop();
    assert.equal(firefox.process.exitCode, null, 'attached Firefox must keep running after bridge.stop()');
  } finally {
    await runtime?.stop();
    await firefox.stop();
    await removeProfile(firefox.profileDir);
  }

  assert.notEqual(firefox.process.exitCode, null, 'Firefox exits when explicitly stopped');
});
