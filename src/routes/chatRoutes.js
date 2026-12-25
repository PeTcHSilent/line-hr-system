'use strict';
/**
 * chatRoutes.js — /api/chat  แชทภายในสำนักงาน
 *
 * เข้าได้ 3 ทาง (ข้อมูลชุดเดียวกัน):
 *   1. LINE (LIFF)        → header X-Line-Id-Token  → หาพนักงานจาก line_user_id
 *   2. เว็บ Sales/ธุรการ  → POST /api/chat/sso {token}  (ระบบ Sales เซ็นด้วย HR_SYNC_SECRET)
 *                           → ได้ chat token อายุ 12 ชม. ส่งมาเป็น Authorization: Bearer
 *   3. หน้า Admin HR      → Authorization: Bearer <adminToken เดิม>  (เห็นทุกห้อง / โพสต์ประกาศได้)
 *
 * ❗ chat token เซ็นด้วย secret แยก (JWT_SECRET + ':chat') ตั้งใจ
 *    ถ้าใช้ secret เดียวกับ admin token → requireAuth ของ API ฝั่ง Admin จะยอมรับ chat token ของพนักงาน
 *    = พนักงานธรรมดาเรียก API แอดมินได้
 */
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../db');
const chat = require('../services/chatService');
const { verifyIdToken } = require('../services/lineVerifyService');

const router = express.Router();
// ไฟล์แนบส่งมาแบบ base64 ใน JSON (10MB → ~13.4MB) — router นี้ต้อง mount ก่อน express.json() ตัวกลาง
router.use(express.json({ limit: '15mb' }));

const ADMIN_SECRET = require('../utils/jwtSecret')();   // ไม่มีค่า fallback ที่เดาได้
// ช่วงแรกเปิดใช้ผ่านเว็บอย่างเดียว (ระบบ Sales / Admin HR)
//   เปิดทาง LINE (LIFF + แจ้งเตือนประกาศทาง LINE) ภายหลังได้ด้วย env CHAT_LINE_ENABLED=1
const LINE_ENABLED = /^(1|true|yes)$/i.test(process.env.CHAT_LINE_ENABLED || '');
const CHAT_SECRET  = ADMIN_SECRET + ':chat';

async function loadEmployee(where, val) {
  const r = await db.query(
    `SELECT e.id, (e.name || COALESCE(' (' || NULLIF(BTRIM(e.nickname), '') || ')', '')) AS name, e.nickname, e.employee_code, e.role, e.department_id, d.name AS department_name
       FROM employees e LEFT JOIN departments d ON d.id = e.department_id
      WHERE ${where} AND e.is_active = TRUE LIMIT 1`, [val]);
  return r.rows[0] || null;
}
const toActor = e => ({ type: 'employee', id: e.id, name: e.name, code: e.employee_code,
                        role: e.role, department_id: e.department_id, department_name: e.department_name });

async function chatAuth(req, res, next) {
  try {
    const auth = req.get('authorization') || '';
    if (auth.startsWith('Bearer ')) {
      const tok = auth.slice(7);
      // chat token ของพนักงาน (มาจาก SSO)
      try {
        const d = jwt.verify(tok, CHAT_SECRET);
        if (d.typ === 'chat' && d.emp_id) {
          const e = await loadEmployee('e.id = $1', d.emp_id);
          if (!e) return res.status(401).json({ error: 'บัญชีพนักงานถูกปิดแล้ว' });
          req.actor = toActor(e);
          return next();
        }
      } catch (_) { /* ไม่ใช่ chat token → ลองเป็น admin token */ }
      try {
        const d = jwt.verify(tok, ADMIN_SECRET);
        req.actor = { type: 'admin', id: d.id || 0, name: d.display_name || d.username || 'ผู้ดูแลระบบ' };
        return next();
      } catch (_) {
        return res.status(401).json({ error: 'หมดเวลาเข้าสู่ระบบ — เปิดแชทใหม่อีกครั้ง' });
      }
    }
    const idTok = req.get('X-Line-Id-Token');
    if (idTok && LINE_ENABLED) {
      const { userId } = await verifyIdToken(idTok);
      const e = await loadEmployee('e.line_user_id = $1', userId);
      if (!e) return res.status(403).json({ error: 'LINE นี้ยังไม่ได้ผูกกับรหัสพนักงาน — ลงทะเบียนก่อนใช้งาน' });
      req.actor = toActor(e);
      return next();
    }
    return res.status(401).json({ error: LINE_ENABLED
      ? 'กรุณาเปิดแชทจากเมนู LINE หรือจากระบบ Sales'
      : 'กรุณาเปิดแชทจากปุ่ม "💬 แชทภายใน" ในระบบ Sales' });
  } catch (e) {
    return res.status(e.status || 401).json({ error: e.message });
  }
}

const wrap = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) { if (!e.status) console.error('[chat]', e); res.status(e.status || 500).json({ error: e.message }); }
};

