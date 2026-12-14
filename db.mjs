// Netlify Function: ตัวกลางระหว่างเกมกับ Turso
// โทเคนอยู่ใน Environment variables ของ Netlify เท่านั้น เบราว์เซอร์มองไม่เห็น
// และไม่รับ SQL จากหน้าเว็บ — รับเฉพาะ "คำสั่งที่อนุญาต" แล้วใช้ SQL ที่เขียนตายตัวไว้ตรงนี้

const DB_URL = (process.env.TURSO_DATABASE_URL || '').replace(/^libsql:\/\//, 'https://').replace(/\/$/, '');
const TOKEN = process.env.TURSO_AUTH_TOKEN || '';

const arg = v => v == null ? { type: 'null' }
  : Number.isInteger(v) ? { type: 'integer', value: String(v) }
  : typeof v === 'number' ? { type: 'float', value: v } : { type: 'text', value: String(v) };

async function sql(query, params = []) {
  const res = await fetch(DB_URL + '/v2/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests: [{ type: 'execute', stmt: { sql: query, args: params.map(arg) } }, { type: 'close' }] })
  });
  if (!res.ok) throw new Error('Turso HTTP ' + res.status);
  const r = (await res.json()).results[0];
  if (r.type === 'error') throw new Error(r.error.message);
  const { cols, rows, affected_row_count } = r.response.result;
  const out = rows.map(row => Object.fromEntries(row.map((c, i) => [cols[i].name,
    c.type === 'null' ? null : c.type === 'integer' ? Number(c.value) : c.value])));
  out.affected = affected_row_count;
  return out;
}

let ready;
const init = () => ready ??= (async () => {
  await sql(`CREATE TABLE IF NOT EXISTS results (
    id INTEGER PRIMARY KEY AUTOINCREMENT, player_name TEXT NOT NULL, pieces INTEGER NOT NULL,
    time_ms INTEGER NOT NULL, moves INTEGER NOT NULL, mode TEXT NOT NULL, room_code TEXT, created_at TEXT NOT NULL)`);
  await sql(`CREATE TABLE IF NOT EXISTS rooms (
    code TEXT PRIMARY KEY, pieces INTEGER NOT NULL, image TEXT NOT NULL, order_json TEXT NOT NULL,
    host_name TEXT NOT NULL, guest_name TEXT, status TEXT NOT NULL DEFAULT 'waiting', started_at INTEGER,
    host_progress INTEGER DEFAULT 0, guest_progress INTEGER DEFAULT 0, host_time INTEGER, guest_time INTEGER,
    host_key TEXT, guest_key TEXT, created_at INTEGER NOT NULL)`);
  for (const c of ['host_key', 'guest_key']) await sql(`ALTER TABLE rooms ADD COLUMN ${c} TEXT`).catch(() => {}); // ฐานข้อมูลเก่า
})().catch(e => { ready = null; throw e; });

// ---------- ตัวตรวจข้อมูลที่ส่งมา ----------
const bad = (m, status = 400) => { throw Object.assign(new Error(m), { status }); };
const PIECES = [9, 16, 25, 36, 49, 64];
const name = v => String(v ?? '').trim().slice(0, 30) || bad('กรุณากรอกชื่อ');
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi ? v : bad('ข้อมูลไม่ถูกต้อง');
const pieces = v => PIECES.includes(v) ? v : bad('จำนวนชิ้นไม่ถูกต้อง');
const code = v => /^\d{4}$/.test(v) ? v : bad('รหัสห้องต้องเป็นตัวเลข 4 หลัก');
const role = v => v === 'host' || v === 'guest' ? v : bad('role ไม่ถูกต้อง');
const key = v => typeof v === 'string' && v.length === 36 ? v : bad('ไม่มีสิทธิ์ในห้องนี้', 403);

