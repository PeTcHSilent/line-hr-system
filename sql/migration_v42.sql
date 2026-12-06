-- migration_v42.sql — แชทภายในสำนักงาน (Team Chat)
--
-- ห้อง 4 แบบ (สร้าง/ซิงก์อัตโนมัติจากข้อมูล HR — ไม่ต้องตั้งเอง):
--   company    = ห้องรวมทั้งบริษัท (พนักงานทุกคน)
--   announce   = ประกาศจากผู้บริหาร (ทุกคนอ่านได้ / โพสต์ได้เฉพาะผู้บริหาร-HR) + ดูได้ว่าใครอ่านแล้ว
--   branch     = ห้องต่อสาขา (คนที่สังกัดสาขานั้น — รวมสาขาที่สังกัดเพิ่ม)
--   department = ห้องต่อแผนก
-- สมาชิกคำนวณจากข้อมูล HR ทุกครั้ง → ย้ายสาขา/แผนก/ลาออก มีผลทันที ไม่มีรายชื่อค้าง

CREATE TABLE IF NOT EXISTS chat_rooms (
  id         SERIAL PRIMARY KEY,
  kind       VARCHAR(20) NOT NULL CHECK (kind IN ('company','announce','branch','department')),
  ref_id     INT,                         -- branch_id / department_id (company/announce = NULL)
  name       VARCHAR(200) NOT NULL,
  is_active  BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_rooms_kind_ref ON chat_rooms (kind, COALESCE(ref_id, 0));

-- ไฟล์แนบเก็บในฐานข้อมูล (ดิสก์ของ Railway หายทุกครั้งที่ deploy)
CREATE TABLE IF NOT EXISTS chat_attachments (
  id         SERIAL PRIMARY KEY,
  filename   VARCHAR(255) NOT NULL,
  mime       VARCHAR(120) NOT NULL,
  size_bytes INT NOT NULL,
  data       BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id                 BIGSERIAL PRIMARY KEY,
  room_id            INT NOT NULL REFERENCES chat_rooms(id) ON DELETE CASCADE,
  sender_employee_id INT REFERENCES employees(id) ON DELETE SET NULL,
  sender_admin_id    INT,                  -- ผู้ดูแลระบบ HR (โพสต์จากหน้า Admin)
  sender_name        VARCHAR(200) NOT NULL,
  body               TEXT,
  attachment_id      INT REFERENCES chat_attachments(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_room ON chat_messages (room_id, id);

-- อ่านถึงข้อความไหนแล้ว (ต่อคนต่อห้อง) — ใช้ทั้งนับยังไม่อ่าน และ "ใครอ่านประกาศแล้ว"
CREATE TABLE IF NOT EXISTS chat_reads (
  room_id      INT NOT NULL REFERENCES chat_rooms(id) ON DELETE CASCADE,
  employee_id  INT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  last_read_id BIGINT NOT NULL DEFAULT 0,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, employee_id)
);
