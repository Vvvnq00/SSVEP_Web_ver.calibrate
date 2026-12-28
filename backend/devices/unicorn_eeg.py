import time
import math
import random
import threading
from collections import deque
import numpy as np

try:
    from services.ssvep_classify import classify_window, FEEDBACK_METHOD
except Exception:  # pragma: no cover
    from ssvep_classify import classify_window, FEEDBACK_METHOD

try:
    from pylsl import StreamInlet, resolve_byprop, local_clock
except ImportError:
    StreamInlet = None
    resolve_byprop = None
    local_clock = time.monotonic

DATA_GAP_S = 0.2   # ช่องว่างของข้อมูลในหน้าต่างเกินนี้ = "สัญญาณขาดระหว่าง trial"

def _open_inlet(info):
    """เปิด inlet พร้อม clock sync + dejitter (timestamp ตรงกับนาฬิกาเครื่องสำหรับการบันทึก/เหตุการณ์)"""
    try:
        from pylsl import proc_clocksync, proc_dejitter
        return StreamInlet(info, max_buflen=360, processing_flags=proc_clocksync | proc_dejitter)
    except Exception:
        return StreamInlet(info, max_buflen=360)


FS = 250  # Sampling rate ของ Unicorn Hybrid Black (250 Hz)

# ลำดับช่องสัญญาณที่ใช้งานทั้งระบบ: ช่อง 1 = Pz, ช่อง 2 = O1, ช่อง 3 = O2 (ตัด Fz ออกแล้ว)
EEG_CHANNELS = ["Pz", "O1", "O2"]

# index ของช่องที่ใช้จากสตรีม LSL — ถ้าสตรีมส่งมา 4 ช่อง ช่องที่ 4 (index 3) จะถูกตัดทิ้ง ไม่นำมาคำนวณ
CHANNEL_REORDER_INDICES = [0, 1, 2]

TARGET_FREQS = {
    "top-center": [7.0, 14.0],
    "center-right": [8.0, 16.0],
    "center-bottom": [13.0, 26.0],
    "center-left": [6.0, 18.0],
    "center": [15.0, 7.5]
}


