/* Seta Livre 3D, race rooms. One small endpoint (POST, JSON in and out) at /.netlify/functions/corrida, with the rooms kept
   in Netlify Blobs. A room is one record (who is in it, the track, when the race starts) and each player has a record of their
   own that only they write, so nobody overwrites anybody. Phones ask for the room every second or two and send along how far
   they have got. Nothing personal is kept: a nickname and a random key, and whole days are deleted once they are over. */
import { getStore } from './blobs.mjs';

const MAX = 8, DIFFS = 4, TRACKS = 10, LEAD = 6500, AWAY = 15000, PENALTY = 5000;
const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';   // no vowels: a code never spells a word
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const int = (v, a, b) => Math.max(a, Math.min(b, Math.floor(Number(v)) || 0));
const dayOf = t => Math.floor(t / 864e5);
const cleanName = v => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069<>]/g, '').trim().slice(0, 12) || 'Jogador';
const okKey = k => typeof k === 'string' && /^[a-z0-9]{12,32}$/.test(k);
const okRoom = r => typeof r === 'string' && /^\d{5}\/[A-Z]{4}$/.test(r);

// opened in a browser, the address says whether the rooms work here: a record is written, read back and deleted
async function health() {
  try {
    const db = getStore({ name: 'corrida', consistency: 'strong' }), k = 'teste/' + Math.random().toString(36).slice(2);
    await db.setJSON(k, { ok: 1 }); const r = await db.get(k, { type: 'json' }); await db.delete(k);
    return reply(r && r.ok ? { servidor: 'funcionando' } : { servidor: 'sem armazenamento' }, r && r.ok ? 200 : 500);
  } catch (e) { console.error(e); return reply({ servidor: 'com erro', motivo: String(e && e.name || 'erro') + ': ' + String(e && e.message || '').slice(0, 160) }, 500) }
}

