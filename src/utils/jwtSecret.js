'use strict';
/**
 * jwtSecret.js — ความลับสำหรับเซ็น token ของระบบ HR
 *
 * ❗ เดิม fallback เป็น 'hr-system-secret-change-me' เมื่อไม่ได้ตั้ง JWT_SECRET
 *   ใครรู้ค่านี้ (อยู่ในโค้ด) ก็ปลอม token แอดมินได้ทันที → เห็นเงินเดือน/เลขบัตรทุกคน
 * ตอนนี้: ไม่ได้ตั้ง → สุ่มค่าใหม่ทุกครั้งที่ระบบเริ่ม (ปลอมไม่ได้ แต่ทุกคนต้องล็อกอินใหม่หลัง deploy)
 *         และขึ้นเตือนใน log ให้ไปตั้งค่า JWT_SECRET ใน Railway
 */
const crypto = require('crypto');
let _secret = null;
module.exports = function jwtSecret() {
  if (_secret) return _secret;
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 16) return (_secret = process.env.JWT_SECRET);
  _secret = crypto.randomBytes(48).toString('hex');
  console.error('[security] ❌ ไม่ได้ตั้ง JWT_SECRET (หรือสั้นเกิน 16 ตัว) — ใช้ค่าสุ่มชั่วคราว ทุกคนต้องล็อกอินใหม่ทุกครั้งที่ระบบรีสตาร์ท. ตั้ง JWT_SECRET ใน Railway');
  return _secret;
};
