const db = require('../db');

// ── เวลาเข้า-ออกงานจริงของวันที่ขอ OT (ใช้สูตรเดียวกับ attendanceVsOT ด้านล่าง) ──
//   ต้องต่อท้าย query ที่มี ot_records alias "o"
//   ot_short_minutes = OT สิ้นสุดหลังเวลาออกงานจริงกี่นาที (0 = อยู่ครบ, NULL = ยังไม่เช็คเอาท์)
const ATT_COLS =
  ', to_char((att.check_in  AT TIME ZONE \'UTC\') AT TIME ZONE \'Asia/Bangkok\', \'HH24:MI\') AS att_check_in' +
  ', to_char((att.check_out AT TIME ZONE \'UTC\') AT TIME ZONE \'Asia/Bangkok\', \'HH24:MI\') AS att_check_out' +
  ', CASE WHEN att.check_out IS NULL THEN NULL ELSE GREATEST(0, CEIL(EXTRACT(EPOCH FROM (' +
  '     (o.ot_date + o.end_time + CASE WHEN o.end_time <= o.start_time THEN INTERVAL \'1 day\' ELSE INTERVAL \'0\' END)' +
  '     - ((att.check_out AT TIME ZONE \'UTC\') AT TIME ZONE \'Asia/Bangkok\'))) / 60))::int END AS ot_short_minutes';
const ATT_JOIN = ' LEFT JOIN attendance att ON att.employee_id = o.employee_id AND att.work_date = o.ot_date';

async function getAllOT({ year, month, departmentId, status, employeeId, branchId } = {}) {
  const conditions = ['1=1'];
  const values = [];
  let idx = 1;
  if (year)         { conditions.push('EXTRACT(YEAR  FROM o.ot_date) = $' + idx++); values.push(year); }
  if (month)        { conditions.push('EXTRACT(MONTH FROM o.ot_date) = $' + idx++); values.push(month); }
  if (status)       { conditions.push('o.status = $' + idx++); values.push(status); }
  if (employeeId)   { conditions.push('o.employee_id = $' + idx++); values.push(employeeId); }
  if (departmentId) { conditions.push('e.department_id = $' + idx++); values.push(departmentId); }
  if (branchId)     { conditions.push('e.branch_id = $' + idx++); values.push(branchId); }
  const result = await db.query(
    'SELECT o.*,' +
    '  e.name    AS employee_name,' +
    '  e.employee_code,' +
    '  d.name    AS department_name,' +
    '  a.name    AS approved_by_name, e.nickname AS employee_nickname' + ATT_COLS +
    ' FROM ot_records o' +
    ' JOIN employees e ON e.id = o.employee_id' + ATT_JOIN +
    ' LEFT JOIN departments d ON d.id = e.department_id' +
    ' LEFT JOIN employees a ON a.id = o.approved_by' +
    ' WHERE ' + conditions.join(' AND ') +
    ' ORDER BY o.ot_date DESC, o.created_at DESC' +
    ' LIMIT 500',
    values
  );
  return result.rows;
}

/**
 * ชั่วโมง OT จากเวลาเริ่ม-สิ้นสุด (HH:MM)
 * ❗ สิ้นสุดน้อยกว่า/เท่ากับเริ่ม = ข้ามเที่ยงคืน (เช่น 22:00–01:00 = 3 ชม.)
 *   เดิมคิดเป็นติดลบแล้ว error — ทั้งที่หน้า LINE คำนวณแบบข้ามคืนให้พนักงานเห็นอยู่แล้ว
 */
function otHours(start, end) {
  const m = v => { const [h, mi] = String(v || '').slice(0, 5).split(':').map(Number); return h * 60 + mi; };
  let mins = m(end) - m(start);
  if (!Number.isFinite(mins)) return NaN;
  if (mins <= 0) mins += 24 * 60;
  return parseFloat((mins / 60).toFixed(2));
}

async function createOT({ employeeId, otDate, startTime, endTime, reason }) {
  if (!otDate || !startTime || !endTime || !reason)
    throw new Error('กรุณากรอกข้อมูลให้ครบ (วันที่, เวลา, เหตุผล)');
  const totalHours = otHours(startTime, endTime);
  if (!(totalHours > 0)) throw new Error('เวลาสิ้นสุดต้องหลังจากเวลาเริ่มต้น');
  const settingsService = require('./settingsService');
  const otType = await settingsService.getOTType(otDate);
  const result = await db.query(
    'INSERT INTO ot_records (employee_id, ot_date, start_time, end_time, total_hours, reason, ot_type)' +
    ' VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
    [employeeId, otDate, startTime, endTime, totalHours, reason, otType]
  );
  return result.rows[0];
}

