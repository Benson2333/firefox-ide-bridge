// CDP command implementation for one attached Firefox tab.
// Every handler is a thin translation onto WebDriver BiDi commands.

import { CdpError } from './errors.mjs';
import {
  cdpArgumentToBidi,
  headersToObject,
  mapConsoleType,
  mapLogLevel,
  mapResourceType,
  mapStackTrace,
  normalizeSameSite,
  objectToHeaders,
  remoteToCdp,
  remoteToPlain,
} from './mapper.mjs';

const SPECIAL_KEYS = {
  Enter: '\uE007',
  Return: '\uE006',
  Tab: '\uE004',
  Backspace: '\uE003',
  Escape: '\uE00C',
  Esc: '\uE00C',
  Delete: '\uE017',
  Insert: '\uE016',
  Home: '\uE011',
  End: '\uE010',
  PageUp: '\uE00E',
  PageDown: '\uE00F',
  ArrowLeft: '\uE012',
  ArrowUp: '\uE013',
  ArrowRight: '\uE014',
  ArrowDown: '\uE015',
  Shift: '\uE008',
  Control: '\uE009',
  Alt: '\uE00A',
  Meta: '\uE03D',
  ' ': '\uE00D',
};

const MOUSE_BUTTON = { left: 0, middle: 1, right: 2, back: 3, forward: 4 };

const UNSUPPORTED_DEBUGGER =
  'Firefox 153 WebDriver BiDi 1.0 does not expose a script-pause primitive (no script.pause / debugger module), ' +
  'and the legacy -start-debugger-server RDP endpoint is no longer available. Breakpoints cannot be mapped onto CDP Debugger; ' +
  'use console/exception events and Page.addScriptToEvaluateOnNewDocument for debug observation. See docs/CONFIGURATION.md.';

function keyValue(params) {
  if (params.key && params.key.length === 1) return params.key;
  if (params.text && params.text.length === 1) return params.text;
  if (params.key && SPECIAL_KEYS[params.key]) return SPECIAL_KEYS[params.key];
  if (params.code) {
    const match = /^(Key[A-Z]|Digit\d)$/.exec(params.code);
    if (match) return params.code.startsWith('Key') ? params.code.slice(3).toLowerCase() : params.code.slice(5);
  }
  return params.key || params.text || '';
}

function globMatch(url, pattern) {
  if (!pattern || pattern === '*' || pattern === '<all_urls>') return true;
  const escaped = String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(url);
}

function quad(x, y, width, height) {
  return [x, y, x + width, y, x + width, y + height, x, y + height];
}

export class ClientSession {
  constructor(client, targetId, sessionId) {
    this.client = client;
    this.bridge = client.bridge;
    this.bidi = client.bridge.bidi;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.domains = new Set();

    this.realms = new Map();
    this.nextContextId = 1;
    this.defaultRealm = null;

    this.documentSharedId = null;
    this.nodes = new Map([[1, { document: true }]]);
    this.sharedToNode = new Map();
    this.nextNodeId = 2;

    this.objectRefs = new Map();
    this.loaderId = '';
    this.fetchEnabled = false;
    this.fetchPatterns = ['*'];
    this.seenRequests = new Set();
    this.preloadScripts = new Map();
  }

  emit(method, params) {
    this.client.sendEvent(method, params, this.sessionId ?? undefined);
  }

  isDomainEnabled(name) {
    return this.domains.has(name);
  }

  currentUrl() {
    return this.bridge.targets.get(this.targetId)?.url || 'about:blank';
  }

  // ---------- BiDi events ----------

  onBidiEvent(event) {
    const { method, params } = event;

    if (method === 'script.realmCreated') {
      if (params.context === this.targetId && params.type === 'window') this.allocateRealm(params);
      return;
    }
    if (method === 'script.realmDestroyed') {
      const contextId = this.realms.get(params.realm);
      if (contextId != null) {
        this.realms.delete(params.realm);
        if (this.defaultRealm === params.realm) this.defaultRealm = null;
        if (this.isDomainEnabled('Runtime')) {
          this.emit('Runtime.executionContextDestroyed', { executionContextId: contextId });
          this.emit('Runtime.executionContextsCleared', {});
        }
      }
      return;
    }
    if (method === 'log.entryAdded') {
      if (params.source?.context === this.targetId) this.handleLogEntry(params);
      return;
    }
    if (params.context !== this.targetId) return;

    switch (method) {
      case 'browsingContext.navigationStarted':
        this.beginNavigation(params);
        break;
      case 'browsingContext.domContentLoaded':
        this.emitPageLifecycle('DOMContentLoaded', params);
        if (this.isDomainEnabled('Page')) this.emit('Page.domContentEventFired', { timestamp: params.timestamp / 1000 });
        break;
      case 'browsingContext.load':
        this.emitPageLifecycle('load', params);
        if (this.isDomainEnabled('Page')) {
          this.emit('Page.loadEventFired', { timestamp: params.timestamp / 1000 });
          this.emit('Page.frameStoppedLoading', { frameId: this.targetId });
        }
        break;
      case 'browsingContext.navigationFailed':
      case 'browsingContext.navigationAborted':
        if (this.isDomainEnabled('Page')) this.emit('Page.frameStoppedLoading', { frameId: this.targetId });
        break;
      case 'browsingContext.userPromptOpened':
        if (this.isDomainEnabled('Page')) {
          this.emit('Page.javascriptDialogOpening', {
            url: this.currentUrl(),
            message: params.message || '',
            type: params.type === 'alert' ? 'alert' : params.type === 'confirm' ? 'confirm' : 'prompt',
            hasBrowserHandler: false,
            defaultPrompt: params.defaultValue || '',
          });
        }
        break;
      case 'network.beforeRequestSent':
        this.handleBeforeRequest(params);
        break;
      case 'network.responseStarted':
        this.handleResponseStarted(params);
        break;
      case 'network.responseCompleted':
        this.handleResponseCompleted(params);
        break;
      case 'network.fetchError':
        this.handleFetchError(params);
        break;
      default:
        break;
    }
  }