export default async function corrida(req) {
  if (req.method === 'GET') return health();
  if (req.method !== 'POST') return reply({ err: 'metodo' }, 405);
  let q; try { const t = await req.text(); if (t.length > 1000) throw 0; q = JSON.parse(t) } catch { return reply({ err: 'pedido' }, 400) }
  if (!q || !okKey(q.key)) return reply({ err: 'pedido' }, 400);
  const db = getStore({ name: 'corrida', consistency: 'strong' }), now = Date.now(), me = q.key;
  const roomAt = id => db.getWithMetadata(id + '/sala', { type: 'json' });
  const mine = id => `${id}/p/${me}`;
  // change a room only if nobody else changed it in between; otherwise read it again and retry
  const change = async (id, fn) => {
    for (let i = 0; i < 6; i++) {
      const cur = await roomAt(id); if (!cur) return null;
      const next = fn(cur.data); if (!next) return cur.data;
      const w = await db.setJSON(id + '/sala', next, { onlyIfMatch: cur.etag }); if (w.modified) return next;
      await new Promise(r => setTimeout(r, 30 + Math.random() * 90));
    }
    throw new Error('sala ocupada');
  };
  // what every phone gets back: the room, and each player without their key
  const view = async (id, room, own) => {
    const ps = await Promise.all(room.ids.map(k => k === me && own ? own : db.get(`${id}/p/${k}`, { type: 'json' })));
    const L = room.ids.map((k, i) => ({ k, p: ps[i] })).filter(e => e.p), on = e => now - e.p.s < AWAY;
    const host = (L.find(e => e.k === room.host && on(e)) || L.find(on) || L[0] || {}).k;   // the host went away: the next one in line runs the room
    return { now, id, code: id.slice(6), d: room.d, t: room.t, round: room.round, at: room.at, host: host === me,
      pl: L.map(e => ({ n: e.p.n, me: e.k === me, h: e.k === host, on: on(e), r: e.p.r, g: e.p.g, p: e.p.p, f: e.p.f })) };
  };
  const enter = async (id, old) => {
    const own = { n: cleanName(q.name), s: now, r: old ? old.r : 0, g: old ? old.g : 0, p: old ? old.p : 0, f: old ? old.f : 0 };
    await db.setJSON(mine(id), own); return own;
  };

  try {
    if (q.op === 'create') {
      const day = dayOf(now), room = { host: me, ids: [me], d: int(q.d, 0, DIFFS - 1), t: int(q.t, 0, TRACKS - 1), round: 0, at: 0 };
      for (let i = 0; i < 8; i++) {
        const id = day + '/' + Array.from({ length: 4 }, () => LETTERS[Math.floor(Math.random() * LETTERS.length)]).join('');
        const w = await db.setJSON(id + '/sala', room, { onlyIfNew: true }); if (!w.modified) continue;
        const own = await enter(id);
        // rooms from before yesterday are deleted, a few at a time, whenever a new one opens
        try { const { directories } = await db.list({ directories: true });
          for (const d of directories.filter(d => /^\d{5}$/.test(d) && +d < day - 1).slice(0, 2)) { const { blobs } = await db.list({ prefix: d + '/' }); await Promise.all(blobs.slice(0, 60).map(b => db.delete(b.key))) } } catch { /* next time */ }
        return reply(await view(id, room, own));
      }
      return reply({ err: 'ocupado' }, 503);
    }
    if (q.op === 'join') {
      const code = String(q.code ?? '').toUpperCase(); if (!/^[A-Z]{4}$/.test(code)) return reply({ err: 'codigo' }, 404);
      const day = dayOf(now); let id = null;
      for (const d of [day, day - 1]) if (await roomAt(d + '/' + code)) { id = d + '/' + code; break }
      if (!id) return reply({ err: 'codigo' }, 404);
      // someone who left without saying so makes room when the room is full
      const cur = (await roomAt(id)).data; let gone = [];
      if (!cur.ids.includes(me) && cur.ids.length >= MAX) { const ps = await Promise.all(cur.ids.map(k => db.get(`${id}/p/${k}`, { type: 'json' }))); gone = cur.ids.filter((k, i) => !ps[i] || now - ps[i].s > 60000) }
      const old = await db.get(mine(id), { type: 'json' }), own = await enter(id, old); let full = false;
      const room = await change(id, r => { full = false; if (r.ids.includes(me)) return null; const ids = r.ids.filter(k => !gone.includes(k)); if (ids.length >= MAX) { full = true; return null } return { ...r, ids: [...ids, me] } });
      if (full) { await db.delete(mine(id)); return reply({ err: 'cheia' }, 409) }
      return reply(await view(id, room, own));
    }

    // everything else happens inside a room the player has entered
    if (!okRoom(q.id)) return reply({ err: 'pedido' }, 400);
    const cur = await roomAt(q.id); if (!cur) return reply({ err: 'sala' }, 404);
    let room = cur.data, own = await db.get(mine(q.id), { type: 'json' });
    if (!own) return reply({ err: 'sala' }, 404);   // a player's own record is what says they are in; the room's list follows it
    if (q.op !== 'leave' && !room.ids.includes(me)) {
      room = await change(q.id, r => r.ids.includes(me) || r.ids.length >= MAX ? null : { ...r, ids: [...r.ids, me] });
      if (!room || !room.ids.includes(me)) { await db.delete(mine(q.id)); return reply({ err: 'cheia' }, 409) }
    }
    if (q.op === 'leave') {
      room = await change(q.id, r => { const ids = r.ids.filter(k => k !== me); return { ...r, ids, host: r.host === me ? ids[0] || '' : r.host } });
      await db.delete(mine(q.id)); if (room && !room.ids.length) await db.delete(q.id + '/sala');
      return reply({ ok: 1, now });
    }
    const was = JSON.stringify([own.r, own.g, own.p, own.f]);
    // progress counts only for the race that is on; a finishing time once given stays, and cannot be longer than the race itself
    if (room.round && int(q.r, 0, 1e6) === room.round && now >= room.at - 500) {
      if (own.r !== room.round) own = { ...own, r: room.round, g: 0, p: 0, f: 0 };
      if (!own.f) {
        own.g = int(q.g, 0, 100); own.p = int(q.p, 0, 999);
        const f = int(q.f, 0, 36e5); if (f > 1000 && f <= now - room.at + own.p * PENALTY + 3000) { own.f = f; own.g = 100 } else if (q.quit) own.f = -1;
      }
    }
    if (JSON.stringify([own.r, own.g, own.p, own.f]) !== was || now - own.s > 5000) { own.s = now; await db.setJSON(mine(q.id), own) }
    if (q.op === 'config' || q.op === 'start') {
      if (!(await view(q.id, room, own)).host) return reply({ err: 'anfitriao' }, 403);
      room = await change(q.id, r => { if (q.op === 'start' && r.at > now) return null;   // already counting down: a second tap changes nothing
        const n = { ...r, host: me, d: int(q.d, 0, DIFFS - 1), t: int(q.t, 0, TRACKS - 1) }; if (q.op === 'start') { n.round = r.round + 1; n.at = now + LEAD } return n });
      if (!room) return reply({ err: 'sala' }, 404);
    }
    return reply(await view(q.id, room, own));
  } catch (e) { console.error(e); return reply({ err: 'servidor' }, 500) }
}
