const express = require('express');
const router  = express.Router();
const jwt     = require('jsonwebtoken');
const bcrypt  = require('bcryptjs');
const db      = require('../db');
const audit   = require('../services/auditService');

const JWT_SECRET  = require('../utils/jwtSecret')();   // ไม่มีค่า fallback ที่เดาได้ (ดู utils/jwtSecret.js)
const ADMIN_USER  = process.env.ADMIN_USER  || 'admin';
const ADMIN_PASS  = process.env.ADMIN_PASS  || 'admin1234';

// ── กันเดารหัสผ่าน ────────────────────────────────────────────
//   ผิด 5 ครั้งใน 15 นาที (ต่อ IP+ชื่อผู้ใช้) หรือ 20 ครั้ง (ต่อ IP) → พัก 15 นาที
//   ❗ เดิมไม่มีเลย — ยิงเดารหัส Master Admin ได้ไม่จำกัด
const WINDOW_MS = 15 * 60 * 1000, fails = new Map();
const keyOf = (req, u) => [`${req.ip}|${String(u || '').toLowerCase()}`, `${req.ip}|*`];
function tooMany(req, u) {
  const now = Date.now();
  return keyOf(req, u).some((k, i) => {
    const f = fails.get(k);
    if (!f || now - f.first > WINDOW_MS) return false;
    return f.n >= (i === 0 ? 5 : 20);
  });
}
function recordFail(req, u) {
  const now = Date.now();
  for (const k of keyOf(req, u)) {
    const f = fails.get(k);
    fails.set(k, !f || now - f.first > WINDOW_MS ? { n: 1, first: now } : { n: f.n + 1, first: f.first });
  }
  if (fails.size > 5000) fails.clear();
}