async function updateOTStatus(id, status, approvedBy) {
  const allowed = ['approved', 'rejected'];
  if (!allowed.includes(status)) throw new Error('สถานะไม่ถูกต้อง');
  const current = await db.query('SELECT status FROM ot_records WHERE id=$1', [id]);
  if (!current.rows[0]) throw new Error('ไม่พบรายการ OT');
  if (current.rows[0].status !== 'pending') {
    const statusTh = current.rows[0].status === 'approved' ? 'อนุมัติแล้ว' : 'ปฏิเสธแล้ว';
    throw new Error('รายการ OT นี้ถูก' + statusTh + 'ไปแล้ว ไม่สามารถเปลี่ยนสถานะซ้ำได้');
  }
  const result = await db.query(
    'UPDATE ot_records' +
    " SET status=$1, approved_by=$2, approved_at=NOW(), updated_at=NOW()" +
    " WHERE id=$3 AND status='pending'" +
    ' RETURNING *,' +
    '   (SELECT name FROM employees WHERE id=employee_id)         AS employee_name,' +
    '   (SELECT line_user_id FROM employees WHERE id=employee_id) AS employee_line_id',
    [status, approvedBy || null, id]
  );
  if (!result.rows[0]) throw new Error('ไม่สามารถอัปเดตสถานะได้ (อาจถูกเปลี่ยนไปแล้ว)');
  return result.rows[0];
}

/**
 * HR เปลี่ยนสถานะ OT ได้ทุกสถานะ (เช่น ปฏิเสธไปแล้ว → อนุมัติ, อนุมัติแล้ว → ปฏิเสธ, กลับไปรอพิจารณา)
 * ❗ แยกจาก updateOTStatus ตั้งใจ — ตัวนั้นใช้กับปุ่มอนุมัติปกติ/การ์ดใน LINE ซึ่งต้องกันกดซ้ำ
 *   ตัวนี้เรียกได้จากหน้าแก้ไข OT ของแอดมินเท่านั้น และต้องมีเหตุผล (บันทึก audit ที่ route)
 */
async function overrideOTStatus(id, status, approvedBy) {
  if (!['approved', 'rejected', 'pending'].includes(status)) throw new Error('สถานะไม่ถูกต้อง');
  const r = await db.query(
    `UPDATE ot_records
        SET status=$1::varchar,
            approved_by = CASE WHEN $1::text = 'pending' THEN NULL ELSE $2::int END,
            approved_at = CASE WHEN $1::text = 'pending' THEN NULL ELSE NOW() END,
            updated_at  = NOW()
      WHERE id=$3
      RETURNING *, (SELECT name FROM employees WHERE id=employee_id) AS employee_name,
                   (SELECT line_user_id FROM employees WHERE id=employee_id) AS employee_line_id`,
    [status, approvedBy || null, id]);
  if (!r.rows[0]) throw new Error('ไม่พบรายการ OT');
  return r.rows[0];
}

async function deleteOT(id, employeeId) {
  const check = await db.query('SELECT status FROM ot_records WHERE id=$1 AND employee_id=$2', [id, employeeId]);
  if (!check.rows[0]) throw new Error('ไม่พบรายการ OT');
  if (check.rows[0].status !== 'pending') throw new Error('ลบได้เฉพาะรายการที่ยังไม่ได้อนุมัติ');
  await db.query('DELETE FROM ot_records WHERE id=$1', [id]);
  return { success: true };
}

