// Office Brawl WebSocket 中繼（Cloudflare Workers + Durable Objects）
//
// 每個房間對應一個 Durable Object，負責把房內玩家的即時封包轉發給其他人：
//   - {t:'p', d:[...]}           位置封包 → 廣播給房內其他所有人
//   - {t:'s', d:{...}}           房主對戰快照 → 廣播給房內其他所有人
//   - {t:'i', to, dvx, dvz, ...}  撞飛衝擊波 → 只送給目標玩家
//   - {t:'peers', ids:[...]}      （伺服器送出）目前連上中繼的玩家名單，前端據此決定是否回退 Firebase
//
// 使用 WebSocket Hibernation API：房間閒置時不計運行時間，以節省免費額度。

import { DurableObject } from 'cloudflare:workers';

const MAX_MESSAGE_BYTES = 2048;     // 容納 8 人壓縮快照封包
const MAX_MESSAGES_PER_SEC = 90;    // 支援 20Hz 位置 + 15Hz 房主快照 + 撞擊事件
const ROOM_CODE_RE = /^[A-Za-z0-9_-]{1,32}$/;
const PID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return new Response('office-brawl relay ok', { headers: { 'content-type': 'text/plain' } });
    }

    const match = url.pathname.match(/^\/room\/([^/]+)$/);
    if (match) {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected WebSocket', { status: 426 });
      }

      // 可選：限制只有你的遊戲網址可以連線（逗號分隔，留空表示不限制）
      const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
      if (allowed.length > 0) {
        const origin = request.headers.get('Origin') || '';
        if (!allowed.includes(origin)) return new Response('Forbidden origin', { status: 403 });
      }

      const roomCode = decodeURIComponent(match[1]);
      const pid = url.searchParams.get('pid') || '';
      if (!ROOM_CODE_RE.test(roomCode) || !PID_RE.test(pid)) {
        return new Response('Bad room or player id', { status: 400 });
      }

      const id = env.ROOMS.idFromName(roomCode);
      // 遊戲的 Firebase 位於 asia-southeast1，房間也優先建立在亞太區
      const stub = env.ROOMS.get(id, { locationHint: 'apac' });
      return stub.fetch(request);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    if (url.pathname === '/') {
      return new Response('office-brawl relay ok', { headers: { 'content-type': 'text/plain' } });
    }

    return new Response('Not found', { status: 404 });
  }
};

export class RelayRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // 速率限制計數只存在記憶體（休眠後重置即可）
    this.rate = new Map();
  }

  async fetch(request) {
    const pid = new URL(request.url).searchParams.get('pid');

    // 同一玩家重新連線時，關閉舊連線
    for (const old of this.ctx.getWebSockets(pid)) {
      try { old.close(4000, 'replaced'); } catch (e) {}
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [pid]);
    server.serializeAttachment({ pid });

    this.broadcastPeers();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > MAX_MESSAGE_BYTES) return;

    const att = ws.deserializeAttachment() || {};
    const pid = att.pid;
    if (!pid) return;

    // 簡單的每秒速率限制
    const now = Date.now();
    let r = this.rate.get(ws);
    if (!r || now - r.start >= 1000) {
      r = { start: now, count: 0 };
      this.rate.set(ws, r);
    }
    if (++r.count > MAX_MESSAGES_PER_SEC) return;

    let msg;
    try { msg = JSON.parse(message); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;

    // 以連線身分覆寫寄件者，避免冒名
    msg.s = pid;

    if (msg.t === 'p') {
      if (!Array.isArray(msg.d)) return;
      const out = JSON.stringify({ t: 'p', s: pid, d: msg.d });
      for (const peer of this.openSockets()) {
        if (peer !== ws) this.safeSend(peer, out);
      }
    } else if (msg.t === 's') {
      if (!msg.d || typeof msg.d !== 'object') return;
      const out = JSON.stringify({ t: 's', s: pid, d: msg.d });
      for (const peer of this.openSockets()) {
        if (peer !== ws) this.safeSend(peer, out);
      }
    } else if (msg.t === 'i') {
      if (typeof msg.to !== 'string' || !PID_RE.test(msg.to)) return;
      const out = JSON.stringify({
        t: 'i',
        s: pid,
        to: msg.to,
        dvx: Number(msg.dvx) || 0,
        dvz: Number(msg.dvz) || 0,
        spin: Number(msg.spin) || 0,
        hitBy: typeof msg.hitBy === 'string' ? msg.hitBy.slice(0, 64) : ''
      });
      for (const target of this.ctx.getWebSockets(msg.to)) {
        if (target.readyState === WebSocket.OPEN) this.safeSend(target, out);
      }
    }
  }

  async webSocketClose(ws, code, reason) {
    this.rate.delete(ws);
    try { ws.close(code, reason); } catch (e) {}
    this.broadcastPeers(ws);
  }

  async webSocketError(ws) {
    this.rate.delete(ws);
    this.broadcastPeers(ws);
  }

  openSockets(exclude) {
    return this.ctx.getWebSockets().filter(s => s !== exclude && s.readyState === WebSocket.OPEN);
  }

  broadcastPeers(exclude) {
    const sockets = this.openSockets(exclude);
    const ids = [...new Set(sockets.map(s => (s.deserializeAttachment() || {}).pid).filter(Boolean))];
    const out = JSON.stringify({ t: 'peers', ids });
    for (const s of sockets) this.safeSend(s, out);
  }

  safeSend(ws, data) {
    try { ws.send(data); } catch (e) {}
  }
}
