const db = require('../db');
const dayjs = require('dayjs');
const branchService = require('./branchService');

// ---- Office GPS Config (fallback จาก .env เมื่อพนักงานไม่ได้ผูกสาขา) ----
const OFFICE_LAT    = parseFloat(process.env.OFFICE_LAT    || '13.7563');
const OFFICE_LNG    = parseFloat(process.env.OFFICE_LNG    || '100.5018');
const OFFICE_RADIUS = parseFloat(process.env.OFFICE_RADIUS_METERS || '300');

// ระยะเวลาขั้นต่ำระหว่างเช็คอินกับเช็คเอาท์ (วินาที)
// ปรับได้ด้วย env CHECKOUT_MIN_GAP_SEC โดยไม่ต้องแก้โค้ด
const MIN_CHECKOUT_GAP_SEC = Math.max(
  0,
  parseInt(process.env.CHECKOUT_MIN_GAP_SEC || '30', 10) || 0
);

// ดึง GPS ของ "ทุกสาขา" ที่พนักงานสังกัด (สาขาหลักขึ้นก่อน) หรือ fallback เป็น ENV
//   คนที่สังกัด 2 ที่ ต้องเช็คอิน/เอาท์ได้ทั้ง 2 ที่ → ระบบเลือกสาขาที่ใกล้พิกัดที่สุดให้เอง
async function getOfficeList(employeeId) {
  try {
    const list = (await branchService.getBranchesByEmployeeId(employeeId))
      .filter(b => b.lat != null && b.lng != null)
      .map(b => ({ id: b.id, lat: Number(b.lat), lng: Number(b.lng),
                   radius: Number(b.radius_meters) || OFFICE_RADIUS, branchName: b.name }));
    if (list.length) return list;
  } catch (e) { /* fallback */ }
  return [{ id: null, lat: OFFICE_LAT, lng: OFFICE_LNG, radius: OFFICE_RADIUS, branchName: null }];
}

/** เลือกสาขาที่สังกัดซึ่งใกล้พิกัดที่สุด — ไม่มีพิกัด → สาขาหลัก */
function pickOffice(list, lat, lng) {
  if (lat == null || lng == null) return { office: list[0], distance: null, withinRadius: null };
  let best = null;
  for (const o of list) {
    const d = Math.round(haversineDistance(o.lat, o.lng, lat, lng));
    // เลือกที่อยู่ในรัศมีก่อน (กรณีรัศมีสาขาไม่เท่ากัน) แล้วค่อยดูว่าใกล้สุด
    const score = (d <= o.radius ? 0 : 1e9) + d;
    if (!best || score < best.score) best = { office: o, distance: d, withinRadius: d <= o.radius, score };
  }
  return best;
}

// เดิม — คืนสาขาหลัก (ยังใช้ที่ getTodayStatus เพื่อให้หน้าเดิมแสดงผลได้)
async function getOfficeGPS(employeeId) {
  return (await getOfficeList(employeeId))[0];
}

/**
 * คำนวณระยะทาง Haversine (เมตร)
 */
