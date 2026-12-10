'use strict';
/**
 * chatService.js — แชทภายในสำนักงาน
 *
 * ผู้ใช้ 2 แบบ (actor):
 *   { type:'employee', id, name, role, department_id, department_name }  — พนักงาน (LINE / เว็บผ่าน SSO)
 *   { type:'admin', id, name }                                         — ผู้ดูแลระบบ HR (หน้า Admin)
 *
 * สิทธิ์:
 *   company / announce → พนักงานทุกคนเห็น
 *   branch            → เฉพาะคนที่สังกัดสาขานั้น (สาขาหลัก + สาขาที่สังกัดเพิ่ม)
 *   department        → เฉพาะคนในแผนกนั้น
 *   admin             → เห็นทุกห้อง
 *   โพสต์ในห้องประกาศ → admin / พนักงาน role admin|hr / แผนก Management Team เท่านั้น
 */
const db = require('../db');

const MAX_FILE_BYTES = 10 * 1024 * 1024;   // 10MB ต่อไฟล์
const MAX_BODY_CHARS = 4000;
const ANNOUNCER_DEPTS = ['management team', 'admin'];
const ANNOUNCER_ROLES = ['admin', 'hr'];

const KIND_ORDER = { announce: 0, company: 1, branch: 2, department: 3 };

// ─────────────────────────────────────────────────────────────
//  ห้อง — สร้าง/ปิดตามข้อมูล HR อัตโนมัติ
// ─────────────────────────────────────────────────────────────
let _lastSync = 0;
async function ensureRooms(force = false) {
  if (!force && Date.now() - _lastSync < 60_000) return;   // ไม่ต้องซิงก์ทุก request
  _lastSync = Date.now();
  await db.query(`
    INSERT INTO chat_rooms (kind, ref_id, name) VALUES
      ('announce', NULL, '📢 ประกาศจากผู้บริหาร'),
      ('company',  NULL, '🏢 ห้องรวมทั้งบริษัท')
    ON CONFLICT (kind, COALESCE(ref_id, 0)) DO NOTHING`);
  // สาขา
  await db.query(`
    INSERT INTO chat_rooms (kind, ref_id, name)
    SELECT 'branch', b.id, '📍 สาขา ' || b.name FROM branches b WHERE b.is_active = TRUE
    ON CONFLICT (kind, COALESCE(ref_id, 0))
      DO UPDATE SET name = EXCLUDED.name, is_active = TRUE`);
  await db.query(`
    UPDATE chat_rooms r SET is_active = FALSE
     WHERE r.kind = 'branch' AND r.is_active
       AND NOT EXISTS (SELECT 1 FROM branches b WHERE b.id = r.ref_id AND b.is_active)`);
  // แผนก (เฉพาะแผนกที่มีคนทำงานอยู่ — ไม่สร้างห้องร้าง)
  await db.query(`
    INSERT INTO chat_rooms (kind, ref_id, name)
    SELECT 'department', d.id, '👥 แผนก ' || d.name FROM departments d
     WHERE EXISTS (SELECT 1 FROM employees e WHERE e.department_id = d.id AND e.is_active)
    ON CONFLICT (kind, COALESCE(ref_id, 0))
      DO UPDATE SET name = EXCLUDED.name, is_active = TRUE`);
  await db.query(`
    UPDATE chat_rooms r SET is_active = FALSE
     WHERE r.kind = 'department' AND r.is_active
       AND NOT EXISTS (SELECT 1 FROM employees e WHERE e.department_id = r.ref_id AND e.is_active)`);
}

/** เงื่อนไข SQL: พนักงาน $emp เป็นสมาชิกห้อง r (ใช้ทั้งเช็คสิทธิ์และนับสมาชิก) */
const MEMBER_SQL = (empExpr) => `(
  r.kind IN ('company','announce')
  OR (r.kind = 'department' AND r.ref_id = (SELECT department_id FROM employees WHERE id = ${empExpr}))
  OR (r.kind = 'branch' AND (
        r.ref_id = (SELECT branch_id FROM employees WHERE id = ${empExpr})
        OR EXISTS (SELECT 1 FROM employee_branches eb WHERE eb.employee_id = ${empExpr} AND eb.branch_id = r.ref_id)))
)`;

