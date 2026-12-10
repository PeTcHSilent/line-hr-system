const db = require('../db');

// ทุกสาขาที่พนักงานสังกัด (สาขาหลักขึ้นก่อน) — [{id,name}, ...]
//   branch_name เดิมยังคืนให้ (= สาขาหลัก) หน้าจอ/รายงานเก่าจะได้ไม่พัง
const BRANCHES_SQL = `(SELECT COALESCE(json_agg(json_build_object('id', bx.id, 'name', bx.name)
                                ORDER BY (bx.id = e.branch_id) DESC, bx.name), '[]'::json)
     FROM branches bx
    WHERE bx.id = e.branch_id
       OR bx.id IN (SELECT branch_id FROM employee_branches WHERE employee_id = e.id)) AS branches`;

/**
 * ค้นหาพนักงานจาก LINE User ID
 */
async function findByLineId(lineUserId) {
  const result = await db.query(
    `SELECT e.*, d.name AS department_name
     FROM employees e
     LEFT JOIN departments d ON e.department_id = d.id
     WHERE e.line_user_id = $1 AND e.is_active = TRUE`,
    [lineUserId]
  );
  return result.rows[0] || null;
}

/**
 * ค้นหาพนักงานจากรหัส employee_code
 */
async function findByCode(employeeCode) {
  const result = await db.query(
    `SELECT e.*, d.name AS department_name
     FROM employees e
     LEFT JOIN departments d ON e.department_id = d.id
     WHERE e.employee_code = $1 AND e.is_active = TRUE`,
    [employeeCode]
  );
  return result.rows[0] || null;
}

/**
 * ผูก LINE User ID กับรหัสพนักงาน (ลงทะเบียนครั้งแรก)
 * Returns: { employee, alreadyLinked: true } ถ้า line_user_id นี้ถูกผูกอยู่แล้ว
 *          { employee, alreadyLinked: false } ถ้าผูกสำเร็จ
 *          null ถ้าไม่พบรหัสพนักงาน
 */
async function linkLineAccount(employeeCode, lineUserId) {
  // ตรวจว่า LINE account นี้ถูกผูกกับพนักงานคนอื่นอยู่แล้วหรือไม่
  const existingLink = await db.query(
    `SELECT id, employee_code, name FROM employees WHERE line_user_id = $1 AND is_active = TRUE`,
    [lineUserId]
  );
  if (existingLink.rows[0]) {
    const linked = existingLink.rows[0];
    // ถ้า link กับรหัสเดิมอยู่แล้ว (re-register ซ้ำ)
    if (linked.employee_code.toUpperCase() === employeeCode.toUpperCase()) {
      return { employee: linked, alreadyLinked: true, sameEmployee: true };
    }
    // LINE นี้ผูกกับคนอื่นอยู่
    return { employee: null, alreadyLinked: true, sameEmployee: false, linkedTo: linked };
  }

  // ตรวจว่ารหัสพนักงานนี้มีคนผูกอยู่แล้วหรือไม่
  const empCheck = await db.query(
    `SELECT id, employee_code, name, line_user_id FROM employees
     WHERE employee_code = $1 AND is_active = TRUE`,
    [employeeCode]
  );
  if (!empCheck.rows[0]) return null; // ไม่พบรหัสพนักงาน

  if (empCheck.rows[0].line_user_id) {
    // รหัสนี้ถูก link กับ LINE อื่นอยู่แล้ว — ต้องให้ Admin ยกเลิกก่อน
    return { employee: empCheck.rows[0], codeAlreadyLinked: true };
  }

  // ผูกได้ปกติ
  const result = await db.query(
    `UPDATE employees SET line_user_id = $1, updated_at = NOW()
     WHERE employee_code = $2 AND is_active = TRUE
     RETURNING *`,
    [lineUserId, employeeCode]
  );
  return { employee: result.rows[0] || null, alreadyLinked: false };
}

/**
 * ยกเลิกการผูก LINE (Admin ใช้)
 */
