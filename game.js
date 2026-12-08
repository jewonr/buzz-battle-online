// 버즈 라이트이어 대전 규칙. 방마다 서버가 1초에 30번 전장을 계산한다.
// - 각자 자기 버즈의 위치는 화면이 보내고(빠른 반응), 서버가 너무 빠른 이동은 막는다.
// - 칼·레이저 명중, 하트, 코인, 로봇은 모두 서버가 정한다.
// - 마지막까지 살아남은 한 명이 우승. 탈락한 사람은 남은 사람을 구경하며 응원한다.

const TICK = 1 / 30;
const SEND_EVERY = 2;                 // 2틱(1초에 15번)마다 화면에 상태를 보낸다
const MAX_PLAYERS = 8;
const MAX_ROOMS = 300;
const MAX_NAME = 8;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const ARENA = { w: 1200, h: 800, pad: 14 };
const SWORD_RADIUS = 57;
const SWORD_HALF_ANGLE = Math.PI / 3;
const LASER_RANGE = 370;
const BODY = 13;                      // 맞는 범위(반지름)
const SHOP_MAX = 6;                   // 상점 보호막은 최대 6초
const SHOP_COOLDOWN = 5;              // 상점을 닫으면 5초 뒤에 다시 열 수 있다
const KILL_COINS = 5;
const COLORS = ['#98eb3e', '#4fc3ff', '#ff9a3d', '#ff5fa8', '#ffe14d', '#b48cff', '#3dffc8', '#ff5a5a'];
export const SHOP = {
  heal:   { price: 3,  ok: (p) => p.hp < 3,       buy: (p) => { p.hp++; } },
  engine: { price: 6,  ok: (p) => !p.engine,      buy: (p) => { p.engine = true; p.boostCooldown = Math.min(p.boostCooldown, 1.7); } },
  boots:  { price: 8,  ok: (p) => !p.boots,       buy: (p) => { p.boots = true; } },
  laser:  { price: 30, ok: (p) => !p.laser,       buy: (p) => { p.laser = true; } },
};

const rooms = new Map();
let nextId = 1;

