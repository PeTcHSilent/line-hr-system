const db = require('../db');

async function getAll({ activeOnly = false } = {}) {
  const where = activeOnly ? 'WHERE is_active = TRUE' : '';
  const result = await db.query(
    `SELECT id, name, address, lat, lng, radius_meters, is_active, created_at
     FROM branches ${where} ORDER BY name`,
  );
  return result.rows;
}

async function getById(id) {
  const result = await db.query(
    'SELECT * FROM branches WHERE id = $1',
    [id]
  );
  return result.rows[0] || null;
}

async function create({ name, address, lat, lng, radius_meters = 300 }) {
  if (!name) throw new Error('ต้องระบุชื่อสาขา');
  const result = await db.query(
    `INSERT INTO branches (name, address, lat, lng, radius_meters)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [name, address || null, lat || null, lng || null, radius_meters]
  );
  return result.rows[0];
}

async function update(id, { name, address, lat, lng, radius_meters, is_active }) {
  const fields = [];
  const values = [];
  let idx = 1;
  if (name         !== undefined) { fields.push(`name = $${idx++}`);          values.push(name); }
  if (address      !== undefined) { fields.push(`address = $${idx++}`);       values.push(address); }
  if (lat          !== undefined) { fields.push(`lat = $${idx++}`);           values.push(lat); }
  if (lng          !== undefined) { fields.push(`lng = $${idx++}`);           values.push(lng); }
  if (radius_meters!== undefined) { fields.push(`radius_meters = $${idx++}`); values.push(radius_meters); }
  if (is_active    !== undefined) { fields.push(`is_active = $${idx++}`);     values.push(is_active); }
  if (!fields.length) throw new Error('ไม่มีข้อมูลที่ต้องการอัปเดต');
  fields.push(`updated_at = NOW()`);
  values.push(id);
  const result = await db.query(
    `UPDATE branches SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
    values
  );
  if (!result.rows[0]) throw new Error('ไม่พบสาขา');
  return result.rows[0];
}

async function remove(id) {
  // ตรวจว่ามีพนักงานอยู่ในสาขานี้หรือไม่ (ทั้งสาขาหลัก และสาขาที่สังกัดเพิ่ม)
  const empCheck = await db.query(
    `SELECT COUNT(*) FROM employees e
      WHERE e.is_active = TRUE
        AND (e.branch_id = $1
             OR EXISTS (SELECT 1 FROM employee_branches eb WHERE eb.employee_id = e.id AND eb.branch_id = $1))`,
    [id]
  );
  if (parseInt(empCheck.rows[0].count) > 0) {
    throw new Error('ไม่สามารถลบสาขาที่มีพนักงานอยู่ กรุณาย้ายพนักงานก่อน');
  }
  await db.query('DELETE FROM branches WHERE id = $1', [id]);
  return { success: true };
}

// ดึง GPS coords ของสาขาที่พนักงานสังกัด (ใช้ใน attendanceService)
async function getBranchByEmployeeId(employeeId) {
  const result = await db.query(
    `SELECT b.id, b.lat, b.lng, b.radius_meters, b.name
     FROM branches b
     JOIN employees e ON e.branch_id = b.id
     WHERE e.id = $1`,
    [employeeId]
  );
  return result.rows[0] || null;
}

/**
 * ทุกสาขาที่พนักงานสังกัด (สาขาหลักขึ้นก่อน) — ใช้ตรวจ GPS ตอนเช็คอิน/เอาท์
 * คนที่สังกัด 2 ที่ ต้องเช็คอินได้ทั้ง 2 ที่โดยไม่ขึ้น "นอกรัศมี"
 */
async function getBranchesByEmployeeId(employeeId) {
  const r = await db.query(
    `SELECT b.id, b.lat, b.lng, b.radius_meters, b.name,
            (b.id = e.branch_id) AS is_primary
       FROM employees e
       JOIN branches b
         ON b.id = e.branch_id
         OR b.id IN (SELECT branch_id FROM employee_branches WHERE employee_id = e.id)
      WHERE e.id = $1 AND b.is_active = TRUE
      ORDER BY (b.id = e.branch_id) DESC, b.name`,
    [employeeId]
  );
  return r.rows;
}

/** id สาขาทั้งหมดที่พนักงานสังกัด { employee_id: [branch_id, ...] } */
async function branchIdsByEmployee(employeeIds = null) {
  const r = await db.query(
    `SELECT e.id AS employee_id,
            ARRAY_REMOVE(ARRAY(
              SELECT DISTINCT x FROM UNNEST(
                ARRAY[e.branch_id] ||
                ARRAY(SELECT branch_id FROM employee_branches WHERE employee_id = e.id)) x
            ), NULL) AS ids
       FROM employees e
      WHERE $1::int[] IS NULL OR e.id = ANY($1::int[])`,
    [employeeIds]
  );
  const out = {};
  for (const row of r.rows) out[row.employee_id] = row.ids || [];
  return out;
}

/**
 * ตั้งสาขาที่พนักงานสังกัดทั้งหมด (แทนที่ของเดิม)
 * ตัวแรกของรายการ = สาขาหลัก (employees.branch_id) — รายงานที่กรองตามสาขาใช้ค่านี้
 */
async function setEmployeeBranches(employeeId, branchIds, client = db) {
  const ids = [...new Set((branchIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  await client.query('DELETE FROM employee_branches WHERE employee_id = $1', [employeeId]);
  if (ids.length) {
    await client.query(
      `INSERT INTO employee_branches (employee_id, branch_id)
       SELECT $1, UNNEST($2::int[]) ON CONFLICT DO NOTHING`,
      [employeeId, ids]);
  }
  await client.query('UPDATE employees SET branch_id = $2, updated_at = NOW() WHERE id = $1',
    [employeeId, ids[0] || null]);
  return ids;
}

module.exports = {
  getAll, getById, create, update, remove, getBranchByEmployeeId,
  getBranchesByEmployeeId, branchIdsByEmployee, setEmployeeBranches,
};
