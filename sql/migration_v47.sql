-- migration_v47 — ลบ index ซ้ำซ้อน
-- ลบ index ที่ซ้ำซ้อน (มี index อื่นครอบคอลัมน์เดียวกันอยู่แล้ว)
--   ได้: พื้นที่ DB ลดลง + INSERT/UPDATE เร็วขึ้น (ไม่ต้องอัปเดต index ซ้ำ) · การค้นหาเร็วเท่าเดิม
--   ❗ ลบเฉพาะเมื่อ index ที่ครอบอยู่ "มีอยู่จริง" ในฐานนี้ — ฐานแต่ละตัวสร้างมาไม่เหมือนกันทุกตัว
CREATE OR REPLACE FUNCTION pg_temp.drop_if_covered(redundant text, covering text) RETURNS void AS $$
BEGIN
  IF to_regclass(covering) IS NOT NULL AND to_regclass(redundant) IS NOT NULL THEN
    EXECUTE format('DROP INDEX %s', redundant);
    RAISE NOTICE 'dropped % (covered by %)', redundant, covering;
  END IF;
END $$ LANGUAGE plpgsql;

SELECT pg_temp.drop_if_covered('idx_attendance_employee',           'attendance_employee_id_work_date_key');
SELECT pg_temp.drop_if_covered('idx_attendance_employee_work_date', 'attendance_employee_id_work_date_key');
SELECT pg_temp.drop_if_covered('idx_attendance_work_date',          'idx_attendance_date');
SELECT pg_temp.drop_if_covered('idx_employees_line',                'employees_line_user_id_key');
SELECT pg_temp.drop_if_covered('idx_holidays_date',                 'holidays_date_key');
SELECT pg_temp.drop_if_covered('idx_ot_employee',                   'idx_ot_records_employee');
SELECT pg_temp.drop_if_covered('idx_sales_conv_line_user',          'sales_conversations_line_user_id_key');
