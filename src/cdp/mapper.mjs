// Conversions between Chrome DevTools Protocol shapes and WebDriver BiDi shapes.

export const CDP_PROTOCOL_VERSION = '1.3';

const DESTINATION_TO_TYPE = {
  document: 'Document',
  iframe: 'Document',
  frame: 'Document',
  image: 'Image',
  script: 'Script',
  stylesheet: 'Stylesheet',
  font: 'Font',
  media: 'Media',
  manifest: 'Manifest',
  texttrack: 'TextTrack',
  xhr: 'XHR',
  fetch: 'Fetch',
  websocket: 'WebSocket',
  eventsource: 'EventSource',
  ping: 'Ping',
  other: 'Other',
};

export function mapResourceType(destination) {
  return DESTINATION_TO_TYPE[String(destination || '').toLowerCase()] || 'Other';
}

function headerValue(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (value.type === 'base64') return Buffer.from(value.value || '', 'base64').toString('latin1');
  return String(value.value ?? '');
}

export function headersToObject(headers) {
  const out = {};
  for (const header of headers || []) {
    if (!header || !header.name) continue;
    out[header.name] = headerValue(header.value);
  }
  return out;
}

export function objectToHeaders(headers) {
  return Object.entries(headers || {}).map(([name, value]) => ({
    name,
    value: { type: 'string', value: String(value) },
  }));
}

export function normalizeSameSite(value) {
  switch (String(value || '').toLowerCase()) {
    case 'strict':
      return 'Strict';
    case 'lax':
      return 'Lax';
    case 'none':
      return 'None';
    default:
      return undefined;
  }
}

const CDP_LOG_LEVEL = { debug: 'verbose', info: 'info', warn: 'warning', error: 'error' };

export function mapLogLevel(level) {
  return CDP_LOG_LEVEL[level] || 'info';
}

const CDP_CONSOLE_TYPE = {
  log: 'log',
  info: 'info',
  warn: 'warning',
  error: 'error',
  debug: 'debug',
  trace: 'trace',
  dir: 'dir',
  dirxml: 'dirxml',
  table: 'table',
  startGroup: 'startGroup',
  startGroupCollapsed: 'startGroupCollapsed',
  endGroup: 'endGroup',
  assert: 'assert',
  count: 'count',
  timeEnd: 'timeEnd',
};

export function mapConsoleType(method) {
  return CDP_CONSOLE_TYPE[method] || 'log';
}

function deepValue(remote) {
  if (!remote || typeof remote !== 'object') return null;
  switch (remote.type) {
    case 'array':
      return (remote.value || []).map(deepValue);
    case 'object':
    case 'map': {
      const out = {};
      for (const entry of remote.value || []) {
        if (!Array.isArray(entry)) continue;
        out[String(entry[0])] = deepValue(entry[1]);
      }
      return out;
    }
    case 'set':
      return (remote.value || []).map(deepValue);
    case 'undefined':
      return null;
    case 'node':
    case 'window':
      return undefined;
    default:
      return remote.value ?? null;
  }
}

// Convert a BiDi RemoteValue into plain data (used by DOM helpers).
export function remoteToPlain(remote) {
  return deepValue(remote);
}

function nodeDescription(node) {
  if (!node) return 'Node';
  const tag = String(node.localName || 'node').toLowerCase();
  const id = node.attributes?.id ? `#${node.attributes.id}` : '';
  const cls = node.attributes?.class ? `.${String(node.attributes.class).split(/\s+/).filter(Boolean).join('.')}` : '';
  return `<${tag}${id}${cls}>`;
}

function descriptionFor(remote) {
  switch (remote.type) {
    case 'array':
      return `Array(${remote.value?.length ?? 0})`;
    case 'object':
      return 'Object';
    case 'map':
      return 'Map';
    case 'set':
      return 'Set';
    case 'date':
      return 'Date';
    case 'regexp':
      return 'RegExp';
    case 'error':
      return 'Error';
    case 'promise':
      return 'Promise';
    case 'window':
      return 'Window';
    case 'function':
      return remote.value?.functionDeclaration || 'function';
    default:
      return remote.type;
  }
}