  beginNavigation(params) {
    this.loaderId = params.navigation || this.loaderId;
    this.documentSharedId = null;
    this.nodes = new Map([[1, { document: true }]]);
    this.sharedToNode.clear();
    this.defaultRealm = null;
    const target = this.bridge.targets.get(this.targetId);
    if (target && params.url) target.url = params.url;
    if (this.isDomainEnabled('Page')) {
      this.emit('Page.frameStartedLoading', { frameId: this.targetId });
      this.emit('Page.frameNavigated', {
        frame: {
          id: this.targetId,
          loaderId: this.loaderId,
          url: params.url || this.currentUrl(),
          domainAndRegistry: '',
          securityOrigin: this.origin(),
          mimeType: 'text/html',
        },
        type: 'Navigation',
      });
    }
  }

  emitPageLifecycle(name, params) {
    if (!this.isDomainEnabled('Page')) return;
    this.emit('Page.lifecycleEvent', {
      frameId: this.targetId,
      loaderId: params.navigation || this.loaderId,
      name,
      timestamp: params.timestamp / 1000,
    });
  }

  origin() {
    try {
      return new URL(this.currentUrl()).origin;
    } catch {
      return 'null';
    }
  }

  async buildFrameTree() {
    const frameFor = (context) => ({
      id: context.context,
      ...(context.parent ? { parentId: context.parent } : {}),
      loaderId: '',
      url: context.url || 'about:blank',
      domainAndRegistry: '',
      securityOrigin: (() => {
        try {
          return new URL(context.url || 'about:blank').origin;
        } catch {
          return 'null';
        }
      })(),
      mimeType: 'text/html',
      secureContextType: 'Secure',
      crossOriginIsolatedContextType: 'NotIsolated',
      gatedAPIFeatures: [],
    });
    const nodeFor = (context) => ({
      frame: frameFor(context),
      childFrames: (context.children || []).map(nodeFor),
    });

    const root = {
      id: this.targetId,
      loaderId: this.loaderId,
      url: this.currentUrl(),
      domainAndRegistry: '',
      securityOrigin: this.origin(),
      mimeType: 'text/html',
      secureContextType: 'Secure',
      crossOriginIsolatedContextType: 'NotIsolated',
      gatedAPIFeatures: [],
    };

    try {
      const tree = await this.bidi.send('browsingContext.getTree', { root: this.targetId });
      const context = (tree.contexts || [])[0];
      if (context?.children?.length) {
        const nodes = context.children.map(nodeFor);
        return { frame: root, childFrames: nodes };
      }
    } catch {
      // frame tree is best-effort
    }
    return { frame: root, childFrames: [] };
  }

  handleLogEntry(entry) {
    const realmId = entry.source?.realm;
    const executionContextId = (realmId && this.realms.get(realmId)) || 0;
    const args = (entry.args || []).map((arg) => remoteToCdp(arg, { register: (id, kind) => this.registerObject(id, kind) }));

    if (entry.type === 'console') {
      if (this.isDomainEnabled('Runtime')) {
        this.emit('Runtime.consoleAPICalled', {
          type: mapConsoleType(entry.method),
          args,
          executionContextId,
          timestamp: entry.timestamp,
          stackTrace: mapStackTrace(entry.stackTrace),
        });
      }
      if (this.isDomainEnabled('Log')) {
        this.emit('Log.entryAdded', {
          entry: {
            source: 'javascript',
            level: mapLogLevel(entry.level),
            text: entry.text || '',
            timestamp: entry.timestamp,
            url: entry.stackTrace?.callFrames?.[0]?.url,
            lineNumber: entry.stackTrace?.callFrames?.[0]?.lineNumber,
          },
        });
      }
      return;
    }

    if (entry.type === 'javascript') {
      if (this.isDomainEnabled('Runtime')) {
        this.emit('Runtime.exceptionThrown', {
          timestamp: entry.timestamp,
          exceptionDetails: {
            exceptionId: 1,
            text: entry.text || 'Uncaught',
            lineNumber: Math.max(0, (entry.stackTrace?.callFrames?.[0]?.lineNumber ?? 1) - 1),
            columnNumber: Math.max(0, (entry.stackTrace?.callFrames?.[0]?.columnNumber ?? 1) - 1),
            url: entry.stackTrace?.callFrames?.[0]?.url || this.currentUrl(),
            stackTrace: mapStackTrace(entry.stackTrace),
            executionContextId,
            exception: args[0] || { type: 'object', subtype: 'error', description: entry.text || 'Error' },
          },
        });
      }
      if (this.isDomainEnabled('Log')) {
        this.emit('Log.entryAdded', {
          entry: {
            source: 'javascript',
            level: 'error',
            text: entry.text || '',
            timestamp: entry.timestamp,
            url: entry.stackTrace?.callFrames?.[0]?.url,
            lineNumber: entry.stackTrace?.callFrames?.[0]?.lineNumber,
          },
        });
      }
      return;
    }

    if (this.isDomainEnabled('Log')) {
      this.emit('Log.entryAdded', {
        entry: {
          source: 'other',
          level: mapLogLevel(entry.level),
          text: entry.text || '',
          timestamp: entry.timestamp,
        },
      });
    }
  }

  // ---------- Network ----------

  requestRecord(params) {
    const request = params.request || {};
    return {
      requestId: request.request,
      url: request.url || '',
      method: request.method || 'GET',
      headers: headersToObject(request.headers),
      hasPostData: (request.bodySize ?? 0) > 0,
      destination: request.destination,
      timestamp: (params.timestamp ?? Date.now()) / 1000,
    };
  }

