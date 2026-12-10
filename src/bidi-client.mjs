// WebDriver BiDi client for Firefox's `--remote-debugging-port` endpoint.
// Firefox 153 exposes exactly one BiDi session, so the bridge keeps a single
// connection and multiplexes every CDP client over it.

import { EventEmitter } from 'node:events';
import { connectWebSocket } from './ws.mjs';

export const PRIMARY_EVENTS = [
  'browsingContext.contextCreated',
  'browsingContext.contextDestroyed',
  'browsingContext.navigationStarted',
  'browsingContext.domContentLoaded',
  'browsingContext.load',
  'browsingContext.navigationFailed',
  'browsingContext.navigationAborted',
  'browsingContext.userPromptOpened',
  'log.entryAdded',
  'network.beforeRequestSent',
  'network.responseStarted',
  'network.responseCompleted',
  'network.fetchError',
  'script.realmCreated',
  'script.realmDestroyed',
];

export const MINIMAL_EVENTS = [
  'browsingContext.contextCreated',
  'browsingContext.navigationStarted',
  'browsingContext.domContentLoaded',
  'browsingContext.load',
  'log.entryAdded',
  'network.beforeRequestSent',
  'network.responseStarted',
  'network.responseCompleted',
  'network.fetchError',
  'script.realmCreated',
  'script.realmDestroyed',
];

export class BidiError extends Error {
  constructor(method, payload) {
    const detail = payload?.message ? `${payload.error}: ${payload.message}` : String(payload?.error ?? 'unknown error');
    super(`${method} failed: ${detail}`);
    this.name = 'BidiError';
    this.method = method;
    this.bidiError = payload?.error;
    this.bidiMessage = payload?.message;
    this.stacktrace = payload?.stacktrace;
  }
}

export class BidiClient extends EventEmitter {
  constructor(wsUrl, { timeout = 20000, requestTimeout = 20000 } = {}) {
    super();
    this.wsUrl = wsUrl;
    this.timeout = timeout;
    this.requestTimeout = requestTimeout;
    this.nextId = 1;
    this.pending = new Map();
    this.connected = false;
    this.sessionId = null;
    this.closed = false;
    this.ws = null;
  }

  async connect({ events = PRIMARY_EVENTS } = {}) {
    this.ws = await connectWebSocket(this.wsUrl, { timeout: this.timeout });
    this.ws.on('message', (raw) => this._onMessage(raw));
    this.ws.on('close', () => {
      this.connected = false;
      if (!this.closed) {
        this.closed = true;
        this.emit('disconnected');
      }
      for (const { reject } of this.pending.values()) reject(new Error('WebDriver BiDi connection closed'));
      this.pending.clear();
    });
    this.ws.on('error', (error) => this.emit('error', error));

    const session = await this.send('session.new', {
      capabilities: { alwaysMatch: { acceptInsecureCerts: true } },
    });
    this.sessionId = session.sessionId;
    this.connected = true;

    try {
      await this.send('session.subscribe', { events });
    } catch (error) {
      await this.send('session.subscribe', { events: MINIMAL_EVENTS }).catch(() => {});
    }
    return {
      sessionId: this.sessionId,
      capabilities: session.capabilities,
    };
  }

  _onMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message.id != null) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.type === 'error') entry.reject(new BidiError(entry.method, message));
      else entry.resolve(message.result);
      return;
    }
    if (message.method) {
      this.emit('event', { method: message.method, params: message.params });
      this.emit(message.method, message.params);
    }
  }

  send(method, params = {}, timeout = this.requestTimeout) {
    if (this.closed || !this.ws) return Promise.reject(new Error('WebDriver BiDi connection is not open'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeout}ms`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.sendText(JSON.stringify({ id, method, params }));
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.send('session.end', {}, 3000);
    } catch {
      // session may already be gone
    }
    this.ws?.close(1000);
    this.ws?.destroy();
  }
}
