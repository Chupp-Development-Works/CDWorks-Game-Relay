// Just enough of a WebSocket server (RFC 6455) for this relay: no extensions, no packages.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const EMPTY = Buffer.alloc(0);

/** Answers an HTTP upgrade. Returns a Conn, or null if the request wasn't a proper WebSocket handshake. */
export function accept(req, socket, head, maxMessage) {
  const key = req.headers['sec-websocket-key'];
  const ok = req.method === 'GET' && (req.headers.upgrade || '').toLowerCase() === 'websocket'
    && req.headers['sec-websocket-version'] === '13' && /^[+/0-9A-Za-z]{22}==$/.test(key || '');
  if (!ok) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return null;
  }
  const hash = createHash('sha1').update(key + GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${hash}\r\n\r\n`);
  socket.setNoDelay(true);
  socket.setTimeout(0);
  return new Conn(socket, head, maxMessage);
}

/** Events: 'text' (string), 'binary' (Buffer), 'close' (). Any protocol error closes the connection. */
export class Conn extends EventEmitter {
  constructor(socket, head, maxMessage) {
    super();
    this.socket = socket;
    this.maxMessage = maxMessage;
    this.buf = head && head.length ? Buffer.from(head) : EMPTY;
    this.parts = [];
    this.partsSize = 0;
    this.partsText = false;
    this.closed = false;
    this.lastSeen = Date.now();
    socket.on('data', (d) => this.#data(d));
    socket.on('error', () => this.#gone());
    socket.on('close', () => this.#gone());
    socket.on('end', () => { socket.end(); this.#gone(); }); // Node keeps upgraded sockets half open otherwise
    if (this.buf.length) queueMicrotask(() => this.#data(EMPTY));
  }

  /** Bytes handed to us that the network hasn't taken yet. */
  get backlog() {
    return this.socket.writableLength;
  }

  text(s) { this.#frame(1, Buffer.from(s)); }
  binary(b) { this.#frame(2, b); }
  ping() { this.#frame(9, EMPTY); }

  close(code = 1000) {
    if (this.closed) return;
    const b = Buffer.alloc(2);
    b.writeUInt16BE(code);
    this.#frame(8, b);
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 2000).unref();
    this.#gone();
  }

  #gone() {
    if (this.closed) return;
    this.closed = true;
    this.buf = EMPTY;
    this.parts = [];
    this.emit('close');
  }

  #frame(op, data) {
    if (this.closed || this.socket.destroyed) return;
    const n = data.length;
    const head = n < 126 ? Buffer.alloc(2) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
    head[0] = 0x80 | op;
    if (n < 126) head[1] = n;
    else if (n < 65536) { head[1] = 126; head.writeUInt16BE(n, 2); }
    else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
    this.socket.write(Buffer.concat([head, data]));
  }

  #data(d) {
    if (this.closed) return;
    this.lastSeen = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (!this.closed) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const op = b[0] & 0x0f;
      let n = b[1] & 0x7f;
      let at = 2;
      if ((b[0] & 0x70) || !(b[1] & 0x80)) return this.close(1002); // reserved bits, or a client that doesn't mask
      if (n === 126) {
        if (b.length < 4) return;
        n = b.readUInt16BE(2);
        at = 4;
      } else if (n === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessage)) return this.close(1009);
        n = Number(big);
        at = 10;
      }
      if (n > this.maxMessage || this.partsSize + n > this.maxMessage) return this.close(1009);
      if (op >= 8 && (n > 125 || !fin)) return this.close(1002);
      if (b.length < at + 4 + n) return;
      const mask = b.subarray(at, at + 4);
      const data = Buffer.from(b.subarray(at + 4, at + 4 + n));
      for (let i = 0; i < n; i++) data[i] ^= mask[i & 3];
      this.buf = b.subarray(at + 4 + n);
      this.#handle(op, fin, data);
    }
  }

  #handle(op, fin, data) {
    if (op === 8) return this.close(1000);
    if (op === 9) return this.#frame(10, data);
    if (op === 10) return;
    if (op === 1 || op === 2) {
      if (this.parts.length) return this.close(1002);
      this.partsText = op === 1;
    } else if (op !== 0 || !this.parts.length) {
      return this.close(1002);
    }
    this.parts.push(data);
    this.partsSize += data.length;
    if (!fin) return;
    const whole = this.parts.length === 1 ? data : Buffer.concat(this.parts);
    this.parts = [];
    this.partsSize = 0;
    if (this.partsText) this.emit('text', whole.toString('utf8'));
    else this.emit('binary', whole);
  }
}
