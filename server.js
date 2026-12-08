// 버즈 라이트이어 대전 서버: node server.js
// public/ 화면을 보내 주고, /ws 웹소켓으로 방마다 대전을 실시간으로 진행한다.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accept } from './ws.js';
import { connect } from './game.js';

const PORT = Number(process.env.PORT) || 3000;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  const { pathname } = new URL(req.url, 'http://localhost');
  let rel;
  try { rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, ''); }
  catch { res.writeHead(400); res.end(); return; }
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('없는 페이지'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

const conns = new Set();
server.on('upgrade', (req, socket) => {
  if (new URL(req.url, 'http://localhost').pathname !== '/ws') { socket.destroy(); return; }
  const conn = accept(req, socket);
  if (!conn) return;
  conns.add(conn);
  conn.onclose = () => conns.delete(conn);
  connect(conn);
});

// 연결이 살아 있는지 확인 (무료 서버의 중간 장치가 조용한 연결을 끊지 않게도 해 준다)
setInterval(() => { for (const c of conns) c.ping(); }, 20_000).unref();

server.listen(PORT, () => {
  console.log(`버즈 라이트이어 대전 서버: http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  같은 와이파이: http://${a.address}:${PORT}`);
    }
  }
});
