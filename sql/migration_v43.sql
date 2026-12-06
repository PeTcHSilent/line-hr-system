-- migration_v43.sql — สถานะออนไลน์ของแชทภายใน
--   อัปเดต last_seen_at ทุกครั้งที่หน้าแชทเรียก API (หน้าแชทดึงข้อความใหม่ทุก ~4 วินาทีขณะเปิดอยู่)
--   ออนไลน์ = เห็นล่าสุดภายใน 2 นาที / ปิดหน้าแชท → offline ทันที (went_offline_at)
CREATE TABLE IF NOT EXISTS chat_presence (
  employee_id     INT PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  went_offline_at TIMESTAMPTZ
);
