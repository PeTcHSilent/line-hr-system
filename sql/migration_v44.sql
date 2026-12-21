-- migration_v44.sql — แท็กพนักงาน (@ชื่อ / @ทุกคน) ในแชทภายใน
--   เก็บรายคนที่ถูกแท็ก (@ทุกคน = แตกเป็นสมาชิกทุกคนของห้องตอนส่ง) → นับ "ถูกแท็กแต่ยังไม่อ่าน" ได้ตรง
CREATE TABLE IF NOT EXISTS chat_mentions (
  message_id  BIGINT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  employee_id INT    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, employee_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_mentions_emp ON chat_mentions (employee_id, message_id);

ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS mention_all BOOLEAN NOT NULL DEFAULT FALSE;