  firstSeen(requestId) {
    if (!requestId) return true;
    if (this.seenRequests.has(requestId)) return false;
    this.seenRequests.add(requestId);
    if (this.seenRequests.size > 3000) this.seenRequests.delete(this.seenRequests.values().next().value);
    return true;
  }

  handleBeforeRequest(params) {
    const record = this.requestRecord(params);
    const blocked = params.isBlocked === true;

    if (this.isDomainEnabled('Network') && this.firstSeen(record.requestId)) {
      this.emit('Network.requestWillBeSent', {
        requestId: record.requestId,
        loaderId: params.navigation || this.loaderId,
        documentURL: this.currentUrl(),
        request: {
          url: record.url,
          method: record.method,
          headers: record.headers,
          hasPostData: record.hasPostData,
          initialPriority: 'High',
          referrerPolicy: 'no-referrer-when-downgrade',
        },
        timestamp: record.timestamp,
        wallTime: Date.now() / 1000,
        initiator: { type: 'other' },
        redirectHasExtraInfo: false,
        type: mapResourceType(record.destination),
        frameId: this.targetId,
        hasUserGesture: false,
      });
    }

    if (blocked && this.fetchEnabled && this.matchFetch(record.url)) {
      this.emit('Fetch.requestPaused', {
        requestId: record.requestId,
        request: {
          url: record.url,
          method: record.method,
          headers: record.headers,
          hasPostData: record.hasPostData,
          initialPriority: 'High',
          referrerPolicy: 'no-referrer-when-downgrade',
        },
        frameId: this.targetId,
        resourceType: mapResourceType(record.destination),
        networkId: record.requestId,
      });
    }
  }

  handleResponseStarted(params) {
    if (!this.isDomainEnabled('Network')) return;
    const request = params.request || {};
    const response = params.response || {};
    this.emit('Network.responseReceived', {
      requestId: request.request,
      loaderId: params.navigation || this.loaderId,
      timestamp: (params.timestamp ?? Date.now()) / 1000,
      type: mapResourceType(request.destination),
      response: {
        url: response.url || request.url || '',
        status: response.status ?? 0,
        statusText: response.statusText || '',
        headers: headersToObject(response.headers),
        mimeType: response.mimeType || '',
        connectionReused: false,
        connectionId: 0,
        encodedDataLength: response.bytesReceived ?? 0,
        protocol: response.protocol || '',
        securityState: 'unknown',
        fromDiskCache: response.fromCache === true,
        fromServiceWorker: false,
      },
      frameId: this.targetId,
      hasExtraInfo: false,
    });
  }

  handleResponseCompleted(params) {
    if (!this.isDomainEnabled('Network')) return;
    const request = params.request || {};
    const response = params.response || {};
    this.emit('Network.loadingFinished', {
      requestId: request.request,
      timestamp: (params.timestamp ?? Date.now()) / 1000,
      encodedDataLength: response.bodySize ?? response.bytesReceived ?? 0,
    });
  }

  handleFetchError(params) {
    if (!this.isDomainEnabled('Network')) return;
    const request = params.request || {};
    this.emit('Network.loadingFailed', {
      requestId: request.request,
      timestamp: (params.timestamp ?? Date.now()) / 1000,
      type: mapResourceType(request.destination),
      errorText: params.errorText || 'net::ERR_FAILED',
      canceled: false,
    });
  }

  matchFetch(url) {
    return this.fetchPatterns.some((pattern) => globMatch(url, pattern));
  }

  // ---------- Runtime helpers ----------

  allocateRealm(realm) {
    if (this.realms.has(realm.realm)) return;
    const contextId = this.nextContextId++;
    this.realms.set(realm.realm, contextId);
    this.defaultRealm = realm.realm;
    if (this.isDomainEnabled('Runtime')) {
      this.emit('Runtime.executionContextCreated', {
        context: {
          id: contextId,
          origin: realm.origin || 'null',
          name: '',
          uniqueId: realm.realm,
          auxData: { frameId: this.targetId, isDefault: realm.realm === this.defaultRealm },
        },
      });
    }
  }

  realmTarget(executionContextId) {
    if (executionContextId != null) {
      for (const [realm, id] of this.realms) {
        if (id === executionContextId) return { realm };
      }
    }
    if (this.defaultRealm) return { realm: this.defaultRealm };
    return { context: this.targetId };
  }

  realmIdOf(realm) {
    return this.realms.get(realm) ?? 0;
  }

  async bidiCall(method, params) {
    try {
      return await this.bidi.send(method, params);
    } catch (error) {
      if (/no such realm/i.test(error.message)) {
        this.defaultRealm = null;
        const fallback = { ...params };
        if (fallback.target && fallback.target.realm) fallback.target = { context: this.targetId };
        return await this.bidi.send(method, fallback);
      }
      throw new CdpError(-32000, error.message);
    }
  }

  registerObject(objectId, kind) {
    if (!objectId) return objectId;
    this.objectRefs.set(objectId, kind);
    return objectId;
  }

  objectRef(objectId) {
    const kind = this.objectRefs.get(objectId);
    if (kind === 'sharedId') return { sharedId: objectId };
    if (this.sharedToNode.has(objectId)) return { sharedId: objectId };
    return { handle: objectId };
  }

  registerNode(sharedId) {
    if (!sharedId) return 0;
    if (this.sharedToNode.has(sharedId)) return this.sharedToNode.get(sharedId);
    const nodeId = this.nextNodeId++;
    this.sharedToNode.set(sharedId, nodeId);
    this.nodes.set(nodeId, { sharedId });
    return nodeId;
  }

