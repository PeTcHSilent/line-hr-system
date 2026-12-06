-- migration_v41.sql — พนักงาน 1 คนสังกัดได้หลายสาขา/สำนักงาน + เช็คอิน/เอาท์ได้ทุกที่ที่สังกัด
--
-- เดิม employees.branch_id = 1 คน → 1 สาขา คนที่ทำงาน 2 ที่ เช็คอินอีกที่จะขึ้น "นอกรัศมี" ทุกวัน
-- ใหม่:
--   • employee_branches  = รายการสาขาทั้งหมดที่พนักงานสังกัด (หลายแถวต่อคน)
--   • employees.branch_id = "สาขาหลัก" ยังเก็บไว้ (รายงานเงินเดือน/ลา/OT ที่กรองตามสาขาใช้ค่านี้ต่อ)
--   • attendance.check_in_branch_id / check_out_branch_id = เช็คอิน/เอาท์ที่สาขาไหนจริง
--     (ระบบเลือกสาขาที่สังกัดซึ่งใกล้พิกัดที่สุดให้เอง)

CREATE TABLE IF NOT EXISTS employee_branches (
  employee_id INT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id   INT NOT NULL REFERENCES branches(id)  ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (employee_id, branch_id)
);
CREATE INDEX IF NOT EXISTS idx_employee_branches_branch ON employee_branches(branch_id);

-- ย้ายข้อมูลเดิม: สาขาที่ผูกไว้ทุกคน → แถวแรกใน employee_branches
INSERT INTO employee_branches (employee_id, branch_id)
SELECT id, branch_id FROM employees WHERE branch_id IS NOT NULL
ON CONFLICT DO NOTHING;

ALTER TABLE attendance
  ADD COLUMN IF NOT EXISTS check_in_branch_id  INT REFERENCES branches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS check_out_branch_id INT REFERENCES branches(id) ON DELETE SET NULL;
