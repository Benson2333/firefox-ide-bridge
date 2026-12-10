// One CDP WebSocket client. Owns target sessions and browser-level commands.

import { CdpError } from './errors.mjs';
import { CDP_PROTOCOL_VERSION } from './mapper.mjs';
import { ClientSession } from './session.mjs';

let sessionCounter = 0;

export class CdpClient {
  constructor(bridge, websocket, { pageTargetId = null } = {}) {
    this.bridge = bridge;
    this.websocket = websocket;
    this.sessions = new Map();
    this.targetSessions = new Map();
    this.discoverTargets = false;
    this.autoAttach = false;
    this.closed = false;
    this.pageSession = null;

    if (pageTargetId) {
      this.pageSession = new ClientSession(this, pageTargetId, null);
      this.targetSessions.set(pageTargetId, this.pageSession);
    }

    websocket.on('message', (raw) => {
      this.onMessage(raw).catch(() => {});
    });
    websocket.on('close', () => this.dispose());
    websocket.on('error', () => {});
  }

  attachedTargetIds() {
    return [...this.targetSessions.keys()];
  }

  isAttached(targetId) {
    return this.targetSessions.has(targetId);
  }

  wantsIntercept() {
    return this.allSessions().some((session) => session.fetchEnabled);
  }

  canHandlePaused(url) {
    return this.allSessions().some((session) => session.fetchEnabled && session.matchFetch(url));
  }

  allSessions() {
    const set = new Set(this.sessions.values());
    if (this.pageSession) set.add(this.pageSession);
    return [...set];
  }

  sendEvent(method, params, sessionId) {
    if (this.closed) return;
    const message = { method, params };
    if (sessionId) message.sessionId = sessionId;
    this.websocket.sendText(JSON.stringify(message));
  }

