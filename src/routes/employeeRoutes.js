const express = require('express');
const router = express.Router();
const employeeService = require('../services/employeeService');
const audit  = require('../services/auditService');
const { requireAuth, stripPay, PAY_FIELDS } = require('../middleware/authMiddleware');
const { resolveLineUser } = require('../services/lineVerifyService');

// GET /api/employee/me?line_user_id=xxx — LIFF ใช้ดึงข้อมูลตัวเอง
router.get('/me', resolveLineUser, async (req, res) => {
  const lineUserId = req.query.line_user_id;
  if (!lineUserId) return res.status(400).json({ error: 'ต้องระบุ line_user_id' });

  const emp = await employeeService.findByLineId(lineUserId);
  if (!emp) return res.status(404).json({ error: 'ไม่พบข้อมูลพนักงาน' });

  res.json({
    id: emp.id,
    name: emp.name,
    nickname: emp.nickname || null,
    sex: emp.sex,
    employee_code: emp.employee_code,
    department_name: emp.department_name,
    role: emp.role,
  });
});

// GET /api/employee/leave-types?line_user_id=xxx — ดึงประเภทลาที่พนักงานมีสิทธิ์
router.get('/leave-types', requireAuth, async (req, res) => {
  const lineUserId = req.query.line_user_id;
  if (!lineUserId) return res.status(400).json({ error: 'ต้องระบุ line_user_id' });

  const emp = await employeeService.findByLineId(lineUserId);
  if (!emp) return res.status(404).json({ error: 'ไม่พบข้อมูลพนักงาน' });

  const db = require('../db');
  const { rows } = await db.query(
    `SELECT id, name, max_days, gender_restriction
     FROM leave_types
     WHERE gender_restriction IS NULL OR gender_restriction = $1
     ORDER BY id`,
    [emp.sex || null]
  );
  res.json(rows);
});

