/* Seta Livre 3D, players' accounts and the overall ranking. An account is a nickname and a password, with an optional small
   photo: no e-mail, no phone, nothing else is asked for or kept. Passwords are stored only as salted scrypt hashes and the
   sign-in keys only as hashes. Everything lives in a store of its own ('contas'):
     n/<nickname>  who has that nickname          u/<id>  the account        f/<id>  the photo
     geral         the ranking, best first        l/<day>/<hash>  how many accounts one address opened that day */
import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { getStore } from './blobs.mjs';

const kdf = promisify(scrypt), sha = s => createHash('sha256').update(s).digest('hex');
const store = () => getStore({ name: 'contas', consistency: 'strong' });
const TOP = 300, SHOWN = 50, TRIES = 8, LOCK = 6e5, PHONES = 6, PHOTO = 45000, PERDAY = 12;
const okId = v => typeof v === 'string' && /^[a-z0-9]{12}$/.test(v);
const newId = () => Array.from(randomBytes(12), b => (b % 36).toString(36)).join('');
export const cleanNick = v => String(v ?? '').normalize('NFC').replace(/[^\p{L}\p{N} _.\-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 12);
// two nicknames that look the same are the same: accents, capitals and signs do not count
const slug = n => n.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

async function change(db, key, fn) {
  for (let i = 0; i < 9; i++) {
    const cur = await db.getWithMetadata(key, { type: 'json' }), next = fn(cur ? cur.data : null); if (!next) return cur ? cur.data : null;
    const w = await db.setJSON(key, next, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true }); if (w.modified) return next;
    await new Promise(r => setTimeout(r, 25 + Math.random() * 110));
  }
  throw new Error('conta ocupada');
}
const byPts = (a, b) => b.p - a.p || b.w - a.w || a.r - b.r || (a.id < b.id ? -1 : 1);
const row = (id, u) => ({ id, n: u.n, p: u.p, w: u.w, r: u.r, v: u.v });
const pub = (e, i, me) => ({ pos: i + 1, n: e.n, p: e.p, w: e.w, r: e.r, ph: e.v ? e.id + '.' + e.v : '', me: e.id === me });

// the account a phone is signed in to, or null
export async function whoIs(acc) {
  if (!acc || !okId(acc.id) || typeof acc.tk !== 'string' || acc.tk.length !== 48) return null;
  const u = await store().get('u/' + acc.id, { type: 'json' });
  return u && u.tk.includes(sha(acc.tk)) ? { id: acc.id, ...u } : null;
}
const place = async id => { const g = await store().get('geral', { type: 'json' }); return g ? g.L.findIndex(e => e.id === id) + 1 : 0 };
const profile = async (id, u) => ({ id, n: u.n, p: u.p, w: u.w, r: u.r, ph: u.v ? id + '.' + u.v : '', pos: u.r ? await place(id) : 0 });

// the points of one finished race, for everyone in it who has an account; the race's own name keeps it from counting twice
export async function payRace(race, L) {
  const db = store(), done = (await Promise.all(L.map(async e => {
    try { let paid = false;
      const u = await change(db, 'u/' + e.a, u => { paid = false; if (!u || u.last.includes(race)) return null; paid = true;
        return { ...u, p: u.p + e.p, w: u.w + e.w, r: u.r + 1, last: [race, ...u.last].slice(0, 8) } });
      return paid ? row(e.a, u) : null } catch (x) { console.error(x); return null } }))).filter(Boolean);
  if (done.length) await change(db, 'geral', g => { const L = g ? g.L : [], m = new Map(L.map(e => [e.id, e]));
    for (const e of done) { const o = m.get(e.id); if (!o || o.r <= e.r) m.set(e.id, e) } return { L: [...m.values()].sort(byPts).slice(0, TOP) } });
}

