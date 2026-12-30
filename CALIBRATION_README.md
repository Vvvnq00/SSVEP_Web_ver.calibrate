# Personalized Stimulus Calibration — คู่มือย่อ

## ใช้งาน
1. หน้าลงทะเบียน เลือก **Stim Calibration**:
   - **Calibrate ก่อนการกระตุ้น** → ไปแท็บ Stim Calibration อัตโนมัติ, การกระตุ้นจริงใช้ตัวกระตุ้นตามผล Calibration (Personalized 1 เงื่อนไข)
   - **ไม่มี Calibrate ก่อนการกระตุ้น** → ไปแท็บ Monitor อัตโนมัติ, การกระตุ้นจริงใช้รูปแบบเดิม 6 เงื่อนไข
2. เปิดหน้าจออาสาสมัคร (จอที่ 2) แล้วกด **Spacebar ที่จออาสาสมัคร** = ขยายเต็มจอ + เริ่ม Calibrate (เหมือนแท็บ Monitor)
   - หรือกด "เปิดจอที่ 2 ↗" ที่ภาพจำลองจออาสาสมัคร (แสดงจออาสาสมัครเต็มจอจากหน้าหลัก) แล้วกด Spacebar
   - ลำดับต่อ Trial: **Stim 6 s → ให้คะแนน 1–5** (ไม่มี + / Baseline) × 30 Trials
   - อาสาสมัครกดเลข 1–5 หรือคลิก ผู้วิจัยกรอกแทนได้จากแผงควบคุม | ระหว่าง Calibrate สลับแท็บไม่ได้
3. **Best Stim ตัดสินจากหน้าต่าง 0–6 s ทั้งหมด**: ตัวที่ Pass (SNR ≥ 2.5) → Δ PSD ≤ δ → Preference สูงสุด → PSD สูงสุด (ถ้าไม่มีตัวที่ Pass = Recalibrate)
   - แก้ Preference / ติ๊ก "ไม่พิจารณา" / ปรับ δ แล้วผลอัปเดตทันที
   - Recalibrate → ปุ่ม "Calibrate x Hz ใหม่" | Retest → ปุ่ม "Retest ตัวที่เสมอ" | ↻ ทดสอบซ้ำราย Trial
4. (โหมด Calibrate ก่อนการกระตุ้น) ได้ครบ 5 ความถี่ → ระบบตั้งค่า Personalized ให้เอง → ไปแท็บ Monitor แล้วกด Spacebar ที่จออาสาสมัคร
   การกระตุ้นจริงยังเป็นลำดับเดิม: + → Cue → Stim

## ไฟล์ตัวกระตุ้น (แยก 2 ไฟล์)
- `frontend/js/calib_stimulus_engine.js` — ตัวกระตุ้นตอน Calibrate (ตัวเดียวกลางจอ, ไม่มี +) ปรับขนาดที่ `CALIB_SIZE_RATIO`
- `frontend/js/stimulus_engine.js` — ตัวกระตุ้นจริง (5 ตำแหน่ง, + → Cue → Stim) ปรับขนาดที่ `STIM_SIZE_RATIO`
- ค่าเป็นสัดส่วนความกว้างจอ (0.075 = 7.5%) — แก้แล้วเพิ่มเลข `?v=` ของไฟล์นั้นใน `subject_display.html` และกด Ctrl+F5

## วิธีคำนวณ (backend/services/ssvep_psd.py — ตาม FFT_PSD_Classification_SecondEven.m)
- สัญญาณ O1/O2 เฉลี่ย ลบค่าเฉลี่ย → pwelch (Hamming ยาว len/4 คู่ ≥256, overlap 50%, nfft = max(512, 2^nextpow2(len)))
- คะแนนคลาส = MAX ของ PSD ช่วง ±2 bin รอบทุกฮาร์มอนิก (1–3) ของทุกความถี่ในคลาส ที่อยู่ในช่วง 4–30 Hz แล้วเฉลี่ย
  (สคริปต์ใช้ 4–45 Hz ที่ Fs 2000 Hz; ระบบนี้ Fs 250 Hz และสัญญาณผ่าน Bandpass 1–30 Hz จึงตั้ง 4–30 Hz — แก้ได้ที่ FREQ_RANGE)
- **PSD Peak** = คะแนนความถี่เป้าหมาย (หน้าต่าง 0–6 s)
- **Noise** = ค่าเฉลี่ย PSD ของ bin รอบข้างแต่ละฮาร์มอนิก (พ้น main lobe ≈1.46 Hz ออกไปอีก 1.5 Hz, ไม่นับ bin ใกล้ฮาร์มอนิกของความถี่ที่กระตุ้น) | **SNR** = PSD Peak ÷ Noise
- **PSD Threshold** = 2.5 × Noise → Pass ⇔ SNR ≥ 2.5 (ปรับได้ที่ SNR_MIN / SNR_RING_HZ ใน backend/services/ssvep_psd.py)
  (Fundamental 5 คลาส / Mix 5 คลาส) → Pass ⇔ จำแนกถูก (Classification แบบในสคริปต์)