// ❗ เปลี่ยนรหัส Master / ผูก-ยกเลิก LINE แอดมิน = Master Admin เท่านั้น
//   เดิม token อะไรก็ได้ (รวม Sub-Admin) — Sub-Admin ผูก LINE ตัวเองเป็นแอดมิน
//   แล้วได้รับการ์ดอนุมัติ OT/ลา และกดอนุมัติได้เอง
function masterOnly(auth, res) {
  let d;
  try { d = jwt.verify(String(auth).slice(7), JWT_SECRET); }
  catch { res.status(401).json({ error: 'Token ไม่ถูกต้อง' }); return false; }
  if (d.role !== 'admin' || d.is_master === false) { res.status(403).json({ error: 'เฉพาะ Master Admin เท่านั้น' }); return false; }
  return true;
}

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password)
      return res.status(400).json({ error: 'กรุณากรอก username และ password' });
    if (tooMany(req, username))
      return res.status(429).json({ error: 'ใส่รหัสผิดหลายครั้ง — กรุณารอ 15 นาทีแล้วลองใหม่' });
    const _json = res.json.bind(res);
    res.json = (body) => { if (res.statusCode === 401) recordFail(req, username); return _json(body); };

    // ── ตรวจ Master Admin ─────────────────────────────────────
    if (username === ADMIN_USER) {
      let currentPass = ADMIN_PASS;
      try {
        const stored = await db.query("SELECT value FROM company_settings WHERE key = 'admin_password'");
        if (stored.rows[0]?.value) currentPass = stored.rows[0].value;
      } catch {}

      // ❗ รหัสเริ่มต้นจากโค้ด (admin1234) ห้ามใช้เข้าระบบจริง — ใครก็รู้
      if (currentPass === 'admin1234') {
        console.error('[auth] ❌ ปฏิเสธการเข้าระบบด้วยรหัสผ่านเริ่มต้น — ตั้ง ADMIN_PASS ใน Railway');
        return res.status(403).json({ error: 'ยังใช้รหัสผ่านเริ่มต้นอยู่ — ตั้งค่า ADMIN_PASS ใน Railway ก่อนเข้าใช้งาน' });
      }
      const isValid = currentPass.startsWith('$2')
        ? await bcrypt.compare(password, currentPass)
        : password === currentPass;

      if (!isValid)
        return res.status(401).json({ error: 'username หรือ password ไม่ถูกต้อง' });

      const token = jwt.sign(
        { username, role: 'admin', is_master: true },
        JWT_SECRET,
        { expiresIn: '8h' }
      );
      audit.log({
        actorName:  username,
        actorRole:  'admin',
        action:     'login',
        targetType: 'auth',
        targetId:   null,
        description: 'Admin เข้าสู่ระบบ: ' + username,
        meta:        { username, role: 'admin', ip: req.ip },
      });
      return res.json({ success: true, token, expiresIn: 28800, is_master: true });
    }

    // ── ตรวจ Sub-Admin ────────────────────────────────────────
    const customRoleSvc = require('../services/customRoleService');
    const subAdmin = await customRoleSvc.findSubAdminByCredentials(username, password);
    if (!subAdmin)
      return res.status(401).json({ error: 'username หรือ password ไม่ถูกต้อง' });

    const token = jwt.sign(
      {
        username:        subAdmin.username,
        role:            'sub_admin',
        is_master:       false,
        sub_admin_id:    subAdmin.id,
        display_name:    subAdmin.display_name || subAdmin.username,
        role_name:       subAdmin.role_name    || null,
        role_color:      subAdmin.role_color   || '#6c757d',
        permitted_menus: subAdmin.permitted_menus || [],
      },
      JWT_SECRET,
      { expiresIn: '8h' }
    );
    audit.log({
      actorName:  subAdmin.display_name || subAdmin.username,
      actorRole:  'sub_admin',
      action:     'login',
      targetType: 'auth',
      targetId:   subAdmin.id,
      description: 'Sub-Admin เข้าสู่ระบบ: ' + (subAdmin.display_name || subAdmin.username),
      meta:        { username: subAdmin.username, role_name: subAdmin.role_name, ip: req.ip },
    });
    return res.json({
      success: true, token, expiresIn: 28800,
      is_master: false,
      permitted_menus: subAdmin.permitted_menus || [],
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/verify — ตรวจ token ยังใช้ได้ไหม
router.post('/verify', (req, res) => {
  const auth = req.headers['authorization'];
  if (!auth || !auth.startsWith('Bearer '))
    return res.status(401).json({ valid: false });
  try {
    const decoded = jwt.verify(auth.slice(7), JWT_SECRET);
    res.json({ valid: true, user: decoded });
  } catch {
    res.status(401).json({ valid: false });
  }
});

// POST /api/auth/change-password — เปลี่ยนรหัสผ่าน admin
router.post('/change-password', async (req, res) => {
  try {
    // ตรวจ JWT
    const auth = req.headers['authorization'];
    if (!auth || !auth.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
    if (!masterOnly(auth, res)) return;

    const { old_password, new_password } = req.body;
    if (!old_password || !new_password) return res.status(400).json({ error: 'กรุณากรอกข้อมูลให้ครบ' });
    if (new_password.length < 6) return res.status(400).json({ error: 'รหัสผ่านใหม่ต้องมีอย่างน้อย 6 ตัวอักษร' });

    // ดึง password ปัจจุบัน (จาก DB settings หรือ env)
    const stored = await db.query("SELECT value FROM company_settings WHERE key = 'admin_password'");
    const currentHash = stored.rows[0]?.value || ADMIN_PASS;

    // ตรวจรหัสผ่านเดิม
    const isValid = currentHash.startsWith('$2')
      ? await bcrypt.compare(old_password, currentHash)
      : old_password === currentHash;
    if (!isValid) return res.status(401).json({ error: 'รหัสผ่านเดิมไม่ถูกต้อง' });

    // Hash รหัสผ่านใหม่ + บันทึกใน company_settings
    const newHash = await bcrypt.hash(new_password, 10);
    await db.query(
      `INSERT INTO company_settings (key, value, updated_at) VALUES ('admin_password', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
      [newHash]
    );
    res.json({ success: true, message: 'เปลี่ยนรหัสผ่านสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// POST /api/auth/line-link-code — สร้าง one-time code ผูก LINE (รองรับหลาย admin)
router.post('/line-link-code', async (req, res) => {
  try {
    const auth = req.headers['authorization'];
    if (!auth?.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
    if (!masterOnly(auth, res)) return;

    // สร้าง 6-digit code + expiry 10 นาที
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiry = Date.now() + 10 * 60 * 1000;
    await db.query(
      `INSERT INTO company_settings (key, value, updated_at) VALUES ('admin_link_code', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
      [JSON.stringify({ code, expiry })]
    );
    res.json({ success: true, code, expires_in: 600 });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// helper: สร้าง admin_line_users table + ย้ายข้อมูลเก่า ถ้ายังไม่มี
async function ensureAdminLineTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS admin_line_users (
      id            SERIAL PRIMARY KEY,
      line_user_id  VARCHAR(100) NOT NULL UNIQUE,
      display_name  VARCHAR(200) NOT NULL DEFAULT 'Admin',
      linked_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    )
  `);
  // ย้ายข้อมูลเก่าจาก company_settings (ถ้ายังอยู่)
  const old = await db.query("SELECT value FROM company_settings WHERE key = 'admin_line_user_id'");
  if (old.rows[0]?.value) {
    const oldName = await db.query("SELECT value FROM company_settings WHERE key = 'admin_line_display_name'");
    await db.query(
      `INSERT INTO admin_line_users (line_user_id, display_name, linked_at)
       VALUES ($1, $2, NOW()) ON CONFLICT (line_user_id) DO NOTHING`,
      [old.rows[0].value, oldName.rows[0]?.value || 'Admin']
    );
    await db.query("DELETE FROM company_settings WHERE key IN ('admin_line_user_id','admin_line_display_name')");
    console.log('[auth] migrated legacy admin_line_user_id →  admin_line_users');
  }
}

// GET /api/auth/line-status — ดึงรายการ admin LINE ทั้งหมดที่ผูกไว้
router.get('/line-status', async (req, res) => {
  try {
    const auth = req.headers['authorization'];
    if (!auth?.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
    if (!masterOnly(auth, res)) return;

    await ensureAdminLineTable();
    const r = await db.query(
      'SELECT id, line_user_id, display_name, linked_at FROM admin_line_users ORDER BY linked_at ASC'
    );
    res.json({ admins: r.rows, count: r.rows.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/auth/line-unlink — ยกเลิกการผูก LINE รายบุคคล
router.delete('/line-unlink', async (req, res) => {
  try {
    const auth = req.headers['authorization'];
    if (!auth?.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
    if (!masterOnly(auth, res)) return;

    const lineUserId = req.body?.line_user_id || req.query?.line_user_id;
    if (!lineUserId) return res.status(400).json({ error: 'กรุณาระบุ line_user_id ที่ต้องการยกเลิก' });

    await ensureAdminLineTable();
    const r = await db.query('DELETE FROM admin_line_users WHERE line_user_id = $1 RETURNING *', [lineUserId]);
    if (r.rowCount === 0) return res.status(404).json({ error: 'ไม่พบข้อมูล LINE นี้' });

    await db.query("DELETE FROM company_settings WHERE key = 'admin_link_code'");
    res.json({ success: true, unlinked: r.rows[0].display_name });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
