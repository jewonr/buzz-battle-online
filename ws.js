// 아주 작은 웹소켓(WebSocket) 서버. 따로 설치할 패키지 없이 Node 기본 기능만 쓴다.
// 브라우저와 글자(JSON) 메시지만 주고받는다.
import crypto from 'node:crypto';

const MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 16 * 1024;      // 받는 메시지는 16KB까지
const MAX_BACKLOG = 512 * 1024;     // 보내기가 이만큼 밀리면 화면 갱신은 건너뛴다

export class Conn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frag = null;
    this.alive = true;
    this.closed = false;
    this.onmessage = () => {};
    this.onclose = () => {};
    socket.on('data', (d) => this.#read(d));
    socket.on('close', () => this.#finish());
    socket.on('error', () => this.#finish());
  }

  // 밀려 있으면 false (화면 갱신처럼 버려도 되는 메시지에 쓴다)
  get busy() {
    return this.socket.writableLength > MAX_BACKLOG;
  }

  send(text) {
    if (this.closed) return;
    const body = Buffer.from(text);
    this.socket.write(Buffer.concat([header(0x1, body.length), body]));
  }

  close() {
    if (this.closed) return;
    try { this.socket.write(header(0x8, 0)); } catch {}
    this.socket.end();
    this.#finish();
  }

  ping() {
    if (this.closed) return;
    if (!this.alive) { this.socket.destroy(); this.#finish(); return; }
    this.alive = false;
    this.socket.write(header(0x9, 0));
  }

  #finish() {
    if (this.closed) return;
    this.closed = true;
    this.onclose();
  }

  #read(data) {
    this.buf = Buffer.concat([this.buf, data]);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = b[0] & 0x80;
      const op = b[0] & 0x0f;
      const masked = b[1] & 0x80;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) { this.socket.destroy(); return; }
        len = Number(big);
        off = 10;
      }
      if (!masked || len > MAX_MESSAGE) { this.socket.destroy(); return; } // 브라우저는 항상 가린다(mask)
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);

      if (op === 0x8) { this.close(); return; }
      if (op === 0x9) { this.socket.write(Buffer.concat([header(0xA, payload.length), payload])); continue; }
      if (op === 0xA) { this.alive = true; continue; }
      if (op === 0x1 || op === 0x0) {
        this.alive = true;
        const parts = op === 0x1 ? [payload] : [...(this.frag || []), payload];
        if (!fin) {
          this.frag = parts;
          if (parts.reduce((n, p) => n + p.length, 0) > MAX_MESSAGE) { this.socket.destroy(); return; }
          continue;
        }
        this.frag = null;
        let msg;
        try { msg = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { continue; }
        if (msg && typeof msg === 'object') this.onmessage(msg);
      }
    }
  }
}

function header(op, len) {
  if (len < 126) return Buffer.from([0x80 | op, len]);
  if (len < 65536) {
    const h = Buffer.alloc(4);
    h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(len, 2);
    return h;
  }
  const h = Buffer.alloc(10);
  h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2);
  return h;
}

// http 서버의 'upgrade' 요청을 웹소켓으로 바꾼다
export function accept(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
    socket.destroy();
    return null;
  }
  const hash = crypto.createHash('sha1').update(key + MAGIC).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${hash}\r\n\r\n`
  );
  socket.setNoDelay(true);
  return new Conn(socket);
}