- **PSD 0-2s / 2-4s / 4-6s** = คะแนนคลาสเป้าหมายในช่วงแยกละ 2 วินาที เขียนลงคอลัมน์ E / F / G ของชีต PSD 2-4-6s
- ส่วน Calibration ไม่คำนวณ/ไม่แสดง ITR แล้ว (ชีต Raw Trials คอลัมน์ V เปลี่ยนเป็น SNR)
- หน่วย µV²/Hz ไม่แปลง dB และไม่ Normalize

## ไฟล์ Excel
- ไฟล์เดียว: `backend/data_exports/Calibrate_Stim.xlsx` (เปลี่ยนได้ที่ `CALIBRATION_XLSX_PATH` ใน `backend/config.py`)
- เทมเพลต: `backend/templates/Calibrate_Stim_template.xlsx` (Result_Calibrate_Stim) 5 ชีต:
  Best Stim | Calibration | PSD 2-4-6s | Summary Stimulation | Raw Trials
- สี StimID ในชีต Best Stim: Dot80Fun #93c47d, Dot80Mix #d9ead3, Dot160Fun #f6b26b, Dot160Mix #fce5cd, CBFun #6fa8dc, CBMix #cfe2f3
- คนใหม่ต่อแถวท้าย / Participant_ID เดิมแทนที่เฉพาะแถวของคนนั้น / ไม่มีสูตร มีแต่ค่า (เปิดได้ใน Excel)
- ข้อมูลจริงเก็บเป็น JSON รายคนที่ `backend/data_exports/calibration/participants/` แล้วสร้าง Excel ใหม่จากไฟล์เหล่านี้ทุกครั้ง
  (แก้ในไฟล์ Excel ด้วยมือ ค่าที่แก้จะถูกเขียนทับในการบันทึกครั้งถัดไป)
- ก่อนเขียนทับจะสำรองเป็น `Calibrate_Stim.bak.xlsx`; ถ้าไฟล์เปิดค้างใน Excel ระบบจะรอและบันทึกให้เองเมื่อปิดไฟล์

## ทดสอบระบบโดยไม่มีหมวก EEG
ตั้ง `CALIBRATION_SIMULATE_EEG = True` ใน `backend/config.py` (หรือ env `SSVEP_SIMULATE_EEG=1`)
— **ปิดก่อนเก็บข้อมูลจริง**