  async ensureDocument() {
    if (this.documentSharedId) return this.documentSharedId;
    const result = await this.bidiCall('script.evaluate', {
      expression: 'document',
      target: { context: this.targetId },
      awaitPromise: false,
      resultOwnership: 'root',
    });
    const sharedId = result?.result?.sharedId;
    if (!sharedId) throw new CdpError(-32000, 'Could not resolve the document node');
    this.documentSharedId = sharedId;
    this.sharedToNode.set(sharedId, 1);
    this.nodes.set(1, { sharedId });
    return sharedId;
  }

  async nodeSharedId(nodeId) {
    if (nodeId === 1) return this.ensureDocument();
    const node = this.nodes.get(nodeId);
    if (!node?.sharedId) throw new CdpError(-32000, `Unknown nodeId ${nodeId}`);
    return node.sharedId;
  }

  async callOnNode(sharedId, functionDeclaration, args = [], returnByValue = true) {
    const result = await this.bidiCall('script.callFunction', {
      functionDeclaration,
      this: { sharedId },
      target: { context: this.targetId },
      arguments: args,
      awaitPromise: false,
      resultOwnership: returnByValue ? 'none' : 'root',
    });
    if (result.type === 'exception') {
      throw new CdpError(-32000, result.exceptionDetails?.text || 'Evaluation failed');
    }
    return returnByValue ? remoteToPlain(result.result) : result.result;
  }

  nodePayload(nodeId, sharedId, data) {
    const attributes = [];
    for (const [name, value] of Object.entries(data.attributes || {})) attributes.push(name, value);
    return {
      nodeId,
      backendNodeId: nodeId,
      nodeType: data.nodeType ?? 1,
      nodeName: data.nodeName || String(data.localName || '').toUpperCase(),
      localName: data.localName || '',
      nodeValue: data.nodeValue || '',
      documentURL: data.documentURL || this.currentUrl(),
      baseURL: data.baseURL || this.currentUrl(),
      childNodeCount: data.childNodeCount ?? 0,
      attributes,
      ...(sharedId ? {} : {}),
    };
  }

  async describeNodeById(nodeId) {
    const sharedId = await this.nodeSharedId(nodeId);
    const data = await this.callOnNode(
      sharedId,
      'function(){ const doc=this.ownerDocument||this; return {nodeType:this.nodeType,nodeName:this.nodeName,localName:this.localName||"",nodeValue:this.nodeValue||"",childNodeCount:this.childNodeCount||0,attributes:Object.fromEntries(Array.from(this.attributes||[]).map(a=>[a.name,a.value])),documentURL:doc.URL||"",baseURL:doc.baseURL||"",outerHTML:this.outerHTML?String(this.outerHTML).slice(0,4096):undefined}; }'
    );
    return this.nodePayload(nodeId, sharedId, data || {});
  }

  // ---------- Command dispatch ----------

  async dispatch(method, params = {}) {
    const [domain] = method.split('.');
    switch (domain) {
      case 'Page':
        return this.pageCommand(method, params);
      case 'Runtime':
        return this.runtimeCommand(method, params);
      case 'DOM':
        return this.domCommand(method, params);
      case 'Input':
        return this.inputCommand(method, params);
      case 'Network':
        return this.networkCommand(method, params);
      case 'Fetch':
        return this.fetchCommand(method, params);
      case 'Log':
        return this.logCommand(method, params);
      case 'Debugger':
        return this.debuggerCommand(method, params);
      case 'Emulation':
        return this.emulationCommand(method, params);
      case 'Storage':
        return this.storageCommand(method, params);
      case 'Inspector':
        this.domains.add('Inspector');
        return {};
      case 'Security':
      case 'Performance':
      case 'Profiler':
      case 'HeapProfiler':
        return {};
      default:
        throw new CdpError(-32601, `${method} is not supported by firefox-ide-bridge`);
    }
  }

