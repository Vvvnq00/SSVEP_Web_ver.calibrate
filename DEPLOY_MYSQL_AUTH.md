# ติดตั้ง MySQL + ระบบบัญชี/ทีม และเปิดใช้ผ่านอินเทอร์เน็ต

## สวิตช์เปิด/ปิด (ค่าเริ่มต้น = ปิด)
`backend/config.py` → `USE_DATABASE = False` หรือใส่ `USE_DATABASE=0/1` ใน `backend/.env` (ค่าใน .env มีสิทธิ์เหนือกว่า)
| | ปิด (0) | เปิด (1) |
|---|---|---|
| เข้าสู่ระบบ | ไม่ต้อง (เหมือนเดิม) | ต้อง — อีเมล + รหัสผ่าน |
| MySQL | ไม่ต่อ (ไม่ต้องติดตั้ง) | ต้องมี — เชื่อมไม่ได้ server ไม่เปิด |
| ที่เก็บข้อมูล | `backend/data_exports/` (เห็นข้อมูลเก่า) | `backend/data_exports/teams/team_<id>/` แยกตามทีม |
| หน้า 05 ตั้งค่า | แจ้งว่าปิดอยู่ | จัดการบัญชี/ทีม |

⚠ ข้อมูลที่เก็บตอน "ปิด" อยู่ใน `data_exports/` และไม่มีใน MySQL — ตอนเปิดใช้จะไม่เห็นในทีม
(คัดลอกโฟลเดอร์เข้า `teams/team_<id>/` ได้ตามข้อ 3; ตาราง MySQL จะมีข้อมูลเมื่อบันทึก/แก้ครั้งถัดไป)

## 1. ติดตั้ง MySQL (เครื่องเดียวกับ backend)
Windows: ติดตั้ง MySQL Community Server 8.x (หรือ MariaDB 10.6+) แล้วเปิด MySQL Command Line เป็น root:
```sql
CREATE DATABASE ssvep CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'ssvep'@'localhost' IDENTIFIED BY 'ตั้งรหัสผ่านยาวๆ';
GRANT ALL PRIVILEGES ON ssvep.* TO 'ssvep'@'localhost';
FLUSH PRIVILEGES;
```
ตารางทั้งหมดสร้างเองตอนเปิด server ครั้งแรก (ไม่ต้องรันสคริปต์)

## 2. ตั้งค่า backend
```bash
cd backend
pip install -r requirements.txt        # เพิ่ม sqlalchemy, pymysql, cryptography, bcrypt
copy .env.example .env                 # (macOS/Linux: cp .env.example .env)
```
แก้ `backend/.env`: `USE_DATABASE=1` และ `DB_PASSWORD` (ถ้า `127.0.0.1` เข้าไม่ได้แต่ `localhost` ได้ ให้ใช้ `DB_HOST=localhost` — ตรวจด้วย `python check_db.py`) แล้วเปิด server ตามเดิม (`python main.py`)
ถ้าเชื่อม MySQL ไม่ได้ server จะหยุดพร้อมข้อความบอกสาเหตุ

> อย่าส่งไฟล์ `.env` ให้คนอื่นหรือขึ้น git — มีรหัสผ่านฐานข้อมูลและอีเมล

## 3. เข้าใช้ครั้งแรก
เปิด `http://127.0.0.1:8000` → ถูกพาไปหน้า `login.html` → **สมัครบัญชีใหม่** (อีเมล, ชื่อผู้ใช้, รหัสผ่าน ≥ 8 ตัว, ชื่อทีม)
→ ขั้นที่ 2 ใส่อีเมลสมาชิก (ข้ามได้) → เข้าระบบ

- สมาชิกที่ถูกเชิญ: สมัคร/เข้าระบบด้วย **อีเมลเดียวกับที่ถูกเชิญ** → เห็นคำเชิญ → ตอบรับ
  (ไม่มีอีเมลเชิญส่งออกไป ตามที่เลือกข้อ 10 แบบที่ 1 — ผู้เชิญควรแจ้งเขาเองว่าเชิญแล้ว)
- 1 คนอยู่ได้หลายทีม — สลับทีมที่หัวเว็บ (ข้อมูลแยกตามทีม)
- ข้อมูลเก่าใน `backend/data_exports/` ไม่ถูกย้าย (ตามที่ตกลง) ข้อมูลใหม่อยู่ที่ `backend/data_exports/teams/team_<id>/`
  ถ้าภายหลังอยากให้ทีมใดเห็นข้อมูลเก่า ให้ปิด server แล้วคัดลอกโฟลเดอร์ `calibration/ participants/ recordings/`
  และไฟล์ `eye_calibration.csv` ไปไว้ใน `teams/team_<id>/` (ข้อมูลใน MySQL จะเริ่มมีเมื่อบันทึกครั้งถัดไป)

## 4. ลืมรหัสผ่าน (ต้องตั้ง SMTP)
ใส่ใน `.env`: `SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM` และ `APP_BASE_URL` (URL ที่ผู้ใช้เปิดเว็บ)
- Gmail: SMTP_HOST=smtp.gmail.com, SMTP_PORT=587, ใช้ "App password" ของบัญชี (ต้องเปิด 2-Step Verification)
- ยังไม่ตั้ง SMTP: ลิงก์รีเซ็ตจะพิมพ์ที่หน้าต่าง console ของ server (ผู้ดูแลคัดลอกให้ผู้ใช้ได้)
- ลิงก์ใช้ได้ 60 นาที ครั้งเดียว; ตั้งรหัสใหม่แล้วทุกเครื่องที่เข้าระบบไว้จะออกจากระบบ

