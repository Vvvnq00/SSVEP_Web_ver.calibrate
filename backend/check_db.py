"""
check_db.py — ตรวจว่า backend อ่านค่า MySQL จาก .env ได้อะไร แล้วลองเชื่อมต่อจริง
วิธีใช้ (ในโฟลเดอร์ backend):  python check_db.py
ไม่แสดงรหัสผ่านจริง — แสดงแค่ความยาว ตัวแรก/ตัวสุดท้าย และอักขระแปลก ๆ ที่ซ่อนอยู่
"""
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ENV = HERE / ".env"

print("=" * 60)
print(f"Python       : {sys.executable}")
print(f"ไฟล์ .env     : {ENV}")
if not ENV.exists():
    print("  ✗ ไม่พบไฟล์ .env ในโฟลเดอร์นี้")
    others = [p.name for p in HERE.iterdir() if p.name.lower().startswith(".env")]
    print(f"  ไฟล์ที่ขึ้นต้นด้วย .env ในโฟลเดอร์นี้: {others or '(ไม่มี)'}")
    sys.exit(1)

raw = ENV.read_bytes()
if raw.startswith(b"\xef\xbb\xbf"):
    print("  ⚠ ไฟล์บันทึกแบบ UTF-8 with BOM (ใช้ได้ แต่แนะนำ UTF-8 ธรรมดา)")
if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
    print("  ✗ ไฟล์บันทึกแบบ UTF-16/Unicode — เปิดด้วย Notepad แล้ว Save As เลือก Encoding: UTF-8")
    sys.exit(1)

# ค่าที่ตั้งไว้ใน environment จะมีสิทธิ์เหนือ .env
for k in ("DATABASE_URL", "DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD"):
    if os.environ.get(k):
        print(f"  ⚠ มีตัวแปร {k} ตั้งไว้ใน Windows/PowerShell อยู่แล้ว -> ระบบจะใช้ค่านั้นแทน .env")

sys.path.insert(0, str(HERE))
from services import db  # noqa: E402  (โหลด .env แบบเดียวกับ server)

host = os.environ.get("DB_HOST", "127.0.0.1")
port = int(os.environ.get("DB_PORT", "3306"))
name = os.environ.get("DB_NAME", "ssvep")
user = os.environ.get("DB_USER", "ssvep")
pw = os.environ.get("DB_PASSWORD", "")
print(f"DB_HOST      : {host!r}")
print(f"DB_PORT      : {port}")
print(f"DB_NAME      : {name!r}")
print(f"DB_USER      : {user!r}")
odd = [f"U+{ord(c):04X}" for c in pw if not (c.isascii() and c.isprintable()) or c == " "]
print(f"DB_PASSWORD  : ยาว {len(pw)} ตัว, ขึ้นต้น {pw[:1]!r} ลงท้าย {pw[-1:]!r}"
      + (f", มีอักขระแปลก/ช่องว่าง {odd}" if odd else ""))
if not pw:
    print("  ✗ DB_PASSWORD ว่าง")
if any("\u0e00" <= c <= "\u0e7f" for c in pw):
    print("  ✗ รหัสผ่านเป็นภาษาไทย — น่าจะยังเป็นข้อความตัวอย่างจาก .env.example")
if os.environ.get("DATABASE_URL"):
    print(f"DATABASE_URL : ตั้งไว้ -> ใช้ค่านี้แทน DB_* ทั้งหมด ({db.database_url().split('@')[-1]})")

print("-" * 60)
import pymysql  # noqa: E402

for h in dict.fromkeys([host, "127.0.0.1", "localhost"]):
    try:
        conn = pymysql.connect(host=h, port=port, user=user, password=pw, connect_timeout=5)
        cur = conn.cursor()
        cur.execute("SELECT VERSION(), CURRENT_USER(), @@port")
        ver, cu, p = cur.fetchone()
        cur.execute("SHOW DATABASES LIKE %s", (name,))
        has_db = cur.fetchone() is not None
        print(f"✓ host={h}: เชื่อมได้ — server {ver} (port {p}), เข้าเป็น {cu}, "
              f"ฐานข้อมูล {name}: {'มี' if has_db else 'ไม่มี/ไม่มีสิทธิ์'}")
        conn.close()
    except Exception as e:
        print(f"✗ host={h}: {e}")
print("=" * 60)
