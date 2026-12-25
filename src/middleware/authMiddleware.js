const jwt = require('jsonwebtoken');
const db  = require('../db');
const JWT_SECRET = require('../utils/jwtSecret')();

/**
 * ❗ สิทธิ์ของ Sub-Admin ต้องตรวจที่เซิร์ฟเวอร์ด้วย
 *   เดิมซ่อนแค่เมนูในหน้าเว็บ — Sub-Admin ที่ได้เมนูเดียว (เช่น "ลงเวลา")
 *   ยิง API ตรงไปดูเงินเดือน/ภาษี/สลิปของทุกคนได้
 *
 * กติกา: path ที่ขึ้นต้นด้วยตัวนี้ ต้องมีอย่างน้อย 1 เมนูในรายการ ([] = Master Admin เท่านั้น)
 *   ตั้งใจคุมเฉพาะส่วนที่อ่อนไหว — ส่วนอื่นหลายหน้าใช้ร่วมกัน (รายชื่อพนักงาน แผนก วันหยุด)
 */
const RULES = [
  [/^\/api\/(payroll|payroll-deduction)(\/|$)/, 'ALL',   ['payroll', 'employee-salary']],
  [/^\/api\/tax(\/|$)/,                         'ALL',   ['tax-report', 'payroll']],
  [/^\/api\/salary-adjustment(\/|$)/,           'ALL',   ['salary-adjustment', 'employee-salary']],
  [/^\/api\/custom-roles(\/|$)/,                'ALL',   []],
  [/^\/api\/admin-users(\/|$)/,                 'ALL',   ['admin-users']],
  [/^\/api\/audit-logs(\/|$)/,                  'ALL',   ['audit-log']],
  [/^\/api\/settings(\/|$)/,                    'WRITE', ['settings']],
];
const PAY_MENUS = ['payroll', 'employee-salary', 'salary-adjustment'];

// Sub-Admin: อ่านสถานะ + สิทธิ์ล่าสุดจาก DB (ปิดบัญชี/เปลี่ยนสิทธิ์แล้วมีผลภายใน 30 วินาที)
const TTL = 30 * 1000, cache = new Map();
async function loadSubAdmin(id) {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < TTL) return hit.row;
  const r = await db.query(`
    SELECT sa.id, sa.is_active,
           COALESCE(array_agg(p.menu_key) FILTER (WHERE p.menu_key IS NOT NULL), '{}') AS menus
      FROM sub_admins sa
      LEFT JOIN custom_role_permissions p ON p.role_id = sa.custom_role_id
     WHERE sa.id = $1 GROUP BY sa.id`, [id]);
  const row = r.rows[0] || null;
  cache.set(id, { at: Date.now(), row });
  if (cache.size > 500) cache.clear();
  return row;
}

/**
 * Middleware ตรวจ JWT token สำหรับ Admin API
 */
async function requireAuth(req, res, next) {
  const auth = req.headers['authorization'];
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  let decoded;
  try {
    decoded = jwt.verify(auth.slice(7), JWT_SECRET);
  } catch (e) {
    return res.status(401).json({ error: 'Token invalid or expired' });
  }
  // ต้องเป็น token ล็อกอินแอดมินเท่านั้น (ไม่ใช่ token แบบอื่นที่บังเอิญเซ็นด้วย secret เดียวกัน)
  if (!decoded || !['admin', 'sub_admin'].includes(decoded.role)) {
    return res.status(401).json({ error: 'Token invalid or expired' });
  }

  if (decoded.is_master === false || decoded.role === 'sub_admin') {
    try {
      const sa = await loadSubAdmin(Number(decoded.sub_admin_id));
      if (!sa || sa.is_active === false) return res.status(401).json({ error: 'บัญชีนี้ถูกปิดใช้งาน' });
      decoded.permitted_menus = sa.menus;          // ใช้สิทธิ์ปัจจุบัน ไม่ใช่ที่ฝังใน token ตอนล็อกอิน
    } catch (e) {
      console.error('[auth] ตรวจ sub-admin ไม่ได้:', e.message);
      return res.status(503).json({ error: 'ระบบตรวจสิทธิ์ไม่พร้อม ลองใหม่อีกครั้ง' });
    }
    const path = String(req.originalUrl || '').split('?')[0];
    const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const rule = RULES.find(([rx, m]) => rx.test(path) && (m === 'ALL' || (m === 'WRITE' && isWrite)));
    if (rule && !rule[2].some(k => decoded.permitted_menus.includes(k))) {
      return res.status(403).json({ error: 'ไม่มีสิทธิ์ใช้งานส่วนนี้' });
    }
    decoded.can_see_pay = PAY_MENUS.some(k => decoded.permitted_menus.includes(k));
  } else {
    decoded.can_see_pay = true;                       // Master Admin
  }
  req.admin = decoded;
  next();
}

/** ตัดข้อมูลเงินเดือน/บัญชีธนาคาร/เลขบัตร ออกจากข้อมูลพนักงาน สำหรับคนที่ไม่มีสิทธิ์ดูเงินเดือน */
const PAY_FIELDS = ['salary', 'base_salary', 'bank_name', 'bank_branch', 'bank_account_no', 'bank_account_name', 'citizen_id', 'tax_id'];
function stripPay(req, data) {
  if (req.admin?.can_see_pay) return data;
  const strip = o => { if (o && typeof o === 'object') PAY_FIELDS.forEach(f => { if (f in o) delete o[f]; }); return o; };
  return Array.isArray(data) ? data.map(strip) : strip(data);
}

module.exports = { requireAuth, stripPay, PAY_FIELDS };