const SUBTYPE_BY_BIDI_TYPE = {
  array: 'array',
  null: 'null',
  node: 'node',
  window: 'window',
  error: 'error',
  promise: 'promise',
  regexp: 'regexp',
  date: 'date',
  map: 'map',
  set: 'set',
  weakmap: 'weakmap',
  weakset: 'weakset',
  typedarray: 'typedarray',
  arraybuffer: 'arraybuffer',
  dataview: 'dataview',
  proxy: 'proxy',
};

// Convert a BiDi RemoteValue into a CDP RemoteObject.
// `register` receives an objectId and returns the objectId to expose.
export function remoteToCdp(remote, { returnByValue = false, register } = {}) {
  if (!remote) return { type: 'undefined' };

  if (remote.type === 'null') return { type: 'object', subtype: 'null', value: null };
  if (remote.type === 'undefined') return { type: 'undefined' };
  if (remote.type === 'string') return { type: 'string', value: remote.value };
  if (remote.type === 'number') {
    const value = remote.value;
    if (Number.isNaN(value)) return { type: 'number', unserializableValue: 'NaN' };
    if (value === Infinity) return { type: 'number', unserializableValue: 'Infinity' };
    if (value === -Infinity) return { type: 'number', unserializableValue: '-Infinity' };
    if (Object.is(value, -0)) return { type: 'number', unserializableValue: '-0' };
    return { type: 'number', value, description: String(value) };
  }
  if (remote.type === 'boolean') return { type: 'boolean', value: remote.value };
  if (remote.type === 'bigint') return { type: 'bigint', description: String(remote.value) };

  const subtype = SUBTYPE_BY_BIDI_TYPE[remote.type];
  const description = nodeDescription(remote.value) || descriptionFor(remote);

  if (remote.type === 'node') {
    const objectId = remote.sharedId || remote.handle;
    return {
      type: 'object',
      subtype: 'node',
      description,
      ...(objectId ? { objectId } : {}),
      ...(returnByValue ? {} : {}),
    };
  }

  const result = { type: remote.type === 'function' ? 'function' : 'object', description };
  if (subtype) result.subtype = subtype;
  if (remote.type === 'function') delete result.subtype;

  if (returnByValue) {
    result.value = deepValue(remote);
  } else {
    const objectId = remote.handle || remote.sharedId;
    if (objectId) result.objectId = register ? register(objectId, remote.handle ? 'handle' : 'sharedId') : objectId;
  }
  return result;
}

export function localValueToBidi(value) {
  if (value === null) return { type: 'null' };
  switch (typeof value) {
    case 'undefined':
      return { type: 'undefined' };
    case 'string':
      return { type: 'string', value };
    case 'number':
      return { type: 'number', value };
    case 'boolean':
      return { type: 'boolean', value };
    case 'bigint':
      return { type: 'bigint', value: String(value) };
    case 'object':
      if (Array.isArray(value)) return { type: 'array', value: value.map(localValueToBidi) };
      return { type: 'object', value: Object.entries(value).map(([k, v]) => [k, localValueToBidi(v)]) };
    default:
      return { type: 'undefined' };
  }
}

const UNSERIALIZABLE = {
  NaN: { type: 'number', value: NaN },
  Infinity: { type: 'number', value: Infinity },
  '-Infinity': { type: 'number', value: -Infinity },
  '-0': { type: 'number', value: -0 },
};

export function cdpArgumentToBidi(argument) {
  if (!argument) return { type: 'undefined' };
  if (argument.unserializableValue) return UNSERIALIZABLE[argument.unserializableValue] || { type: 'undefined' };
  if (argument.objectId) return null; // resolved by the session (handle vs sharedId)
  if (argument.value !== undefined) return localValueToBidi(argument.value);
  return { type: 'undefined' };
}

export function mapStackTrace(stackTrace) {
  if (!stackTrace?.callFrames) return undefined;
  return {
    callFrames: stackTrace.callFrames.map((frame) => ({
      functionName: frame.functionName || '',
      scriptId: frame.scriptId || '0',
      url: frame.url || '',
      lineNumber: Math.max(0, (frame.lineNumber ?? 1) - 1),
      columnNumber: Math.max(0, (frame.columnNumber ?? 1) - 1),
    })),
  };
}
