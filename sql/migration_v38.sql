-- ══════════════════════════════════════════════════════════════
-- Migration v38: เคลียร์ payroll ฉบับร่างของพนักงานที่ออกไปแล้ว
-- ══════════════════════════════════════════════════════════════
-- ปัญหา: แถว payroll_records สถานะ draft ที่สร้างไว้ตอนพนักงานยังทำงานอยู่
--   ยังค้างอยู่ในหน้า Payroll หลังให้ออก และโดน Confirm All / Mark as Paid ไปด้วย
--
-- ลบเฉพาะ: status='draft' ของคนที่ is_active=FALSE
--   และ (ไม่มีวันที่ออก หรือ เดือนของแถวนั้นเริ่มหลังวันที่ออก)
-- ❗ ไม่แตะ: แถวที่ confirmed/paid (ประวัติจ่ายจริง ใช้ทำภาษี/ภงด.)
--           และเดือนที่ออก (ยังต้องจ่ายเงินเดือนงวดสุดท้าย)
-- ══════════════════════════════════════════════════════════════
DELETE FROM payroll_records pr
 USING employees e
 WHERE e.id = pr.employee_id
   AND e.is_active = FALSE
   AND pr.status = 'draft'
   AND (e.resign_date IS NULL OR e.resign_date < make_date(pr.year, pr.month, 1));
