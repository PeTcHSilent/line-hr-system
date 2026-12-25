'use strict';
/**
 * safeFile.js — ส่งไฟล์ที่ "คนนอกอัปโหลดได้" ออกไปอย่างปลอดภัย
 *
 * ❗ ปัญหาที่กัน: ไฟล์ HTML / SVG / XML ที่มีสคริปต์ ถ้าเปิดดูในเบราว์เซอร์ "บนโดเมนของเรา"
 *   สคริปต์จะรันได้เหมือนเป็นหน้าเว็บของระบบ → อ่าน token ของพนักงาน/แอดมินใน localStorage
 *   แล้วส่งออกไปได้ทันที (ยึดบัญชี = เห็นข้อมูลลูกค้าทั้งหมด)
 *   ช่องทางจริงในระบบ: ตัวแทนอัปโหลดเอกสาร (สมัครเองได้), ลูกค้าส่งไฟล์ทาง LINE
 *
 * กติกา:
 *   - เปิดดูในเบราว์เซอร์ได้ (inline) เฉพาะรูปแบบที่ไม่มีสคริปต์: รูป raster, PDF, วิดีโอ, เสียง
 *   - อย่างอื่นทั้งหมด (รวม image/svg+xml, text/html) → บังคับดาวน์โหลด + ประเภท octet-stream
 *   - ทุกไฟล์: nosniff (ห้ามเบราว์เซอร์เดาประเภทเอง) + CSP sandbox (ถ้าหลุดไปเปิดได้ ก็ไม่มีสิทธิ์ของโดเมนเรา)
 *     ❗ PDF ไม่ใส่ sandbox — ตัวเปิด PDF ของ Chrome ทำงานไม่ได้ใน sandbox (และ PDF ไม่รันสคริปต์บนโดเมนเราอยู่แล้ว)
 */
const INLINE_RE = /^(image\/(jpeg|jpg|pjpeg|png|gif|webp|bmp|heic|heif|avif)|application\/pdf|video\/(mp4|quicktime|webm|3gpp|x-m4v)|audio\/(mpeg|mp4|aac|ogg|wav|x-m4a|m4a|webm))$/i;

const EXT_MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', pdf: 'application/pdf',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4a: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac',
};

const clean = m => String(m || '').split(';')[0].trim().toLowerCase();
const isInlineSafe = mime => INLINE_RE.test(clean(mime));
const mimeFromName = name => EXT_MIME[String(name || '').split('.').pop().toLowerCase()] || 'application/octet-stream';

/**
 * ตั้ง header ให้ไฟล์
 * @param {object} opts { filename, download: true = บังคับดาวน์โหลดแม้เป็นรูป }
 */
function setSafeFileHeaders(res, mime, { filename = null, download = false } = {}) {
  const m = clean(mime);
  const inline = !download && isInlineSafe(m);
  res.setHeader('Content-Type', inline ? m : (isInlineSafe(m) ? m : 'application/octet-stream'));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (m !== 'application/pdf') res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
  const fn = filename ? `; filename*=UTF-8''${encodeURIComponent(String(filename).slice(0, 200))}` : '';
  if (!inline || fn) res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}${fn}`);
}

module.exports = { setSafeFileHeaders, isInlineSafe, mimeFromName };
