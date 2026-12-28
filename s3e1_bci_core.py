"""Unicorn Core-4: EEG to LSL (Headless / Auto-Retry).

สตรีม LSL ที่ส่งออก
  - "Core4_EEG"     : กรองแล้ว 4–45 Hz + Bandstop 48–52 / 58–62 Hz (หน้าเว็บใช้คำนวณและแสดงกราฟ)
  - "Core4_EEG_RAW" : สัญญาณดิบ ยังไม่ผ่านตัวกรอง (ใช้บันทึกไฟล์ .mat สำหรับวิเคราะห์ภายหลัง)
ถ้า gpype รุ่นที่ติดตั้งไม่รองรับการต่อ source ไปหลายปลายทาง จะส่งเฉพาะ "Core4_EEG" (แจ้งในหน้าต่างนี้)
"""

import time
import gpype as gp

# ช่องสัญญาณที่ใช้: ช่อง 1 = Pz, ช่อง 2 = O1, ช่อง 3 = O2 (ตัด Fz / ช่องที่ 4 ออก)
# ส่งเข้า LSL เพียง 3 ช่อง — ถ้าเผลอส่งมา 4 ช่อง backend ก็ตัดช่องที่ 4 ทิ้งอีกชั้น (devices/unicorn_eeg.py)
CHANNEL_NAMES = ["Pz", "O1", "O2"]
MONTAGE = gp.Montage(CHANNEL_NAMES)

# ช่วงความถี่ใช้ค่าเดียวกันทั้งระบบ (Stim Calibration + การทดลองจริง + สคริปต์ .m): 4–45 Hz
BANDPASS_HZ = (4, 45)


if __name__ == "__main__":
    print(f"=== Unicorn Core-4 LSL Streamer (Pz, O1, O2 | Filtered {BANDPASS_HZ[0]}-{BANDPASS_HZ[1]} Hz + Notch) ===")
    print("กำลังเริ่มต้นระบบและค้นหาสัญญาณ Bluetooth (กด Ctrl+C เพื่อยกเลิก)...")

    send_raw = True   # ส่งสตรีมดิบเพิ่ม (ปิดอัตโนมัติถ้า gpype ไม่รองรับ)
    while True:
        p = gp.Pipeline()

        # 1. รับสัญญาณจาก Unicorn Core-4
        source = gp.BCICore(montage=MONTAGE, channel_selection=range(len(CHANNEL_NAMES)))

        # 2. ตัวกรองสัญญาณ (ตัด DC Offset และไฟบ้าน 50/60Hz เพื่อให้กราฟไม่ตกขอบ ±100 uV)
        bandpass = gp.Bandpass(f_lo=BANDPASS_HZ[0], f_hi=BANDPASS_HZ[1])
        notch50 = gp.Bandstop(f_lo=48, f_hi=52)
        notch60 = gp.Bandstop(f_lo=58, f_hi=62)

        # 3. ส่งสัญญาณที่กรองแล้วเข้า LSL (หน้าเว็บและ LabRecorder รับไปใช้งานได้ทันที)
        sender = gp.LSLSender(stream_name="Core4_EEG")

        # เชื่อมต่อสายสัญญาณ: source -> bandpass -> notch50 -> notch60 -> sender
        p.connect(source, bandpass)
        p.connect(bandpass, notch50)
        p.connect(notch50, notch60)
        p.connect(notch60, sender)

        # 4. สัญญาณดิบ (ไม่ผ่านตัวกรอง) ส่งเข้า LSL อีกสตรีม: source -> raw_sender
        if send_raw:
            try:
                raw_sender = gp.LSLSender(stream_name="Core4_EEG_RAW")
                p.connect(source, raw_sender)
            except Exception as e:
                print(f"[WARN] ส่งสตรีมดิบ 'Core4_EEG_RAW' ไม่ได้ ({e}) -> ส่งเฉพาะสตรีมที่กรองแล้ว")
                send_raw = False
                continue

        try:
            print("\n[STATUS] กำลังสแกนหาอุปกรณ์ Unicorn Core-4...")
            p.start()
            print("[CONNECTED] เชื่อมต่อสำเร็จ! กำลังส่งสัญญาณ EEG ที่กรองแล้วเข้า LSL ('Core4_EEG')"
                  + (" และสัญญาณดิบ ('Core4_EEG_RAW')" if send_raw else "") + "...")
            print("กด Ctrl+C เพื่อหยุดการทำงาน")

            while True:
                time.sleep(1)

        except ConnectionError:
            print("[NOT FOUND] หาอุปกรณ์ไม่เจอ! (กรุณาเช็กว่าเปิดสวิตช์หมวกและเปิด Bluetooth แล้ว)")
            print("[RETRY] จะลองค้นหาใหม่อีกครั้งใน 3 วินาที...")
            try:
                p.stop()
                p.close()
            except Exception:
                pass
            time.sleep(3)

        except KeyboardInterrupt:
            print("\n[STOPPED] หยุดการทำงานเรียบร้อยแล้ว")
            try:
                p.stop()
                p.close()
            except Exception:
                pass
            break

        except Exception as e:
            print(f"\n[ERROR] เกิดข้อผิดพลาด: {e}")
            try:
                p.stop()
                p.close()
            except Exception:
                pass
            if send_raw:
                # อาจเกิดจากการต่อ source ไป 2 ปลายทาง -> ลองใหม่แบบส่งเฉพาะสตรีมที่กรองแล้ว
                print("[RETRY] ลองใหม่โดยไม่ส่งสตรีมดิบ 'Core4_EEG_RAW'...")
                send_raw = False
                time.sleep(1)
                continue
            break