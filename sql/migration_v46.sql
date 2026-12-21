-- migration_v46 — แก้รหัสพนักงาน ภัคจิรา รุ่งเรือง (มายด์)  TK0016 → TK1016
-- (เนื้อหาเดียวกับ sql/ops/rename_TK0016_to_TK1016.sql แต่รันอัตโนมัติตอน deploy)
-- ❗ ปลอดภัยทุกฐาน: ถ้าไม่เจอคนนี้ / ชื่อไม่ตรง / TK1016 มีคนใช้แล้ว → ข้ามเฉย ๆ ไม่ทำให้ deploy ล้ม
-- ❗ ทุกตารางผูกด้วย employees.id ข้อมูลลงเวลา/ลา/เงินเดือนตามไปครบ
DO $$
DECLARE v_id INT; v_name TEXT;
BEGIN
  SELECT id, name INTO v_id, v_name
    FROM employees
   WHERE UPPER(employee_code) = 'TK0016' AND is_active = TRUE AND name LIKE '%ภัคจิรา%';
  IF v_id IS NULL THEN
    RAISE NOTICE 'v46: ไม่พบ TK0016 ภัคจิรา — ข้าม'; RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM employees WHERE UPPER(employee_code) = 'TK1016' AND is_active = TRUE) THEN
    RAISE WARNING 'v46: TK1016 มีคนใช้อยู่แล้ว — ข้าม (ต้องตรวจด้วยมือ)'; RETURN;
  END IF;
  UPDATE employees SET employee_code = 'TK1016', updated_at = NOW() WHERE id = v_id;
  RAISE NOTICE 'v46: % (id=%) TK0016 → TK1016', v_name, v_id;
END $$;