const num = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const cleanName = (v) => String(v ?? '').replace(/[<>&"'`\\\u0000-\u001f]/g, '').trim().slice(0, MAX_NAME);

function newCode() {
  for (let k = 0; k < 50; k++) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}

// ---------- 연결 ----------
export function connect(conn) {
  const me = { conn, room: null, p: null };
  const send = (o) => conn.send(JSON.stringify(o));

  conn.onmessage = (m) => {
    if (!me.room) {
      if (m.t === 'create' || m.t === 'join') {
        const name = cleanName(m.name);
        if (!name) return send({ t: 'error', msg: '이름을 입력해 주세요.' });
        let room;
        if (m.t === 'create') {
          if (rooms.size >= MAX_ROOMS) return send({ t: 'error', msg: '방이 너무 많아요. 잠시 뒤에 해 주세요.' });
          room = makeRoom();
          if (!room) return send({ t: 'error', msg: '방을 만들지 못했어요.' });
        } else {
          room = rooms.get(String(m.code || '').toUpperCase().trim());
          if (!room) return send({ t: 'error', msg: '그런 방이 없어요. 방 코드를 확인해 주세요.' });
          if (room.players.size >= MAX_PLAYERS) return send({ t: 'error', msg: `방이 가득 찼어요. (최대 ${MAX_PLAYERS}명)` });
        }
        me.room = room;
        me.p = addPlayer(room, conn, name);
        send({ t: 'joined', code: room.code, id: me.p.id, arena: ARENA, shop: Object.fromEntries(Object.entries(SHOP).map(([k, v]) => [k, v.price])) });
        sendRoom(room);
      }
      return;
    }
    handle(me.room, me.p, m);
  };

  conn.onclose = () => {
    if (me.room) removePlayer(me.room, me.p);
    me.room = null;
  };
}

// ---------- 방 ----------
function makeRoom() {
  const code = newCode();
  if (!code) return null;
  const room = {
    code, host: null, players: new Map(), phase: 'lobby',
    robots: [], nextRobot: 1, elapsed: 0, spawnTimer: 0, countdown: 0,
    events: [], tick: 0, startedWith: 0, result: null,
  };
  rooms.set(code, room);
  return room;
}

function addPlayer(room, conn, name) {
  const used = new Set([...room.players.values()].map((p) => p.color));
  const p = {
    id: nextId++, conn, name,
    color: COLORS.find((c) => !used.has(c)) || COLORS[room.players.size % COLORS.length],
    inRound: false, alive: false, place: 0,
  };
  resetFighter(p);
  room.players.set(p.id, p);
  if (!room.host) room.host = p.id;
  return p;
}

function resetFighter(p) {
  Object.assign(p, {
    x: 0, y: 0, face: 1, moving: false, hp: 3, hurtTime: 0,
    attackTime: -1, attackAngle: 0, attackHits: new Set(),
    boostTime: -1, boostAngle: 0, boostCooldown: 0, boostEnded: -9, laserCooldown: 0,
    engine: false, boots: false, laser: false,
    coins: 0, score: 0, kills: 0,
    shopping: false, shopTime: 0, shopCooldown: 0,
    lastPos: Date.now(), budget: 0,
  });
}

function removePlayer(room, p) {
  if (!room.players.has(p.id)) return;
  if (room.phase !== 'lobby' && p.alive) knockOut(room, p, null, true);
  room.players.delete(p.id);
  if (!room.players.size) { rooms.delete(room.code); return; }
  if (room.host === p.id) room.host = room.players.keys().next().value;
  sendRoom(room);
}

function broadcast(room, text) {
  for (const p of room.players.values()) p.conn.send(text);
}

function sendRoom(room) {
  broadcast(room, JSON.stringify({
    t: 'room', code: room.code, host: room.host, phase: room.phase, result: room.result,
    players: [...room.players.values()].map((p) => ({
      id: p.id, name: p.name, color: p.color, inRound: p.inRound, alive: p.alive,
    })),
  }));
}

// ---------- 라운드 ----------
function startRound(room) {
  const list = [...room.players.values()];
  const n = list.length;
  list.forEach((p, i) => {
    resetFighter(p);
    const a = (i / n) * Math.PI * 2 + Math.PI;
    const r = n === 1 ? 0 : Math.min(320, 120 + n * 30);
    p.x = Math.round(ARENA.w / 2 + Math.cos(a) * r * 1.3);
    p.y = Math.round(ARENA.h / 2 + Math.sin(a) * r);
    p.face = Math.cos(a) > 0 ? -1 : 1;
    p.inRound = true;
    p.alive = true;
    p.place = 0;
  });
  Object.assign(room, {
    phase: 'countdown', countdown: 3, robots: [], elapsed: 0, spawnTimer: 2,
    events: [], startedWith: n, result: null,
  });
  sendRoom(room);
}

function endRound(room) {
  const list = [...room.players.values()].filter((p) => p.inRound);
  for (const p of list) if (p.alive) p.place = 1;
  list.sort((a, b) => a.place - b.place || b.kills - a.kills);
  const winners = list.filter((p) => p.place === 1);
  room.result = {
    solo: room.startedWith === 1,
    winner: room.startedWith > 1 && winners.length === 1 ? winners[0].name : null,
    rows: list.map((p) => ({ name: p.name, color: p.color, place: p.place, kills: p.kills, score: p.score })),
  };
  // 마지막 장면을 한 번 더 보낸 뒤 대기실로
  sendState(room);
  room.phase = 'lobby';
  room.robots = [];
  for (const p of room.players.values()) { p.inRound = false; p.alive = false; p.shopping = false; }
  sendRoom(room);
}

function aliveList(room) {
  return [...room.players.values()].filter((p) => p.alive);
}

function knockOut(room, p, by, left = false) {
  p.alive = false;
  p.shopping = false;
  p.place = aliveList(room).length + 1;
  if (by) { by.kills++; by.coins += KILL_COINS; }
  room.events.push({ k: 'ko', who: p.name, c: p.color, by: by ? by.name : null, bc: by ? by.color : null, left });
  room.events.push({ k: 's', x: Math.round(p.x), y: Math.round(p.y - 15), c: '#ff6a8d', n: 30 });
}

function hurt(room, p, by) {
  if (!p.alive || p.shopping || p.hurtTime > 0 || p.boostTime >= 0) return false;
  p.hp--;
  p.hurtTime = 0.9;
  room.events.push({ k: 's', x: Math.round(p.x), y: Math.round(p.y - 15), c: '#ff6a8d' });
  if (p.hp <= 0) knockOut(room, p, by);
  return true;
}

function destroyRobot(room, robot, by, color) {
  const i = room.robots.indexOf(robot);
  if (i < 0) return;
  room.robots.splice(i, 1);
  if (by) { by.score++; by.coins++; }
  room.events.push({ k: 's', x: Math.round(robot.x), y: Math.round(robot.y - 12), c: color });
}

// ---------- 행동 ----------
const canAct = (room, p) => room.phase === 'play' && p.alive && !p.shopping;

function handle(room, p, m) {
  switch (m.t) {
    case 'start':
      if (room.host === p.id && room.phase === 'lobby') startRound(room);
      return;

    case 'pos': {
      if (!canAct(room, p) || !num(m.x) || !num(m.y)) return;
      const now = Date.now();
      const dt = Math.min(0.5, (now - p.lastPos) / 1000);
      p.lastPos = now;
      const boosting = p.boostTime >= 0 || room.elapsed - p.boostEnded < 0.35;
      const speed = boosting ? 360 : p.boots ? 126 : 105;
      p.budget = Math.min(boosting ? 140 : 45, p.budget + speed * dt * 1.25 + 2);
      let x = clamp(m.x, ARENA.pad, ARENA.w - ARENA.pad);
      let y = clamp(m.y, ARENA.pad, ARENA.h - ARENA.pad);
      const d = Math.hypot(x - p.x, y - p.y);
      let fixed = x !== m.x || y !== m.y;
      if (d > p.budget) {
        x = p.x + ((x - p.x) / d) * p.budget;
        y = p.y + ((y - p.y) / d) * p.budget;
        fixed = true;
      }
      p.budget -= Math.min(d, p.budget);
      p.x = x;
      p.y = y;
      p.face = m.f === -1 ? -1 : 1;
      p.moving = !!m.m;
      if (fixed) p.conn.send(JSON.stringify({ t: 'fix', x: Math.round(x), y: Math.round(y) }));
      return;
    }

    case 'attack':
      if (!canAct(room, p) || !num(m.a)) return;
      if (p.attackTime >= 0) return;
      if (p.boostTime >= 0 && p.boostTime < 0.45) return;
      p.boostTime = -1;
      p.attackAngle = m.a;
      p.face = Math.cos(m.a) >= 0 ? 1 : -1;
      p.attackTime = 0;
      p.attackHits.clear();
      return;

    case 'boost':
      if (!canAct(room, p) || !num(m.a) || p.boostCooldown > 0 || p.boostTime >= 0) return;
      if (p.attackTime >= 0 && p.attackTime < 0.28) return;
      p.attackTime = -1;
      p.boostAngle = m.a;
      p.boostTime = 0;
      p.boostCooldown = p.engine ? 1.7 : 2.6;
      return;

    case 'laser':
      if (!canAct(room, p) || !num(m.a) || !p.laser || p.laserCooldown > 0) return;
      fireLaser(room, p, m.a);
      return;

    case 'shop':
      if (m.open) {
        if (!canAct(room, p) || p.shopCooldown > 0 || p.boostTime >= 0) return;
        p.shopping = true;
        p.shopTime = 0;
        p.attackTime = -1;
        p.moving = false;
      } else if (p.shopping) {
        closeShop(p);
      }
      return;

    case 'buy': {
      const item = SHOP[m.item];
      if (!item || !p.shopping || !p.alive || p.coins < item.price || !item.ok(p)) return;
      p.coins -= item.price;
      item.buy(p);
      return;
    }
  }
}

function closeShop(p) {
  p.shopping = false;
  p.shopCooldown = SHOP_COOLDOWN;
  p.lastPos = Date.now();
  p.budget = 0;
}

function fireLaser(room, p, angle) {
  const ux = Math.cos(angle);
  const uy = Math.sin(angle);
  let target = null;
  let nearest = LASER_RANGE;
  const targets = [
    ...room.robots,
    ...aliveList(room).filter((o) => o !== p && !o.shopping),
  ];
  for (const t of targets) {
    const dx = t.x - p.x;
    const dy = t.y - p.y;
    const along = dx * ux + dy * uy;
    const across = dx * uy - dy * ux;
    if (Math.abs(across) > BODY) continue;
    const half = Math.sqrt(BODY * BODY - across * across);
    if (along + half < 0) continue;
    const contact = Math.max(0, along - half);
    if (contact < nearest) { nearest = contact; target = t; }
  }
  room.events.push({
    k: 'b',
    x1: Math.round(p.x), y1: Math.round(p.y - 15),
    x2: Math.round(p.x + ux * nearest), y2: Math.round(p.y + uy * nearest - 15),
  });
  p.face = ux >= 0 ? 1 : -1;
  p.laserCooldown = 0.35;
  if (!target) return;
  if (target.windup !== undefined) destroyRobot(room, target, p, '#ff637e');
  else hurt(room, target, p);
}

function swordTrail(p) {
  const progress = clamp((p.attackTime - 0.07) / 0.16, 0, 1);
  const tip = p.attackAngle - 1.2 + progress * 2.4;
  const tail = Math.max(p.attackAngle - 1.2, tip - 1.3);
  return { tip, tail };
}

function touchesTrail(p, t, trail) {
  const dx = t.x - p.x;
  const dy = t.y - p.y;
  const middle = (trail.tip + trail.tail) / 2;
  const half = (trail.tip - trail.tail) / 2;
  const diff = wrap(Math.atan2(dy, dx) - middle);
  const a = middle + clamp(diff, -half, half);
  const projected = dx * Math.cos(a) + dy * Math.sin(a);
  const r = clamp(projected, 10, SWORD_RADIUS);
  return Math.hypot(dx - r * Math.cos(a), dy - r * Math.sin(a)) <= BODY;
}

function updateAttack(room, p, dt) {
  if (p.attackTime < 0) return;
  const prev = p.attackTime;
  p.attackTime += dt;
  const direct = prev < 0.14 && p.attackTime >= 0.14;
  const trailActive = p.attackTime >= 0.07 && p.attackTime < 0.30;

  if (direct || trailActive) {
    const trail = swordTrail(p);
    const hits = (t) => {
      const dx = t.x - p.x;
      const dy = t.y - p.y;
      const directHit = direct &&
        Math.hypot(dx, dy) <= SWORD_RADIUS + 10 &&
        Math.abs(wrap(Math.atan2(dy, dx) - p.attackAngle)) <= SWORD_HALF_ANGLE;
      return directHit || (trailActive && touchesTrail(p, t, trail));
    };
    for (const r of [...room.robots]) {
      const key = 'r' + r.id;
      if (p.attackHits.has(key) || !hits(r)) continue;
      p.attackHits.add(key);
      destroyRobot(room, r, p, '#bdff75');
    }
    for (const o of aliveList(room)) {
      const key = 'p' + o.id;
      if (o === p || p.attackHits.has(key) || o.shopping || !hits(o)) continue;
      p.attackHits.add(key);
      hurt(room, o, p);
    }
  }
  if (p.attackTime >= 0.38) {
    p.attackTime = -1;
    p.attackHits.clear();
  }
}

// ---------- 로봇 ----------
function spawnRobot(room, alive) {
  for (let k = 0; k < 12; k++) {
    const x = 30 + Math.random() * (ARENA.w - 60);
    const y = 30 + Math.random() * (ARENA.h - 60);
    if (alive.every((p) => Math.hypot(p.x - x, p.y - y) > 230)) {
      room.robots.push({ id: room.nextRobot++, x, y, windup: 0, cooldown: 0.3, target: null, f: 1 });
      return;
    }
  }
}

function updateRobots(room, dt, alive) {
  const prey = alive.filter((p) => !p.shopping);
  for (const r of room.robots) {
    r.cooldown -= dt;
    let target = null;
    let best = Infinity;
    for (const p of prey) {
      const d = Math.hypot(p.x - r.x, p.y - r.y);
      if (d < best) { best = d; target = p; }
    }
    if (r.windup > 0) {
      r.windup -= dt;
      if (r.windup <= 0) {
        r.cooldown = 0.9;
        const t = r.target;
        if (t && t.alive && Math.hypot(t.x - r.x, t.y - r.y) < 30) hurt(room, t, null);
      }
      continue;
    }
    if (!target) continue;
    r.f = target.x >= r.x ? 1 : -1;
    if (best > 21) {
      const speed = Math.min(75, 42 + room.elapsed * 0.2);
      r.x += ((target.x - r.x) / best) * speed * dt;
      r.y += ((target.y - r.y) / best) * speed * dt;
    } else if (r.cooldown <= 0) {
      r.windup = 0.4;
      r.target = target;
    }
  }
}

// ---------- 매 틱 ----------
function step(room, dt) {
  if (room.phase === 'countdown') {
    room.countdown -= dt;
    if (room.countdown <= 0) {
      room.phase = 'play';
      const now = Date.now();
      for (const p of room.players.values()) { p.lastPos = now; p.budget = 0; }
      sendRoom(room);
    }
    return;
  }
  if (room.phase !== 'play') return;

  room.elapsed += dt;
  let alive = aliveList(room);

  for (const p of alive) {
    p.hurtTime = Math.max(0, p.hurtTime - dt);
    p.boostCooldown = Math.max(0, p.boostCooldown - dt);
    p.laserCooldown = Math.max(0, p.laserCooldown - dt);
    p.shopCooldown = Math.max(0, p.shopCooldown - dt);
    if (p.boostTime >= 0) {
      p.boostTime += dt;
      if (p.boostTime >= 0.56) { p.boostTime = -1; p.boostEnded = room.elapsed; }
    }
    if (p.shopping) {
      p.shopTime += dt;
      if (p.shopTime >= SHOP_MAX) closeShop(p);
    }
  }
  for (const p of alive) if (p.alive) updateAttack(room, p, dt);

  alive = aliveList(room);
  room.spawnTimer -= dt;
  if (room.spawnTimer <= 0 && alive.length) {
    if (room.robots.length < Math.min(40, 6 + alive.length * 4)) spawnRobot(room, alive);
    room.spawnTimer = Math.max(0.45, 1.6 - room.elapsed * 0.012) / Math.sqrt(alive.length);
  }
  updateRobots(room, dt, alive);

  alive = aliveList(room);
  if (alive.length === 0 || (room.startedWith > 1 && alive.length <= 1)) endRound(room);
}

function sendState(room) {
  const r2 = (v) => Math.round(v * 100) / 100;
  const shared = JSON.stringify({
    ph: room.phase,
    cd: Math.ceil(room.countdown),
    p: [...room.players.values()].filter((p) => p.inRound).map((p) => ({
      i: p.id, x: Math.round(p.x), y: Math.round(p.y), f: p.face, m: p.moving ? 1 : 0,
      hp: p.hp, a: p.alive ? 1 : 0, h: p.hurtTime > 0 ? 1 : 0, s: p.shopping ? 1 : 0,
      at: r2(p.attackTime), aa: r2(p.attackAngle), bt: r2(p.boostTime), k: p.kills, sc: p.score,
    })),
    r: room.robots.map((r) => [r.id, Math.round(r.x), Math.round(r.y), r.windup > 0 ? 1 : 0, r.f]),
    ev: room.events,
  }).slice(1, -1);
  room.events = [];

  for (const p of room.players.values()) {
    if (p.conn.busy) continue;
    const you = p.inRound ? {
      hp: p.hp, coins: p.coins, score: p.score, kills: p.kills, alive: p.alive,
      bc: r2(p.boostCooldown), engine: p.engine, boots: p.boots, laser: p.laser,
      shop: p.shopping, shopLeft: p.shopping ? r2(SHOP_MAX - p.shopTime) : 0, shopCd: r2(p.shopCooldown),
    } : null;
    p.conn.send(`{"t":"state",${shared},"you":${JSON.stringify(you)}}`);
  }
}

setInterval(() => {
  for (const room of rooms.values()) {
    if (room.phase === 'lobby') continue;
    step(room, TICK);
    if (room.phase === 'lobby') continue; // 방금 라운드가 끝났다
    if (++room.tick % SEND_EVERY === 0) sendState(room);
  }
}, TICK * 1000);
