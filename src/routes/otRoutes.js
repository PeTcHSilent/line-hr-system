const express = require('express');
const router  = express.Router();
const otService = require('../services/otService');
const employeeService = require('../services/employeeService');
const flexMessages = require('../utils/flexMessages');
const line = require('@line/bot-sdk');
const { requireAuth } = require('../middleware/authMiddleware');
const audit = require('../services/auditService');
const { resolveLineUser } = require('../services/lineVerifyService');
const pushService = require('../services/pushService');
const client = new line.messagingApi.MessagingApiClient({
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN
});

// helper: push แจ้งหัวหน้า/HR/Admin เมื่อมี OT ใหม่
async function notifyApprovers(ot, employee) {
  try {
    const db = require('../db');
    const targets = [];

    // 1. หัวหน้า (ถ้ามี)
    if (employee.manager_id) {
      const manager = await employeeService.findById(employee.manager_id);
      if (manager && manager.line_user_id) targets.push(manager.line_user_id);
    }

    // 2. Admin LINE ทุกคน (เสมอ — ไม่ขึ้นกับว่ามีหัวหน้าหรือไม่)
    const adminRows = await db.query('SELECT line_user_id FROM admin_line_users');
    adminRows.rows.forEach(r => {
      if (r.line_user_id && !targets.includes(r.line_user_id)) targets.push(r.line_user_id);
    });

    // 3. fallback: ถ้ายังไม่มีใครเลย → หา hr/admin จาก employees
    if (targets.length === 0) {
      const admins = await employeeService.findByRole(['hr', 'admin']);
      admins.forEach(a => { if (a.line_user_id) targets.push(a.line_user_id); });
    }

    // ❗ ดึงเวลาเข้า-ออกงานจริงมาแนบไปด้วย
    //   ผู้อนุมัติจะได้เห็นเลยว่าอยู่ครบตามที่ขอหรือไม่ ไม่ต้องเปิดหน้าเว็บเทียบเอง
    //
    //   ❗ ถ้าขอ OT ล่วงหน้า (ยังไม่ถึงเวลาทำ) ช่องออกงานจะยังว่าง
    //      นั่นถูกต้องแล้ว การ์ดจะขึ้นว่า "ยังไม่ได้เช็คเอาท์ — ยังตรวจไม่ได้"
    //      บอกตรง ๆ ดีกว่าเว้นว่างให้เข้าใจว่าไม่มีข้อมูล
    let att = null;
    try {
      att = await otService.attendanceVsOT({
        employeeId: employee.id, otDate: ot.ot_date,
        startTime:  ot.start_time, endTime: ot.end_time,
      });
    } catch (e) {
      console.error('[ot] attendanceVsOT error:', e.message);   // ไม่ให้แจ้งเตือนล้มทั้งใบ
    }

    const msg = flexMessages.otApprovalRequest(ot, employee, att);
    // ❗ ผ่าน pushService เพื่อให้เห็นสาเหตุใน log ไม่ใช่เงียบหายไป
    return await pushService.pushTo(
      targets, [msg], `OT ใหม่ของ ${employee.name}`);
  } catch (e) {
    console.error('[ot] notifyApprovers error:', e.message);
    return { sent: 0, failed: [] };
  }
}

