// Test helpers: a tiny CDP-over-WebSocket client and a local HTTP fixture.

import http from 'node:http';
import { connectWebSocket } from '../src/ws.mjs';

export class CdpTestClient {
  constructor(websocket) {
    this.websocket = websocket;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.closed = false;

    websocket.on('message', (raw) => {
      const message = JSON.parse(raw);
      if (message.id != null) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) {
          const error = new Error(message.error.message);
          error.code = message.error.code;
          pending.reject(error);
        } else {
          pending.resolve(message.result);
        }
        return;
      }
      this.events.push(message);
    });
    websocket.on('close', () => {
      this.closed = true;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
  }

  static async connect(url) {
    const websocket = await connectWebSocket(url, { timeout: 15000 });
    return new CdpTestClient(websocket);
  }

  send(method, params = {}, sessionId, timeout = 20000) {
    if (this.closed) return Promise.reject(new Error('CDP connection closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      const message = { id, method, params };
      if (sessionId) message.sessionId = sessionId;
      this.websocket.sendText(JSON.stringify(message));
    });
  }

  waitFor(method, { sessionId, predicate, timeout = 15000 } = {}) {
    const matches = (event) =>
      event.method === method &&
      (sessionId === undefined || event.sessionId === sessionId) &&
      (!predicate || predicate(event.params || {}));

    const existing = this.events.find(matches);
    if (existing) {
      this.events.splice(this.events.indexOf(existing), 1);
      return Promise.resolve(existing.params);
    }

    return new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = () => {
        const found = this.events.find(matches);
        if (found) {
          this.events.splice(this.events.indexOf(found), 1);
          return resolve(found.params);
        }
        if (Date.now() - started > timeout) return reject(new Error(`Timed out waiting for ${method}`));
        setTimeout(poll, 50);
      };
      poll();
    });
  }

  close() {
    this.closed = true;
    this.websocket.close(1000);
  }
}

export function startFixtureServer() {
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (pathname === '/api') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end('{"real":true}');
      return;
    }
    if (pathname === '/img.png') {
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64'
      );
      response.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'no-store' });
      response.end(png);
      return;
    }
    if (pathname === '/page') {
      response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
      response.end(`<!doctype html>
<html><head><title>Fixture</title></head>
<body>
  <input id="name">
  <button id="btn" style="position:absolute;left:20px;top:120px;width:120px;height:40px" onclick="window.__clicks=(window.__clicks||0)+1">Click</button>
  <div id="result"></div>
  <img src="/img.png">
  <script>
    fetch('/api').then(r => r.text()).then(t => { window.__api = t; document.getElementById('result').textContent = t; });
  </script>
</body></html>`);
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

export async function poll(fn, { timeout = 10000, interval = 100 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('poll timed out');
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