// ตัวเลขสรุปบนหน้า OT — ใช้ตัวกรองชุดเดียวกับตาราง (พนักงาน/แผนก/สาขา) ตัวเลขจะได้ตรงกับรายการที่เห็น
async function getOTSummary({ year, month, employeeId, departmentId, branchId } = {}) {
  const cy = year  || new Date().getFullYear();
  const cm = month || new Date().getMonth() + 1;
  const cond = ['EXTRACT(YEAR FROM o.ot_date)=$1', 'EXTRACT(MONTH FROM o.ot_date)=$2'];
  const values = [cy, cm];
  if (employeeId)   { values.push(employeeId);   cond.push('o.employee_id = $'   + values.length); }
  if (departmentId) { values.push(departmentId); cond.push('e.department_id = $' + values.length); }
  if (branchId)     { values.push(branchId);     cond.push('e.branch_id = $'     + values.length); }
  const result = await db.query(
    'SELECT' +
    "  COUNT(*) FILTER (WHERE o.status='pending')  AS pending," +
    "  COUNT(*) FILTER (WHERE o.status='approved') AS approved," +
    "  COUNT(*) FILTER (WHERE o.status='rejected') AS rejected," +
    "  COALESCE(SUM(o.total_hours) FILTER (WHERE o.status='approved'), 0) AS total_hours" +
    ' FROM ot_records o JOIN employees e ON e.id = o.employee_id' +
    ' WHERE ' + cond.join(' AND '),
    values
  );
  return result.rows[0];
}

async function getOTReportPerEmployee({ year, month, employeeId } = {}) {
  const settingsService = require('./settingsService');
  const otRates = await settingsService.getOTRates();
  const conditions = ["o.status = 'approved'", 'e.is_active = TRUE'];
  const values = [otRates.holiday, otRates.weekend, otRates.weekday];
  let idx = 4;
  if (year)       { conditions.push('EXTRACT(YEAR  FROM o.ot_date) = $' + idx++); values.push(year); }
  if (month)      { conditions.push('EXTRACT(MONTH FROM o.ot_date) = $' + idx++); values.push(month); }
  if (employeeId) { conditions.push('o.employee_id = $' + idx++); values.push(employeeId); }
  const result = await db.query(
    `SELECT
       e.id              AS employee_id,
       e.name            AS employee_name,
       e.employee_code,
       d.name            AS department_name,
       b.name            AS branch_name,
       COUNT(o.id)::int  AS ot_count,
       ROUND(COALESCE(SUM(o.total_hours), 0)::numeric, 2) AS total_hours,
       ROUND(COALESCE(SUM(
         (e.salary / 30.0 / 8.0) *
         CASE COALESCE(o.ot_type,'weekday')
           WHEN 'holiday' THEN $1::numeric
           WHEN 'weekend' THEN $2::numeric
           ELSE $3::numeric
         END * o.total_hours
       ), 0)::numeric, 2) AS ot_pay
     FROM ot_records o
     JOIN employees e ON e.id = o.employee_id
     LEFT JOIN departments d ON d.id = e.department_id
     LEFT JOIN branches b ON b.id = e.branch_id
     WHERE ${conditions.join(' AND ')}
     GROUP BY e.id, e.name, e.employee_code, d.name, b.name
     ORDER BY d.name, e.name`,
    values
  );
  return result.rows;
}

async function getOTMonthlyBreakdown({ year, employeeId } = {}) {
  if (!employeeId) throw new Error('ต้องระบุ employeeId');
  const cy = year || new Date().getFullYear();
  const settingsService = require('./settingsService');
  const otRates = await settingsService.getOTRates();
  const result = await db.query(
    `SELECT
       EXTRACT(MONTH FROM o.ot_date)::int AS month,
       COUNT(o.id)::int                   AS ot_count,
       ROUND(COALESCE(SUM(o.total_hours), 0)::numeric, 2) AS total_hours,
       ROUND(COALESCE(SUM(
         (e.salary / 30.0 / 8.0) *
         CASE COALESCE(o.ot_type,'weekday')
           WHEN 'holiday' THEN $3::numeric
           WHEN 'weekend' THEN $4::numeric
           ELSE $5::numeric
         END * o.total_hours
       ), 0)::numeric, 2) AS ot_pay
     FROM ot_records o
     JOIN employees e ON e.id = o.employee_id
     WHERE o.status = 'approved'
       AND o.employee_id = $1
       AND EXTRACT(YEAR FROM o.ot_date) = $2
     GROUP BY EXTRACT(MONTH FROM o.ot_date)
     ORDER BY month`,
    [employeeId, cy, otRates.holiday, otRates.weekend, otRates.weekday]
  );
  return result.rows;
}

