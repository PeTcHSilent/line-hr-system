-- ══════════════════════════════════════════════════════════════
-- OPS: แก้รหัสพนักงาน  ภัคจิรา รุ่งเรือง (มายด์)  TK0016 → TK1016
-- รันบน: ฐาน HR (line-hr-system)   ลำดับที่ 1 จาก 2
--   ถัดไป: line-sales-bot/sql/ops/rename_TK0016_to_TK1016.sql บนฐาน Sales
-- ❗ สคริปต์แก้ข้อมูลครั้งเดียว ไม่ใช่ migration
-- ❗ ทุกตารางใน HR ผูกด้วย employees.id ข้อมูลลงเวลา/ลา/เงินเดือนจึงตามไปครบ
-- ❗ ไม่แก้ audit_logs และงวดที่ปิดแล้วในระบบบัญชี (บันทึกย้อนหลังคงเป็น TK0016)
-- ทั้งหมดอยู่ใน DO block เดียว = สำเร็จทั้งหมดหรือไม่แก้อะไรเลย
-- ══════════════════════════════════════════════════════════════

DO $$
DECLARE
  v_id   INT;
  v_name TEXT;
  n      INT;
BEGIN
  -- ด่าน 0: กันรันผิดฐาน
  IF to_regclass('public.employees') IS NULL THEN
    RAISE EXCEPTION 'รันผิดฐานข้อมูล — ไฟล์นี้ต้องรันบนฐาน HR (ฐานนี้คือ "%")', current_database();
  END IF;
  IF to_regclass('public.inbox_conversations') IS NOT NULL THEN
    RAISE EXCEPTION 'รันผิดฐานข้อมูล — "%" คือฐาน Sales ไม่ใช่ HR', current_database();
  END IF;

  -- 1. ต้องเจอ TK0016 ที่ยังทำงานอยู่
  SELECT id, name INTO v_id, v_name
    FROM employees WHERE UPPER(employee_code) = 'TK0016' AND is_active = TRUE;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'ไม่พบพนักงานรหัส TK0016 ที่ยังทำงานอยู่ — ยกเลิก';
  END IF;

  -- 2. กันแก้ผิดคน
  IF v_name NOT LIKE '%ภัคจิรา%' THEN
    RAISE EXCEPTION 'TK0016 คือ "%" ไม่ใช่ภัคจิรา — ยกเลิก', v_name;
  END IF;

  -- 3. TK1016 ต้องว่าง
  SELECT COUNT(*) INTO n FROM employees WHERE UPPER(employee_code) = 'TK1016' AND is_active = TRUE;
  IF n > 0 THEN
    RAISE EXCEPTION 'TK1016 มีคนใช้อยู่แล้ว — ยกเลิก';
  END IF;
  SELECT COUNT(*) INTO n FROM employees WHERE UPPER(employee_code) = 'TK1016' AND is_active = FALSE;
  IF n > 0 THEN
    RAISE WARNING 'เคยมีพนักงานที่ออกแล้ว % คนใช้ TK1016 — รายงานย้อนหลังจะมีรหัสซ้อน', n;
  END IF;

  UPDATE employees SET employee_code = 'TK1016', updated_at = NOW() WHERE id = v_id;
  RAISE NOTICE 'แก้รหัสสำเร็จ: % (id=%)  TK0016 → TK1016', v_name, v_id;
END $$;

-- ตรวจหลังรัน: ต้องเห็นภัคจิราเป็น TK1016 และไม่มี TK0016 แล้ว
WITH x AS (
  SELECT e.employee_code, e.name, e.nickname, e.is_active,
         (SELECT COUNT(*) FROM attendance a      WHERE a.employee_id  = e.id) AS วันที่ลงเวลา,
         (SELECT COUNT(*) FROM leave_requests lr WHERE lr.employee_id = e.id) AS ใบลา
    FROM employees e
   WHERE UPPER(e.employee_code) IN ('TK0016','TK1016'))
SELECT * FROM x;
