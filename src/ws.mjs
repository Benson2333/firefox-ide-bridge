// Minimal RFC 6455 WebSocket implementation (client + server) built on node:net.
// Zero third-party dependencies. Only text frames are used by CDP and WebDriver BiDi.

import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;
const MAX_HEADER_BYTES = 64 * 1024;

export function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

export class WsConnection extends EventEmitter {
  constructor(socket, { maskOutgoing = false, maxPayload = 128 * 1024 * 1024 } = {}) {
    super();
    this.socket = socket;
    this.maskOutgoing = maskOutgoing;
    this.maxPayload = maxPayload;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.closeSent = false;

    socket.setNoDelay?.(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (error) => {
      if (!this.closed) this.emit('error', error);
    });
    socket.on('close', () => this._finish());
  }

  _finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    try {
      while (this._parseFrame()) {
        // keep parsing
      }
    } catch (error) {
      this.emit('error', error);
      this.destroy();
    }
  }

  _parseFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return false;

    const first = buf[0];
    const second = buf[1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;

    if (length === 126) {
      if (buf.length < 4) return false;
      length = buf.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buf.length < 10) return false;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(this.maxPayload)) throw new Error('WebSocket frame exceeds maxPayload');
      length = Number(big);
      offset = 10;
    }

    if (length > this.maxPayload) throw new Error('WebSocket frame exceeds maxPayload');

    let maskKey = null;
    if (masked) {
      if (buf.length < offset + 4) return false;
      maskKey = buf.subarray(offset, offset + 4);
      offset += 4;
    }

    if (buf.length < offset + length) return false;

    const payload = Buffer.from(buf.subarray(offset, offset + length));
    if (maskKey) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
    }
    this.buffer = buf.subarray(offset + length);

    if (opcode === OPCODE_CLOSE) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      if (!this.closeSent) this._writeFrame(OPCODE_CLOSE, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0));
      this.closeSent = true;
      this.socket.end();
      this._finish();
      return false;
    }
    if (opcode === OPCODE_PING) {
      this._writeFrame(OPCODE_PONG, payload);
      return true;
    }
    if (opcode === OPCODE_PONG) return true;

    if (opcode === 0x0) {
      if (!this.fragmentOpcode) throw new Error('Unexpected WebSocket continuation frame');
      this.fragments.push(payload);
    } else if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
      if (this.fragmentOpcode) throw new Error('Interleaved WebSocket data frames');
      this.fragmentOpcode = opcode;
      this.fragments.push(payload);
    } else {
      throw new Error(`Unsupported WebSocket opcode ${opcode}`);
    }

    if (fin) {
      const message = Buffer.concat(this.fragments);
      const messageOpcode = this.fragmentOpcode;
      this.fragments = [];
      this.fragmentOpcode = 0;
      if (messageOpcode === OPCODE_TEXT) this.emit('message', message.toString('utf8'));
      else this.emit('binary', message);
    }
    return true;
  }

  _writeFrame(opcode, payload) {
    if (this.socket.destroyed) return;
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[1] = length;
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    header[0] = 0x80 | opcode;

    let maskKey = null;
    if (this.maskOutgoing) {
      header[1] |= 0x80;
      maskKey = crypto.randomBytes(4);
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
    }

    this.socket.write(maskKey ? Buffer.concat([header, maskKey, payload]) : Buffer.concat([header, payload]));
  }

  sendText(text) {
    if (this.closed) return false;
    this._writeFrame(OPCODE_TEXT, Buffer.from(String(text), 'utf8'));
    return true;
  }

  ping(payload = Buffer.alloc(0)) {
    if (this.closed) return;
    this._writeFrame(OPCODE_PING, payload);
  }

  close(code = 1000) {
    if (this.closed) return;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    if (!this.closeSent) {
      this._writeFrame(OPCODE_CLOSE, payload);
      this.closeSent = true;
    }
    this.socket.end();
  }

  destroy() {
    this.socket.destroy();
    this._finish();
  }
}

export function acceptWebSocket(request, socket, head) {
  const key = request.headers['sec-websocket-key'];
  const upgrade = String(request.headers.upgrade || '').toLowerCase();
  if (upgrade !== 'websocket' || !key) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
  );
  const connection = new WsConnection(socket, { maskOutgoing: false });
  if (head && head.length) connection._onData(head);
  return connection;
}

export function connectWebSocket(url, { timeout = 15000, headers = {} } = {}) {
  const parsed = new URL(url);
  const secure = parsed.protocol === 'wss:';
  const port = Number(parsed.port || (secure ? 443 : 80));
  const host = parsed.hostname;
  const key = crypto.randomBytes(16).toString('base64');

  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = secure
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    let handshakeBuffer = Buffer.alloc(0);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`WebSocket connect timeout: ${url}`));
    }, timeout);

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };

    const onHandshakeData = (chunk) => {
      handshakeBuffer = Buffer.concat([handshakeBuffer, chunk]);
      if (handshakeBuffer.length > MAX_HEADER_BYTES) return fail(new Error('WebSocket handshake too large'));
      const end = handshakeBuffer.indexOf('\r\n\r\n');
      if (end === -1) return;

      const rawHeaders = handshakeBuffer.subarray(0, end).toString('latin1');
      const rest = handshakeBuffer.subarray(end + 4);
      const lines = rawHeaders.split('\r\n');
      const statusLine = lines.shift() || '';
      if (!/^HTTP\/1\.[01] 101\b/.test(statusLine)) {
        return fail(new Error(`WebSocket handshake failed: ${statusLine}`));
      }
      const responseHeaders = {};
      for (const line of lines) {
        const idx = line.indexOf(':');
        if (idx === -1) continue;
        responseHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
      if (responseHeaders['sec-websocket-accept'] !== acceptKey(key)) {
        return fail(new Error('WebSocket handshake failed: invalid Sec-WebSocket-Accept'));
      }

      socket.removeListener('data', onHandshakeData);
      socket.removeListener('error', fail);
      clearTimeout(timer);
      settled = true;
      const connection = new WsConnection(socket, { maskOutgoing: true });
      if (rest.length) connection._onData(rest);
      resolve(connection);
    };

    socket.on('error', fail);
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      const requestHeaders = {
        Host: `${host}:${port}`,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...headers,
      };
      const lines = [`GET ${parsed.pathname}${parsed.search || ''} HTTP/1.1`];
      for (const [name, value] of Object.entries(requestHeaders)) lines.push(`${name}: ${value}`);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      socket.on('data', onHandshakeData);
    });
  });
}