// GET /api/ot
router.get('/', requireAuth, async (req, res) => {
  try {
    const { year, month, status, department_id, employee_id, branch_id } = req.query;
    const data = await otService.getAllOT({
      year:         year         ? parseInt(year)         : null,
      month:        month        ? parseInt(month)        : null,
      status:       status       || null,
      departmentId: department_id? parseInt(department_id): null,
      employeeId:   employee_id  ? parseInt(employee_id)  : null,
      branchId:     branch_id    ? parseInt(branch_id)    : null,
    });
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/ot/summary
router.get('/summary', requireAuth, async (req, res) => {
  try {
    const { year, month, employee_id, department_id, branch_id } = req.query;
    const data = await otService.getOTSummary({
      year:         year          ? parseInt(year)          : null,
      month:        month         ? parseInt(month)         : null,
      employeeId:   employee_id   ? parseInt(employee_id)   : null,
      departmentId: department_id ? parseInt(department_id) : null,
      branchId:     branch_id     ? parseInt(branch_id)     : null,
    });
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/ot/report?year=&month=&employee_id=  — สรุป OT รายบุคคล (Admin)
router.get('/report', requireAuth, async (req, res) => {
  try {
    const { year, month, employee_id } = req.query;
    const data = await otService.getOTReportPerEmployee({
      year:       year       ? parseInt(year)       : null,
      month:      month      ? parseInt(month)      : null,
      employeeId: employee_id? parseInt(employee_id): null,
    });
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/ot/daily-records?year=&month=&employee_id=  — OT รายวัน พร้อมค่า OT ต่อ record
router.get('/daily-records', requireAuth, async (req, res) => {
  try {
    const { year, month, employee_id } = req.query;
    if (!employee_id) return res.status(400).json({ error: 'ต้องระบุ employee_id' });
    const data = await otService.getOTDailyRecords({
      year:       year  ? parseInt(year)  : null,
      month:      month ? parseInt(month) : null,
      employeeId: parseInt(employee_id),
    });
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/ot/monthly-breakdown?year=&employee_id=  — OT ราย-เดือนสำหรับพนักงาน 1 คน
router.get('/monthly-breakdown', requireAuth, async (req, res) => {
  try {
    const { year, employee_id } = req.query;
    if (!employee_id) return res.status(400).json({ error: 'ต้องระบุ employee_id' });
    const data = await otService.getOTMonthlyBreakdown({
      year:       year ? parseInt(year) : null,
      employeeId: parseInt(employee_id),
    });
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/ot/mine - OT of a specific employee (LIFF Profile)
router.get('/mine', resolveLineUser, async (req, res) => {
  try {
    // ?year=2026&month=11 → ทั้งเดือน (ไม่จำกัดจำนวน) — หน้าประวัติ OT รายเดือน
    // ?year=2026 (ไม่ส่ง month) → 20 รายการล่าสุดของปี (แบบเดิม — หน้าโปรไฟล์ใช้อยู่)
    const { line_user_id, year, month } = req.query;
    if (!line_user_id) return res.status(400).json({ error: 'ต้องระบุ line_user_id' });
    const emp = await employeeService.findByLineId(line_user_id);
    if (!emp) return res.status(404).json({ error: 'ไม่พบพนักงาน' });

    const db = require('../db');
    const y = year ? parseInt(year) : null;
    const m = month ? parseInt(month) : null;
    if (m !== null && (!(m >= 1 && m <= 12) || !y)) return res.status(400).json({ error: 'เดือนไม่ถูกต้อง' });
    const result = await db.query(
      'SELECT o.id, o.ot_date, o.ot_type, o.start_time, o.end_time, o.total_hours, o.status, o.reason, o.created_at' +
      otService.ATT_COLS + ' ' +
      'FROM ot_records o' + otService.ATT_JOIN + ' ' +
      'WHERE o.employee_id = $1 ' +
      'AND ($2::int IS NULL OR EXTRACT(YEAR FROM o.ot_date) = $2) ' +
      'AND ($3::int IS NULL OR EXTRACT(MONTH FROM o.ot_date) = $3) ' +
      (m ? 'ORDER BY o.ot_date DESC, o.start_time DESC' : 'ORDER BY o.ot_date DESC LIMIT 20'),
      [emp.id, y, m]
    );
    const rows = result.rows;
    const approved = rows.filter(r => r.status === 'approved');
    const hrs = list => Math.round(list.reduce((s, r) => s + parseFloat(r.total_hours || 0), 0) * 10) / 10;
    const typeOf = r => r.ot_type || 'weekday';

    // เดือนที่มี OT (ไว้ทำตัวเลือกย้อนหลัง) — 24 เดือนล่าสุด
    const monthsRes = await db.query(
      `SELECT EXTRACT(YEAR FROM ot_date)::int AS y, EXTRACT(MONTH FROM ot_date)::int AS m, COUNT(*)::int AS n
         FROM ot_records WHERE employee_id = $1 AND ot_date >= (CURRENT_DATE - INTERVAL '24 months')
        GROUP BY 1, 2 ORDER BY 1 DESC, 2 DESC`, [emp.id]);

    res.json({
      employee_id: emp.id,
      records: rows,
      months: monthsRes.rows,
      summary: {
        total: rows.length,
        approved: approved.length,
        pending: rows.filter(r => r.status === 'pending').length,
        rejected: rows.filter(r => r.status === 'rejected').length,
        total_approved_hours: hrs(approved),
        // ชั่วโมงที่อนุมัติ แยกตามประเภท (ot_records.ot_type มีแค่ weekday / holiday)
        approved_hours_by_type: {
          weekday: hrs(approved.filter(r => typeOf(r) !== 'holiday')),
          holiday: hrs(approved.filter(r => typeOf(r) === 'holiday')),
        },
        pending_hours: hrs(rows.filter(r => r.status === 'pending')),
      },
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/ot/attendance-check?line_user_id=&date=YYYY-MM-DD&start=HH:MM&end=HH:MM
// หน้าขอ OT (LINE) — โชว์เวลาเข้า-ออกงานจริงของวันนั้น เทียบกับช่วง OT ที่กำลังกรอก
router.get('/attendance-check', resolveLineUser, async (req, res) => {
  try {
    const { line_user_id, date } = req.query;
    if (!line_user_id) return res.status(400).json({ error: 'ต้องระบุ line_user_id' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'วันที่ไม่ถูกต้อง' });
    const t = v => /^\d{2}:\d{2}$/.test(v || '') ? v : null;
    const emp = await employeeService.findByLineId(line_user_id);
    if (!emp) return res.status(404).json({ error: 'ไม่พบพนักงาน' });
    const start = t(req.query.start) || '00:00', end = t(req.query.end) || '00:01';
    const r = await otService.attendanceVsOT({ employeeId: emp.id, otDate: date, startTime: start, endTime: end });
    // ยังไม่กรอกเวลา OT → ส่งแค่เวลาเข้า-ออก ไม่ต้องตัดสินว่าครบหรือไม่
    if (!t(req.query.start) || !t(req.query.end)) { r.short_minutes = 0; if (r.status === 'short' || r.status === 'covered') r.status = 'times_only'; }
    res.json(r);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/ot
router.post('/', resolveLineUser, async (req, res) => {
  try {
    const { line_user_id, employee_id, ot_date, start_time, end_time, reason } = req.body;
    let empId = employee_id;
    if (!empId && line_user_id) {
      const emp = await employeeService.findByLineId(line_user_id);
      if (!emp) return res.status(404).json({ error: 'ไม่พบพนักงาน' });
      empId = emp.id;
    }
    if (!empId) return res.status(400).json({ error: 'ต้องระบุ employee_id หรือ line_user_id' });
    // ot_type ถูก detect อัตโนมัติใน otService.createOT()
    const created = await otService.createOT({ employeeId: empId, otDate: ot_date, startTime: start_time, endTime: end_time, reason });
    const emp = await employeeService.findById(empId);
    // ❗ await ไม่ใช่ยิงทิ้ง — ไม่งั้นผลการแจ้งเตือนหายไปพร้อมกับ promise
    //   (ยังไม่ทำให้บันทึก OT ล้มเหลว เพราะ notifyApprovers จับ error ไว้หมดแล้ว)
    const push = emp ? await notifyApprovers(created, emp) : { sent: 0, failed: [] };
    res.status(201).json({
      success: true, ot: created, message: 'บันทึก OT สำเร็จ',
      notify: { sent: push.sent, failed: push.failed.length },
    });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// PATCH /api/ot/:id/approve
router.patch('/:id/approve', requireAuth, async (req, res) => {
  try {
    const ot = await otService.updateOTStatus(parseInt(req.params.id), 'approved', req.body.approved_by_id);
    if (ot && ot.employee_line_id) {
      client.pushMessage({ to: ot.employee_line_id, messages: [flexMessages.otStatusUpdate(ot, 'approved')] }).catch(() => {});
    }
    audit.log({
      actorName:   req.admin.display_name || req.admin.username,
      actorRole:   req.admin.role,
      action:      'approve_ot',
      targetType:  'ot',
      targetId:    ot?.id,
      description: `อนุมัติ OT: ${ot?.employee_name || ''} — ${ot?.total_hours || ''} ชม. (${ot?.ot_date || ''})`,
      meta:        { employee_name: ot?.employee_name, ot_date: ot?.ot_date, total_hours: ot?.total_hours },
    });
    res.json({ success: true, ot, message: 'อนุมัติ OT สำเร็จ' });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// PATCH /api/ot/:id/reject
router.patch('/:id/reject', requireAuth, async (req, res) => {
  try {
    const ot = await otService.updateOTStatus(parseInt(req.params.id), 'rejected', req.body.approved_by_id);
    if (ot && ot.employee_line_id) {
      client.pushMessage({ to: ot.employee_line_id, messages: [flexMessages.otStatusUpdate(ot, 'rejected')] }).catch(() => {});
    }
    audit.log({
      actorName:   req.admin.display_name || req.admin.username,
      actorRole:   req.admin.role,
      action:      'reject_ot',
      targetType:  'ot',
      targetId:    ot?.id,
      description: `ไม่อนุมัติ OT: ${ot?.employee_name || ''} — ${ot?.total_hours || ''} ชม. (${ot?.ot_date || ''})`,
      meta:        { employee_name: ot?.employee_name, ot_date: ot?.ot_date, total_hours: ot?.total_hours },
    });
    res.json({ success: true, ot, message: 'ปฏิเสธ OT สำเร็จ' });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// ── ส่งข้อความหาพนักงานเมื่อ HR แก้/ลบรายการของเขา (เลือกได้จากหน้าแอดมิน) ──
async function notifyEmployee(employeeId, text) {
  try {
    const db = require('../db');
    const e = (await db.query('SELECT line_user_id FROM employees WHERE id=$1', [employeeId])).rows[0];
    if (e?.line_user_id) await pushService.pushTo([e.line_user_id], [{ type: 'text', text }], 'HR แก้ไข OT');
  } catch (err) { console.error('[ot] notifyEmployee:', err.message); }
}
const fmtD = d => { const s = String(d || '').slice(0, 10); const [y, m, dd] = s.split('-'); return y ? `${+dd}/${+m}/${+y + 543}` : '—'; };
const fmtT = t => String(t || '').slice(0, 5) || '—';

// PATCH /api/ot/:id  — Admin แก้ไขรายละเอียด OT record
//   body เพิ่ม: edit_note (เหตุผลที่แก้ — บันทึกใน audit)
//               status  ('approved' | 'rejected' | 'pending') — เปลี่ยนสถานะได้ทุกสถานะ เช่น ปฏิเสธไปแล้ว → อนุมัติ
//               approve (true = เหมือน status:'approved' — คงไว้ให้หน้าเก่า)
//               notify  (true = ส่ง LINE แจ้งพนักงาน)
router.patch('/:id', requireAuth, async (req, res) => {
  try {
    const db = require('../db');
    const id = parseInt(req.params.id);
    const { ot_date, start_time, end_time, total_hours, ot_type, reason, edit_note, approve, notify } = req.body;
    const wantStatus = req.body.status || (approve ? 'approved' : null);
    if (wantStatus && !['approved', 'rejected', 'pending'].includes(wantStatus)) return res.status(400).json({ error: 'สถานะไม่ถูกต้อง' });
    if (ot_date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(ot_date || '')) return res.status(400).json({ error: 'วันที่ไม่ถูกต้อง' });
    for (const t of [start_time, end_time]) if (t !== undefined && !/^\d{2}:\d{2}/.test(t || '')) return res.status(400).json({ error: 'รูปแบบเวลาต้องเป็น HH:MM' });

    const before = (await db.query(
      `SELECT o.*, e.name AS employee_name FROM ot_records o JOIN employees e ON e.id = o.employee_id WHERE o.id=$1`, [id])).rows[0];
    if (!before) return res.status(404).json({ error: 'ไม่พบรายการ OT' });

    const updated = await otService.updateOTRecord(id, {
      otDate:     ot_date,
      startTime:  start_time,
      endTime:    end_time,
      totalHours: total_hours != null && total_hours !== '' ? parseFloat(total_hours) : undefined,
      otType:     ot_type,
      reason,
    });

    let approvedNow = false, statusChanged = null;
    if (wantStatus && wantStatus !== before.status) {
      if (!String(edit_note || '').trim()) return res.status(400).json({ error: 'เปลี่ยนสถานะต้องระบุเหตุผล' });
      await otService.overrideOTStatus(id, wantStatus, req.body.approved_by_id);
      statusChanged = wantStatus;
      approvedNow = wantStatus === 'approved';
    }
    const ST = { approved: 'อนุมัติ', rejected: 'ไม่อนุมัติ', pending: 'รอพิจารณา' };

    const actor = req.admin.display_name || req.admin.username;
    const desc = `แก้ไข OT: ${before.employee_name} — ` +
      `${fmtD(before.ot_date)} ${fmtT(before.start_time)}–${fmtT(before.end_time)} (${before.total_hours} ชม.) → ` +
      `${fmtD(updated.ot_date)} ${fmtT(updated.start_time)}–${fmtT(updated.end_time)} (${updated.total_hours} ชม.)` +
      (statusChanged ? ` · สถานะ ${ST[before.status] || before.status} → ${ST[statusChanged]}` : '') +
      (edit_note ? ` · เหตุผล: ${String(edit_note).slice(0, 200)}` : '');
    audit.log({
      actorName: actor, actorRole: req.admin.role, action: 'edit_ot', targetType: 'ot', targetId: id,
      description: desc,
      meta: { employee_id: before.employee_id, employee_name: before.employee_name, edit_note: edit_note || null, approved_now: approvedNow, status_from: before.status, status_to: statusChanged,
              before: { ot_date: before.ot_date, start_time: before.start_time, end_time: before.end_time, total_hours: before.total_hours, ot_type: before.ot_type, reason: before.reason, status: before.status },
              after:  { ot_date: updated.ot_date, start_time: updated.start_time, end_time: updated.end_time, total_hours: updated.total_hours, ot_type: updated.ot_type, reason: updated.reason } },
    });
    if (notify) notifyEmployee(before.employee_id,
      `📝 HR แก้ไขคำขอ OT ของคุณ\n` +
      `เดิม: ${fmtD(before.ot_date)} ${fmtT(before.start_time)}–${fmtT(before.end_time)} (${before.total_hours} ชม.)\n` +
      `ใหม่: ${fmtD(updated.ot_date)} ${fmtT(updated.start_time)}–${fmtT(updated.end_time)} (${updated.total_hours} ชม.)` +
      (statusChanged === 'approved' ? '\n✅ อนุมัติแล้ว' : statusChanged === 'rejected' ? '\n❌ ไม่อนุมัติ' : statusChanged === 'pending' ? '\n⏳ กลับไปรอพิจารณา' : '') +
      (edit_note ? `\nหมายเหตุ: ${String(edit_note).slice(0, 200)}` : ''));

    res.json({ success: true, ot: { ...updated, status: statusChanged || before.status }, approved: approvedNow, status_changed: statusChanged,
               message: statusChanged ? `แก้ไข OT และเปลี่ยนเป็น "${ST[statusChanged]}" แล้ว` : 'แก้ไข OT สำเร็จ' });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// DELETE /api/ot/:id/admin — HR ลบรายการ OT ที่ส่งมาผิด (ทุกสถานะ) พร้อมเหตุผล
router.delete('/:id/admin', requireAuth, async (req, res) => {
  try {
    const db = require('../db');
    const id = parseInt(req.params.id);
    const note = String(req.body?.note || req.query.note || '').trim();
    if (!note) return res.status(400).json({ error: 'กรุณาระบุเหตุผลที่ลบ' });
    const r = (await db.query(
      `DELETE FROM ot_records o USING employees e WHERE o.id=$1 AND e.id=o.employee_id
       RETURNING o.*, e.name AS employee_name`, [id])).rows[0];
    if (!r) return res.status(404).json({ error: 'ไม่พบรายการ OT' });
    audit.log({
      actorName: req.admin.display_name || req.admin.username, actorRole: req.admin.role,
      action: 'delete_ot', targetType: 'ot', targetId: id,
      description: `ลบ OT: ${r.employee_name} — ${fmtD(r.ot_date)} ${fmtT(r.start_time)}–${fmtT(r.end_time)} (${r.total_hours} ชม., ${r.status}) · เหตุผล: ${note.slice(0, 200)}`,
      meta: { deleted: r, note },
    });
    if (req.body?.notify || req.query.notify === '1') notifyEmployee(r.employee_id,
      `🗑️ HR ลบคำขอ OT ของคุณ: ${fmtD(r.ot_date)} ${fmtT(r.start_time)}–${fmtT(r.end_time)}\nเหตุผล: ${note.slice(0, 200)}`);
    res.json({ success: true, message: 'ลบรายการ OT แล้ว' });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// DELETE /api/ot/:id
router.delete('/:id', resolveLineUser, async (req, res) => {
  try {
    // ❗ เดิมเชื่อ employee_id จาก query ตรงๆ — ใส่เลขไหนก็ลบ OT ของคนนั้นได้
    //    ตอนนี้หาจาก LINE user ที่ผ่าน resolveLineUser มาแล้วเท่านั้น
    const lineUserId = req.lineUserId || req.query.line_user_id || req.body?.line_user_id;
    if (!lineUserId) return res.status(400).json({ error: 'ต้องระบุ line_user_id' });

    const emp = await employeeService.findByLineId(lineUserId);
    if (!emp) return res.status(404).json({ error: 'ไม่พบพนักงาน' });

    const result = await otService.deleteOT(parseInt(req.params.id), emp.id);
    res.json(result);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

module.exports = router;
