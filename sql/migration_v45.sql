-- v45: ชื่อเล่นพนักงาน (แสดงคู่กับชื่อจริงในหน้า Admin / แชทภายใน)
ALTER TABLE employees ADD COLUMN IF NOT EXISTS nickname VARCHAR(50);