class UnicornEEGDevice:
    recorder = None   # SessionRecorder (ตั้งค่าจาก main.py) — รับสัญญาณที่กรองแล้วไปบันทึกต่อเนื่อง
    fatigue_engine = None   # FatigueEngine (ตั้งค่าจาก main.py) — ใช้สตรีมนี้แทนเมื่อไม่มีสตรีมดิบ
    def __init__(self):
        self.inlet = None
        self.device_name = None
        self.is_connected = False
        self.mode = "DISCONNECTED"
        self.latest_sample = [0.0] * len(EEG_CHANNELS)
        self.latest_quality = [0] * len(EEG_CHANNELS)
        # บัฟเฟอร์หน้าต่าง 1 วินาที (250 samples) สำหรับประเมินคุณภาพสัญญาณจริง
        self.quality_window = deque(maxlen=FS)
        self.trial_buffer = []
        self.trial_ts = []
        self.trial_t0 = None
        self.last_capture_gap = {"data_gap": False, "max_gap_s": None}
        self.last_data_time = None   # time.monotonic() ตอนได้รับ sample ล่าสุด
        self.is_recording_trial = False
        self._lock = threading.Lock()
        # บัฟเฟอร์สำหรับกราฟบนเว็บ: เก็บทุก sample (ไม่ใช่แค่ค่าล่าสุด) + ตัวนับลำดับ
        self.display_buffer = deque(maxlen=FS * 2)
        self.display_seq = 0

    def connect(self, allow_simulation=False, serial_id=None):
        """เชื่อมต่อสตรีมสัญญาณ LSL ชื่อ 'Core4_EEG' ที่ส่งมาจาก gpype"""
        if self.mode == "UNICORN_LIVE" and self.is_connected:
            return True

        if resolve_byprop is not None:
            try:
                print("[Unicorn EEG] กำลังค้นหาสตรีม LSL 'Core4_EEG'...")
                streams = resolve_byprop("name", "Core4_EEG", timeout=3.0)
                if streams:
                    self.inlet = _open_inlet(streams[0])
                    self.device_name = "Core4_EEG (LSL: Pz, O1, O2)"
                    self.is_connected = True
                    self.mode = "UNICORN_LIVE"
                    threading.Thread(target=self._acquisition_loop, daemon=True).start()
                    print(f"[Unicorn EEG] เชื่อมต่อ LSL สำเร็จ: {self.device_name}")
                    return True
            except Exception as e:
                print(f"[Unicorn EEG] เชื่อมต่อ LSL ไม่สำเร็จ: {e}")

        if not allow_simulation:
            self.is_connected = False
            self.mode = "DISCONNECTED"
            raise ConnectionError("ไม่พบสตรีม LSL 'Core4_EEG' กรุณารันไฟล์ s3e1_bci_core.py ก่อน")

        self.is_connected = True
        self.mode = "SIMULATION"
        print("[Unicorn EEG] ยังไม่พบสตรีม LSL กำลังทำงานในโหมด SIMULATION และรอเชื่อมต่ออัตโนมัติ...")
        threading.Thread(target=self._auto_reconnect_loop, daemon=True).start()
        return True

    def _auto_reconnect_loop(self):
        """วนค้นหาสตรีม 'Core4_EEG' ในเบื้องหลังทุก 2 วินาทีจนกว่าหมวกจะพร้อม"""
        while self.mode == "SIMULATION" and resolve_byprop is not None:
            try:
                streams = resolve_byprop("name", "Core4_EEG", timeout=1.5)
                if streams:
                    self.inlet = _open_inlet(streams[0])
                    self.device_name = "Core4_EEG (LSL: Pz, O1, O2)"
                    self.is_connected = True
                    self.mode = "UNICORN_LIVE"
                    threading.Thread(target=self._acquisition_loop, daemon=True).start()
                    print(f"[Unicorn EEG] สลับเข้าสู่โหมดหมวกจริงสำเร็จ: {self.device_name}")
                    break
            except Exception:
                pass
            time.sleep(2.0)

    def _compute_real_signal_quality(self, window_arr: np.ndarray):
        """
        ประเมินคุณภาพสัญญาณจริง (0-100%) จากหน้าต่างข้อมูล 1 วินาทีล่าสุด (250 samples)
        - Flatline / อิเล็กโทรดไม่สัมผัสผิว (RMS < 1.0 uV) -> คุณภาพต่ำ
        - สัญญาณ EEG ปกติ (RMS 3 - 45 uV และ Peak-to-Peak < 150 uV) -> คุณภาพสูง (85-100%)
        - สัญญาณรบกวนแรง / ขยับศีรษะ / อิเล็กโทรดหลวม (RMS > 50 uV) -> คุณภาพลดลงตามความแรงของ Noise
        """
        if window_arr.shape[0] < 50:
            return [0] * len(EEG_CHANNELS)

        qualities = []
        for ch in range(len(EEG_CHANNELS)):
            sig = window_arr[:, ch]
            sig_centered = sig - np.mean(sig)
            rms = float(np.sqrt(np.mean(sig_centered ** 2)))
            ptp = float(np.ptp(sig_centered))

            if rms < 0.8 or ptp < 2.0:
                score = int(np.clip(rms * 25.0, 0, 20))
            elif rms <= 45.0 and ptp <= 160.0:
                noise_penalty = max(0.0, (rms - 12.0) * 0.42)
                score = int(np.clip(100.0 - noise_penalty, 85, 100))
            else:
                excess_rms = max(0.0, rms - 45.0)
                excess_ptp = max(0.0, (ptp - 160.0) * 0.15)
                score = int(np.clip(84.0 - (excess_rms * 0.9) - excess_ptp, 5, 84))

            qualities.append(score)
        return qualities

    def _acquisition_loop(self):
        """วนลูปดึงข้อมูลจาก LSL และคำนวณคุณภาพสัญญาณจริง"""
        last_q_calc = 0.0
        while self.mode == "UNICORN_LIVE" and self.inlet is not None:
            try:
                chunk, timestamps = self.inlet.pull_chunk(timeout=0.05, max_samples=25)
                if timestamps:
                    raw_arr = np.array(chunk, dtype=np.float32)
                    if raw_arr.shape[1] >= len(CHANNEL_REORDER_INDICES):
                        eeg_ch = raw_arr[:, CHANNEL_REORDER_INDICES]   # ตัดช่องที่ 4 (ถ้ามี) ทิ้ง
                    else:
                        pad = np.zeros((raw_arr.shape[0], len(EEG_CHANNELS) - raw_arr.shape[1]), dtype=np.float32)
                        eeg_ch = np.hstack([raw_arr, pad])

                    rec = type(self).recorder
                    if rec is not None:
                        try:
                            rec.add_filtered(eeg_ch, timestamps)   # บันทึกต่อเนื่อง (services/session_recorder.py)
                        except Exception as e:
                            print(f"[Unicorn EEG] Recorder error: {e}")
                    fe = type(self).fatigue_engine
                    if fe is not None:
                        try:
                            fe.add_filtered(eeg_ch, timestamps)
                        except Exception as e:
                            print(f"[Unicorn EEG] Fatigue feed error: {e}")

                    now = time.time()
                    with self._lock:
                        self.last_data_time = time.monotonic()
                        self.latest_sample = [round(float(v), 2) for v in eeg_ch[-1]]
                        for row in eeg_ch:
                            self.quality_window.append(row)
                            self.display_buffer.append(row)
                        self.display_seq += len(eeg_ch)

                        # อัปเดตเปอร์เซ็นต์ความสมบูรณ์จริงทุก 0.25 วินาที
                        if now - last_q_calc >= 0.25 and len(self.quality_window) >= 50:
                            win_np = np.array(self.quality_window, dtype=np.float32)
                            self.latest_quality = self._compute_real_signal_quality(win_np)
                            last_q_calc = now

                        if self.is_recording_trial:
                            self.trial_buffer.append(eeg_ch.copy())
                            self.trial_ts.append(len(eeg_ch))   # จำนวน sample ที่ได้ (ใช้ตรวจสัญญาณขาด)
                else:
                    time.sleep(0.005)
            except Exception as e:
                print(f"[Unicorn EEG] LSL Read Error: {e}")
                self.mode = "DISCONNECTED"
                self.is_connected = False
                break

    def read_sample(self):
        """อ่านค่า EEG ล่าสุด 1 ตัวอย่างพร้อมคุณภาพสัญญาณจริง (3 Channels: Pz, O1, O2)"""
        if self.mode == "UNICORN_LIVE":
            with self._lock:
                channels = list(self.latest_sample)
                quality = list(self.latest_quality)
                age = None if self.last_data_time is None else round(time.monotonic() - self.last_data_time, 3)
            return {"channels": channels, "quality": quality, "mode": self.mode, "data_age_s": age}

        if self.mode == "SIMULATION":
            t = time.time()
            channels = [
                round(16.0 * math.sin(2 * math.pi * (8 + i * 2) * t) + random.uniform(-4.5, 4.5), 2)
                for i in range(len(EEG_CHANNELS))
            ]
            quality = [0 for _ in EEG_CHANNELS]
            return {"channels": channels, "quality": quality, "mode": self.mode}

        return None

    def get_display_samples(self, since_seq):
        """คืน sample ใหม่ทั้งหมดหลังลำดับ since_seq (สำหรับวาดกราฟ 250 Hz จริง)"""
        with self._lock:
            seq = self.display_seq
            n_new = seq - int(since_seq or 0)
            if since_seq is None or n_new <= 0:
                return [], seq
            n_new = min(n_new, len(self.display_buffer))
            rows = list(self.display_buffer)[-n_new:]
        return [[round(float(v), 2) for v in r] for r in rows], seq

    def start_trial_capture(self):
        """เริ่มเก็บหน้าต่างสัญญาณ EEG เมื่อเข้าสู่ช่วงกระตุ้น (STIM)"""
        with self._lock:
            self.trial_buffer = []
            self.trial_ts = []
            self.trial_t0 = local_clock()
            self.is_recording_trial = True

    def stop_capture_window(self):
        """หยุดเก็บสัญญาณและคืนหน้าต่างข้อมูลดิบ (samples x 4) สำหรับ Stim Calibration / Baseline"""
        with self._lock:
            self.is_recording_trial = False
            chunks = list(self.trial_buffer)
            ts_chunks = list(self.trial_ts)
            t0, t1 = self.trial_t0, local_clock()
            self.trial_buffer = []
            self.trial_ts = []
        self.last_capture_gap = self._gap_info(ts_chunks, t0, t1)
        if not chunks or self.mode != "UNICORN_LIVE":
            return None
        return np.vstack(chunks)

    @staticmethod
    def _gap_info(counts, t0, t1):
        """ข้อมูลที่ขาดในหน้าต่าง = (ระยะเวลาหน้าต่าง × 250 Hz − จำนวน sample ที่ได้) / 250 -> {data_gap, max_gap_s}
        (สตรีมนี้ผ่าน dejitter ของ LSL timestamp จึงไม่บอกช่องว่าง ใช้จำนวน sample ที่หายไปแทน)"""
        if t0 is None:
            return {"data_gap": False, "max_gap_s": None}
        expected = max(0.0, (t1 - t0) * FS)
        missing_s = max(0.0, (expected - float(sum(counts or []))) / FS)
        return {"data_gap": bool(missing_s > DATA_GAP_S), "max_gap_s": round(missing_s, 3)}

    def stop_and_analyze_trial(self, freq_mode: str = "Fundamental", target_modes=None):
        """หยุดเก็บสัญญาณเมื่อจบรอบกระตุ้น แล้วจำแนก SSVEP (PSD/FFT/CCA/FBCCA)
        ความล้าคำนวณแยกใน services/fatigue_online.py (โมเดล O1 Alpha/Beta Ratio Skewness)"""
        with self._lock:
            self.is_recording_trial = False
            chunks = list(self.trial_buffer)
            self.trial_buffer = []
            self.trial_ts = []

        if not chunks or self.mode != "UNICORN_LIVE":
            return None

        eeg_window = np.vstack(chunks)
        if eeg_window.shape[0] < FS:
            return None

        classes = self._target_classes(freq_mode, target_modes)
        methods = classify_window(eeg_window, classes, FS)
        fb = methods.get(FEEDBACK_METHOD, {})

        return {
            "type": "TRIAL_RESULT",
            "predicted_pos": fb.get("pred"),
            "cca_score": fb.get("score") or 0.0,
            "feedback_method": FEEDBACK_METHOD,
            "methods": {m: {"pred": v["pred"], "score": v["score"],
                            "freq": self._class_label(classes.get(v["pred"])) if v["pred"] else None}
                        for m, v in methods.items()},
            "window_sec": round(eeg_window.shape[0] / FS, 3),
        }

    @staticmethod
    def _target_classes(freq_mode: str = "Fundamental", target_modes=None):
        """คลาสของแต่ละตำแหน่ง = ความถี่ที่แสดงจริง (Fundamental = [f], Mixed = [f, f_harmonic])
        target_modes: {pos: "Fundamental"|"Mixed"} สำหรับโหมด Personalized"""
        out = {}
        for pos, freqs in TARGET_FREQS.items():
            mode = (target_modes or {}).get(pos, freq_mode)
            out[pos] = list(freqs) if mode == "Mixed" else [freqs[0]]
        return out

    @staticmethod
    def _class_label(comps):
        if not comps:
            return None
        return " + ".join(str(int(c)) if float(c).is_integer() else str(c) for c in comps)

    def disconnect(self):
        self.mode = "DISCONNECTED"
        self.is_connected = False
        if self.inlet is not None:
            try:
                self.inlet.close_stream()
            except Exception:
                pass
            self.inlet = None