async function unlinkLineAccount(employeeId) {
  const result = await db.query(
    `UPDATE employees SET line_user_id = NULL, updated_at = NOW()
     WHERE id = $1 AND is_active = TRUE
     RETURNING id, employee_code, name`,
    [employeeId]
  );
  return result.rows[0] || null;
}

/**
 * ตั้ง LINE User ID โดย Admin (override โดยไม่ต้องให้พนักงาน chat)
 */
async function adminSetLineId(employeeId, lineUserId) {
  // ตรวจว่า LINE ID นี้ถูก link กับคนอื่นอยู่แล้วหรือไม่
  if (lineUserId) {
    const conflict = await db.query(
      `SELECT id, employee_code, name FROM employees
       WHERE line_user_id = $1 AND id != $2 AND is_active = TRUE`,
      [lineUserId, employeeId]
    );
    if (conflict.rows[0]) {
      throw new Error(`LINE ID นี้ถูกผูกกับพนักงาน ${conflict.rows[0].name} (${conflict.rows[0].employee_code}) อยู่แล้ว`);
    }
  }
  const result = await db.query(
    `UPDATE employees SET line_user_id = $1, updated_at = NOW()
     WHERE id = $2 AND is_active = TRUE
     RETURNING id, employee_code, name, line_user_id`,
    [lineUserId || null, employeeId]
  );
  if (!result.rows[0]) throw new Error('ไม่พบพนักงาน');
  return result.rows[0];
}

/**
 * ดึงวันลาคงเหลือของพนักงาน (กรองตามเพศด้วย)
 * sex: 'M' หรือ 'W'
 */
/**
 * ยอดวันลาคงเหลือ
 *
 * ❗ สิทธิ์ลาทุกประเภทเป็น "ต่อปี" ตาม พ.ร.บ.คุ้มครองแรงงาน
 *   (ลาป่วยไม่เกิน 30 วัน/ปี · ลากิจไม่น้อยกว่า 3 วัน/ปี · ลาพักผ่อนไม่น้อยกว่า 6 วัน/ปี)
 *   ยอดคงเหลือจึงต้องคิดทั้งปีเสมอ ไม่รีเซ็ตรายเดือน
 *
 * ❗ แต่เดิมฟังก์ชันนี้ใช้ new Date().getFullYear() ตายตัว
 *   เลือกปี 2568 ในตัวกรองแล้วการ์ดยังโชว์ยอดปี 2569 อยู่ดี — ไม่มีใครรู้
 *   ตอนนี้รับปีจากตัวกรองได้ และคืน used_in_month มาด้วย
 *   เพื่อให้หน้าจอแยกได้ชัดว่า "เดือนนี้ใช้เท่าไหร่" กับ "ทั้งปีเหลือเท่าไหร่"
 *   (ความสับสนเดิม: การ์ดวางใต้ตัวกรองเดือน เลยถูกอ่านว่าเป็นยอดของเดือนนั้น)
 *
 * @param {object} opts  { year, month } — ไม่ส่งมาก็ใช้ปีปัจจุบัน
 */
/**
 * สัดส่วนของใบลาที่ตกอยู่ในช่วง [from, to]
 *
 * ❗ GREATEST(..., 0) สำคัญมาก — ห้ามลืม
 *   ถ้าใบลาอยู่นอกช่วงที่ถาม (เช่นลามิถุนายน แต่ถามเดือนตุลาคม)
 *   ผลลบของวันที่จะติดลบหลักร้อย แล้วไปหักยอดรวมจนกลายเป็นติดลบทั้งก้อน
 *   (เจอจริงตอนทดสอบ: ตุลาคมขึ้น -380 วัน)
 *   ต้องบีบให้เป็น 0 เมื่อไม่ทับกันเลย
 */
const OVERLAP_RATIO = (from, to) => `
  (GREATEST(
     LEAST(lr.end_date, ${to}) - GREATEST(lr.start_date, ${from}) + 1,
     0)::numeric
   / NULLIF(lr.end_date - lr.start_date + 1, 0))`;