## 5. เปิดใช้ผ่านอินเทอร์เน็ต (ต้องเป็น HTTPS)
ให้ backend ฟังที่ 127.0.0.1:8000 เหมือนเดิม แล้วใช้ reverse proxy ทำ HTTPS ด้านหน้า

**Caddy** (ออกใบรับรองให้อัตโนมัติ) — `Caddyfile`:
```
ssvep.example.ac.th {
    reverse_proxy 127.0.0.1:8000
}
```
**nginx** — ต้องส่ง Host เดิมและรองรับ WebSocket:
```
location / {
    proxy_pass http://127.0.0.1:8000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
}
```
แล้วตั้งใน `.env`: `COOKIE_SECURE=1`, `TRUST_PROXY=1`, `APP_BASE_URL=https://ssvep.example.ac.th`

ข้อควรรู้
- หมวก EEG / LSL / กล้อง / จออาสาสมัคร ยังต้องอยู่ที่เครื่องที่รัน backend — เปิดจากที่อื่นได้เพื่อดูข้อมูล, จัดการทีม, ดาวน์โหลดไฟล์
  แต่การทดลองจริงต้องทำที่เครื่องนั้น (เบราว์เซอร์ต้องเปิดผ่าน HTTPS หรือ 127.0.0.1 จึงจะใช้กล้องได้)
- ระบบเชื่อมหมวกได้ทีละ 1 การทดลอง — ถ้าสมาชิกสองคนกดเริ่มพร้อมกันจากสองเครื่อง สัญญาณจะเป็นชุดเดียวกัน
- เปิดพอร์ต 443 เท่านั้น อย่าเปิดพอร์ต 8000 และ 3306 (MySQL) ออกอินเทอร์เน็ต
- สำรองข้อมูล: `mysqldump -u ssvep -p ssvep > backup.sql` + คัดลอกโฟลเดอร์ `backend/data_exports/teams/`

## 6. ความปลอดภัยที่ทำไว้
- รหัสผ่านเก็บเป็น bcrypt (rounds 12) ไม่มีใครอ่านรหัสจริงได้ แม้แต่ผู้ดูแลฐานข้อมูล
- cookie เข้าระบบเป็น HttpOnly + SameSite=Lax (+ Secure เมื่อใช้ HTTPS); ฐานข้อมูลเก็บเฉพาะ sha256 ของ token; อายุ 14 วัน (`SESSION_DAYS`)
- ทุก API / WebSocket / หน้าหลัก ต้องเข้าระบบ; ตรวจ Origin ของคำสั่งที่แก้ข้อมูลและ WebSocket (กันเว็บอื่นแอบสั่ง)
- ข้อมูลแยกตามทีมทั้งไฟล์และ DB; ปลอม cookie ทีมไม่ได้ (ตรวจสมาชิกทุก request)
- เข้าระบบผิด 8 ครั้งใน 15 นาที (ต่อ IP+อีเมล) ถูกพักชั่วคราว; "ลืมรหัสผ่าน" ไม่บอกว่าอีเมลมีบัญชีหรือไม่
- เปิดหน้าเว็บจากไฟล์โดยตรง (file://) ใช้กับระบบบัญชีไม่ได้แล้ว — เปิดผ่าน server เท่านั้น

## ตารางในฐานข้อมูล
| ตาราง | เก็บอะไร |
|---|---|
| users | อีเมล (ใช้เข้าระบบ), ชื่อผู้ใช้, bcrypt hash |
| auth_sessions, password_resets | การเข้าระบบ / ลิงก์รีเซ็ต (เก็บ hash) |
| teams, memberships | ทีม, เจ้าของทีม, สมาชิก |
| invitations | คำเชิญ (pending / accepted / declined / cancelled) |
| participants | อาสาสมัครของแต่ละทีม (อายุ, เพศ, feedback, calibrate ก่อน, อยู่ในถังขยะ) |
| calibration_trials | ผล Stim Calibration ราย Trial (PSD, SNR, z, ผลทั้ง 2 เกณฑ์, refresh/เฟรมตก, path ไฟล์ CSV ดิบ) |
| calibration_results | Best Stim / ผลสุดท้ายรายความถี่, ล็อก, δ |
| experiment_sessions | การทดลองที่กดบันทึก + path ไฟล์ Excel รายงาน |
| trial_logs | ทุก trial (เป้า, ผลทำนาย, ถูก/ผิด, PERCLOS, refresh, ความถี่จริง + ข้อมูลเต็มเป็น JSON) |
| fatigue_ratings | คะแนนความล้าจิตใจ/ตา ทุก 5 trial, PERCLOS, ระดับ EEG, ทำต่อ/พัก, เวลาพัก |
| data_files | path ของไฟล์สัญญาณ (.mat / .csv) และรายงาน (ตัวไฟล์อยู่บนดิสก์) |