export async function photo(ref) {
  const id = String(ref).split('.')[0], h = { 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" };
  const f = okId(id) && await store().get('f/' + id, { type: 'json' });
  if (!f) return new Response('', { status: 404, headers: h });
  return new Response(Buffer.from(f.b, 'base64'), { headers: { ...h, 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400' } });
}

// the account requests; answers [body, status]
export async function account(q, ip) {
  const db = store(), now = Date.now();
  if (q.op === 'top') {
    const g = await db.get('geral', { type: 'json' }), L = g ? g.L : [], me = await whoIs(q.acc), i = me ? L.findIndex(e => e.id === me.id) : -1;
    return [{ L: L.slice(0, SHOWN).map((e, j) => pub(e, j, me && me.id)), me: i >= SHOWN ? pub(L[i], i, me.id) : null, n: L.length }];
  }
  if (q.op === 'signup' || q.op === 'login') {
    const n = cleanNick(q.name), s = slug(n), pass = typeof q.pass === 'string' ? q.pass.normalize('NFC') : '';
    if (s.length < 2) return [{ err: 'nome' }, 400];
    if (pass.length < 6 || pass.length > 72) return [{ err: 'senhacurta' }, 400];
    const tk = randomBytes(24).toString('hex');
    if (q.op === 'signup') {
      // one address cannot open accounts by the dozen (only a hash of it is kept, until the next day)
      if (ip) { const day = Math.floor(now / 864e5), c = await change(db, `l/${day}/${sha(day + ip).slice(0, 24)}`, c => ({ n: (c ? c.n : 0) + 1 }));
        if (c.n === 1) try { const { blobs } = await db.list({ prefix: 'l/' }); await Promise.all(blobs.filter(b => +b.key.split('/')[1] < day).slice(0, 40).map(b => db.delete(b.key))) } catch { /* next time */ }
        if (c.n > PERDAY) return [{ err: 'muitas' }, 429] }
      const id = newId(), salt = randomBytes(16).toString('hex'), hash = (await kdf(pass, salt, 32)).toString('hex');
      if (!(await db.setJSON('n/' + s, { id }, { onlyIfNew: true })).modified) return [{ err: 'nomeusado' }, 409];
      const u = { n, salt, hash, tk: [sha(tk)], p: 0, w: 0, r: 0, v: 0, at: now, last: [], bad: 0, lock: 0 };
      try { await db.setJSON('u/' + id, u) } catch (e) { await db.delete('n/' + s); throw e }
      return [{ ...await profile(id, u), tk }];
    }
    const ref = await db.get('n/' + s, { type: 'json' }), u = ref && await db.get('u/' + ref.id, { type: 'json' });
    if (u && u.lock > now) return [{ err: 'travada' }, 429];
    const h = await kdf(pass, u ? u.salt : 'nobody', 32), good = !!u && timingSafeEqual(h, Buffer.from(u.hash, 'hex'));   // (as slow for a nickname nobody has)
    if (!good) { if (u) await change(db, 'u/' + ref.id, u => u && { ...u, bad: u.bad + 1 >= TRIES ? 0 : u.bad + 1, lock: u.bad + 1 >= TRIES ? now + LOCK : u.lock }); return [{ err: 'login' }, 403] }
    const w = await change(db, 'u/' + ref.id, u => u && { ...u, bad: 0, lock: 0, tk: [sha(tk), ...u.tk].slice(0, PHONES) });
    return [{ ...await profile(ref.id, w), tk }];
  }
  // from here on: signed in
  const me = await whoIs(q.acc); if (!me) return [{ err: 'conta' }, 401];
  const key = 'u/' + me.id, inTop = async f => { const g = await db.get('geral', { type: 'json' }); if (g && g.L.some(e => e.id === me.id)) await change(db, 'geral', g => g && { L: f(g.L) }) };
  if (q.op === 'me') return [await profile(me.id, me)];
  if (q.op === 'photo') {
    let v = 0;
    if (q.img) { const b = Buffer.from(String(q.img), 'base64'); if (b.length < 200 || b.length > PHOTO || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return [{ err: 'foto' }, 400];
      await db.setJSON('f/' + me.id, { b: b.toString('base64') }); v = now % 1e9 | 0 || 1 } else await db.delete('f/' + me.id);
    const u = await change(db, key, u => u && { ...u, v }); if (!u) return [{ err: 'conta' }, 401];
    await inTop(L => L.map(e => e.id === me.id ? { ...e, v } : e)); return [await profile(me.id, u)];
  }
  if (q.op === 'logout') { const t = sha(q.acc.tk); await change(db, key, u => u && { ...u, tk: u.tk.filter(k => k !== t) }); return [{ ok: 1 }] }
  if (q.op === 'erase') { await db.delete('f/' + me.id); await inTop(L => L.filter(e => e.id !== me.id)); await db.delete(key); await db.delete('n/' + slug(me.n)); return [{ ok: 1 }] }
  return [{ err: 'pedido' }, 400];
}
export const ACCOUNT_OPS = ['top', 'signup', 'login', 'me', 'photo', 'logout', 'erase'];