function canAnnounce(actor) {
  if (actor.type === 'admin') return true;
  return ANNOUNCER_ROLES.includes(String(actor.role || '').toLowerCase())
      || ANNOUNCER_DEPTS.includes(String(actor.department_name || '').trim().toLowerCase());
}

async function getRoom(actor, roomId) {
  const r = await db.query(
    actor.type === 'admin'
      ? `SELECT r.* FROM chat_rooms r WHERE r.id = $1 AND r.is_active`
      : `SELECT r.* FROM chat_rooms r WHERE r.id = $1 AND r.is_active AND ${MEMBER_SQL('$2')}`,
    actor.type === 'admin' ? [roomId] : [roomId, actor.id]);
  const room = r.rows[0];
  if (!room) { const e = new Error('ไม่พบห้องนี้ หรือคุณไม่ได้เป็นสมาชิก'); e.status = 403; throw e; }
  room.can_post = room.kind === 'announce' ? canAnnounce(actor) : true;
  return room;
}

/** รายการห้องของผู้ใช้ + ยังไม่อ่าน + ข้อความล่าสุด */
async function listRooms(actor) {
  await ensureRooms();
  const isEmp = actor.type === 'employee';
  const r = await db.query(`
    SELECT r.id, r.kind, r.ref_id, r.name,
           lm.id AS last_id, lm.sender_name AS last_sender, lm.created_at AS last_at,
           CASE WHEN lm.deleted_at IS NOT NULL THEN '(ข้อความถูกลบ)'
                WHEN lm.body IS NOT NULL AND lm.body <> '' THEN LEFT(lm.body, 80)
                WHEN lm.attachment_id IS NOT NULL THEN '📎 ไฟล์แนบ' END AS last_text,
           ${isEmp ? `(SELECT COUNT(*) FROM chat_messages m
                        WHERE m.room_id = r.id AND m.deleted_at IS NULL
                          AND m.id > COALESCE((SELECT last_read_id FROM chat_reads cr
                                               WHERE cr.room_id = r.id AND cr.employee_id = $1), 0)
                          AND m.sender_employee_id IS DISTINCT FROM $1)::int` : '0'} AS unread,
           ${isEmp ? `(SELECT COUNT(*) FROM chat_mentions cm JOIN chat_messages m ON m.id = cm.message_id
                        WHERE cm.employee_id = $1 AND m.room_id = r.id AND m.deleted_at IS NULL
                          AND m.id > COALESCE((SELECT last_read_id FROM chat_reads cr
                                               WHERE cr.room_id = r.id AND cr.employee_id = $1), 0))::int` : '0'} AS mention_unread
      FROM chat_rooms r
      LEFT JOIN LATERAL (SELECT * FROM chat_messages m WHERE m.room_id = r.id
                          ORDER BY m.id DESC LIMIT 1) lm ON TRUE
     WHERE r.is_active ${isEmp ? `AND ${MEMBER_SQL('$1')}` : ''}`,
    isEmp ? [actor.id] : []);
  return r.rows
    .map(x => ({ ...x, can_post: x.kind === 'announce' ? canAnnounce(actor) : true }))
    .sort((a, b) => (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) || a.name.localeCompare(b.name, 'th'));
}

const MSG_COLS = `m.id, m.room_id, m.sender_employee_id, m.sender_admin_id, m.sender_name,
  CASE WHEN m.deleted_at IS NULL THEN m.body END AS body,
  CASE WHEN m.deleted_at IS NULL THEN m.attachment_id END AS attachment_id,
  a.filename AS file_name, a.mime AS file_mime, a.size_bytes AS file_size,
  m.created_at, (m.deleted_at IS NOT NULL) AS deleted, m.mention_all,
  (SELECT COALESCE(json_agg(json_build_object('id', e.id, 'name', (e.name || COALESCE(' (' || NULLIF(BTRIM(e.nickname), '') || ')', ''))) ORDER BY e.name), '[]'::json)
     FROM chat_mentions cm JOIN employees e ON e.id = cm.employee_id
    WHERE cm.message_id = m.id AND NOT m.mention_all) AS mentions,
  ($ME::int IS NOT NULL AND EXISTS (SELECT 1 FROM chat_mentions cm
     WHERE cm.message_id = m.id AND cm.employee_id = $ME::int)) AS mentions_me`;