async function getOTDailyRecords({ year, month, employeeId } = {}) {
  if (!employeeId) throw new Error('ต้องระบุ employeeId');
  const settingsService = require('./settingsService');
  const otRates = await settingsService.getOTRates();
  const conditions = ["o.status = 'approved'", 'o.employee_id = $1'];
  const values = [employeeId, otRates.holiday, otRates.weekend, otRates.weekday];
  let idx = 5;
  if (year)  { conditions.push('EXTRACT(YEAR  FROM o.ot_date) = $' + idx++); values.push(year); }
  if (month) { conditions.push('EXTRACT(MONTH FROM o.ot_date) = $' + idx++); values.push(month); }
  const result = await db.query(
    `SELECT
       o.id, o.ot_date, o.ot_type, o.start_time, o.end_time, o.total_hours, o.reason,
       ROUND((
         (e.salary / 30.0 / 8.0) *
         CASE COALESCE(o.ot_type,'weekday')
           WHEN 'holiday' THEN $2::numeric
           WHEN 'weekend' THEN $3::numeric
           ELSE $4::numeric
         END * o.total_hours
       )::numeric, 2) AS ot_pay_day
     FROM ot_records o
     JOIN employees e ON e.id = o.employee_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY o.ot_date ASC, o.start_time ASC`,
    values
  );
  return result.rows;
}

async function updateOTRecord(id, { otDate, startTime, endTime, totalHours, otType, reason }) {
  const existing = await db.query('SELECT * FROM ot_records WHERE id = $1', [id]);
  if (!existing.rows[0]) throw new Error('ไม่พบ OT record');
  let computedHours = totalHours != null ? parseFloat(totalHours) : null;
  if (computedHours == null && (startTime || endTime)) {
    // แก้แค่ฝั่งเดียว → คำนวณกับเวลาเดิมอีกฝั่ง
    const st = startTime || String(existing.rows[0].start_time).slice(0, 5);
    const en = endTime   || String(existing.rows[0].end_time).slice(0, 5);
    computedHours = otHours(st, en);
    if (!(computedHours > 0)) throw new Error('เวลาสิ้นสุดต้องหลังเวลาเริ่มต้น');
  }
  if (computedHours != null && (computedHours <= 0 || computedHours > 24)) throw new Error('ชั่วโมง OT ต้องมากกว่า 0 และไม่เกิน 24');
  const r         = existing.rows[0];
  const newDate   = otDate     !== undefined ? otDate     : r.ot_date;
  const newStart  = startTime  !== undefined ? startTime  : r.start_time;
  const newEnd    = endTime    !== undefined ? endTime    : r.end_time;
  const newHours  = computedHours != null   ? computedHours : parseFloat(r.total_hours);
  const newReason = reason     !== undefined ? reason     : r.reason;
  let newType = otType !== undefined ? otType : r.ot_type;
  if (otDate && !otType) {
    try {
      const settingsService = require('./settingsService');
      newType = await settingsService.getOTType(otDate);
    } catch (_) { /* fallback */ }
  }
  const result = await db.query(
    `UPDATE ot_records
     SET ot_date=$1, start_time=$2, end_time=$3, total_hours=$4, ot_type=$5, reason=$6, updated_at=NOW()
     WHERE id=$7 RETURNING *`,
    [newDate, newStart, newEnd, newHours, newType, newReason, id]
  );
  return result.rows[0];
}