// ── SSO จากระบบ Sales ─────────────────────────────────────────
//   token = base64url(JSON {code, exp}) + '.' + HMAC-SHA256(payload, HR_SYNC_SECRET)
router.post('/sso', wrap(async (req, res) => {
  const secret = process.env.HR_SYNC_SECRET;
  if (!secret) return res.status(500).json({ error: 'ยังไม่ได้ตั้ง HR_SYNC_SECRET ที่ระบบ HR' });
  const [payload, sig] = String(req.body?.token || '').split('.');
  if (!payload || !sig) return res.status(400).json({ error: 'ลิงก์ไม่ถูกต้อง' });
  const expect = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
    return res.status(401).json({ error: 'ลิงก์ไม่ถูกต้อง' });
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { return res.status(400).json({ error: 'ลิงก์ไม่ถูกต้อง' }); }
  if (!data.exp || Date.now() > data.exp) return res.status(401).json({ error: 'ลิงก์หมดอายุ — เปิดแชทจากระบบ Sales ใหม่' });
  const e = await loadEmployee('UPPER(e.employee_code) = UPPER($1)', String(data.code || ''));
  if (!e) return res.status(403).json({ error: `ไม่พบพนักงานรหัส ${data.code} ที่ยังทำงานอยู่ในระบบ HR` });
  const token = jwt.sign({ typ: 'chat', emp_id: e.id }, CHAT_SECRET, { expiresIn: '12h' });
  res.json({ success: true, token, name: e.name });
}));

router.use(chatAuth);

// ทุก request จากหน้าแชท = ยังเปิดอยู่ → อัปเดตสถานะออนไลน์ (ยกเว้นคำขอ "ออกจากแชท")
router.use((req, res, next) => {
  if (req.path !== '/bye') chat.touchPresence(req.actor).catch(e => console.error('[chat] presence', e.message));
  next();
});

// รายชื่อพนักงาน + ออนไลน์/ออฟไลน์  ?room_id= เฉพาะสมาชิกห้อง (ไม่ใส่ = ทั้งบริษัท)
router.get('/members', wrap(async (req, res) => {
  const roomId = req.query.room_id ? parseInt(req.query.room_id) : null;
  res.json({ success: true, ...(await chat.listMembers(req.actor, roomId)) });
}));

// ปิดหน้าแชท → ออฟไลน์ทันที
router.post('/bye', wrap(async (req, res) => {
  await chat.goOffline(req.actor);
  res.json({ success: true });
}));

router.get('/me', wrap(async (req, res) => {
  const rooms = await chat.listRooms(req.actor);
  res.json({
    success: true,
    me: { type: req.actor.type, id: req.actor.id, name: req.actor.name,
          can_announce: chat.canAnnounce(req.actor) },
    line_enabled: LINE_ENABLED,
    rooms,
    unread_total: rooms.reduce((s, r) => s + (r.unread || 0), 0),
    max_file_mb: chat.MAX_FILE_BYTES / 1024 / 1024,
  });
}));

router.get('/rooms/:id/messages', wrap(async (req, res) => {
  const { after, before, limit } = req.query;
  const r = await chat.listMessages(req.actor, parseInt(req.params.id), {
    after: after ? parseInt(after) : null, before: before ? parseInt(before) : null, limit });
  res.json({ success: true, ...r });
}));

router.post('/rooms/:id/messages', wrap(async (req, res) => {
  const roomId = parseInt(req.params.id);
  const { body, file, notify_line, mentions, mention_all } = req.body || {};
  const r = await chat.postMessage(req.actor, roomId, { body, file, mentions, mention_all });

  // แจ้งเตือนทาง LINE — เฉพาะห้องประกาศ และเมื่อผู้โพสต์ติ๊กเลือก (ประหยัดโควตาข้อความ LINE OA)
  let notified = null;
  if (LINE_ENABLED && notify_line && r.room.kind === 'announce') {
    try {
      const ids = await chat.memberLineIds(roomId, req.actor.type === 'employee' ? req.actor.id : null);
      const preview = (r.message.body || (r.message.file_name ? `📎 ${r.message.file_name}` : '')).slice(0, 300);
      const base = process.env.BASE_URL || process.env.APP_URL || '';
      const link = process.env.LIFF_ID_CHAT ? `https://liff.line.me/${process.env.LIFF_ID_CHAT}`
                 : base ? `${base.replace(/\/$/, '')}/chat` : '';
      const text = `📢 ประกาศจาก ${req.actor.name}\n\n${preview}` + (link ? `\n\nเปิดอ่าน: ${link}` : '');
      const push = require('../services/pushService');
      const out = await push.pushTo(ids, [{ type: 'text', text }], 'ประกาศแชทภายใน');
      notified = { sent: out.sent, failed: out.failed.length };
    } catch (e) { console.error('[chat] notify', e.message); }
  }
  res.status(201).json({ success: true, message: r.message, notified });
}));

router.post('/rooms/:id/read', wrap(async (req, res) => {
  await chat.markRead(req.actor, parseInt(req.params.id), parseInt(req.body?.last_id) || 0);
  res.json({ success: true });
}));

router.delete('/messages/:id', wrap(async (req, res) => {
  res.json(await chat.deleteMessage(req.actor, parseInt(req.params.id)));
}));

router.get('/messages/:id/readers', wrap(async (req, res) => {
  res.json({ success: true, ...(await chat.readers(req.actor, parseInt(req.params.id))) });
}));

router.get('/files/:id', wrap(async (req, res) => {
  const a = await chat.getAttachment(req.actor, parseInt(req.params.id));
  // ❗ ไฟล์ SVG/HTML ที่มีสคริปต์ ห้ามเปิดบนโดเมนเรา (ขโมย token แอดมินได้) — ดู utils/safeFile.js
  const inline = require('../utils/safeFile').isInlineSafe(a.mime);
  require('../utils/safeFile').setSafeFileHeaders(res, a.mime, { filename: a.filename });
  res.setHeader('Content-Length', a.size_bytes);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition',
    `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.filename)}`);
  res.end(a.data);
}));

module.exports = router;