/** แทน $ME ด้วยลำดับ parameter จริง (id พนักงานผู้ดู / NULL สำหรับแอดมิน) */
const msgCols = (idx) => MSG_COLS.replace(/\$ME/g, '$' + idx);

/** ข้อความในห้อง — after = ดึงเฉพาะที่ใหม่กว่า (polling), before = เลื่อนดูย้อนหลัง */
async function listMessages(actor, roomId, { after, before, limit = 50 } = {}) {
  const room = await getRoom(actor, roomId);
  const lim = Math.min(Math.max(parseInt(limit) || 50, 1), 100);
  const vals = [roomId];
  let cond = '';
  if (after)  { vals.push(after);  cond += ` AND m.id > $${vals.length}`; }
  if (before) { vals.push(before); cond += ` AND m.id < $${vals.length}`; }
  vals.push(lim);
  vals.push(actor.type === 'employee' ? actor.id : null);
  const r = await db.query(`
    SELECT * FROM (
      SELECT ${msgCols(vals.length)} FROM chat_messages m
        LEFT JOIN chat_attachments a ON a.id = m.attachment_id
       WHERE m.room_id = $1 ${cond}
       ORDER BY m.id ${after ? 'ASC' : 'DESC'} LIMIT $${vals.length - 1}) x
    ORDER BY id ASC`, vals);
  return { room, messages: r.rows.map(m => decorate(m, actor)) };
}

function decorate(m, actor) {
  m.mine = actor.type === 'employee' ? m.sender_employee_id === actor.id
                                     : m.sender_admin_id === actor.id;
  m.can_delete = !m.deleted && (m.mine || actor.type === 'admin');
  return m;
}