  async pageCommand(method, params) {
    switch (method) {
      case 'Page.enable':
        this.domains.add('Page');
        return {};
      case 'Page.disable':
        this.domains.delete('Page');
        return {};
      case 'Page.navigate': {
        try {
          const result = await this.bidi.send('browsingContext.navigate', {
            context: this.targetId,
            url: params.url,
            wait: 'none',
          });
          this.loaderId = result.navigation || this.loaderId;
          const target = this.bridge.targets.get(this.targetId);
          if (target) target.url = result.url || params.url;
          return { frameId: this.targetId, loaderId: result.navigation || '', url: result.url || params.url };
        } catch (error) {
          throw new CdpError(-32000, error.message);
        }
      }
      case 'Page.reload':
        try {
          const reloadParams = { context: this.targetId, wait: 'none' };
          if (params.ignoreCache === true) reloadParams.ignoreCache = true;
          try {
            await this.bidi.send('browsingContext.reload', reloadParams);
          } catch (error) {
            if (/ignoreCache/i.test(error.message) && reloadParams.ignoreCache) {
              delete reloadParams.ignoreCache;
              await this.bidi.send('browsingContext.reload', reloadParams);
            } else {
              throw error;
            }
          }
        } catch (error) {
          throw new CdpError(-32000, error.message);
        }
        return {};
      case 'Page.captureScreenshot': {
        const format =
          params.format === 'jpeg'
            ? { type: 'image/jpeg', ...(params.quality != null ? { quality: Math.min(1, Math.max(0, params.quality / 100)) } : {}) }
            : { type: 'image/png' };
        try {
          const result = await this.bidi.send('browsingContext.captureScreenshot', { context: this.targetId, format });
          return { data: result.data };
        } catch (error) {
          throw new CdpError(-32000, error.message);
        }
      }
      case 'Page.getFrameTree':
        return { frameTree: await this.buildFrameTree() };
      case 'Page.createIsolatedWorld': {
        // BiDi 1.0 has no isolated world primitive. Return the main-world realm so
        // CDP clients that create a utility world keep working; code sharing the
        // page's global object is a documented deviation.
        if (!this.defaultRealm) {
          try {
            const realms = await this.bidi.send('script.getRealms', {});
            for (const realm of realms.realms || []) {
              if (realm.context === this.targetId && realm.type === 'window') this.allocateRealm(realm);
            }
          } catch {
            // ignore
          }
        }
        if (!this.defaultRealm) {
          try {
            const result = await this.bidi.send('script.evaluate', {
              expression: '1',
              target: { context: this.targetId },
              awaitPromise: false,
              resultOwnership: 'none',
            });
            if (result.realm) this.allocateRealm({ realm: result.realm, context: this.targetId, origin: this.origin() });
          } catch {
            // ignore
          }
        }
        return { executionContextId: this.realmIdOf(this.defaultRealm) };
      }
      case 'Page.addScriptToEvaluateOnNewDocument': {
        const identifier = `preload-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        try {
          const result = await this.bidi.send('script.addPreloadScript', {
            functionDeclaration: `() => {\n${params.source || ''}\n}`,
            contexts: [this.targetId],
          });
          this.preloadScripts.set(identifier, result.script);
          return { identifier };
        } catch (error) {
          throw new CdpError(-32000, error.message);
        }
      }
      case 'Page.removeScriptToEvaluateOnNewDocument': {
        const script = this.preloadScripts.get(params.identifier);
        if (script) {
          this.preloadScripts.delete(params.identifier);
          await this.bidi.send('script.removePreloadScript', { script }).catch(() => {});
        }
        return {};
      }
      case 'Page.bringToFront':
        await this.bidi.send('browsingContext.activate', { context: this.targetId }).catch(() => {});
        return {};
      case 'Page.close':
        await this.bidi.send('browsingContext.close', { context: this.targetId }).catch(() => {});
        this.bridge.targets.delete(this.targetId);
        return {};
      case 'Page.handleJavaScriptDialog':
        try {
          await this.bidi.send('browsingContext.handleUserPrompt', {
            context: this.targetId,
            accept: params.accept !== false,
            ...(params.promptText != null ? { userText: String(params.promptText) } : {}),
          });
        } catch (error) {
          throw new CdpError(-32000, error.message);
        }
        return {};
      case 'Page.setLifecycleEventsEnabled':
        return {};
      case 'Page.setBypassCSP':
        return {};
      case 'Page.getNavigationHistory':
        return {
          currentIndex: 0,
          entries: [{ id: 0, url: this.currentUrl(), userTypedURL: this.currentUrl(), title: this.currentUrl(), transitionType: 'typed' }],
        };
      case 'Page.getResourceTree':
        return { frameTree: (await this.pageCommand('Page.getFrameTree', params)).frameTree };
      default:
        throw new CdpError(-32601, `${method} is not supported on Firefox`);
    }
  }

  async runtimeCommand(method, params) {
    switch (method) {
      case 'Runtime.enable': {
        this.domains.add('Runtime');
        try {
          const realms = await this.bidi.send('script.getRealms', {});
          for (const realm of realms.realms || []) {
            if (realm.context === this.targetId && realm.type === 'window') this.allocateRealm(realm);
          }
        } catch {
          // realm discovery is best-effort
        }
        return {};
      }
      case 'Runtime.disable':
        this.domains.delete('Runtime');
        return {};
      case 'Runtime.evaluate': {
        const target = this.realmTarget(params.contextId);
        const result = await this.bidiCall('script.evaluate', {
          expression: params.expression,
          target,
          awaitPromise: params.awaitPromise === true,
          resultOwnership: params.returnByValue ? 'none' : 'root',
          userActivation: params.userGesture === true,
        });
        return this.evaluationResponse(result, params.returnByValue === true, result.realm);
      }
      case 'Runtime.callFunctionOn': {
        const target = this.realmTarget(params.executionContextId);
        const args = (params.arguments || []).map((argument) =>
          argument?.objectId ? this.objectRef(argument.objectId) : cdpArgumentToBidi(argument)
        );
        const callParams = {
          functionDeclaration: params.functionDeclaration,
          target,
          awaitPromise: params.awaitPromise === true,
          resultOwnership: params.returnByValue ? 'none' : 'root',
          arguments: args,
        };
        if (params.objectId) callParams.this = this.objectRef(params.objectId);
        const result = await this.bidiCall('script.callFunction', callParams);
        return this.evaluationResponse(result, params.returnByValue === true, result.realm);
      }
      case 'Runtime.getProperties': {
        const result = await this.bidiCall('script.callFunction', {
          functionDeclaration:
            'function(){ const out=[]; for (const k of Object.getOwnPropertyNames(this)) { let v; try { v=this[k]; } catch (e) { continue; } out.push([k,v]); } return out; }',
          this: this.objectRef(params.objectId),
          target: { context: this.targetId },
          awaitPromise: false,
          resultOwnership: 'root',
        });
        const entries = result.type === 'exception' ? [] : result.result?.value || [];
        return {
          result: entries.map(([name, remote]) => ({
            name: String(name),
            configurable: true,
            enumerable: true,
            writable: true,
            isOwn: true,
            value: remoteToCdp(remote, { register: (id, kind) => this.registerObject(id, kind) }),
          })),
          internalProperties: [],
        };
      }
      case 'Runtime.releaseObject': {
        const kind = this.objectRefs.get(params.objectId);
        this.objectRefs.delete(params.objectId);
        if (kind === 'handle') await this.bidi.send('script.disown', { handles: [params.objectId] }).catch(() => {});
        return {};
      }
      case 'Runtime.releaseObjectGroup':
        for (const [objectId, kind] of [...this.objectRefs]) {
          if (kind === 'handle') await this.bidi.send('script.disown', { handles: [objectId] }).catch(() => {});
          this.objectRefs.delete(objectId);
        }
        return {};
      case 'Runtime.runIfWaitingForDebugger':
        return {};
      case 'Runtime.compileScript':
        throw new CdpError(-32601, 'Runtime.compileScript is not available over WebDriver BiDi');
      default:
        throw new CdpError(-32601, `${method} is not supported on Firefox`);
    }
  }

  evaluationResponse(result, returnByValue, realm) {
    if (result.type === 'exception') {
      const details = result.exceptionDetails || {};
      return {
        result: remoteToCdp(result.result || { type: 'error' }, { register: (id, kind) => this.registerObject(id, kind) }),
        exceptionDetails: {
          exceptionId: 1,
          text: details.text || 'Uncaught',
          lineNumber: Math.max(0, (details.lineNumber ?? 1) - 1),
          columnNumber: Math.max(0, (details.columnNumber ?? 1) - 1),
          url: details.stackTrace?.callFrames?.[0]?.url || this.currentUrl(),
          stackTrace: mapStackTrace(details.stackTrace),
          exception: remoteToCdp(details.exception || { type: 'error' }, { register: (id, kind) => this.registerObject(id, kind) }),
          executionContextId: this.realmIdOf(realm),
        },
      };
    }
    return {
      result: remoteToCdp(result.result, {
        returnByValue,
        register: (id, kind) => this.registerObject(id, kind),
      }),
    };
  }

  async domCommand(method, params) {
    switch (method) {
      case 'DOM.enable':
        this.domains.add('DOM');
        return {};
      case 'DOM.disable':
        this.domains.delete('DOM');
        return {};
      case 'DOM.getDocument': {
        await this.ensureDocument();
        const root = {
          nodeId: 1,
          backendNodeId: 1,
          nodeType: 9,
          nodeName: '#document',
          localName: '',
          nodeValue: '',
          documentURL: this.currentUrl(),
          baseURL: this.currentUrl(),
          childNodeCount: 1,
        };
        if ((params.depth ?? 0) > 0) {
          const htmlNodeId = await this.querySelectorNode(1, 'html');
          if (htmlNodeId) root.children = [await this.describeNodeById(htmlNodeId)];
        }
        return { root };
      }
      case 'DOM.querySelector': {
        const nodeId = await this.querySelectorNode(params.nodeId ?? 1, params.selector);
        return { nodeId: nodeId || 0 };
      }
      case 'DOM.querySelectorAll': {
        const sharedId = await this.nodeSharedId(params.nodeId ?? 1);
        const result = await this.callOnNode(
          sharedId,
          'function(sel){ return Array.from(this.querySelectorAll(sel)); }',
          [{ type: 'string', value: params.selector }],
          false
        );
        const nodeIds = [];
        for (const remote of result?.value || []) {
          if (remote?.sharedId) nodeIds.push(this.registerNode(remote.sharedId));
        }
        return { nodeIds };
      }
      case 'DOM.describeNode': {
        let nodeId = params.nodeId;
        if (!nodeId && params.objectId) {
          const sharedId = params.objectId;
          const existing = this.sharedToNode.get(sharedId);
          nodeId = existing || this.registerNode(sharedId);
        }
        if (!nodeId) throw new CdpError(-32602, 'DOM.describeNode requires nodeId or objectId');
        return { node: await this.describeNodeById(nodeId) };
      }
      case 'DOM.getBoxModel': {
        const sharedId = await this.nodeSharedId(params.nodeId);
        const rect = await this.callOnNode(
          sharedId,
          'function(){ const r=this.getBoundingClientRect(); return {x:r.x,y:r.y,width:r.width,height:r.height}; }'
        );
        const x = Math.round(rect?.x ?? 0);
        const y = Math.round(rect?.y ?? 0);
        const width = Math.round(rect?.width ?? 0);
        const height = Math.round(rect?.height ?? 0);
        const box = quad(x, y, width, height);
        return { model: { content: box, padding: box, border: box, margin: box, width, height } };
      }
      case 'DOM.getOuterHTML': {
        const sharedId = await this.nodeSharedId(params.nodeId);
        const html = await this.callOnNode(sharedId, 'function(){ return this.outerHTML || ""; }');
        return { outerHTML: String(html ?? '') };
      }
      case 'DOM.setAttributeValue': {
        const sharedId = await this.nodeSharedId(params.nodeId);
        await this.callOnNode(
          sharedId,
          'function(name,value){ this.setAttribute(name,value); }',
          [
            { type: 'string', value: params.name },
            { type: 'string', value: params.value },
          ]
        );
        return {};
      }
      case 'DOM.removeAttribute': {
        const sharedId = await this.nodeSharedId(params.nodeId);
        await this.callOnNode(sharedId, 'function(name){ this.removeAttribute(name); }', [
          { type: 'string', value: params.name },
        ]);
        return {};
      }
      case 'DOM.getAttributes': {
        const sharedId = await this.nodeSharedId(params.nodeId);
        const attributes = await this.callOnNode(
          sharedId,
          'function(){ return Array.from(this.attributes||[]).flatMap(a=>[a.name,a.value]); }'
        );
        return { attributes: attributes || [] };
      }
      case 'DOM.focus': {
        const sharedId = await this.nodeSharedId(params.nodeId);
        await this.callOnNode(sharedId, 'function(){ this.focus(); }');
        return {};
      }
      case 'DOM.resolveNode': {
        const sharedId = await this.nodeSharedId(params.nodeId);
        return {
          object: {
            type: 'object',
            subtype: 'node',
            objectId: this.registerObject(sharedId, 'sharedId'),
            description: 'Node',
          },
        };
      }
      case 'DOM.setFileInputFiles':
        throw new CdpError(-32601, 'DOM.setFileInputFiles is not available over WebDriver BiDi');
      default:
        throw new CdpError(-32601, `${method} is not supported on Firefox`);
    }
  }

  async querySelectorNode(nodeId, selector) {
    const sharedId = await this.nodeSharedId(nodeId);
    const result = await this.callOnNode(
      sharedId,
      'function(sel){ return this.querySelector(sel); }',
      [{ type: 'string', value: selector }],
      false
    );
    if (!result || result.type === 'null' || !result.sharedId) return 0;
    return this.registerNode(result.sharedId);
  }

  async inputCommand(method, params) {
    switch (method) {
      case 'Input.dispatchMouseEvent':
        return this.dispatchMouse(params);
      case 'Input.dispatchKeyEvent':
        return this.dispatchKey(params);
      case 'Input.insertText':
        return this.insertText(params.text || '');
      case 'Input.dispatchTouchEvent':
        throw new CdpError(-32601, 'Input.dispatchTouchEvent is not available over WebDriver BiDi');
      default:
        throw new CdpError(-32601, `${method} is not supported on Firefox`);
    }
  }

  async dispatchMouse(params) {
    const button = MOUSE_BUTTON[params.button] ?? 0;
    if (params.type === 'mouseWheel') {
      await this.bidi.send('input.performActions', {
        context: this.targetId,
        actions: [
          {
            type: 'wheel',
            id: 'wheel',
            actions: [
              {
                type: 'scroll',
                x: Math.round(params.x ?? 0),
                y: Math.round(params.y ?? 0),
                deltaX: Math.round(params.deltaX ?? 0),
                deltaY: Math.round(params.deltaY ?? 0),
                origin: 'viewport',
              },
            ],
          },
        ],
      });
      return {};
    }

    const x = Math.round(params.x ?? 0);
    const y = Math.round(params.y ?? 0);
    const move = { type: 'pointerMove', x, y, duration: 0, origin: 'viewport' };
    const steps = [];
    if (params.type === 'mouseMoved') steps.push(move);
    else if (params.type === 'mousePressed') steps.push(move, { type: 'pointerDown', button });
    else if (params.type === 'mouseReleased') steps.push(move, { type: 'pointerUp', button });
    else return {};

    await this.bidi.send('input.performActions', {
      context: this.targetId,
      actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: steps }],
    });
    return {};
  }

  async dispatchKey(params) {
    const value = keyValue(params);
    if (!value) return {};
    const action = { type: 'keyDown', value };
    const actions = [];
    if (params.type === 'keyUp') actions.push({ type: 'keyUp', value });
    else if (params.type === 'char') actions.push(action, { type: 'keyUp', value });
    else actions.push(action);

    await this.bidi.send('input.performActions', {
      context: this.targetId,
      actions: [{ type: 'key', id: 'keyboard', actions }],
    });
    return {};
  }

  async insertText(text) {
    if (!text) return {};
    const chars = Array.from(text);
    for (let offset = 0; offset < chars.length; offset += 200) {
      const slice = chars.slice(offset, offset + 200);
      const actions = [];
      for (const char of slice) {
        actions.push({ type: 'keyDown', value: char }, { type: 'keyUp', value: char });
      }
      await this.bidi.send('input.performActions', {
        context: this.targetId,
        actions: [{ type: 'key', id: 'keyboard', actions }],
      });
    }
    return {};
  }

  async networkCommand(method, params) {
    switch (method) {
      case 'Network.enable':
        this.domains.add('Network');
        return {};
      case 'Network.disable':
        this.domains.delete('Network');
        return {};
      case 'Network.setCacheDisabled':
        await this.bidi
          .send('network.setCacheBehavior', {
            cacheBehavior: params.cacheDisabled ? 'bypass' : 'default',
            contexts: [this.targetId],
          })
          .catch(() => {});
        return {};
      case 'Network.setExtraHTTPHeaders':
        try {
          await this.bidi.send('network.setExtraHeaders', {
            headers: objectToHeaders(params.headers),
            contexts: [this.targetId],
          });
        } catch (error) {
          throw new CdpError(-32000, error.message);
        }
        return {};
      case 'Network.setBlockedURLs':
        return {};
      case 'Network.getResponseBody':
        throw new CdpError(-32000, 'Firefox WebDriver BiDi does not expose response bodies; Network.getResponseBody is unavailable.');
      case 'Network.getRequestPostData':
        throw new CdpError(-32000, 'Firefox WebDriver BiDi does not expose request post data.');
      case 'Network.emulateNetworkConditions':
        throw new CdpError(-32601, 'Network.emulateNetworkConditions is not available over WebDriver BiDi');
      default:
        throw new CdpError(-32601, `${method} is not supported on Firefox`);
    }
  }

  async fetchCommand(method, params) {
    switch (method) {
      case 'Fetch.enable':
        this.fetchEnabled = true;
        this.fetchPatterns = (params.patterns || []).map((pattern) => pattern.urlPattern || '*');
        if (this.fetchPatterns.length === 0) this.fetchPatterns = ['*'];
        await this.bridge.updateIntercept();
        return {};
      case 'Fetch.disable':
        this.fetchEnabled = false;
        this.fetchPatterns = ['*'];
        await this.bridge.updateIntercept();
        return {};
      case 'Fetch.continueRequest':
        try {
          await this.bidi.send('network.continueRequest', {
            request: params.requestId,
            ...(params.url ? { url: params.url } : {}),
            ...(params.method ? { method: params.method } : {}),
            ...(params.headers ? { headers: objectToHeaders(params.headers) } : {}),
          });
        } catch (error) {
          throw new CdpError(-32000, error.message);
        }
        return {};
      case 'Fetch.failRequest':
        try {
          await this.bidi.send('network.failRequest', { request: params.requestId });
        } catch (error) {
          throw new CdpError(-32000, error.message);
        }
        return {};
      case 'Fetch.fulfillRequest':
        try {
          await this.bidi.send('network.provideResponse', {
            request: params.requestId,
            statusCode: params.responseCode ?? 200,
            ...(params.responsePhrase ? { reasonPhrase: params.responsePhrase } : {}),
            headers: objectToHeaders(params.responseHeaders),
            body: { type: 'base64', value: params.body || '' },
          });
        } catch (error) {
          throw new CdpError(-32000, error.message);
        }
        return {};
      case 'Fetch.getResponseBody':
        throw new CdpError(-32000, 'Fetch.getResponseBody is not available: WebDriver BiDi does not expose response bodies.');
      case 'Fetch.continueWithAuth':
        throw new CdpError(-32601, 'Fetch.continueWithAuth is not available over WebDriver BiDi');
      default:
        throw new CdpError(-32601, `${method} is not supported on Firefox`);
    }
  }

  async logCommand(method, params) {
    switch (method) {
      case 'Log.enable':
        this.domains.add('Log');
        return {};
      case 'Log.disable':
        this.domains.delete('Log');
        return {};
      case 'Log.clear':
        return {};
      case 'Log.startViolationsReport':
        return {};
      default:
        throw new CdpError(-32601, `${method} is not supported on Firefox`);
    }
  }

  async debuggerCommand(method) {
    switch (method) {
      case 'Debugger.enable':
        this.domains.add('Debugger');
        return { debuggerId: 'firefox-bidi-debugger' };
      case 'Debugger.disable':
        this.domains.delete('Debugger');
        return {};
      case 'Debugger.setSkipAllPauses':
        return {};
      default:
        throw new CdpError(-32601, UNSUPPORTED_DEBUGGER);
    }
  }

  async emulationCommand(method, params) {
    switch (method) {
      case 'Emulation.setDeviceMetricsOverride':
        try {
          await this.bidi.send('browsingContext.setViewport', {
            context: this.targetId,
            viewport: { width: Math.max(1, Math.round(params.width)), height: Math.max(1, Math.round(params.height)) },
            devicePixelRatio: params.deviceScaleFactor ?? 1,
          });
        } catch (error) {
          throw new CdpError(-32000, error.message);
        }
        return {};
      case 'Emulation.clearDeviceMetricsOverride':
        await this.bidi.send('browsingContext.setViewport', { context: this.targetId, viewport: null }).catch(() => {});
        return {};
      case 'Emulation.setUserAgentOverride':
        try {
          await this.bidi.send('emulation.setUserAgentOverride', {
            userAgent: params.userAgent,
            ...(params.acceptLanguage ? { acceptLanguage: params.acceptLanguage } : {}),
            ...(params.platform ? { platform: params.platform } : {}),
            contexts: [this.targetId],
          });
        } catch (error) {
          throw new CdpError(-32000, error.message);
        }
        return {};
      case 'Emulation.setGeolocationOverride':
        try {
          await this.bidi.send('emulation.setGeolocationOverride', {
            ...(params.latitude != null
              ? {
                  coordinates: {
                    latitude: params.latitude,
                    longitude: params.longitude,
                    ...(params.accuracy != null ? { accuracy: params.accuracy } : {}),
                  },
                }
              : { coordinates: null }),
            contexts: [this.targetId],
          });
        } catch (error) {
          throw new CdpError(-32000, error.message);
        }
        return {};
      case 'Emulation.setTimezoneOverride':
        throw new CdpError(-32601, 'Emulation.setTimezoneOverride is not available over WebDriver BiDi');
      default:
        throw new CdpError(-32601, `${method} is not supported on Firefox`);
    }
  }

  async storageCommand(method, params) {
    const partition = { type: 'context', context: this.targetId };
    switch (method) {
      case 'Storage.getCookies': {
        const result = await this.bidi.send('storage.getCookies', { partition }).catch((error) => {
          throw new CdpError(-32000, error.message);
        });
        return {
          cookies: (result.cookies || []).map((cookie) => ({
            name: cookie.name,
            value: typeof cookie.value === 'string' ? cookie.value : cookie.value?.value || '',
            domain: cookie.domain || '',
            path: cookie.path || '/',
            expires: cookie.expiry ?? -1,
            size: cookie.size ?? 0,
            httpOnly: cookie.httpOnly === true,
            secure: cookie.secure === true,
            session: cookie.expiry == null,
            sameSite: normalizeSameSite(cookie.sameSite),
            priority: 'Medium',
          })),
        };
      }
      case 'Storage.setCookie': {
        const cookie = params.cookie || {};
        const payload = {
          name: cookie.name,
          value: { type: 'string', value: cookie.value || '' },
          domain: cookie.domain,
          path: cookie.path || '/',
          httpOnly: cookie.httpOnly === true,
          secure: cookie.secure === true,
          ...(cookie.sameSite ? { sameSite: String(cookie.sameSite).toLowerCase() } : {}),
          ...(cookie.expires && cookie.expires > 0 ? { expiry: Math.floor(cookie.expires) } : {}),
        };
        await this.bidi.send('storage.setCookie', { cookie: payload, partition }).catch((error) => {
          throw new CdpError(-32000, error.message);
        });
        return {};
      }
      case 'Storage.clearCookies':
        throw new CdpError(-32601, 'Storage.clearCookies is not available over WebDriver BiDi');
      default:
        throw new CdpError(-32601, `${method} is not supported on Firefox`);
    }
  }
}
