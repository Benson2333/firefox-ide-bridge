// CDP-compatible HTTP discovery + WebSocket front end for Firefox.
// One WebDriver BiDi session is shared by every CDP client because Firefox
// only permits a single active BiDi session.

import http from 'node:http';
import { acceptWebSocket } from '../ws.mjs';
import { CdpClient } from './client.mjs';
import { CdpError } from './errors.mjs';
import { CDP_PROTOCOL_VERSION } from './mapper.mjs';
import { CDP_PROTOCOL } from './protocol.mjs';

export { CdpError };

export class Bridge {
  constructor(bidi, { host = '127.0.0.1', port = 9333, browserVersion = 'Firefox', userAgent = '' } = {}) {
    this.bidi = bidi;
    this.host = host;
    this.requestedPort = port;
    this.browserVersion = browserVersion;
    this.userAgent = userAgent;
    this.browserId = 'firefox-bidi';
    this.browserContextId = 'default';

    this.targets = new Map();
    this.clients = new Set();
    this.interceptId = null;
    this.interceptChain = Promise.resolve();
    this.server = null;
    this.port = null;
    this.closed = false;

    this.onBidiEvent = (event) => this.handleBidiEvent(event);
    this.onBidiDisconnected = () => {
      for (const client of this.clients) client.sendEvent('Inspector.detached', { reason: 'WebDriver BiDi session closed' });
    };
  }