/**
 * เทียบเวลาเข้า-ออกงานจริง กับช่วงเวลาที่ขอ OT มา
 *
 * ที่มา: ผู้อนุมัติเห็นแค่ "ขอ OT 18:00–21:00" แต่ไม่รู้ว่าอยู่จริงถึงกี่โมง
 *   ต้องไปเปิดหน้าเว็บเทียบเอง ซึ่งไม่มีใครทำ สุดท้ายกดอนุมัติไปตามคำขอ
 *
 * ❗❗ check_in / check_out เป็น TIMESTAMP (ไม่มีเขตเวลา) ไม่ใช่ TIMESTAMPTZ
 *   ดู database/schema.sql — และเขียนด้วย NOW() บนเซิร์ฟเวอร์ที่ TZ เป็น UTC
 *   แปลว่าค่าที่เก็บคือ "เวลาหน้าปัด UTC" เช่นเข้างานจริง 08:57 เก็บเป็น 01:57
 *
 *   การแปลงจึงต้องทำสองขั้น: บอกก่อนว่าเป็น UTC แล้วค่อยแปลงเป็นไทย
 *     (ts AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok'
 *
 *   ❗ เขียนแค่ ts AT TIME ZONE 'Asia/Bangkok' ขั้นเดียว = ผิดทาง
 *     Postgres จะตีความว่า "ค่านี้เป็นเวลาไทยอยู่แล้ว" แล้วแปลงกลับเป็น UTC
 *     ได้ผลลบ 7 แทนที่จะบวก 7 — คลาดไป 14 ชั่วโมง
 *     เคสจริง: เข้างาน 08:57 แสดงเป็น 18:57 / ออกงาน 22:03 แสดงเป็น 08:03
 *     แล้วสรุปว่า "ออกก่อนเวลา 837 นาที" ทั้งที่อยู่ครบ
 *
 *   ❗ ถ้าวันหนึ่งตั้ง TZ ของเซิร์ฟเวอร์เป็น Asia/Bangkok ค่าที่เก็บใหม่
 *     จะเปลี่ยนความหมายทันที และโค้ดนี้จะผิดโดยไม่มีอะไรฟ้อง
 *     ทางแก้ถาวรคือเปลี่ยนคอลัมน์เป็น TIMESTAMPTZ ซึ่งต้องย้ายข้อมูลเก่าด้วย
 *
 * ❗ รองรับ OT ข้ามคืน
 *   ถ้าเวลาสิ้นสุด <= เวลาเริ่ม แปลว่าข้ามเที่ยงคืน (เช่น 22:00–02:00)
 *   ต้องบวกวันให้ก่อนเทียบ ไม่งั้นจะสรุปว่า "ออกก่อนเวลา" ทั้งที่อยู่ครบ
 *
 * @returns {{status:'covered'|'short'|'no_checkout'|'no_record',
 *            check_in:string|null, check_out:string|null,
 *            short_minutes:number, ot_end_label:string}}
 */
async function attendanceVsOT({ employeeId, otDate, startTime, endTime }) {
  const r = await db.query(`
    WITH p AS (
      SELECT $2::date AS d, $3::time AS st, $4::time AS et
    ), x AS (
      SELECT p.*,
             -- เวลาสิ้นสุด OT ตามเวลาไทย (บวกวันถ้าข้ามคืน)
             (p.d + p.et + CASE WHEN p.et <= p.st THEN INTERVAL '1 day'
                                ELSE INTERVAL '0' END) AS ot_end,
             -- แปลงค่าที่เก็บ (เวลาหน้าปัด UTC) ให้เป็นเวลาไทย
             (a.check_in  AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok' AS cin_th,
             (a.check_out AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok' AS cout_th,
             a.check_in, a.check_out
        FROM p
        LEFT JOIN attendance a
               ON a.employee_id = $1 AND a.work_date = p.d
    )
    SELECT to_char(cin_th,  'HH24:MI')        AS check_in,
           to_char(cout_th, 'HH24:MI')        AS check_out,
           to_char(ot_end,  'HH24:MI')        AS ot_end_label,
           (check_in  IS NOT NULL)            AS has_record,
           (check_out IS NOT NULL)            AS has_out,
           -- วันที่ขอ OT ยังมาไม่ถึง = ยังทำไม่ได้ คนละเรื่องกับ "ไม่มีบันทึก"
           (d > ((NOW() AT TIME ZONE 'Asia/Bangkok')::date)) AS is_future,
           CASE WHEN check_out IS NULL THEN NULL
                ELSE GREATEST(0, CEIL(EXTRACT(EPOCH FROM (ot_end - cout_th)) / 60))::int
           END AS short_minutes
      FROM x`,
    [employeeId, otDate, startTime, endTime]);

  const row = r.rows[0] || {};
  const status = row.is_future    ? 'future'
               : !row.has_record  ? 'no_record'
               : !row.has_out     ? 'no_checkout'
               : row.short_minutes > 0 ? 'short' : 'covered';

  return {
    status,
    check_in:      row.check_in  || null,
    check_out:     row.check_out || null,
    short_minutes: row.short_minutes || 0,
    ot_end_label:  row.ot_end_label || endTime,
  };
}

module.exports = {
  getAllOT, createOT, updateOTStatus, deleteOT, getOTSummary,
  getOTReportPerEmployee, getOTMonthlyBreakdown, getOTDailyRecords, updateOTRecord,
  attendanceVsOT, ATT_COLS, ATT_JOIN, otHours, overrideOTStatus,
};