## รหัสอาสาสมัคร / กราฟ EEG (รอบแก้ล่าสุด)
- หน้าลงทะเบียน: ช่องรหัสว่าง (มีแค่ "SUB-") กดไปต่อไม่ได้ | รหัสที่มีอยู่แล้ว (ผล Calibration หรือไฟล์รายงาน) เตือนทันทีใต้ช่อง และถามยืนยันตอนกดไปต่อ — ดึงรายชื่อจาก `GET /api/subjects/registered`
- กราฟ EEG: backend ส่งทุก sample ใหม่ (`samples`) ในแพ็กเก็ต EEG_DATA, js/monitor_charts.js เริ่มวาดเองตอนโหลดหน้า และวาดทั้งแท็บ Monitor (#eeg-canvas) และแท็บ Stim Calibration (#stimcal-eeg-canvas)

## ช่องสัญญาณ / ตัวกรอง / Feedback (รอบแก้ล่าสุด)
- ช่องสัญญาณทั้งระบบ = **Pz, O1, O2** (ช่อง 1–3 ของหมวก) — ตัด Fz ออก; ถ้าสตรีมส่งมา 4 ช่อง ช่องที่ 4 ถูกตัดทิ้งที่ `devices/unicorn_eeg.py` (CHANNEL_REORDER_INDICES = [0, 1, 2])
- `s3e1_bci_core.py`: Montage ["Pz", "O1", "O2"], channel_selection = 3 ช่อง, Bandpass **4–45 Hz** + Bandstop 48–52 / 58–62 Hz
- ช่วงคำนวณ 4–45 Hz เท่ากันทั้ง Stim Calibration และการทดลองจริง (`ssvep_psd.FREQ_RANGE`), สัญญาณที่ใช้ = ค่าเฉลี่ย O1/O2
- การทดลองจริง: `services/ssvep_classify.py` คำนวณ PSD, FFT, CCA, FBCCA ตามสคริปต์ .m ทุก Trial — **Feedback ใช้ PSD** อีก 3 วิธีบันทึกในไฟล์รายงาน (ชีต Trial_Log คอลัมน์ `<วิธี>_Pred_Target / _Pred_Freq_Hz / _Score / _Correct_0_1`)
- หน้าต่างวิเคราะห์ = ช่วงกระตุ้นตามช่อง "กระตุ้น (วิ)" (ค่าเริ่มต้น 6 วินาที) บันทึกความยาวจริงใน `Analysis_Window_Sec`
- แก้ลำดับเวลา: หน้าเว็บส่ง TRIAL_END → รอผลของรอบนั้น (สูงสุด 2 วินาที) → จึงแสดง Feedback
- สัญญาณดิบของทุก Trial ใน Stim Calibration ถูกเก็บที่ `backend/data_exports/calibration/raw_eeg/<รหัส>/TrXX_<StimID>_<freq>Hz.csv` (time_s, Pz, O1, O2) และหน้าต่าง console ของ backend พิมพ์บรรทัด `[Calib RAW]` แสดง SNR แยกรายช่องทุก Trial

## บันทึกสัญญาณต่อเนื่อง (ไฟล์ .mat + CSV)
- เริ่มอัตโนมัติเมื่อกดเริ่ม Stim Calibration / เริ่มการกระตุ้นจริง และปิดไฟล์เมื่อจบ หยุด เริ่มใหม่ หรือปิดหน้าเว็บ (พักชั่วคราว = ไฟล์เดิม มีเหตุการณ์ IDLE)
- โฟลเดอร์: `backend/data_exports/recordings/<รหัส>/calibration/` และ `.../stimulation/` (1 ไฟล์ต่อ 1 รอบ Calibrate / 1 เงื่อนไข)
- ในไฟล์ .mat: `eeg_raw` (ไม่ผ่านตัวกรอง, จากสตรีม `Core4_EEG_RAW`), `eeg_filt` (4–45 Hz + notch), `t_raw`, `t_filt` (วินาที), `fs`, `channels` = {Pz, O1, O2}, `events` (time_s, sample_raw, sample_filt, type, trial, target_pos, target_freq, condition, tr_id, stim_id, freq_base, freq_harmonic, freq_type, note), `meta`
- ระหว่างบันทึกเขียน `_raw.csv`, `_filtered.csv`, `_events.csv` ต่อท้ายตลอด (ข้อมูลไม่หายถ้าโปรแกรมปิดกลางคัน)
- MATLAB: `S = load(file); ev = struct2table(S.events); on = ev.sample_raw(strcmp(ev.type,"STIM")); seg = S.eeg_raw(on(1):on(1)+6*S.fs-1, :);`
- สตรีมดิบมาจาก `s3e1_bci_core.py` (ต่อ source ไป LSLSender ตัวที่ 2) — ถ้า gpype ไม่รองรับ จะส่งเฉพาะสตรีมที่กรองแล้ว และไฟล์มี `raw_available = 0`

## เกณฑ์ Pass ของ Stim Calibration (แนวทาง ก.)
- PSD Peak ของ Trial (หน้าต่าง 0–6 s) เทียบกับค่าคลาสเดียวกันใน Trial อื่นของคนเดียวกันที่ไม่ได้กระตุ้นความถี่นั้น (ต่างความถี่หลัก และฮาร์มอนิกไม่ใกล้กันเกิน 0.6 Hz; ต้องมี ≥ 8 Trials)
- z = (ln PSD − mean ln null) / sd ln null → Pass เมื่อ z ≥ 2 (PSD Threshold = exp(mean + 2·sd)) — ปรับได้ที่ Z_MIN ใน calibration_logic.py และ stim-calibration.js
- แต่ละ Trial เก็บ `class_scores` (F6…F15, M6…M15); ข้อมูลรุ่นก่อนคำนวณย้อนหลังจาก raw_eeg/*.csv อัตโนมัติตอนเปิดเซิร์ฟเวอร์
- ตาราง/Excel: คอลัมน์ SNR เปลี่ยนเป็น z-score

### ทางเลือก: SNR เทียบ bin รอบข้างใน Trial เดียวกัน (เพิ่ม 2026-12-28)
- ตั้งที่ `backend/config.py`: `CALIBRATION_PASS_METHOD = "z"` (ค่าเริ่มต้น = แนวทาง ก.) หรือ `"snr"`
- SNR = PSD ที่ความถี่เป้า (MAX ±2 bin รอบฮาร์มอนิก 1–3, pwelch Hamming ยาว len/4 ≥ 256, overlap 50%, nfft = max(512, 2^nextpow2)) ÷ noise จาก bin รอบข้างใน Trial เดียวกัน (วงแหวน 1.5 Hz นอก main lobe) — ตาม FFTPSDDetectFinalFs2000.m
- Pass เมื่อ SNR ≥ 2.5 (`ssvep_psd.SNR_MIN`) → PSD Threshold = 2.5 × noise
- ทั้ง 2 วิธีคำนวณทุกครั้ง: ชีต Raw Trials มีคอลัมน์ SNR, Pass_SNR, Pass_z, Pass_Method (วิธีที่ใช้ตัดสินจริง)
- Python (calibration_logic.py) และหน้าเว็บ (stim-calibration.js) ให้ผลตรงกันทุก Trial (ทดสอบกับ SUB-1)

### Recalibrate สูงสุด 2 รอบ แล้ว Fallback (เพิ่ม 2026-12-28)
- ความถี่ที่ไม่มี Pass Recalibrate ได้ 2 รอบ (MAX_RECAL_ROUNDS); ครบแล้วยังไม่ผ่าน → เลือกรูปแบบที่ z เฉลี่ยทุกรอบสูงสุด
  (ต่าง ≤ δ → Preference สูงสุด → SNR เฉลี่ยสูงสุด) ป้าย "Fallback"; z เฉลี่ย < 1 = "⚠ ไม่มี SSVEP ชัด"
- ผลทุกครั้งที่วัดเก็บใน trial["history"]
- ลำดับ Trial สุ่มแยกรายคน (ความถี่เดียวกันไม่ติดกัน) เก็บใน record["trial_order"]; ลำดับที่วัดจริง = trial["last_seq"]

## แท็บ 04 ข้อมูลอาสาสมัคร
- ทะเบียนกลาง `data_exports/participants/<รหัส>.json` (บันทึกเมื่อกดลงทะเบียน; แก้ได้เฉพาะ อายุ เพศ ฟีดแบ๊ก โหมด Calibrate)
- ดูวันที่ทดลอง, Calibrate ตัวกระตุ้น, Calibrate PERCLOS, ความแม่นยำ / ITR / PERCLOS รายเงื่อนไข, คะแนนความล้าที่ผู้ใช้ให้ (ทุก 5 รอบ + ครั้งสุดท้าย)
- ดาวน์โหลด: ทั้งหมด (.zip) / เฉพาะที่เลือก (.zip) / ทีละไฟล์
- ลบ: ทั้งคน หรือเลือกไฟล์ → ย้ายไป `data_exports/_trash/` กู้คืนได้ ลบถาวรอัตโนมัติเมื่อครบ 30 วัน
- รายงานการทดลองมีชีต ITR_Condition / ITR_Block / ITR_Target / ITR_Overall และคอลัมน์ ITR สะสมใน Trial_Log

## แท็บ 04 ข้อมูลอาสาสมัคร (ปรับปรุง 2026-12-22)
- หน้ารายชื่อ: รหัส • ข้อมูลลงทะเบียน • วันที่ทดลอง • แก้ไขล่าสุด • ไฟล์ • ขนาด — คลิกแถวเพื่อเปิดหน้ารายละเอียดของคนนั้น
- "ดาวน์โหลดข้อมูลทุกคน (.zip)" → `GET /api/participants/zip-all` (โฟลเดอร์ต่อคน + `_shared/` + `participants_summary.csv`)
- ไฟล์รวม (Calibrate_Stim.xlsx, eye_calibration.csv) → `GET /api/shared-files/{name}`
- ทุกการลบมีป็อปอัพยืนยัน; ถังขยะ: กู้คืน / ลบถาวร (`DELETE /api/trash/{id}`) / ลบถาวรทั้งหมด (`DELETE /api/trash`)
- ปุ่มส่งออก CSV ในแท็บ 03 / ITR และปุ่ม Calibrate_Stim.xlsx ในแท็บ Stim Calibration ถูกเอาออก — ข้อมูลเดียวกันอยู่ในรายงาน .xlsx (ชีต Trial_Log, ITR_*) และไฟล์รวมในแท็บ 04
- โค้ด API ข้อมูลอาสาสมัครย้ายไป `backend/routes/participants.py`; ตรรกะไฟล์อยู่ใน `backend/services/participant_data.py`

## โมเดลความล้า + ล็อก Best Stim + หยุดเมื่อสัญญาณหาย (2026-12-25)
ดูรายละเอียดใน CHANGES_20261225.md
- โมเดล: `backend/services/fatigue_online.py` (ต่อระบบ) + `online_fatigue.py` + `cwt_py.py` + JSON ค่าตั้ง
- ต้องมีสตรีม `Core4_EEG_RAW` (จาก s3e1_bci_core.py) ถ้าไม่มี ระบบใช้ `Core4_EEG` แทนและบันทึกไว้ในคอลัมน์ Signal_Source
- กลุ่ม baseline ของโมเดล = ทุก 30 trial (Block_No 1–6 และ 7–12) ส่วน Block_No ใน Excel ยังเป็นทุก 5 trial เหมือนเดิม