  async start() {
    this.bidi.on('event', this.onBidiEvent);
    this.bidi.on('disconnected', this.onBidiDisconnected);
    await this.refreshTargets();

    this.server = http.createServer((request, response) => this.handleHttp(request, response));
    this.server.on('upgrade', (request, socket, head) => this.handleUpgrade(request, socket, head));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.requestedPort, this.host, () => {
        this.port = this.server.address().port;
        this.server.removeListener('error', reject);
        resolve();
      });
    });
    return { port: this.port, host: this.host };
  }

  get cdpHttpUrl() {
    return `http://${this.host}:${this.port}`;
  }

  get cdpWsUrl() {
    return `ws://${this.host}:${this.port}/devtools/browser/${this.browserId}`;
  }

  async refreshTargets() {
    let tree;
    try {
      tree = await this.bidi.send('browsingContext.getTree', { maxDepth: 1 });
    } catch {
      return;
    }
    for (const context of tree.contexts || []) {
      if (context.parent) continue;
      const existing = this.targets.get(context.context);
      this.targets.set(context.context, {
        id: context.context,
        url: context.url || 'about:blank',
        title: existing?.title || '',
        type: 'page',
      });
    }
  }

  targetInfoList() {
    const attached = new Set();
    for (const client of this.clients) {
      for (const targetId of client.attachedTargetIds()) attached.add(targetId);
    }
    return [...this.targets.values()].map((target) => ({
      targetId: target.id,
      type: 'page',
      title: target.title || target.url,
      url: target.url,
      attached: attached.has(target.id),
      canAccessOpener: false,
      browserContextId: this.browserContextId,
    }));
  }

  getTarget(targetId) {
    const target = this.targets.get(targetId);
    if (!target) throw new CdpError(-32602, `No target with id ${targetId}`);
    return target;
  }

  async createTarget(url = 'about:blank', { background = false } = {}) {
    const created = await this.bidi.send('browsingContext.create', { type: 'tab', background });
    const targetId = created.context;
    this.targets.set(targetId, { id: targetId, url, title: '', type: 'page' });
    if (url && url !== 'about:blank') {
      try {
        await this.bidi.send('browsingContext.navigate', { context: targetId, url, wait: 'none' });
      } catch {
        // target still exists; navigation errors surface through events
      }
    }
    for (const client of this.clients) {
      if (client.discoverTargets) client.sendEvent('Target.targetCreated', { targetInfo: this.targetInfo(targetId) });
    }
    return targetId;
  }

  targetInfo(targetId) {
    const target = this.getTarget(targetId);
    const attached = [...this.clients].some((client) => client.isAttached(targetId));
    return {
      targetId: target.id,
      type: 'page',
      title: target.title || target.url,
      url: target.url,
      attached,
      canAccessOpener: false,
      browserContextId: this.browserContextId,
    };
  }

  async closeTarget(targetId) {
    this.getTarget(targetId);
    await this.bidi.send('browsingContext.close', { context: targetId });
    this.targets.delete(targetId);
  }

  async activateTarget(targetId) {
    this.getTarget(targetId);
    await this.bidi.send('browsingContext.activate', { context: targetId }).catch(() => {});
  }

  handleBidiEvent(event) {
    const { method, params } = event;

    if (method === 'browsingContext.contextCreated' && !params.parent) {
      const target = { id: params.context, url: params.url || 'about:blank', title: '', type: 'page' };
      this.targets.set(target.id, target);
      for (const client of this.clients) {
        if (client.discoverTargets) {
          client.sendEvent('Target.targetCreated', { targetInfo: this.targetInfo(target.id) });
        }
        if (client.autoAttach) client.autoAttachTarget(target.id);
      }
    } else if (method === 'browsingContext.contextDestroyed') {
      this.targets.delete(params.context);
      for (const client of this.clients) {
        if (client.discoverTargets) client.sendEvent('Target.targetDestroyed', { targetId: params.context });
      }
    } else if (method === 'browsingContext.navigationStarted' || method === 'browsingContext.load') {
      const target = this.targets.get(params.context);
      if (target && params.url) target.url = params.url;
      if (method === 'browsingContext.load') this.refreshTitle(params.context);
    } else if (method === 'network.beforeRequestSent' && params.isBlocked) {
      const handled = [...this.clients].some((client) => client.canHandlePaused(params.request?.url || ''));
      if (!handled) {
        this.bidi.send('network.continueRequest', { request: params.request.request }).catch(() => {});
      }
    }

    for (const client of this.clients) client.handleBidiEvent(event);
  }

  async refreshTitle(targetId) {
    try {
      const result = await this.bidi.send(
        'script.evaluate',
        {
          expression: 'document.title',
          target: { context: targetId },
          awaitPromise: false,
          resultOwnership: 'none',
        },
        4000
      );
      const title = result?.result?.value;
      const target = this.targets.get(targetId);
      if (typeof title === 'string' && target && target.title !== title) {
        target.title = title;
        for (const client of this.clients) {
          if (client.discoverTargets) client.sendEvent('Target.targetInfoChanged', { targetInfo: this.targetInfo(targetId) });
        }
      }
    } catch {
      // titles are best-effort
    }
  }

  wantsIntercept() {
    for (const client of this.clients) {
      if (client.wantsIntercept()) return true;
    }
    return false;
  }

  updateIntercept() {
    const run = this.interceptChain.then(async () => {
      const wanted = this.wantsIntercept();
      if (wanted && !this.interceptId) {
        const result = await this.bidi.send('network.addIntercept', { phases: ['beforeRequestSent'] });
        this.interceptId = result.intercept;
      } else if (!wanted && this.interceptId) {
        const intercept = this.interceptId;
        this.interceptId = null;
        await this.bidi.send('network.removeIntercept', { intercept });
      }
    });
    this.interceptChain = run.catch(() => {});
    return run;
  }

  handleHttp(request, response) {
    const sendJson = (status, payload) => {
      const body = JSON.stringify(payload);
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'access-control-allow-origin': '*',
        'cache-control': 'no-store',
      });
      response.end(body);
    };

    const url = new URL(request.url, `http://${request.headers.host || `${this.host}:${this.port}`}`);
    const pathname = url.pathname;

    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, PUT, POST, OPTIONS',
        'access-control-allow-headers': '*',
      });
      return response.end();
    }

    if (pathname === '/json/version' || pathname === '/json/version/') {
      return sendJson(200, {
        Browser: `Firefox/${this.browserVersion}`,
        'Protocol-Version': CDP_PROTOCOL_VERSION,
        'User-Agent': this.userAgent,
        'V8-Version': '0',
        'WebKit-Version': '0',
        webSocketDebuggerUrl: this.cdpWsUrl,
      });
    }

    if (pathname === '/json/list' || pathname === '/json' || pathname === '/json/') {
      return sendJson(200, [...this.targets.values()].map((target) => this.targetJson(target.id)));
    }

    if (pathname === '/json/new') {
      const targetUrl = url.searchParams.get('url') || 'about:blank';
      this.createTarget(targetUrl, { background: false })
        .then((targetId) => sendJson(200, this.targetJson(targetId)))
        .catch((error) => sendJson(500, { error: error.message }));
      return;
    }

    const action = pathname.match(/^\/json\/(activate|close)\/(.+)$/);
    if (action) {
      const targetId = decodeURIComponent(action[2]);
      const operation = action[1] === 'activate' ? this.activateTarget(targetId) : this.closeTarget(targetId);
      operation
        .then(() => {
          response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
          response.end('OK');
        })
        .catch((error) => sendJson(404, { error: error.message }));
      return;
    }

    if (pathname === '/json/protocol') {
      return sendJson(200, CDP_PROTOCOL);
    }

    if (pathname === '/healthz') {
      return sendJson(200, {
        ok: !this.closed,
        clients: this.clients.size,
        targets: this.targets.size,
        bidiConnected: this.bidi.connected,
      });
    }

    sendJson(404, { error: 'not found' });
  }

  targetJson(targetId) {
    const target = this.getTarget(targetId);
    return {
      description: '',
      devtoolsFrontendUrl: '',
      id: target.id,
      title: target.title || target.url,
      type: 'page',
      url: target.url,
      webSocketDebuggerUrl: `ws://${this.host}:${this.port}/devtools/page/${target.id}`,
      browserContextId: this.browserContextId,
    };
  }

  handleUpgrade(request, socket, head) {
    const url = new URL(request.url, `http://${request.headers.host || `${this.host}:${this.port}`}`);
    const pageMatch = url.pathname.match(/^\/devtools\/page\/(.+)$/);
    const browserMatch = url.pathname.match(/^\/devtools\/browser\/?([^/]*)$/);
    let pageTargetId = null;

    if (pageMatch) {
      pageTargetId = decodeURIComponent(pageMatch[1]);
      if (!this.targets.has(pageTargetId)) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    } else if (!browserMatch) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const websocket = acceptWebSocket(request, socket, head);
    if (!websocket) return;
    const client = new CdpClient(this, websocket, { pageTargetId });
    this.clients.add(client);
  }

  removeClient(client) {
    this.clients.delete(client);
    this.updateIntercept().catch(() => {});
  }

  async shutdown() {
    if (this.closed) return;
    this.closed = true;
    this.onShutdown?.();
    for (const client of this.clients) client.close();
    this.clients.clear();
    await new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      setTimeout(resolve, 1000);
    });
  }
}