const actions = {
  ping: async () => ({}),

  save: async b => {
    const p = pieces(b.pieces), t = int(b.time_ms, 1, 86400000);
    if (!['solo', 'turn', 'online'].includes(b.mode)) bad('โหมดไม่ถูกต้อง');
    await sql(`INSERT INTO results (player_name, pieces, time_ms, moves, mode, room_code, created_at) VALUES (?,?,?,?,?,?,?)`,
      [name(b.player_name), p, t, int(b.moves, 0, 100000), b.mode, /^\d{4}$/.test(b.room_code) ? b.room_code : null, new Date().toISOString()]);
    const [{ n }] = await sql('SELECT COUNT(*) AS n FROM results WHERE pieces = ? AND time_ms < ?', [p, t]);
    return { rank: n + 1 };
  },

  board: async b => ({
    rows: await sql(`SELECT player_name, pieces, time_ms, moves, mode, created_at FROM results
      ${b.pieces ? 'WHERE pieces = ?' : ''} ORDER BY time_ms ASC LIMIT 20`, b.pieces ? [pieces(b.pieces)] : [])
  }),

  createRoom: async b => {
    const p = pieces(b.pieces), o = b.order;
    if (!Array.isArray(o) || o.length !== p || new Set(o).size !== p || !o.every(x => Number.isInteger(x) && x >= 0 && x < p)) bad('ลำดับชิ้นไม่ถูกต้อง');
    if (typeof b.image !== 'string' || !b.image.startsWith('data:image/jpeg;base64,') || b.image.length > 400000) bad('รูปไม่ถูกต้องหรือใหญ่เกินไป');
    await sql('DELETE FROM rooms WHERE created_at < ?', [Date.now() - 86400000]);   // ล้างห้องเก่ากว่า 1 วัน
    const k = crypto.randomUUID();
    for (let i = 0; ; i++) {
      const c = String(Math.floor(1000 + Math.random() * 9000));
      try {
        await sql(`INSERT INTO rooms (code, pieces, image, order_json, host_name, status, host_key, created_at) VALUES (?,?,?,?,?,'waiting',?,?)`,
          [c, p, b.image, JSON.stringify(o), name(b.name), k, Date.now()]);
        return { code: c, key: k };
      } catch (e) { if (i >= 4 || !/UNIQUE|constraint/i.test(e.message)) throw e; }
    }
  },

  joinRoom: async b => {
    const c = code(b.code), k = crypto.randomUUID();
    const [r] = await sql('SELECT pieces, image, order_json, host_name, guest_name, status FROM rooms WHERE code = ?', [c]);
    if (!r) bad('ไม่พบห้องรหัสนี้', 404);
    if (r.guest_name || r.status !== 'waiting') bad('ห้องนี้เต็มหรือเริ่มแข่งไปแล้ว', 409);
    const u = await sql('UPDATE rooms SET guest_name = ?, guest_key = ? WHERE code = ? AND guest_name IS NULL', [name(b.name), k, c]);
    if (!u.affected) bad('มีคนเข้าห้องนี้ไปก่อนแล้ว', 409);
    return { pieces: r.pieces, image: r.image, order: JSON.parse(r.order_json), host_name: r.host_name, key: k };
  },

  // สถานะสาธารณะของห้อง (ไม่มีรูป ไม่มีกุญแจ) ใช้ poll ทั้งในห้องรอและระหว่างแข่ง
  room: async b => {
    const [r] = await sql(`SELECT host_name, guest_name, status, started_at, host_progress, guest_progress, host_time, guest_time
      FROM rooms WHERE code = ?`, [code(b.code)]);
    return r || bad('ไม่พบห้อง', 404);
  },

  start: async b => {
    const t = Date.now() + 4000;   // เวลาเริ่มใช้นาฬิกาของเซิร์ฟเวอร์ ทั้งสองเครื่องจึงนับถอยหลังตรงกัน
    const u = await sql(`UPDATE rooms SET status = 'playing', started_at = ?
      WHERE code = ? AND host_key = ? AND guest_name IS NOT NULL AND status = 'waiting'`, [t, code(b.code), key(b.key)]);
    if (!u.affected) bad('เริ่มเกมไม่ได้', 409);
    return { started_at: t };
  },

  progress: async b => {
    const r = role(b.role);
    await sql(`UPDATE rooms SET ${r}_progress = ? WHERE code = ? AND ${r}_key = ? AND status = 'playing'`,
      [int(b.p, 0, 100), code(b.code), key(b.key)]);
    return {};
  },

  finish: async b => {   // time = -1 คือยอมแพ้
    const r = role(b.role), t = int(b.time, -1, 86400000);
    await sql(`UPDATE rooms SET ${r}_time = ?, ${r}_progress = CASE WHEN ? >= 0 THEN 100 ELSE ${r}_progress END
      WHERE code = ? AND ${r}_key = ? AND ${r}_time IS NULL`, [t, t, code(b.code), key(b.key)]);
    return {};
  }
};

export default async (req) => {
  const json = (o, status = 200) => Response.json({ ...o, now: Date.now() }, { status });
  if (req.method !== 'POST') return json({ error: 'ใช้ POST เท่านั้น' }, 405);
  if (!DB_URL || !TOKEN) return json({ error: 'ยังไม่ได้ตั้ง TURSO_DATABASE_URL / TURSO_AUTH_TOKEN ใน Netlify' }, 500);
  try {
    const b = await req.json();
    if (!Object.hasOwn(actions, b?.action)) bad('ไม่รู้จักคำสั่ง');
    await init();
    return json(await actions[b.action](b));
  } catch (e) {
    console.error(e);
    return json({ error: e.status ? e.message : 'เซิร์ฟเวอร์ขัดข้อง ลองใหม่อีกครั้ง' }, e.status || 500);
  }
};

export const config = { path: '/api' };