// GET /api/employee?include_inactive=true — ดึงพนักงานทั้งหมด (admin)
router.get('/', requireAuth, async (req, res) => {
  try {
    const includeInactive = req.query.include_inactive === 'true';
    const employees = await employeeService.getAllEmployees({ includeInactive });
    // Sub-Admin ที่ไม่มีสิทธิ์เมนูเงินเดือน → ไม่ส่งเงินเดือน/บัญชีธนาคาร/เลขบัตร ไปให้
    res.json(stripPay(req, employees));
  } catch (err) {
    console.error('[GET /api/employee/]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/employee — เพิ่มพนักงานใหม่
router.post('/', requireAuth, async (req, res) => {
  try {
    const { employee_code, name, nickname, sex, phone_no, email, department_id, role, manager_id, branch_id, branch_ids, hire_date } = req.body;

    if (!employee_code || !name) return res.status(400).json({ error: 'employee_code และ name จำเป็น' });
    if (sex && !['M', 'W'].includes(sex)) return res.status(400).json({ error: 'sex ต้องเป็น M หรือ W' });
    if (!employee_code.match(/^TK\d+$/i)) return res.status(400).json({ error: 'รูปแบบรหัสพนักงานต้องเป็น TK001' });

    const emp = await employeeService.createEmployee({
      employeeCode: employee_code.toUpperCase(),
      name,
      nickname,
      sex,
      phoneNo: phone_no,
      email,
      departmentId: department_id,
      role,
      managerId: manager_id,
      branchId: branch_id || null,
      // สังกัดได้หลายสาขา — ตัวแรก = สาขาหลัก
      branchIds: Array.isArray(branch_ids) ? branch_ids : undefined,
      hireDate: hire_date || null,
    });
    audit.log({
      actorName:   req.admin.display_name || req.admin.username,
      actorRole:   req.admin.role,
      action:      'create_employee',
      targetType:  'employee',
      targetId:    emp.id,
      description: 'เพิ่มพนักงานใหม่: ' + emp.name + ' (' + emp.employee_code + ')',
      meta:        { employee_code: emp.employee_code, name: emp.name, role: emp.role },
    });
    res.status(201).json(emp);
  } catch (err) {
    console.error('Employee POST error:', err);
    res.status(400).json({ error: err.message });
  }
});

// GET /api/employee/leave-balance?line_user_id=xxx — วันลาคงเหลือ (LIFF)
router.get('/leave-balance', resolveLineUser, async (req, res) => {
  const lineUserId = req.query.line_user_id;
  if (!lineUserId) return res.status(400).json({ error: 'ต้องระบุ line_user_id' });

  const emp = await employeeService.findByLineId(lineUserId);
  if (!emp) return res.status(404).json({ error: 'ไม่พบข้อมูลพนักงาน' });

  const balance = await employeeService.getLeaveBalance(emp.id, emp.sex);
  res.json(balance);
});

// GET /api/employee/:id/balance — วันลาคงเหลือรายคน (Admin)
router.get('/:id/balance', requireAuth, async (req, res) => {
  try {
    const emp = await employeeService.getById(parseInt(req.params.id));
    if (!emp) return res.status(404).json({ error: 'ไม่พบพนักงาน' });
    // ❗ รับปี/เดือนจากตัวกรองหน้าจอ — เดิมใช้ปีปัจจุบันตายตัว
    //   เลือกปีย้อนหลังแล้วการ์ดยังโชว์ยอดปีปัจจุบัน โดยไม่มีอะไรบอก
    const balance = await employeeService.getLeaveBalance(emp.id, emp.sex, {
      year:  req.query.year,
      month: req.query.month,
    });
    res.json({ employee_name: emp.name, employee_code: emp.employee_code, balance });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/employee/search?keyword=xxx&department_id=1&role=employee&branch_id=1&include_inactive=true
router.get('/search', requireAuth, async (req, res) => {
  try {
    const { keyword, department_id, role, branch_id, include_inactive } = req.query;
    const employees = await employeeService.searchEmployees({
      keyword,
      departmentId: department_id ? parseInt(department_id) : undefined,
      role,
      branchId: branch_id ? parseInt(branch_id) : undefined,
      includeInactive: include_inactive === 'true',
    });
    res.json(employees);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/employee/:id/unlink-line — Admin ยกเลิกการผูก LINE
router.patch('/:id/unlink-line', requireAuth, async (req, res) => {
  try {
    const result = await employeeService.unlinkLineAccount(req.params.id);
    if (!result) return res.status(404).json({ error: 'ไม่พบพนักงาน' });
    audit.log({
      actorName:   req.admin.display_name || req.admin.username,
      actorRole:   req.admin.role,
      action:      'unlink_line',
      targetType:  'employee',
      targetId:    result.id,
      description: 'ยกเลิกการผูก LINE: ' + result.name,
      meta:        { employee_name: result.name },
    });
    res.json({ success: true, message: 'ยกเลิกการผูก LINE ของ ' + result.name + ' เรียบร้อยแล้ว', employee: result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// PATCH /api/employee/:id/set-line — Admin ตั้ง LINE User ID โดยตรง
router.patch('/:id/set-line', requireAuth, async (req, res) => {
  try {
    const { line_user_id } = req.body;
    const result = await employeeService.adminSetLineId(req.params.id, line_user_id);
    audit.log({
      actorName:   req.admin.display_name || req.admin.username,
      actorRole:   req.admin.role,
      action:      'set_line_id',
      targetType:  'employee',
      targetId:    result.id,
      description: 'ตั้ง LINE User ID: ' + result.name,
      meta:        { employee_name: result.name, line_user_id },
    });
    res.json({ success: true, employee: result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── GET /api/employee/notify-targets ── สำหรับ Sales Bot sync ──
// คืนรายชื่อพนักงานแผนก Sales + Admin + Account (ใช้ X-Sync-Key ป้องกัน)
//   Account = พนักงานธุรการ → ระบบ Sales ให้สิทธิ์ 'clerk' (ใช้ได้เฉพาะเครื่องมือเอกสาร)
// ⚠️ ต้องอยู่ก่อน /:id ไม่งั้น Express จะจับ notify-targets เป็น id
router.get('/notify-targets', async (req, res) => {
  try {
    // ❗ เดิมถ้าไม่ได้ตั้ง HR_SYNC_SECRET ใครก็ดึงรายชื่อพนักงาน + LINE User ID ได้
    const secret = process.env.HR_SYNC_SECRET;
    if (!secret) return res.status(503).json({ error: 'ยังไม่ได้ตั้ง HR_SYNC_SECRET' });
    const got = Buffer.from(String(req.headers['x-sync-key'] || '')), want = Buffer.from(secret);
    if (got.length !== want.length || !require('crypto').timingSafeEqual(got, want)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const db = require('../db');
    const r = await db.query(`
      -- ❗ หนึ่งรหัสพนักงาน = หนึ่งแถว
      --   พนักงานที่ออกแล้วจะ "คืนรหัส" ให้คนใหม่ใช้ต่อได้ (migration v34)
      --   ตาราง employees จึงมีรหัสเดียวกันได้หลายแถว (คนเก่าที่ออก + คนปัจจุบัน)
      --   ฝั่ง Sales จับคู่ด้วยรหัส ถ้าส่งไปทุกแถว แถวที่มาทีหลังจะทับแถวก่อน
      --   → ได้ชื่อ/สถานะของคนที่ออกไปแล้วมาทับคนที่ทำงานอยู่
      --   เลือกคนที่ยัง active ก่อน ถ้าไม่มีเลยค่อยเอาคนล่าสุดที่ออก
      SELECT DISTINCT ON (UPPER(e.employee_code))
             e.employee_code, e.name, e.line_user_id, e.is_active,
             d.name AS department_name
      FROM   employees e
      LEFT JOIN departments d ON e.department_id = d.id
      -- แผนกที่ใช้ระบบ Sales ได้: Management Team (ผู้บริหาร), Operation (ธุรการ), Sales
      --   Admin / Account = ชื่อแผนกเดิม เก็บไว้เผื่อยังมีพนักงานค้างอยู่ในแผนกเก่า
      WHERE  d.name IN ('Management Team', 'Operation', 'Sales', 'Admin', 'Account')
      ORDER  BY UPPER(e.employee_code), e.is_active DESC, e.id DESC
    `);
    res.json({ employees: r.rows, total: r.rows.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/employee/:id — ดึงพนักงานรายเดียว
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const emp = await employeeService.getById(req.params.id);
    if (!emp) return res.status(404).json({ error: 'ไม่พบพนักงาน' });
    res.json(stripPay(req, emp));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
//  ลาออก / รับกลับ
//
//  ❗ แยกออกจาก PUT /:id ตั้งใจ
//    การ "ให้ออก" ไม่ใช่การแก้ฟิลด์หนึ่งฟิลด์ แต่เป็นชุดของการยกเลิก
//    (ปลด LINE + ยกเลิกคำขอค้าง + คืนรหัสพนักงาน) ที่ต้องเกิดพร้อมกัน
//    ถ้าปล่อยให้ทำผ่าน is_active ของ PUT จะได้สถานะครึ่ง ๆ กลาง ๆ
//    คือออกแล้วแต่ยังเช็คอินได้ และใบลายังค้างในคิวหัวหน้า
// ══════════════════════════════════════════════════════════════
const offboard = require('../services/offboardService');
const db = require('../db');   // ❗ ไฟล์นี้เดิม require ซ้อนในแต่ละ handler — ตัวนี้ใช้ร่วม

// GET /api/employee/:id/offboard-preview — ดูว่าจะยกเลิกอะไรบ้าง (ยังไม่ทำ)
router.get('/:id/offboard-preview', requireAuth, async (req, res) => {
  try {
    res.json(await offboard.preview(parseInt(req.params.id)));
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// POST /api/employee/:id/resign — ให้ออก + ยกเลิกงานค้าง
router.post('/:id/resign', requireAuth, async (req, res) => {
  try {
    const actor = req.admin.display_name || req.admin.username;
    const r = await offboard.resign(parseInt(req.params.id), {
      resign_date: req.body?.resign_date || null,
      reason:      req.body?.reason || null,
      actor,
    });
    audit.log({
      actorName: actor, actorRole: req.admin.role,
      action: 'resign_employee', targetType: 'employee', targetId: r.employee.id,
      description: `ให้ออก: ${r.employee.name} (${r.employee.employee_code}) — ` +
        `ยกเลิกใบลา ${r.cancelled.leave} · OT ${r.cancelled.ot} · เบิกเงิน ${r.cancelled.expense}`,
      meta: { employee_code: r.employee.employee_code, cancelled: r.cancelled },
    });
    res.json({
      success: true,
      cancelled: r.cancelled,
      message: `${r.employee.name} ออกแล้ว — รหัส ${r.employee.employee_code} ใช้กับคนใหม่ได้แล้ว`,
    });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// POST /api/employee/:id/rehire — รับกลับเข้าทำงาน
router.post('/:id/rehire', requireAuth, async (req, res) => {
  try {
    const actor = req.admin.display_name || req.admin.username;
    const r = await offboard.rehire(parseInt(req.params.id), actor);
    audit.log({
      actorName: actor, actorRole: req.admin.role,
      action: 'rehire_employee', targetType: 'employee', targetId: r.employee.id,
      description: `รับกลับเข้าทำงาน: ${r.employee.name} (${r.employee.employee_code})`,
      meta: { employee_code: r.employee.employee_code },
    });
    res.json({ success: true, message: `รับ ${r.employee.name} กลับแล้ว — ${r.note}` });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// PUT /api/employee/:id — แก้ไขข้อมูลพนักงาน
router.put('/:id', requireAuth, async (req, res) => {
  try {
    // ไม่มีสิทธิ์เงินเดือน → ห้ามแก้เงินเดือน/บัญชีธนาคาร/เลขบัตร (ตัดทิ้งก่อนถึงโค้ดด้านล่าง)
    if (!req.admin?.can_see_pay) PAY_FIELDS.forEach(f => { delete req.body[f]; });
    const {
      name, nickname, sex, phone_no, email, department_id, role, manager_id, salary, base_salary, deduct_absent, withhold_tax,
      bank_name, bank_branch, bank_account_no, bank_account_name,
      probation_start_date, probation_end_date, probation_status, branch_id, branch_ids, hire_date, is_active,
      notify_attendance,
    } = req.body;
    if (sex && !['M', 'W'].includes(sex)) {
      return res.status(400).json({ error: 'sex ต้องเป็น M หรือ W' });
    }
    const VALID_PROB = ['on_probation', 'passed', 'failed', 'extended'];
    if (probation_status && !VALID_PROB.includes(probation_status)) {
      return res.status(400).json({ error: 'probation_status ไม่ถูกต้อง' });
    }

    // ❗ เปลี่ยนสถานะเป็น "ออก" ผ่านหน้าแก้ไข ต้องวิ่งผ่านขั้นตอนลาออกเต็มรูปแบบ
    //   ไม่งั้นจะได้คนที่ "ออกแล้ว" แต่ LINE ยังผูกอยู่และใบลายังค้างในคิว
    //   ซึ่งเป็นสถานะที่ไม่มีใครตั้งใจให้เกิด แต่เกิดได้ง่ายมากถ้าไม่ดักตรงนี้
    const cur = await db.query('SELECT is_active FROM employees WHERE id=$1', [req.params.id]);
    if (!cur.rows[0]) return res.status(404).json({ error: 'ไม่พบพนักงานคนนี้' });

    if (is_active === false && cur.rows[0].is_active === true) {
      const actor = req.admin.display_name || req.admin.username;
      const r = await offboard.resign(parseInt(req.params.id), { actor });
      audit.log({
        actorName: actor, actorRole: req.admin.role,
        action: 'resign_employee', targetType: 'employee', targetId: r.employee.id,
        description: `ให้ออก (ผ่านหน้าแก้ไข): ${r.employee.name} (${r.employee.employee_code})`,
        meta: { employee_code: r.employee.employee_code, cancelled: r.cancelled },
      });
      return res.json({
        success: true, cancelled: r.cancelled,
        message: `${r.employee.name} ออกแล้ว — รหัส ${r.employee.employee_code} ใช้กับคนใหม่ได้แล้ว`,
      });
    }
    if (is_active === true && cur.rows[0].is_active === false) {
      const actor = req.admin.display_name || req.admin.username;
      const r = await offboard.rehire(parseInt(req.params.id), actor);
      return res.json({ success: true, message: `รับ ${r.employee.name} กลับแล้ว — ${r.note}` });
    }
    const emp = await employeeService.updateEmployee(req.params.id, {
      name, nickname, sex, phone_no, email, department_id, role, manager_id,
      salary: salary !== undefined ? (parseFloat(salary) || 0) : undefined,
      base_salary: base_salary !== undefined ? (parseFloat(base_salary) || 0) : undefined,
      deduct_absent: deduct_absent !== undefined ? Boolean(deduct_absent) : undefined,
      withhold_tax: withhold_tax !== undefined ? Boolean(withhold_tax) : undefined,
      bank_name, bank_branch, bank_account_no, bank_account_name,
      probation_start_date: probation_start_date || undefined,
      probation_end_date: probation_end_date || undefined,
      probation_status: probation_status || undefined,
      branch_id: branch_id !== undefined ? (branch_id || null) : undefined,
      branch_ids: Array.isArray(branch_ids) ? branch_ids : undefined,
      hire_date: hire_date !== undefined ? (hire_date || null) : undefined,
      is_active: is_active !== undefined ? Boolean(is_active) : undefined,
      notify_attendance: notify_attendance !== undefined ? Boolean(notify_attendance) : undefined,
    });
    audit.log({
      actorName:   req.admin.display_name || req.admin.username,
      actorRole:   req.admin.role,
      action:      'update_employee',
      targetType:  'employee',
      targetId:    emp.id,
      description: 'แก้ไขข้อมูลพนักงาน: ' + emp.name + ' (' + emp.employee_code + ')',
      meta:        { employee_name: emp.name, employee_code: emp.employee_code },
    });
    res.json(emp);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// DELETE /api/employee/:id — ปิดใช้งานพนักงาน (soft delete)
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const result = await employeeService.deactivateEmployee(req.params.id);
    audit.log({
      actorName:   req.admin.display_name || req.admin.username,
      actorRole:   req.admin.role,
      action:      'deactivate_employee',
      targetType:  'employee',
      targetId:    (result && result.id) || parseInt(req.params.id),
      description: 'ปิดใช้งานพนักงาน: ' + (result && result.name || req.params.id),
      meta:        { employee_name: result && result.name, employee_code: result && result.employee_code },
    });
    res.json({ success: true, deactivated: result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
