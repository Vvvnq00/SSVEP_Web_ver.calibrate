# ศูนย์รวมค่าตั้งต้นทั้งหมดของระบบ SSVEP-BCI & Fatigue
EEG_SAMPLING_RATE = 250
EEG_CHANNELS = ["Pz", "O1", "O2"]   # ช่อง 1–3 ของหมวก (ช่องที่ 4 ไม่ใช้)
EEG_BANDPASS_HZ = (4, 45)            # ใช้ทั้ง s3e1_bci_core.py, Stim Calibration และการทดลองจริง

# ตั้งค่าตัวกระตุ้น (ตรงตามไฟล์ Stimuli เดิม)
SINGLE_FREQS = [6, 7, 8, 13, 15]
MIXED_FREQS = [(6, 18), (7, 14), (8, 16), (13, 26), (15, 7.5)]

# รายชื่อเมธอดและโมเดลสำหรับอ่านจากไฟล์ Excel
FEATURE_METHODS = ["STFT", "PSD", "CWT", "DWT"]
ML_MODELS = ["SVM", "RF", "ANN", "KNN", "DT", "XGB", "NB"]
# ไฟล์ผล Personalized Stimulus Calibration (เขียนทับไฟล์เดียว: คนใหม่ต่อแถว / ID เดิมแทนที่แถวเดิม)
# ปล่อยเป็น None เพื่อใช้ค่าเริ่มต้น backend/data_exports/Calibrate_Stim.xlsx หรือใส่ path เต็มที่ต้องการ
CALIBRATION_XLSX_PATH = None
# ตั้งค่าเป็น True (หรือ env SSVEP_SIMULATE_EEG=1) เพื่อทดสอบหน้า Calibration ด้วยสัญญาณจำลองเมื่อไม่มีหมวก EEG
CALIBRATION_SIMULATE_EEG = False
# เกณฑ์ Pass ของ Stim Calibration: "z"   = z-score เทียบ Trial อื่นของคนเดียวกัน (ค่าเริ่มต้น = วิธีเดิม)
#                                   "snr" = SNR เทียบ bin รอบข้างใน Trial เดียวกัน (±2 bin ตาม FFTPSDDetectFinalFs2000.m, SNR ≥ 2.5)
# ทั้งสองแบบถูกคำนวณและบันทึกลง Excel ทุกครั้ง (ชีต Raw Trials: SNR, Pass_SNR, z-score, Pass_z)
CALIBRATION_PASS_METHOD = "z"

# ใช้ฐานข้อมูล MySQL + ระบบบัญชี/ทีมหรือไม่ (ตั้งใน backend/.env ด้วย USE_DATABASE=1 ก็ได้ — ค่าใน .env มีสิทธิ์เหนือกว่า)
#   False = ทำงานแบบเดิม: ไม่ต้องเข้าสู่ระบบ, ไม่ต่อ MySQL, ข้อมูลอยู่ที่ backend/data_exports/ (เห็นข้อมูลเก่า)
#   True  = เข้าสู่ระบบ + ทีม + MySQL, ข้อมูลแยกที่ backend/data_exports/teams/team_<id>/
USE_DATABASE = False