/** ส่งข้อความ (ข้อความและ/หรือไฟล์แนบ) */
async function postMessage(actor, roomId, { body, file, mentions, mention_all }) {
  const room = await getRoom(actor, roomId);
  if (!room.can_post) {
    const e = new Error('ห้องประกาศ โพสต์ได้เฉพาะผู้บริหาร / HR'); e.status = 403; throw e;
  }
  const text = String(body || '').trim();
  if (text.length > MAX_BODY_CHARS) { const e = new Error(`ข้อความยาวเกิน ${MAX_BODY_CHARS} ตัวอักษร`); e.status = 400; throw e; }

  let attachmentId = null;
  if (file && file.data) {
    const buf = Buffer.from(String(file.data).replace(/^data:[^,]*,/, ''), 'base64');
    if (!buf.length) { const e = new Error('ไฟล์ว่างเปล่า'); e.status = 400; throw e; }
    if (buf.length > MAX_FILE_BYTES) { const e = new Error('ไฟล์ใหญ่เกิน 10MB'); e.status = 400; throw e; }
    const name = String(file.name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 200);
    const mime = /^[\w.+-]+\/[\w.+-]+$/.test(file.mime || '') ? file.mime : 'application/octet-stream';
    const a = await db.query(
      `INSERT INTO chat_attachments (filename, mime, size_bytes, data) VALUES ($1,$2,$3,$4) RETURNING id`,
      [name, mime, buf.length, buf]);
    attachmentId = a.rows[0].id;
  }
  if (!text && !attachmentId) { const e = new Error('พิมพ์ข้อความหรือแนบไฟล์ก่อนส่ง'); e.status = 400; throw e; }

  const all = !!mention_all && /@ทุกคน/.test(text);
  const r = await db.query(
    `INSERT INTO chat_messages (room_id, sender_employee_id, sender_admin_id, sender_name, body, attachment_id, mention_all)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [roomId, actor.type === 'employee' ? actor.id : null, actor.type === 'admin' ? actor.id : null,
     actor.name, text || null, attachmentId, all]);
  const id = r.rows[0].id;

  // ── แท็ก: เก็บเฉพาะคนที่เป็นสมาชิกห้องจริง (กันแท็กคนนอกห้อง / id มั่ว) ──
  //   @ทุกคน → แตกเป็นสมาชิกทุกคนของห้อง ณ ตอนส่ง
  const ids = all ? null
    : [...new Set((Array.isArray(mentions) ? mentions : []).map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 50);
  if (all || (ids && ids.length)) {
    await db.query(`
      INSERT INTO chat_mentions (message_id, employee_id)
      SELECT $1, e.id FROM employees e JOIN chat_rooms r ON r.id = $2
       WHERE e.is_active AND ${MEMBER_SQL('e.id')}
         AND e.id IS DISTINCT FROM $3
         ${all ? '' : 'AND e.id = ANY($4::int[])'}
      ON CONFLICT DO NOTHING`,
      all ? [id, roomId, actor.type === 'employee' ? actor.id : null]
          : [id, roomId, actor.type === 'employee' ? actor.id : null, ids]);
  }
  if (actor.type === 'employee') await markRead(actor, roomId, id);
  const m = await db.query(`SELECT ${msgCols(2)} FROM chat_messages m
                             LEFT JOIN chat_attachments a ON a.id = m.attachment_id WHERE m.id = $1`,
                           [id, actor.type === 'employee' ? actor.id : null]);
  return { room, message: decorate(m.rows[0], actor) };
}

async function markRead(actor, roomId, lastId) {
  if (actor.type !== 'employee') return;
  await db.query(
    `INSERT INTO chat_reads (room_id, employee_id, last_read_id) VALUES ($1,$2,$3)
     ON CONFLICT (room_id, employee_id) DO UPDATE
       SET last_read_id = GREATEST(chat_reads.last_read_id, EXCLUDED.last_read_id), updated_at = NOW()`,
    [roomId, actor.id, lastId || 0]);
}

async function deleteMessage(actor, messageId) {
  const r = await db.query('SELECT * FROM chat_messages WHERE id = $1', [messageId]);
  const m = r.rows[0];
  if (!m) { const e = new Error('ไม่พบข้อความ'); e.status = 404; throw e; }
  await getRoom(actor, m.room_id);
  const mine = actor.type === 'employee' ? m.sender_employee_id === actor.id : m.sender_admin_id === actor.id;
  if (!mine && actor.type !== 'admin') { const e = new Error('ลบได้เฉพาะข้อความของตัวเอง'); e.status = 403; throw e; }
  await db.query('UPDATE chat_messages SET deleted_at = NOW() WHERE id = $1', [messageId]);
  if (m.attachment_id) await db.query('DELETE FROM chat_attachments WHERE id = $1', [m.attachment_id]);
  return { success: true };
}

async function getAttachment(actor, attachmentId) {
  const r = await db.query(
    `SELECT a.*, m.room_id FROM chat_attachments a
       JOIN chat_messages m ON m.attachment_id = a.id AND m.deleted_at IS NULL
      WHERE a.id = $1`, [attachmentId]);
  const a = r.rows[0];
  if (!a) { const e = new Error('ไม่พบไฟล์'); e.status = 404; throw e; }
  await getRoom(actor, a.room_id);   // เช็คสิทธิ์ห้อง
  return a;
}

/** ใครอ่านข้อความนี้แล้ว / ยังไม่อ่าน (ใช้กับประกาศ) */
async function readers(actor, messageId) {
  const r = await db.query('SELECT room_id FROM chat_messages WHERE id = $1', [messageId]);
  if (!r.rows[0]) { const e = new Error('ไม่พบข้อความ'); e.status = 404; throw e; }
  const room = await getRoom(actor, r.rows[0].room_id);
  const q = await db.query(`
    SELECT e.id, (e.name || COALESCE(' (' || NULLIF(BTRIM(e.nickname), '') || ')', '')) AS name, e.employee_code, d.name AS department_name,
           (COALESCE(cr.last_read_id, 0) >= $2) AS has_read, cr.updated_at AS read_at
      FROM employees e
      JOIN chat_rooms r ON r.id = $1
      LEFT JOIN departments d ON d.id = e.department_id
      LEFT JOIN chat_reads cr ON cr.room_id = r.id AND cr.employee_id = e.id
     WHERE e.is_active AND ${MEMBER_SQL('e.id')}
     ORDER BY has_read DESC, e.name`, [room.id, messageId]);
  const list = q.rows;
  return {
    total: list.length,
    read: list.filter(x => x.has_read).map(x => ({ name: x.name, code: x.employee_code, dept: x.department_name })),
    unread: list.filter(x => !x.has_read).map(x => ({ name: x.name, code: x.employee_code, dept: x.department_name })),
  };
}

/** LINE ของสมาชิกห้อง (ใช้แจ้งเตือนประกาศ) */
async function memberLineIds(roomId, exceptEmployeeId = null) {
  const q = await db.query(`
    SELECT e.line_user_id FROM employees e JOIN chat_rooms r ON r.id = $1
     WHERE e.is_active AND e.line_user_id IS NOT NULL AND e.id IS DISTINCT FROM $2
       AND ${MEMBER_SQL('e.id')}`, [roomId, exceptEmployeeId]);
  return q.rows.map(x => x.line_user_id);
}

// ─────────────────────────────────────────────────────────────
//  สถานะออนไลน์
// ─────────────────────────────────────────────────────────────
const ONLINE_SEC = 120;                  // เห็นล่าสุดภายใน 2 นาที = ออนไลน์
const _seen = new Map();                 // กันเขียน DB ทุก request (หน้าแชท poll ทุก ~4 วิ)
async function touchPresence(actor) {
  if (actor.type !== 'employee') return;
  const last = _seen.get(actor.id) || 0;
  if (Date.now() - last < 30_000) return;
  _seen.set(actor.id, Date.now());
  await db.query(
    `INSERT INTO chat_presence (employee_id, last_seen_at, went_offline_at) VALUES ($1, NOW(), NULL)
     ON CONFLICT (employee_id) DO UPDATE SET last_seen_at = NOW(), went_offline_at = NULL`,
    [actor.id]);
}
/** ปิดหน้าแชท → ออฟไลน์ทันที (ไม่ต้องรอ 2 นาที) */
async function goOffline(actor) {
  if (actor.type !== 'employee') return;
  _seen.delete(actor.id);
  await db.query('UPDATE chat_presence SET went_offline_at = NOW() WHERE employee_id = $1', [actor.id]);
}

/**
 * รายชื่อพนักงาน + ออนไลน์/ออฟไลน์
 *   roomId ระบุ → เฉพาะสมาชิกห้องนั้น (ต้องมีสิทธิ์เข้าห้อง) / ไม่ระบุ → พนักงานทั้งหมด
 */
async function listMembers(actor, roomId = null) {
  const vals = [ONLINE_SEC];
  let roomJoin = '', roomCond = '';
  if (roomId) {
    const room = await getRoom(actor, roomId);
    vals.push(room.id);
    roomJoin = `JOIN chat_rooms r ON r.id = $2`;
    roomCond = `AND ${MEMBER_SQL('e.id')}`;
  }
  const q = await db.query(`
    SELECT e.id, (e.name || COALESCE(' (' || NULLIF(BTRIM(e.nickname), '') || ')', '')) AS name, e.nickname, e.employee_code AS code, d.name AS department,
           (SELECT string_agg(b.name, ', ' ORDER BY (b.id = e.branch_id) DESC, b.name) FROM branches b
             WHERE b.id = e.branch_id
                OR b.id IN (SELECT branch_id FROM employee_branches WHERE employee_id = e.id)) AS branches,
           p.last_seen_at,
           (p.last_seen_at IS NOT NULL AND p.went_offline_at IS NULL
            AND p.last_seen_at > NOW() - make_interval(secs => $1)) AS online
      FROM employees e
      ${roomJoin}
      LEFT JOIN departments d ON d.id = e.department_id
      LEFT JOIN chat_presence p ON p.employee_id = e.id
     WHERE e.is_active ${roomCond}
     ORDER BY online DESC, e.name`, vals);
  const list = q.rows.map(x => ({ ...x, me: actor.type === 'employee' && x.id === actor.id }));
  const online = list.filter(x => x.online).length;
  return { total: list.length, online, offline: list.length - online, members: list };
}

module.exports = {
  touchPresence, goOffline, listMembers,
  ensureRooms, listRooms, listMessages, postMessage, markRead, deleteMessage,
  getAttachment, readers, memberLineIds, canAnnounce, MAX_FILE_BYTES,
};