async function getLeaveBalance(employeeId, sex, opts = {}) {
  const year  = parseInt(opts.year) || new Date().getFullYear();
  const month = opts.month ? parseInt(opts.month) : null;

  // คำนวณอายุงาน (ปี) จาก hire_date
  const empRes = await db.query(
    `SELECT hire_date, probation_status FROM employees WHERE id = $1`,
    [employeeId]
  );
  const hireDate = empRes.rows[0]?.hire_date;
  // ยังทดลองงาน → บางประเภทลายังใช้ไม่ได้ (ดู migration v32)
  const onProbation = ['on_probation', 'extended']
    .includes(empRes.rows[0]?.probation_status);
  const seniorityYears = hireDate
    ? (Date.now() - new Date(hireDate).getTime()) / (1000 * 60 * 60 * 24 * 365.25)
    : 0;

  // ดึง leave_quota_rules ทั้งหมด
  const quotaRes = await db.query(
    `SELECT leave_type_id, min_years, max_years, quota_days
     FROM leave_quota_rules ORDER BY leave_type_id, min_years`
  );
  const quotaRules = quotaRes.rows;

  // ดึง leave types + วันที่ใช้ไปปีนี้ (approved) + วันรออนุมัติ (pending)
  const result = await db.query(
    `SELECT lt.id, lt.name, lt.max_days, lt.gender_restriction,
            COALESCE(lt.allowed_during_probation, TRUE) AS allowed_during_probation,
            COALESCE(lt.block_when_exceeded, TRUE) AS block_when_exceeded,
            -- ❗ ห้ามใช้ ::int เด็ดขาด
            --   total_days เป็น NUMERIC(5,1) เพราะรองรับลาครึ่งวัน
            --   ::int ของ Postgres "ปัดขึ้น" ที่ .5 → ลาจริง 3.5 วันกลายเป็น 4
            --   ทำให้พนักงานถูกตัดสิทธิ์เกินจริงครึ่งวัน และยอดคงเหลือติดลบ
            --   ทั้งที่ยังไม่ได้ใช้เกิน (เคสจริง: ลากิจ 3.5/3 → แสดง 4/3 = -1)
            -- ❗ นับเฉพาะวันที่ตกอยู่ใน "ปีนั้น" จริง ๆ ไม่ใช่ทั้งใบ
            --   ใบลา 31 ธ.ค. – 1 ม.ค. (2 วัน) ต้องตัดสิทธิ์ปีเก่า 1 วัน ปีใหม่ 1 วัน
            --   ถ้านับทั้งใบเข้าปีเดียว พนักงานจะเสียสิทธิ์เกินจริงไป 1 วัน
            COALESCE(SUM(
              CASE WHEN lr.status = 'approved'
                   THEN ROUND(lr.total_days * ${OVERLAP_RATIO(
                        `make_date($2::int, 1, 1)`, `make_date($2::int, 12, 31)`)}, 1)
                   ELSE 0 END), 0)::numeric(6,1) AS used_days,
            COALESCE(SUM(
              CASE WHEN lr.status = 'pending'
                   THEN ROUND(lr.total_days * ${OVERLAP_RATIO(
                        `make_date($2::int, 1, 1)`, `make_date($2::int, 12, 31)`)}, 1)
                   ELSE 0 END), 0)::numeric(6,1) AS pending_days,
            -- วันลาที่ตกอยู่ใน "เดือนที่เลือก" — ไว้โชว์คู่กับยอดทั้งปี
            COALESCE(SUM(
              CASE WHEN $4::int IS NULL OR lr.status <> 'approved' THEN 0
                   ELSE ROUND(lr.total_days * ${OVERLAP_RATIO(
                        `make_date($2::int, $4::int, 1)`,
                        `(make_date($2::int, $4::int, 1) + INTERVAL '1 month - 1 day')::date`)}, 1)
              END), 0)::numeric(6,1) AS used_in_month
     FROM leave_types lt
     LEFT JOIN leave_requests lr
       ON lr.leave_type_id = lt.id
       AND lr.employee_id = $1
       -- ❗ ใช้ "ช่วงวันลาทับกับปีนั้น" ไม่ใช่ปีของ start_date
       --   ใบลา 31 ธ.ค. – 1 ม.ค. เดิมถูกนับเข้าปีเก่าทั้งใบ ปีใหม่ได้ 0
       AND lr.start_date <= make_date($2::int, 12, 31)
       AND lr.end_date   >= make_date($2::int, 1, 1)
     WHERE (lt.gender_restriction IS NULL OR lt.gender_restriction = $3)
     GROUP BY lt.id, lt.name, lt.max_days, lt.gender_restriction,
              lt.allowed_during_probation, lt.block_when_exceeded
     ORDER BY lt.id`,
    [employeeId, year, sex || null, month]
  );

  // รวม effective_quota จาก quota_rules (อายุงาน) หรือ max_days ถ้าไม่มีกฎ
  return result.rows.map(lt => {
    const matching = quotaRules
      .filter(r =>
        r.leave_type_id === lt.id &&
        seniorityYears >= parseFloat(r.min_years) &&
        (r.max_years === null || seniorityYears < parseFloat(r.max_years))
      )
      .sort((a, b) => parseFloat(b.min_years) - parseFloat(a.min_years));
    const effectiveQuota = matching[0] ? Number(matching[0].quota_days) : (lt.max_days != null ? Number(lt.max_days) : null);
    // ยังทดลองงาน + ประเภทนี้ถูกปิดไว้ → ยังยื่นลาประเภทนี้ไม่ได้
    const blockedByProbation = onProbation && lt.allowed_during_probation === false;
    return {
      ...lt,
      year,                                   // ให้หน้าจอรู้ว่านี่คือยอดของปีไหน
      month: month || null,
      used_days:       Number(lt.used_days),
      used_in_month:   Number(lt.used_in_month || 0),
      pending_days:    Number(lt.pending_days),
      effective_quota: effectiveQuota,
      seniority_years: Math.round(seniorityYears * 10) / 10,
      on_probation:        onProbation,
      blocked_by_probation: blockedByProbation,
      // ❗ ใช้สิทธิ์ครบแล้วและประเภทนี้ตั้งให้บล็อก → ยื่นไม่ได้
      //   นับ pending รวมด้วย ไม่งั้นยื่นรัว ๆ ตอนใบแรกยังไม่อนุมัติจะทะลุโควตาได้
      blocked_by_quota: effectiveQuota != null
        && lt.block_when_exceeded !== false
        && (Number(lt.used_days) + Number(lt.pending_days)) >= effectiveQuota,
    };
  });
}

