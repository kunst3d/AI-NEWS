/* Seta Livre 3D, race rooms. One small endpoint (POST, JSON in and out) at /.netlify/functions/corrida, with the rooms kept
   in Netlify Blobs. A room is one record (who is in it, the track, when the race starts) and each player has a record of their
   own that only they write, so nobody overwrites anybody. Phones ask for the room every second or two and send along how far
   they have got. Nothing personal is kept in a room: a nickname and a random key, and whole days are deleted once they are
   over. Accounts (optional) and the overall ranking are in contas.mjs.
   Points: in a race of two or more, 10 for every racer beaten and 5 for finishing. They count for the room's own ranking and,
   for players with an account, for the overall one. The server works them out, once everyone has finished or left. */
import { createHash } from 'node:crypto';
import { getStore } from './blobs.mjs';
import { account, photo, payRace, whoIs, ACCOUNT_OPS } from './contas.mjs';

const MAX = 8, DIFFS = 4, TRACKS = 10, LEAD = 6500, AWAY = 15000, PENALTY = 5000, FASTEST = 4000;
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

export default async function corrida(req, context) {
  if (req.method === 'GET') { const f = new URL(req.url).searchParams.get('foto'); try { return f ? await photo(f) : await health() } catch (e) { console.error(e); return new Response('', { status: 500 }) } }
  if (req.method !== 'POST') return reply({ err: 'metodo' }, 405);
  let q; try { const t = await req.text(); if (t.length > 70000) throw 0; q = JSON.parse(t); if (t.length > 1000 && q.op !== 'photo') throw 0 } catch { return reply({ err: 'pedido' }, 400) }
  if (!q || !okKey(q.key)) return reply({ err: 'pedido' }, 400);
  if (ACCOUNT_OPS.includes(q.op)) { try { const [b, s] = await account(q, context && context.ip); return reply({ ...b, now: Date.now() }, s) } catch (e) { console.error(e); return reply({ err: 'servidor' }, 500) } }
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
    // each seat has a colour of its own, the same on every phone; two who came in at the same instant may hold the same: the later one moves on
    const used = new Set(); for (const e of L) { let c = int(e.p.c, 0, MAX - 1); while (used.has(c)) c = (c + 1) % MAX; used.add(c); e.c = c }
    const tab = room.tab || {}, name = k => createHash('sha256').update(id + k).digest('hex').slice(0, 8);
    const host = (L.find(e => e.k === room.host && on(e)) || L.find(on) || L[0] || {}).k;   // the host went away: the next one in line runs the room
    return { now, id, code: id.slice(6), d: room.d, t: room.t, round: room.round, at: room.at, host: host === me,
      done: room.done || 0,
      pl: L.map(e => ({ u: name(e.k), c: e.c, n: e.p.n, ph: e.p.ph || '', me: e.k === me, h: e.k === host, on: on(e), r: e.p.r, g: e.p.g, p: e.p.p, f: e.p.f, w: tab[e.k] ? tab[e.k].w : 0, x: room.done && room.res ? room.res[e.k] || 0 : 0 })),
      // the room's ranking: also those who have left
      rk: Object.entries(tab).map(([k, t]) => ({ u: name(k), n: t.n, ph: t.ph, c: t.c, w: t.w, p: t.p, r: t.r, me: k === me })).sort((a, b) => b.p - a.p || b.w - a.w || a.r - b.r).slice(0, 20) };
  };
  const enter = async (id, old, ids = []) => {
    const acc = q.acc ? await whoIs(q.acc) : null, ps = old ? [] : (await Promise.all(ids.map(k => k === me ? null : db.get(`${id}/p/${k}`, { type: 'json' })))).filter(Boolean);
    let c = old ? old.c : 0; if (!old) while (c < MAX - 1 && ps.some(p => p.c === c)) c++;
    const own = { n: acc ? acc.n : cleanName(q.name), a: acc ? acc.id : '', ph: acc && acc.v ? acc.id + '.' + acc.v : '', c, s: now, r: old ? old.r : 0, g: old ? old.g : 0, p: old ? old.p : 0, f: old ? old.f : 0 };
    await db.setJSON(mine(id), own); return own;
  };

  // the race is over once everyone in it has finished, given up or gone: the points are worked out one single time
  const settle = async (id, room, force) => {
    if (!room || !room.round || room.done === room.round || now < room.at + 1500) return room;
    const ps = await Promise.all(room.ids.map(k => db.get(`${id}/p/${k}`, { type: 'json' }))), L = room.ids.map((k, i) => ({ k, p: ps[i] })).filter(e => e.p && e.p.r === room.round);
    for (const g of room.gone || []) if (!L.some(e => e.k === g.k)) L.push(g);
    if (!force && (!L.length || now < room.at + 9000 && ps.some(p => p && p.r !== room.round && now - p.s < AWAY) || L.some(e => !e.p.f && now - e.p.s < AWAY))) return room;
    const fin = L.filter(e => e.p.f > 0).sort((a, b) => a.p.f - b.p.f), res = {}, n = L.length; let mine = false;
    if (n > 1) fin.forEach((e, i) => { res[e.k] = { p: 10 * (n - 1 - i) + 5, w: i === 0 ? 1 : 0 } });
    const after = await change(id, r => { mine = false; if (r.round !== room.round || r.done === r.round) return null; mine = true; const tab = { ...r.tab };
      if (n > 1) for (const { k, p } of L) { const o = tab[k] || { w: 0, p: 0, r: 0 }, g = res[k] || { p: 0, w: 0 }; tab[k] = { n: p.n, ph: p.ph || '', c: int(p.c, 0, MAX - 1), w: o.w + g.w, p: o.p + g.p, r: o.r + 1 } }
      return { ...r, done: r.round, res: Object.fromEntries(Object.entries(res).map(([k, g]) => [k, g.p])), tab } });
    // overall: only races against someone else with an account of their own count
    const A = L.filter(e => e.p.a), ids = new Set(A.map(e => e.p.a));
    if (mine && n > 1 && ids.size === A.length && A.length > 1) { const fa = fin.filter(e => e.p.a && e.p.f >= FASTEST);
      await payRace(id + '/' + room.round, A.map(e => { const i = fa.indexOf(e); return { a: e.p.a, p: i < 0 ? 0 : 10 * (A.length - 1 - i) + 5, w: i === 0 ? 1 : 0 } })) }
    return after || room;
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
      const old = await db.get(mine(id), { type: 'json' }), own = await enter(id, old, cur.ids); let full = false;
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
      room = await change(q.id, r => { const ids = r.ids.filter(k => k !== me), ran = r.round && r.done !== r.round && own.r === r.round;
        return { ...r, ids, gone: ran ? [...(r.gone || []), { k: me, p: { ...own, f: own.f || -1 } }] : r.gone || [], host: r.host === me ? ids[0] || '' : r.host } });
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
    if (q.op === 'start' || own.f && own.r === room.round) room = await settle(q.id, room, q.op === 'start');
    if (q.op === 'config' || q.op === 'start') {
      if (!(await view(q.id, room, own)).host) return reply({ err: 'anfitriao' }, 403);
      room = await change(q.id, r => { if (q.op === 'start' && r.at > now) return null;   // already counting down: a second tap changes nothing
        const n = { ...r, host: me, d: int(q.d, 0, DIFFS - 1), t: int(q.t, 0, TRACKS - 1) }; if (q.op === 'start') { n.round = r.round + 1; n.at = now + LEAD; n.gone = [] } return n });
      if (!room) return reply({ err: 'sala' }, 404);
    }
    return reply(await view(q.id, room, own));
  } catch (e) { console.error(e); return reply({ err: 'servidor' }, 500) }
}
