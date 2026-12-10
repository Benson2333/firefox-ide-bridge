// Programmatic entry point: launch Firefox, open one BiDi session, expose CDP.

import { BidiClient } from './bidi-client.mjs';
import { Bridge } from './cdp/bridge.mjs';
import { createProfile, findFirefox, getFreePort, launchFirefox, removeProfile } from './launcher.mjs';

export async function startFirefoxBridge({
  firefoxPath,
  headless = false,
  bidiPort,
  cdpPort = 9333,
  host = '127.0.0.1',
  attach = false,
  profileDir,
  startUrl,
  keepProfile = false,
  cdpHost,
} = {}) {
  const loopback = new Set(['127.0.0.1', 'localhost', '::1']);
  if (!loopback.has(host)) {
    throw new Error(`Refusing to expose Firefox's unauthenticated BiDi endpoint on ${host}; use a loopback host.`);
  }
  if (cdpHost && !loopback.has(cdpHost)) {
    throw new Error(`Refusing to expose the CDP bridge on ${cdpHost}; CDP has no authentication, use a loopback host.`);
  }
  if (!attach && !findFirefox(firefoxPath)) {
    throw new Error('Firefox executable not found. Pass --firefox <path> or set FIREFOX_PATH.');
  }

  const resolvedBidiPort = bidiPort || (attach ? 9222 : await getFreePort(host));
  let firefox = null;

  if (!attach) {
    const profile = profileDir || (await createProfile());
    firefox = await launchFirefox({
      executable: firefoxPath,
      port: resolvedBidiPort,
      headless,
      profileDir: profile,
    });
    firefox.ownsProfile = !profileDir;
  }

  const bidi = new BidiClient(`ws://${host}:${resolvedBidiPort}/session`);
  let session;
  try {
    session = await bidi.connect();
  } catch (error) {
    await firefox?.stop();
    throw new Error(`Could not create a WebDriver BiDi session on ws://${host}:${resolvedBidiPort}/session: ${error.message}`);
  }

  const bridge = new Bridge(bidi, {
    host: cdpHost || host,
    port: cdpPort,
    browserVersion: session.capabilities?.browserVersion || 'unknown',
    userAgent: session.capabilities?.userAgent || '',
  });
  await bridge.start();

  if (startUrl) {
    try {
      const tree = await bidi.send('browsingContext.getTree', { maxDepth: 1 });
      const context = (tree.contexts || []).find((entry) => !entry.parent);
      if (context) {
        await bidi.send('browsingContext.navigate', { context: context.context, url: startUrl, wait: 'none' });
      }
    } catch {
      // navigation errors are reported by the page itself
    }
  }

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await bridge.shutdown();
    await bidi.close();
    await firefox?.stop();
    if (firefox?.ownsProfile && !keepProfile) await removeProfile(firefox.profileDir);
  };

  return {
    bridge,
    bidi,
    firefox,
    bidiPort: resolvedBidiPort,
    cdpPort: bridge.port,
    cdpHttpUrl: bridge.cdpHttpUrl,
    cdpWsUrl: bridge.cdpWsUrl,
    browserVersion: session.capabilities?.browserVersion || 'unknown',
    userAgent: session.capabilities?.userAgent || '',
    profileDir: firefox?.profileDir || profileDir || null,
    stop,
  };
}