  async onMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!message || message.id == null || !message.method) return;

    try {
      const result = await this.dispatch(message.method, message.params || {}, message.sessionId);
      if (this.closed) return;
      this.websocket.sendText(JSON.stringify({ id: message.id, result: result ?? {} }));
    } catch (error) {
      if (this.closed) return;
      this.websocket.sendText(
        JSON.stringify({
          id: message.id,
          error: {
            code: error instanceof CdpError ? error.code : -32000,
            message: error.message || String(error),
          },
        })
      );
    }
  }

  sessionFor(sessionId) {
    if (sessionId) {
      const session = this.sessions.get(sessionId);
      if (!session) throw new CdpError(-32001, `Session ${sessionId} was not found`);
      return session;
    }
    if (this.pageSession) return this.pageSession;
    throw new CdpError(-32000, 'No page target attached. Send Target.attachToTarget first.');
  }

  attach(targetId) {
    if (!this.bridge.targets.has(targetId)) throw new CdpError(-32602, `No target with id ${targetId}`);
    const existing = this.targetSessions.get(targetId);
    if (existing) return existing;

    const session = new ClientSession(this, targetId, `cdp-session-${++sessionCounter}`);
    this.sessions.set(session.sessionId, session);
    this.targetSessions.set(targetId, session);
    return session;
  }

  detach(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    this.targetSessions.delete(session.targetId);
    session.fetchEnabled = false;
    this.bridge.updateIntercept().catch(() => {});
    this.sendEvent('Target.detachedFromTarget', { sessionId, targetId: session.targetId });
  }

  detachTarget(targetId) {
    const session = this.targetSessions.get(targetId);
    if (!session) return;
    if (session === this.pageSession) {
      this.pageSession = null;
      this.targetSessions.delete(targetId);
      return;
    }
    this.sessions.delete(session.sessionId);
    this.targetSessions.delete(targetId);
    this.sendEvent('Target.detachedFromTarget', { sessionId: session.sessionId, targetId });
  }

  autoAttachTarget(targetId) {
    if (!this.bridge.targets.has(targetId)) return;
    const session = this.attach(targetId);
    this.sendEvent('Target.attachedToTarget', {
      sessionId: session.sessionId ?? '',
      targetInfo: this.bridge.targetInfo(targetId),
      waitingForDebugger: false,
    });
  }

  handleBidiEvent(event) {
    if (event.method === 'browsingContext.contextDestroyed') {
      const targetId = event.params.context;
      if (this.targetSessions.has(targetId)) {
        this.detachTarget(targetId);
        this.bridge.targets.delete(targetId);
      }
      return;
    }
    for (const session of this.allSessions()) session.onBidiEvent(event);
  }

  async dispatch(method, params, sessionId) {
    if (method.startsWith('Target.')) return this.targetCommand(method, params);
    if (method.startsWith('Browser.')) return this.browserCommand(method, params);
    return this.sessionFor(sessionId).dispatch(method, params);
  }

  async targetCommand(method, params) {
    switch (method) {
      case 'Target.setDiscoverTargets': {
        this.discoverTargets = params.discover === true;
        if (this.discoverTargets) {
          for (const target of this.bridge.targets.values()) {
            this.sendEvent('Target.targetCreated', { targetInfo: this.bridge.targetInfo(target.id) });
          }
        }
        return {};
      }
      case 'Target.getTargets':
        await this.bridge.refreshTargets();
        return { targetInfos: this.bridge.targetInfoList() };
      case 'Target.getTargetInfo':
        if (params.targetId) return { targetInfo: this.bridge.targetInfo(params.targetId) };
        return { targetInfo: this.bridge.targetInfoList()[0] };
      case 'Target.attachToTarget': {
        const session = this.attach(params.targetId);
        return { sessionId: session.sessionId ?? '' };
      }
      case 'Target.detachFromTarget':
        if (params.sessionId) this.detach(params.sessionId);
        return {};
      case 'Target.createTarget': {
        const targetId = await this.bridge.createTarget(params.url || 'about:blank', {
          background: params.background === true,
        });
        if (this.discoverTargets) {
          this.sendEvent('Target.targetCreated', { targetInfo: this.bridge.targetInfo(targetId) });
        }
        if (this.autoAttach) this.autoAttachTarget(targetId);
        return { targetId };
      }
      case 'Target.closeTarget':
        for (const session of this.allSessions()) {
          if (session.targetId === params.targetId) this.detachTarget(params.targetId);
        }
        await this.bridge.closeTarget(params.targetId);
        return { success: true };
      case 'Target.activateTarget':
        await this.bridge.activateTarget(params.targetId);
        return {};
      case 'Target.setAutoAttach': {
        this.autoAttach = params.autoAttach === true;
        if (this.autoAttach) {
          for (const target of this.bridge.targets.values()) {
            if (!this.isAttached(target.id)) this.autoAttachTarget(target.id);
          }
        }
        return {};
      }
      case 'Target.sendMessageToTarget': {
        const session = this.sessions.get(params.sessionId);
        if (!session) throw new CdpError(-32001, `Session ${params.sessionId} was not found`);
        let inner;
        try {
          inner = JSON.parse(params.message);
        } catch {
          throw new CdpError(-32602, 'Target.sendMessageToTarget expects a JSON message');
        }
        const result = await session.dispatch(inner.method, inner.params || {});
        this.sendEvent('Target.receivedMessageFromTarget', {
          sessionId: params.sessionId,
          message: JSON.stringify({ id: inner.id, result: result ?? {} }),
        });
        return {};
      }
      case 'Target.setAttachToFrames':
      case 'Target.exposeDevToolsProtocol':
        return {};
      default:
        throw new CdpError(-32601, `${method} is not supported by firefox-ide-bridge`);
    }
  }

  async browserCommand(method, params) {
    switch (method) {
      case 'Browser.getVersion':
        return {
          protocolVersion: CDP_PROTOCOL_VERSION,
          product: `Firefox/${this.bridge.browserVersion}`,
          revision: this.bridge.browserVersion,
          userAgent: this.bridge.userAgent,
          jsVersion: '',
        };
      case 'Browser.getBrowserContexts':
        return { browserContextIds: [this.bridge.browserContextId] };
      case 'Browser.createBrowserContext':
        throw new CdpError(-32601, 'Browser.createBrowserContext is not available: Firefox BiDi user contexts are not mapped');
      case 'Browser.disposeBrowserContext':
        return {};
      case 'Browser.setDownloadBehavior':
        return {};
      case 'Browser.grantPermissions':
      case 'Browser.resetPermissions':
        return {};
      case 'Browser.close':
        setTimeout(() => this.bridge.shutdown(), 0);
        return {};
      default:
        throw new CdpError(-32601, `${method} is not supported by firefox-ide-bridge`);
    }
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.sessions.clear();
    this.targetSessions.clear();
    this.pageSession = null;
    this.bridge.removeClient(this);
  }

  close() {
    this.dispose();
    this.websocket.close(1000);
  }
}
