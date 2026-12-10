#!/usr/bin/env node
// CLI for firefox-ide-bridge.

import process from 'node:process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { startFirefoxBridge } from './index.mjs';
import { findFirefox } from './launcher.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(await readFile(path.join(HERE, '..', 'package.json'), 'utf8'));

function parseArgs(argv) {
  const options = {
    command: 'start',
    firefoxPath: undefined,
    headless: false,
    bidiPort: undefined,
    cdpPort: 9333,
    host: '127.0.0.1',
    cdpHost: undefined,
    attach: false,
    profileDir: undefined,
    startUrl: undefined,
    keepProfile: false,
    verbose: false,
    json: false,
    help: false,
    version: false,
  };

  const args = [...argv];
  if (args[0] === 'doctor' || args[0] === 'start' || args[0] === 'help') {
    options.command = args.shift();
    if (options.command === 'help') options.help = true;
  }

  const readValue = (index, inline) => (inline != null ? inline : args[index + 1]);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const [name, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    switch (name) {
      case '--firefox':
        options.firefoxPath = readValue(i, inline);
        if (inline == null) i++;
        break;
      case '--headless':
        options.headless = inline == null ? true : inline !== 'false';
        break;
      case '--headed':
        options.headless = false;
        break;
      case '--bidi-port':
        options.bidiPort = Number(readValue(i, inline));
        if (inline == null) i++;
        break;
      case '--cdp-port':
        options.cdpPort = Number(readValue(i, inline));
        if (inline == null) i++;
        break;
      case '--host':
        options.host = readValue(i, inline);
        if (inline == null) i++;
        break;
      case '--cdp-host':
        options.cdpHost = readValue(i, inline);
        if (inline == null) i++;
        break;
      case '--attach':
        options.attach = inline == null ? true : inline !== 'false';
        break;
      case '--profile':
        options.profileDir = readValue(i, inline);
        if (inline == null) i++;
        break;
      case '--start-url':
        options.startUrl = readValue(i, inline);
        if (inline == null) i++;
        break;
      case '--keep-profile':
        options.keepProfile = true;
        break;
      case '--verbose':
        options.verbose = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '--version':
      case '-v':
        options.version = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function printHelp() {
  console.log(`firefox-ide-bridge ${pkg.version}

Usage:
  firefox-ide-bridge [start] [options]     Launch Firefox and expose a CDP endpoint
  firefox-ide-bridge doctor [options]      Verify Firefox, BiDi and CDP capability

Options:
  --firefox <path>      Firefox executable (default: auto-detect / FIREFOX_PATH)
  --headless            Run Firefox without a window
  --bidi-port <port>    Firefox remote-debugging port (default: free port)
  --cdp-port <port>     CDP HTTP/WebSocket port (default: 9333, 0 = random)
  --host <host>         Loopback host for Firefox and CDP (default: 127.0.0.1)
  --attach              Attach to an existing Firefox BiDi port instead of launching
  --profile <dir>       Use an explicit Firefox profile directory
  --start-url <url>     Navigate the first tab to this URL
  --keep-profile        Keep the temporary profile after exit
  --verbose             Print Firefox/CDP details
  --json                Machine-readable doctor output
  --version, -v         Print version
  --help, -h            Print this help

Endpoints exposed:
  http://127.0.0.1:<cdp-port>/json/version
  http://127.0.0.1:<cdp-port>/json/list
  ws://127.0.0.1:<cdp-port>/devtools/browser/firefox-bidi
  ws://127.0.0.1:<cdp-port>/devtools/page/<target-id>

Notes:
  Firefox does not implement the Chrome DevTools Protocol. This tool translates
  CDP to Firefox's WebDriver BiDi remote agent. JavaScript breakpoints are not
  expressible in BiDi 1.0; see docs/CONFIGURATION.md for the exact boundary.
  Chrome/Edge are never launched or modified by this tool.`);
}

async function runDoctor(options) {
  const report = [];
  const record = (name, ok, detail) => report.push({ name, ok, detail });

  const firefoxPath = findFirefox(options.firefoxPath);
  record('Firefox executable', Boolean(firefoxPath), firefoxPath || 'not found');
  if (!firefoxPath) return finishDoctor(report, options);

  let runtime;
  try {
    runtime = await startFirefoxBridge({
      firefoxPath,
      headless: options.headless !== false,
      bidiPort: options.bidiPort,
      cdpPort: options.cdpPort === 9333 ? 0 : options.cdpPort,
      host: options.host,
      keepProfile: options.keepProfile,
    });
  } catch (error) {
    record('BiDi session', false, error.message);
    return finishDoctor(report, options);
  }

  try {
    record('BiDi session', true, `Firefox ${runtime.browserVersion}`);
    record('CDP discovery endpoint', true, `${runtime.cdpHttpUrl}/json/version`);

    const versionResponse = await fetch(`${runtime.cdpHttpUrl}/json/version`);
    const version = await versionResponse.json();
    record('CDP version payload', String(version.Browser || '').startsWith('Firefox/'), version.Browser || 'missing');

    const evaluated = await runtime.bidi.send('script.evaluate', {
      expression: '6 * 7',
      target: { context: (await runtime.bidi.send('browsingContext.getTree', { maxDepth: 1 })).contexts[0].context },
      awaitPromise: false,
      resultOwnership: 'none',
    });
    record('Script evaluation', evaluated.result?.value === 42, String(evaluated.result?.value));

    const screenshot = await runtime.bidi.send('browsingContext.captureScreenshot', {
      context: (await runtime.bidi.send('browsingContext.getTree', { maxDepth: 1 })).contexts[0].context,
      format: { type: 'image/png' },
    });
    record('Page screenshot', String(screenshot.data || '').startsWith('iVBOR'), `${Math.round((screenshot.data || '').length / 1024)} KiB base64`);

    const intercept = await runtime.bidi.send('network.addIntercept', { phases: ['beforeRequestSent'] });
    await runtime.bidi.send('network.removeIntercept', { intercept: intercept.intercept });
    record('Network interception', true, 'network.addIntercept / removeIntercept OK');

    let breakpointSupported = false;
    try {
      await runtime.bidi.send('script.pause', {});
      breakpointSupported = true;
    } catch {
      breakpointSupported = false;
    }
    record('JavaScript breakpoints', breakpointSupported, breakpointSupported ? 'script.pause available' : 'not available in BiDi 1.0 (documented boundary)');
  } catch (error) {
    record('Capability probe', false, error.message);
  } finally {
    await runtime.stop();
  }

  return finishDoctor(report, options);
}

function finishDoctor(report, options) {
  const failed = report.some((item) => !item.ok && item.name !== 'JavaScript breakpoints');
  if (options.json) {
    console.log(JSON.stringify({ ok: !failed, report }, null, 2));
  } else {
    console.log(`firefox-ide-bridge doctor ${pkg.version}\n`);
    for (const item of report) {
      const label = item.ok ? 'PASS' : item.name === 'JavaScript breakpoints' ? 'WARN' : 'FAIL';
      console.log(`[${label}] ${item.name}: ${item.detail}`);
    }
    console.log('\nBreakpoints are a known Firefox BiDi limitation, not a configuration error.');
  }
  return failed ? 1 : 0;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    return 1;
  }

  if (options.version) {
    console.log(pkg.version);
    return 0;
  }
  if (options.help || options.command === 'help') {
    printHelp();
    return 0;
  }
  if (options.command === 'doctor') return runDoctor(options);

  let runtime;
  try {
    runtime = await startFirefoxBridge(options);
  } catch (error) {
    console.error(`firefox-ide-bridge: ${error.message}`);
    return 1;
  }

  console.log(`firefox-ide-bridge ${pkg.version}`);
  console.log(`Firefox:        ${runtime.browserVersion} (${runtime.firefox?.executable || 'attached'})`);
  console.log(`WebDriver BiDi: ws://${options.host}:${runtime.bidiPort}/session`);
  console.log(`CDP HTTP:       ${runtime.cdpHttpUrl}`);
  console.log(`CDP WebSocket:  ${runtime.cdpWsUrl}`);
  if (runtime.profileDir) console.log(`Profile:        ${runtime.profileDir}`);
  console.log('Press Ctrl+C to stop. Chrome/Edge are untouched.');

  if (options.verbose) {
    runtime.bidi.on('event', (event) => console.log(`[bidi] ${event.method}`));
    runtime.bidi.on('disconnected', () => console.log('[bidi] disconnected'));
    if (runtime.firefox?.getStderr) {
      const timer = setInterval(() => {
        const stderr = runtime.firefox.getStderr();
        const errors = stderr.split('\n').filter((line) => /error/i.test(line)).slice(-3);
        if (errors.length) console.log(`[firefox] ${errors.join('\n')}`);
      }, 5000);
      timer.unref();
    }
  }

  return await new Promise((resolve) => {
    let finished = false;
    const stop = async (signal) => {
      if (finished) return;
      finished = true;
      console.log(`\nStopping (${signal})...`);
      await runtime.stop();
      resolve(0);
    };
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
    runtime.bridge.onShutdown = () => stop('Browser.close');
    if (runtime.bridge.closed) stop('browser closed');
  });
}

process.exitCode = await main();
