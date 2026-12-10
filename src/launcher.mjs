// Firefox discovery and launcher.
// The remote agent is only reachable on loopback; no authentication exists in
// Firefox's WebDriver BiDi endpoint, so the bridge always uses a throwaway
// profile and an ephemeral loopback port.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const FIREFOX_CANDIDATES = [
  process.env.FIREFOX_PATH,
  'C:\\Program Files\\Mozilla\\Firefox\\firefox.exe',
  'C:\\Program Files (x86)\\Mozilla\\Firefox\\firefox.exe',
  'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
  'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Mozilla Firefox', 'firefox.exe') : null,
  '/Applications/Firefox.app/Contents/MacOS/firefox',
  '/usr/bin/firefox',
  '/usr/lib/firefox/firefox',
  '/snap/bin/firefox',
].filter(Boolean);

export function findFirefox(explicitPath) {
  const candidates = explicitPath ? [explicitPath, ...FIREFOX_CANDIDATES] : FIREFOX_CANDIDATES;
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore unreadable candidates
    }
  }
  return null;
}

export function getFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, host, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export function waitForPort(port, { host = '127.0.0.1', timeout = 40000, interval = 250 } = {}) {
  const deadline = Date.now() + timeout;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect({ host, port });
      socket.setTimeout(1500);
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('timeout', () => {
        socket.destroy();
        retry();
      });
      socket.once('error', () => {
        socket.destroy();
        retry();
      });
    };
    const retry = () => {
      if (Date.now() >= deadline) return reject(new Error(`Firefox remote agent did not listen on ${host}:${port} within ${timeout}ms`));
      setTimeout(attempt, interval);
    };
    attempt();
  });
}

const PROFILE_PREFS = [
  ['browser.shell.checkDefaultBrowser', false],
  ['browser.startup.page', 0],
  ['browser.startup.homepage', 'about:blank'],
  ['browser.aboutwelcome.enabled', false],
  ['browser.tabs.warnOnClose', false],
  ['browser.sessionstore.resume_from_crash', false],
  ['browser.newtabpage.enabled', false],
  ['datareporting.policy.dataSubmissionEnabled', false],
  ['datareporting.healthreport.uploadEnabled', false],
  ['toolkit.telemetry.enabled', false],
  ['toolkit.telemetry.unified', false],
  ['network.cookie.cookieBehavior', 0],
];

export async function createProfile(baseDir) {
  const dir = await fsp.mkdtemp(path.join(baseDir || os.tmpdir(), 'firefox-ide-bridge-'));
  const prefs = PROFILE_PREFS.map(([name, value]) => {
    const rendered = typeof value === 'string' ? JSON.stringify(value) : String(value);
    return `user_pref(${JSON.stringify(name)}, ${rendered});`;
  }).join('\n');
  await fsp.writeFile(path.join(dir, 'user.js'), `${prefs}\n`, 'utf8');
  return dir;
}

export async function launchFirefox({
  executable,
  port,
  headless = false,
  profileDir,
  startUrl,
  env = {},
} = {}) {
  const firefoxPath = findFirefox(executable);
  if (!firefoxPath) {
    throw new Error('Firefox executable not found. Pass --firefox <path> or set FIREFOX_PATH.');
  }
  const profile = profileDir || (await createProfile());
  const args = ['-no-remote', '-profile', profile, '--remote-debugging-port', String(port)];
  if (headless) args.push('-headless');
  if (startUrl) args.push(startUrl);

  const child = spawn(firefoxPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      MOZ_CRASHREPORTER: '0',
      MOZ_CRASHREPORTER_DISABLE: '1',
      ...env,
    },
  });

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > 64 * 1024) stderr = stderr.slice(-32 * 1024);
  });
  child.stdout.on('data', () => {});
  child.on('error', () => {});

  const startedAt = Date.now();
  try {
    await waitForPort(port);
  } catch (error) {
    await stopFirefox(child);
    throw new Error(`${error.message}\nFirefox stderr:\n${stderr.slice(-2000)}`);
  }

  return {
    process: child,
    executable: firefoxPath,
    profileDir: profile,
    ownsProfile: !profileDir,
    port,
    startupMs: Date.now() - startedAt,
    getStderr: () => stderr,
    async stop() {
      await stopFirefox(child);
    },
  };
}

async function stopFirefox(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      killer.on('exit', resolve);
      killer.on('error', resolve);
    });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
  }
  await new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    const timer = setTimeout(resolve, 4000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
}

export async function removeProfile(profileDir) {
  if (!profileDir) return;
  const resolved = path.resolve(profileDir);
  const tempRoot = path.resolve(os.tmpdir());
  if (!resolved.startsWith(tempRoot + path.sep)) return;
  // Firefox/Gecko may keep sqlite WAL handles for a short moment after exit.
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await fsp.rm(resolved, { recursive: true, force: true });
      if (!fs.existsSync(resolved)) return;
    } catch {
      // retry
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}