function haversineDistance(lat1, lng1, lat2, lng2) {
  const R = 6371000; // รัศมีโลก (เมตร)
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
          + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * ดึงสถานะการ Check-in วันนี้ของพนักงาน
 */
async function getTodayStatus(employeeId) {
  const today = dayjs().format('YYYY-MM-DD');
  const result = await db.query(
    // คำนวณเวลาที่ต้องรอด้วย NOW() ของฐานข้อมูล
    // ถ้าให้หน้าเว็บคำนวณเองจากนาฬิกาเครื่อง จะเพี้ยนเมื่อเวลาเครื่องไม่ตรง
    `SELECT a.*,
            e.name AS employee_name,
            GREATEST(0, CEIL($3 - EXTRACT(EPOCH FROM (NOW() - a.check_in))))::int AS checkout_wait_sec
     FROM attendance a
     JOIN employees e ON a.employee_id = e.id
     WHERE a.employee_id = $1 AND a.work_date = $2`,
    [employeeId, today, MIN_CHECKOUT_GAP_SEC]
  );
  const row = result.rows[0] || null;
  const offices = await getOfficeList(employeeId);
  const gps = offices[0];

  // เหลือเวลาอีกกี่วินาทีจึงจะเช็คเอาท์ได้ (0 = กดได้เลย)
  const waitSec = (row?.check_in && !row?.check_out)
    ? (row.checkout_wait_sec ?? 0)
    : 0;

  return {
    date: today,
    has_checked_in:  !!row?.check_in,
    has_checked_out: !!row?.check_out,
    record: row,
    checkout_wait_sec: waitSec,
    checkout_min_gap_sec: MIN_CHECKOUT_GAP_SEC,
    office: { lat: gps.lat, lng: gps.lng, radius: gps.radius, branch: gps.branchName },
    // ทุกสาขาที่สังกัด — หน้า LIFF ใช้หาสาขาที่ใกล้ที่สุดเพื่อแสดงระยะทาง
    offices: offices.map(o => ({ id: o.id, lat: o.lat, lng: o.lng, radius: o.radius, branch: o.branchName })),
  };
}

/**
 * เช็คอิน พร้อมตรวจสอบ GPS radius
 */
async function checkIn(employeeId, lat = null, lng = null, type = 'app') {
  const today = dayjs().format('YYYY-MM-DD');

  // ตรวจสอบว่าเช็คอินวันนี้แล้วยัง
  const existing = await db.query(
    'SELECT id, check_in FROM attendance WHERE employee_id = $1 AND work_date = $2',
    [employeeId, today]
  );
  if (existing.rows[0]?.check_in) {
    return {
      success: false,
      message: 'เช็คอินวันนี้ไปแล้ว',
      data: existing.rows[0],
    };
  }

  // คำนวณระยะห่าง GPS — เทียบกับทุกสาขาที่สังกัด แล้วใช้สาขาที่ใกล้ที่สุด
  const { office: brIn, distance, withinRadius } =
    pickOffice(await getOfficeList(employeeId), lat, lng);

  const result = await db.query(
    `INSERT INTO attendance
       (employee_id, work_date, check_in, check_in_lat, check_in_lng, check_in_type,
        check_in_distance, check_in_within_radius, check_in_branch_id)
     VALUES ($1, $2, NOW(), $3, $4, $5, $6, $7, $8)
     ON CONFLICT (employee_id, work_date)
       DO UPDATE SET
         check_in = NOW(), check_in_lat = $3, check_in_lng = $4,
         check_in_distance = $6, check_in_within_radius = $7, check_in_branch_id = $8
     RETURNING *`,
    [employeeId, today, lat, lng, type, distance, withinRadius, brIn?.id ?? null]
  );

  const at = brIn?.branchName ? ` ที่ ${brIn.branchName}` : '';
  return {
    success: true,
    message: withinRadius === false
      ? `เช็คอินสำเร็จ (อยู่นอกรัศมี${brIn?.branchName ? ' ' + brIn.branchName : 'ออฟฟิศ'} ${distance} ม.)`
      : `เช็คอินสำเร็จ${at}`,
    distance,
    within_radius: withinRadius,
    branch: brIn?.branchName || null,
    data: result.rows[0],
  };
}

/**
 * เช็คเอาท์ พร้อมตรวจสอบ GPS radius
 */
async function checkOut(employeeId, lat = null, lng = null) {
  const today = dayjs().format('YYYY-MM-DD');

  const existing = await db.query(
    'SELECT id, check_in, check_out FROM attendance WHERE employee_id = $1 AND work_date = $2',
    [employeeId, today]
  );

  if (!existing.rows[0]?.check_in) {
    return { success: false, message: 'ยังไม่ได้เช็คอินวันนี้' };
  }
  if (existing.rows[0]?.check_out) {
    return { success: false, message: 'เช็คเอาท์วันนี้ไปแล้ว', data: existing.rows[0] };
  }

  // ── เว้นระยะขั้นต่ำระหว่างเช็คอินกับเช็คเอาท์ ────────────────
  // กันการกดสองปุ่มรวดเดียวโดยไม่ตั้งใจ (นิ้วลั่น / กดซ้ำตอนเน็ตช้า)
  // ซึ่งจะได้ชั่วโมงทำงานเป็น 0 แล้วต้องให้ HR มาตามแก้ย้อนหลัง
  //
  // ❗ ต้องเช็คฝั่งเซิร์ฟเวอร์ ไม่ใช่แค่ปิดปุ่มในหน้าเว็บ
  //    เพราะปุ่มที่ปิดไว้ bypass ได้ด้วยการ refresh หน้า
  //    และเทียบเวลาด้วย NOW() ของฐานข้อมูล ไม่ใช่นาฬิกาเครื่องผู้ใช้
  const gapRow = await db.query(
    `SELECT GREATEST(0, CEIL($1 - EXTRACT(EPOCH FROM (NOW() - check_in))))::int AS wait_sec
     FROM   attendance
     WHERE  employee_id = $2 AND work_date = $3`,
    [MIN_CHECKOUT_GAP_SEC, employeeId, today]
  );
  const waitSec = gapRow.rows[0]?.wait_sec ?? 0;
  if (waitSec > 0) {
    return {
      success: false,
      message: `เพิ่งเช็คอินไป กรุณารออีก ${waitSec} วินาทีก่อนเช็คเอาท์`,
      wait_seconds: waitSec,
      code: 'TOO_SOON',
    };
  }

  // คำนวณระยะห่าง GPS — เทียบกับทุกสาขาที่สังกัด (เข้าที่หนึ่ง ออกอีกที่ได้)
  const { office: brOut, distance, withinRadius } =
    pickOffice(await getOfficeList(employeeId), lat, lng);

  const result = await db.query(
    `UPDATE attendance
     SET check_out = NOW(), check_out_lat = $1, check_out_lng = $2,
         check_out_distance = $3, check_out_within_radius = $4, check_out_branch_id = $7
     WHERE employee_id = $5 AND work_date = $6
     RETURNING *`,
    [lat, lng, distance, withinRadius, employeeId, today, brOut?.id ?? null]
  );

  // คำนวณชั่วโมงทำงาน
  const row = result.rows[0];
  const hoursWorked = row.check_in && row.check_out
    ? ((new Date(row.check_out) - new Date(row.check_in)) / 3600000).toFixed(2)
    : null;

  return {
    success: true,
    message: withinRadius === false
      ? `เช็คเอาท์สำเร็จ (อยู่นอกรัศมี${brOut?.branchName ? ' ' + brOut.branchName : 'ออฟฟิศ'} ${distance} ม.)`
      : `เช็คเอาท์สำเร็จ${brOut?.branchName ? ' ที่ ' + brOut.branchName : ''}`,
    distance,
    within_radius: withinRadius,
    branch: brOut?.branchName || null,
    hours_worked: hoursWorked,
    data: row,
  };
}

/**
 * ดึงประวัติการ Check-in ของพนักงาน (ใช้ใน LIFF)
 * @param {number} employeeId
 * @param {number} days - จำนวนวันย้อนหลัง (default 14)
 */
async function getAttendanceHistory(employeeId, days = 14) {
  const result = await db.query(
    `SELECT work_date, check_in, check_out,
            check_in_within_radius, check_out_within_radius,
            check_in_distance, check_out_distance,
            ROUND(EXTRACT(EPOCH FROM (check_out - check_in))/3600, 2) AS hours_worked
     FROM attendance
     WHERE employee_id = $1
       AND work_date >= CURRENT_DATE - $2::int
     ORDER BY work_date DESC`,
    [employeeId, days]
  );
  return result.rows;
}

/**
 * ประวัติลงเวลา "ทั้งเดือน" ของพนักงานคนเดียว (หน้า Clock In/Out ใน LINE)
 *   year/month = เดือนตามปฏิทิน (ค.ศ.) · คืนแถวเรียงวันล่าสุดก่อน + สรุปท้ายเดือน
 */
async function getAttendanceMonth(employeeId, year, month) {
  const result = await db.query(
    `SELECT work_date, check_in, check_out,
            check_in_within_radius, check_out_within_radius,
            check_in_distance, check_out_distance, check_in_type, note,
            ROUND(EXTRACT(EPOCH FROM (check_out - check_in))/3600, 2) AS hours_worked
       FROM attendance
      WHERE employee_id = $1
        AND work_date >= make_date($2, $3, 1)
        AND work_date <  (make_date($2, $3, 1) + INTERVAL '1 month')
      ORDER BY work_date DESC`,
    [employeeId, year, month]
  );
  const rows = result.rows;
  const hours = rows.reduce((s, r) => s + (parseFloat(r.hours_worked) || 0), 0);
  return {
    rows,
    summary: {
      days:        rows.filter(r => r.check_in).length,
      total_hours: Math.round(hours * 10) / 10,
      no_checkout: rows.filter(r => r.check_in && !r.check_out).length,
      outside:     rows.filter(r => r.check_in_within_radius === false || r.check_out_within_radius === false).length,
    },
  };
}

/**
 * ดึงข้อมูล Attendance ทั้งหมด (สำหรับ Admin)
 * รองรับ filter: date, departmentId, employeeId
 */
async function getAllAttendance({ date, departmentId, employeeId, month, year, branchId, missingOut } = {}) {
  const conditions = [];
  const values = [];
  let idx = 1;
  // ลืมเช็คเอาท์ = มีเวลาเข้า ไม่มีเวลาออก และไม่ใช่วันนี้ (วันนี้อาจยังทำงานอยู่)
  if (missingOut) conditions.push(`a.check_in IS NOT NULL AND a.check_out IS NULL AND a.work_date < (NOW() AT TIME ZONE 'Asia/Bangkok')::date`);

  if (date)         { conditions.push(`a.work_date = $${idx++}`);                    values.push(date); }
  if (month)        { conditions.push(`EXTRACT(MONTH FROM a.work_date) = $${idx++}`); values.push(month); }
  if (year)         { conditions.push(`EXTRACT(YEAR FROM a.work_date) = $${idx++}`);  values.push(year); }
  if (employeeId)   { conditions.push(`a.employee_id = $${idx++}`);                  values.push(employeeId); }
  if (departmentId) { conditions.push(`e.department_id = $${idx++}`);                values.push(departmentId); }
  if (branchId)     { conditions.push(`COALESCE(a.check_in_branch_id, e.branch_id) = $${idx++}`);                    values.push(branchId); }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const result = await db.query(
    `SELECT a.id, a.employee_id, a.work_date, a.check_in, a.check_out,
            a.check_in_distance, a.check_out_distance,
            a.check_in_within_radius, a.check_out_within_radius,
            a.note, a.check_in_type,
            ROUND(EXTRACT(EPOCH FROM (a.check_out - a.check_in))/3600, 2) AS hours_worked,
            e.name AS employee_name, e.employee_code, e.nickname AS employee_nickname,
            d.name AS department_name,
            b.name AS branch_name,
            bo.name AS check_out_branch_name
     FROM attendance a
     JOIN employees e ON a.employee_id = e.id
     LEFT JOIN departments d ON e.department_id = d.id
     LEFT JOIN branches b ON b.id = COALESCE(a.check_in_branch_id, e.branch_id)
     LEFT JOIN branches bo ON bo.id = a.check_out_branch_id
     ${where}
     ORDER BY a.work_date DESC, a.check_in DESC
     LIMIT 5000`,
    values
  );
  return result.rows;
}

/**
 * รายงานการลงเวลา — แยก clock_in/clock_out เป็�า clock_in/clock_out เป็นแถวแยก
 * params: { startDate, endDate, departmentId, employeeId }
 */
async function getAttendanceReport({ startDate, endDate, departmentId, employeeId, branchId } = {}) {
  const conditions = [];
  const values = [];
  let idx = 1;

  if (startDate)    { conditions.push(`a.work_date >= $${idx++}`);               values.push(startDate); }
  if (endDate)      { conditions.push(`a.work_date <= $${idx++}`);               values.push(endDate); }
  if (employeeId)   { conditions.push(`a.employee_id = $${idx++}`);              values.push(employeeId); }
  if (departmentId) { conditions.push(`e.department_id = $${idx++}`);            values.push(departmentId); }
  if (branchId)     { conditions.push(`COALESCE(a.check_in_branch_id, e.branch_id) = $${idx++}`);                values.push(branchId); }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const result = await db.query(
    `SELECT
        a.id,
        a.work_date,
        a.check_in,
        a.check_out,
        a.check_in_distance,
        a.check_out_distance,
        a.check_in_within_radius,
        a.check_out_within_radius,
        a.note,
        ROUND(EXTRACT(EPOCH FROM (COALESCE(a.check_out, NOW()) - a.check_in))/3600, 2) AS hours_worked,
        e.name        AS employee_name,
        e.employee_code,
        d.name        AS department_name,
        b.name        AS branch_name,
        bo.name       AS check_out_branch_name
     FROM attendance a
     JOIN employees e ON a.employee_id = e.id
     LEFT JOIN departments d ON e.department_id = d.id
     LEFT JOIN branches b ON b.id = COALESCE(a.check_in_branch_id, e.branch_id)
     LEFT JOIN branches bo ON bo.id = a.check_out_branch_id
     ${where}
     ORDER BY a.work_date DESC, a.check_in DESC
     LIMIT 2000`,
    values
  );
  return result.rows;
}

module.exports = {
  checkIn,
  checkOut,
  getTodayStatus,
  getAttendanceHistory,
  getAttendanceMonth,
  getAllAttendance,
  getAttendanceReport,
};