/**
 * ดึงพนักงานรายเดียวจาก id
 */
async function getById(id) {
  const result = await db.query(
    `SELECT e.*, d.name AS department_name,
            m.name AS manager_name,
            b.name AS branch_name,
            ${BRANCHES_SQL}
     FROM employees e
     LEFT JOIN departments d ON e.department_id = d.id
     LEFT JOIN employees m ON e.manager_id = m.id
     LEFT JOIN branches b ON e.branch_id = b.id
     WHERE e.id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

/**
 * แก้ไขข้อมูลพนักงาน
 */
async function updateEmployee(id, fields) {
  // ❗ ไม่มี 'salary' ในรายการนี้โดยตั้งใจ
  //    เงินเดือนปัจจุบันต้องแก้ผ่าน POST /api/salary-adjustment/one เท่านั้น
  //    เพราะ endpoint นั้นบันทึก "ประวัติการปรับ" ให้ด้วย (ใครปรับ เมื่อไหร่ จากเท่าไหร่เป็นเท่าไหร่)
  //    ถ้าปล่อยให้ PUT /api/employee แก้ได้ เงินเดือนจะเปลี่ยนโดยไม่มีร่องรอย
  //    ส่วน base_salary (เงินเดือนเริ่มต้น) เป็นข้อมูลอ้างอิง ไม่ผูกประวัติ จึงยังแก้ทางนี้ได้
  const allowed = ['name', 'nickname', 'sex', 'phone_no', 'email', 'department_id', 'role', 'manager_id', 'base_salary', 'deduct_absent', 'withhold_tax',
    'bank_name', 'bank_branch', 'bank_account_no', 'bank_account_name',
    'probation_start_date', 'probation_end_date', 'probation_status', 'branch_id', 'hire_date', 'is_active',
    'notify_attendance'];
  const setClauses = [];
  const values = [];
  let idx = 1;

  // สังกัดหลายสาขา: branch_ids = [สาขาหลัก, สาขาเพิ่ม...] → ตั้งทั้งชุด (branch_id ตามตัวแรก)
  let branchIdsDone = false;
  if (Array.isArray(fields.branch_ids)) {
    await require('./branchService').setEmployeeBranches(id, fields.branch_ids);
    branchIdsDone = true;
    fields = { ...fields, branch_id: undefined };
  } else if (fields.branch_id !== undefined) {
    // ส่งมาแค่สาขาเดียว (API เดิม) → ให้สังกัดสาขาเดียวนั้น
    await require('./branchService').setEmployeeBranches(id, fields.branch_id ? [fields.branch_id] : []);
    branchIdsDone = true;
    fields = { ...fields, branch_id: undefined };
  }

  for (const key of allowed) {
    if (fields[key] !== undefined) {
      setClauses.push(`${key} = $${idx++}`);
      values.push(key === 'nickname' ? cleanNickname(fields[key]) : fields[key]);
    }
  }
  if (setClauses.length === 0) {
    if (!branchIdsDone) throw new Error('ไม่มีข้อมูลที่ต้องการแก้ไข');
    const r = await db.query('SELECT * FROM employees WHERE id = $1', [id]);
    if (!r.rows[0]) throw new Error('ไม่พบพนักงาน');
    return r.rows[0];
  }
  setClauses.push(`updated_at = NOW()`);
  values.push(id);

  const result = await db.query(
    `UPDATE employees SET ${setClauses.join(', ')}
     WHERE id = $${idx}
     RETURNING *`,
    values
  );
  if (!result.rows[0]) throw new Error('ไม่พบพนักงาน');
  return result.rows[0];
}

/**
 * ปิดใช้งานพนักงาน (soft delete)
 */
async function deactivateEmployee(id) {
  const result = await db.query(
    `UPDATE employees SET is_active = FALSE, updated_at = NOW()
     WHERE id = $1 AND is_active = TRUE
     RETURNING id, employee_code, name`,
    [id]
  );
  if (!result.rows[0]) throw new Error('ไม่พบพนักงาน');
  return result.rows[0];
}

/**
 * ค้นหาพนักงานด้วย keyword (ชื่อ / รหัส) + filter แผนก / สาขา
 */
async function searchEmployees({ keyword, departmentId, role, branchId, includeInactive = false } = {}) {
  const conditions = includeInactive ? [] : ['e.is_active = TRUE'];
  const values = [];
  let idx = 1;

  if (keyword) {
    conditions.push(`(e.name ILIKE $${idx} OR e.nickname ILIKE $${idx} OR e.employee_code ILIKE $${idx})`);
    values.push(`%${keyword}%`);
    idx++;
  }
  if (departmentId) {
    conditions.push(`e.department_id = $${idx++}`);
    values.push(departmentId);
  }
  if (role) {
    conditions.push(`e.role = $${idx++}`);
    values.push(role);
  }
  if (branchId) {
    // สังกัดสาขานี้ — เป็นสาขาหลัก หรือสาขาที่สังกัดเพิ่มก็ได้
    conditions.push(`(e.branch_id = $${idx}
                      OR EXISTS (SELECT 1 FROM employee_branches eb WHERE eb.employee_id = e.id AND eb.branch_id = $${idx}))`);
    idx++;
    values.push(branchId);
  }

  const result = await db.query(
    `SELECT e.id, e.employee_code, e.name, e.nickname, e.sex, e.phone_no, e.email,
            e.role, e.department_id, e.manager_id, e.line_user_id,
            e.branch_id, e.created_at,
            d.name AS department_name,
            m.name AS manager_name,
            b.name AS branch_name,
            ${BRANCHES_SQL}
     FROM employees e
     LEFT JOIN departments d ON e.department_id = d.id
     LEFT JOIN employees m ON e.manager_id = m.id
     LEFT JOIN branches b ON e.branch_id = b.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY e.employee_code`,
    values
  );
  return result.rows;
}

/**
 * เพิ่มพนักงานใหม่
 */
/** ชื่อเล่น: ตัดช่องว่าง ว่าง = null ยาวสุด 50 */
function cleanNickname(v) {
  const t = String(v == null ? '' : v).trim().slice(0, 50);
  return t || null;
}

async function createEmployee({ employeeCode, name, nickname, sex, phoneNo, email, departmentId, role, managerId, branchId, branchIds, hireDate }) {
  // ❗ ตรวจรหัสซ้ำเองก่อน เพื่อให้ได้ข้อความที่คนอ่านรู้เรื่อง
  //   ปล่อยให้ชนที่ฐานข้อมูลจะได้ข้อความแบบ
  //   'duplicate key value violates unique constraint "uq_employees_code_active"'
  //   ซึ่งไม่บอกเลยว่ารหัสนี้เป็นของใคร และควรทำยังไงต่อ
  const dup = await db.query(
    `SELECT name FROM employees WHERE UPPER(employee_code)=UPPER($1) AND is_active=TRUE`,
    [employeeCode]);
  if (dup.rowCount)
    throw new Error(`รหัส ${employeeCode} ใช้อยู่แล้วโดย ${dup.rows[0].name} — เลือกรหัสอื่น`);

  const result = await db.query(
    `INSERT INTO employees
       (employee_code, name, sex, phone_no, email, department_id, role, manager_id, branch_id, hire_date, nickname)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING *`,
    [employeeCode, name, sex, phoneNo, email, departmentId, role || 'employee', managerId || null, branchId || null, hireDate || null,
     cleanNickname(nickname)]
  );
  const emp = result.rows[0];
  // สังกัดหลายสาขา — ตัวแรกเป็นสาขาหลัก
  const ids = Array.isArray(branchIds) ? branchIds : (branchId ? [branchId] : []);
  if (ids.length) {
    const set = await require('./branchService').setEmployeeBranches(emp.id, ids);
    emp.branch_id = set[0] || null;
  }
  return emp;
}

/**
 * ดึงพนักงานทั้งหมด
 * @param {object} opts
 * @param {boolean} [opts.includeInactive=false] - ถ้า true จะรวมพนักงานที่สถานะ "ออก" ด้วย
 */
async function getAllEmployees({ includeInactive = false } = {}) {
  const where = includeInactive ? '' : 'WHERE e.is_active = TRUE';
  const result = await db.query(
    `SELECT e.*, d.name AS department_name, b.name AS branch_name,
            ${BRANCHES_SQL}
     FROM employees e
     LEFT JOIN departments d ON e.department_id = d.id
     LEFT JOIN branches b ON e.branch_id = b.id
     ${where}
     ORDER BY e.is_active DESC, e.employee_code`
  );
  return result.rows;
}

/**
 * หาพนักงานตาม role (สำหรับ push notification หาหัวหน้า/HR/Admin)
 */
async function findByRole(roles) {
  const roleList = Array.isArray(roles) ? roles : [roles];
  const result = await db.query(
    `SELECT e.*, d.name AS department_name
     FROM employees e
     LEFT JOIN departments d ON e.department_id = d.id
     WHERE e.role = ANY($1::text[]) AND e.is_active = TRUE AND e.line_user_id IS NOT NULL`,
    [roleList]
  );
  return result.rows;
}

module.exports = {
  findByLineId, findByCode, linkLineAccount, unlinkLineAccount, adminSetLineId,
  getLeaveBalance,
  createEmployee, getAllEmployees,
  getById, findById: getById, findByRole,
  updateEmployee, deactivateEmployee, searchEmployees,
};
